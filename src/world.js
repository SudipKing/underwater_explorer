// WORLD — polygonises the labyrinth's distance field into chunked triangle meshes (in Web Workers, streamed
// nearest-to-SPAWN first), bakes the 3D light volume, builds the hall columns and the far seabed ring, and draws it all.
//
// Mesher: SURFACE NETS / dual contouring on ONE global 1 m lattice (lattice points at k + .25 m on every axis, so the
// integer-aligned masonry planes of the ruins never coincide with lattice points and every .8 m door-frame slab contains
// a lattice plane). One vertex per sign-changing cell; one quad per sign-changing lattice edge.
//   - natural rock / sand / coral: vertex at the mean of the edge crossings (smooth), smooth normal from the gradient.
//   - ruin masonry (mat 2): vertex from a regularised QEF of the crossing planes (dual contouring), so right angles,
//     door frames and stair steps stay sharp; quad corners whose face normal differs from the vertex normal by > 35 deg
//     get their own vertex with the face normal, so creases are shaded crisp while curved vaults stay smooth.
//   This "equivalent scheme" replaces a separate .5 m lattice for architecture: no LOD seams anywhere, and since every
//   chunk samples the same global lattice, border vertices of neighbouring chunks are bit-identical (no cracks).
// Chunks: 16 m (16 cells; each chunk also computes the first cell layer of its +x/+y/+z neighbour and owns exactly the
// lattice edges whose 4 surrounding cells it has, so every edge is emitted once). Culling: chunk centre test, then 4 m
// blocks; only lattice points of blocks near the surface are evaluated.
//
// Vertex format (20 bytes, interleaved):
//   loc 0: vec3 position (FLOAT, offset 0)
//   loc 1: vec4 normal   (BYTE normalized, offset 12; w = 0)
//   loc 2: vec4 attrs    (UNSIGNED_BYTE normalized, offset 16): x = material id/5, y = ambient occlusion, z = cavity (.5 flat), w = 1 pillar
// Indices: UNSIGNED_SHORT per chunk (UNSIGNED_INT if a chunk ever exceeds 65535 vertices).

let worldPct = 0;

// =====================================================================================================================
// wdMeshLib(G): pure mesher / light-volume maths. Self-contained (no outer names): shipped to the Worker as source.
// G = geoLib() instance.
// =====================================================================================================================
function wdMeshLib(G) {
  'use strict';
  const sdfM = G.sdfM, sdf = G.sdf, mat = G.mat, SUWJ = G.SUWJ;
  const floor = Math.floor, sqrt = Math.sqrt, abs = Math.abs, min = Math.min, max = Math.max;
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;

  // ---------------- lattice / chunk layout ----------------
  const CS = 16;                               // cells per chunk edge
  const OX = -164.75, OY = -124.75, OZ = -164.75; // global lattice origin (lattice point (i,j,k) = O + (i,j,k) metres)
  const NCX = 21, NCY = 9, NCZ = 21;           // chunks per axis: x,z -164.75..171.25, y -124.75..19.25
  const LIP = 1.35, MARGIN = .9;               // Lipschitz bound of sdfM (measured 99.99% 1.3) + safety margin for culling
  const NP = CS + 2;                           // lattice points per axis held by a chunk (cells 0..CS need points 0..CS+1)
  const NC = CS + 1;                           // cells per axis computed by a chunk (incl. the neighbour's first layer)
  const BS = 4;                                // culling block size (cells)
  const NB = 5;                                // blocks per axis (block 4 only holds cell 16)

  // ---------------- small helpers ----------------
  // gradient by a 4-tap tetrahedron (4 evaluations), written into out[o..o+2], normalised
  function gradN(f, x, y, z, e, out, o) {
    const a = f(x + e, y - e, z - e), b = f(x - e, y - e, z + e), c = f(x - e, y + e, z - e), d = f(x + e, y + e, z + e);
    let gx = a - b - c + d, gy = -a - b + c + d, gz = -a + b - c + d;
    const l = sqrt(gx * gx + gy * gy + gz * gz);
    if (l > 1e-12) { gx /= l; gy /= l; gz /= l; } else { gx = 0; gy = 1; gz = 0; }
    out[o] = gx; out[o + 1] = gy; out[o + 2] = gz;
  }
  // baked ambient occlusion from the true field (columns included) along the normal
  function aoAt(x, y, z, nx, ny, nz) {
    const s1 = sdf(x + nx * 1.2, y + ny * 1.2, z + nz * 1.2), s2 = sdf(x + nx * 3, y + ny * 3, z + nz * 3);
    return clamp01((.5 * clamp01(s1 / 1.2) + .5 * clamp01(s2 / 3)) * 1.06);
  }
  // cavity: .5 flat, < .5 in creases / concave corners, > .5 on ridges / convex edges
  function cavAt(x, y, z, nx, ny, nz) {
    const r = .6, a = sdf(x + nx * r, y + ny * r, z + nz * r), b = sdf(x - nx * r, y - ny * r, z - nz * r);
    return clamp01(.5 + .75 * (a + b) / r);
  }

  // ---------------- planning: which chunks can contain surface ----------------
  function chunkCentre(ci, cj, ck) {
    return [OX + ci * CS + (CS + 1) * .5, OY + cj * CS + (CS + 1) * .5, OZ + ck * CS + (CS + 1) * .5];
  }
  // list of live chunks [ci,cj,ck], sorted by distance of the chunk centre to (sx,sy,sz)
  function plan(sx, sy, sz) {
    const out = [], hd = (CS + 1) * .5 * sqrt(3) * LIP + MARGIN;
    for (let ck = 0; ck < NCZ; ck++) for (let cj = 0; cj < NCY; cj++) for (let ci = 0; ci < NCX; ci++) {
      const c = chunkCentre(ci, cj, ck);
      if (abs(sdfM(c[0], c[1], c[2])) <= hd) out.push([ci, cj, ck, (c[0] - sx) ** 2 + (c[1] - sy) ** 2 + (c[2] - sz) ** 2]);
    }
    out.sort((a, b) => a[3] - b[3]);
    return out.map(a => [a[0], a[1], a[2]]);
  }

  // ---------------- per-chunk scratch ----------------
  const vals = new Float32Array(NP * NP * NP);          // lattice values (NaN = not evaluated)
  const live = new Uint8Array(NB * NB * NB);
  const cellV = new Int32Array(NC * NC * NC);           // cell -> vertex index (-1 none)
  const MAXV = 120000;
  const vP = new Float64Array(MAXV * 3), vN = new Float32Array(MAXV * 3), vA = new Float32Array(MAXV * 4);
  const vRuin = new Uint8Array(MAXV);
  const idx = new Uint32Array(MAXV * 6);
  const cx = new Float64Array(12 * 3), cn = new Float32Array(12 * 3), tmp = new Float32Array(3), cv = new Float64Array(8),
    ce = new Float64Array(12 * 8);   // per crossing: edge start xyz, edge dir xyz, value at start, value at end
  // cell corner offsets (bit0 = x, bit1 = y, bit2 = z) and the 12 cell edges as corner pairs
  const EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];

  // Exact crossing of sdfM on the segment p + d*t, t in 0..1, with f(0) = fa < 0 <= f(1) = fb or vice versa
  // (Illinois regula falsi). Linear interpolation is wrong next to masonry corners (the field is a max of planes there),
  // which would feed the QEF a plane from the wrong face.
  function refine(px, py, pz, dx, dy, dz, fa, fb) {
    let t0 = 0, t1 = 1, f0 = fa, f1 = fb, side = 0, t = fa / (fa - fb);
    for (let it = 0; it < 8; it++) {
      t = (t0 * f1 - t1 * f0) / (f1 - f0);
      const f = sdfM(px + dx * t, py + dy * t, pz + dz * t);
      if (abs(f) < 2e-4) break;
      if ((f < 0) === (f0 < 0)) { t0 = t; f0 = f; if (side === -1) f1 *= .5; side = -1; }
      else { t1 = t; f1 = f; if (side === 1) f0 *= .5; side = 1; }
    }
    return t;
  }
  // Solve the regularised QEF for a cell (dual contouring): minimise sum (n_i.(v - p_i))^2 + L |v - m|^2.
  function qef(n, mx, my, mz, out) {
    const L = .05;
    let a00 = L, a01 = 0, a02 = 0, a11 = L, a12 = 0, a22 = L, b0 = 0, b1 = 0, b2 = 0;
    for (let e = 0; e < n; e++) {
      const nx = cn[e * 3], ny = cn[e * 3 + 1], nz = cn[e * 3 + 2];
      const d = nx * (cx[e * 3] - mx) + ny * (cx[e * 3 + 1] - my) + nz * (cx[e * 3 + 2] - mz);
      a00 += nx * nx; a01 += nx * ny; a02 += nx * nz; a11 += ny * ny; a12 += ny * nz; a22 += nz * nz;
      b0 += nx * d; b1 += ny * d; b2 += nz * d;
    }
    // Cramer's rule on the symmetric 3x3
    const c00 = a11 * a22 - a12 * a12, c01 = a02 * a12 - a01 * a22, c02 = a01 * a12 - a02 * a11;
    const det = a00 * c00 + a01 * c01 + a02 * c02;
    if (abs(det) < 1e-12) { out[0] = mx; out[1] = my; out[2] = mz; return; }
    const c11 = a00 * a22 - a02 * a02, c12 = a01 * a02 - a00 * a12, c22 = a00 * a11 - a01 * a01;
    out[0] = mx + (c00 * b0 + c01 * b1 + c02 * b2) / det;
    out[1] = my + (c01 * b0 + c11 * b1 + c12 * b2) / det;
    out[2] = mz + (c02 * b0 + c12 * b1 + c22 * b2) / det;
  }

  // ---------------- mesh one chunk ----------------
  // Returns { vb: ArrayBuffer (nv*20 bytes), ib: ArrayBuffer, it: 0 = Uint16 / 1 = Uint32, ni, nv, c: [x,y,z], r, ms, st }
  // or null when the chunk holds no surface.
  // (full = true disables block culling: used by the tests to validate the culling bound)
  function meshChunk(ci, cj, ck, full) {
    const t0 = Date.now();
    const gx0 = ci * CS, gy0 = cj * CS, gz0 = ck * CS;       // global lattice index of local point 0
    const bx0 = OX + gx0, by0 = OY + gy0, bz0 = OZ + gz0;    // world position of local point 0
    vals.fill(NaN); cellV.fill(-1);
    // 1) block culling (4 m blocks): a block can only contain a crossing if |sdfM(centre)| <= half-diagonal * LIP + margin
    const bthr = BS * .5 * sqrt(3) * LIP + MARGIN;
    let anyLive = 0;
    for (let bz = 0; bz < NB; bz++) for (let by = 0; by < NB; by++) for (let bx = 0; bx < NB; bx++) {
      const v = sdfM(bx0 + bx * BS + BS * .5, by0 + by * BS + BS * .5, bz0 + bz * BS + BS * .5);
      const l = full || abs(v) <= bthr ? 1 : 0;
      live[bx + NB * (by + NB * bz)] = l; anyLive |= l;
    }
    if (!anyLive) return null;
    // 2) evaluate the lattice points of live blocks
    for (let bz = 0; bz < NB; bz++) for (let by = 0; by < NB; by++) for (let bx = 0; bx < NB; bx++) {
      if (!live[bx + NB * (by + NB * bz)]) continue;
      const i1 = min(bx * BS + BS, NP - 1), j1 = min(by * BS + BS, NP - 1), k1 = min(bz * BS + BS, NP - 1);
      for (let k = bz * BS; k <= k1; k++) for (let j = by * BS; j <= j1; j++) for (let i = bx * BS; i <= i1; i++) {
        const p = i + NP * (j + NP * k);
        if (vals[p] !== vals[p]) vals[p] = sdfM(bx0 + i, by0 + j, bz0 + k);
      }
    }
    // 3) one vertex per sign-changing cell
    let nv = 0;
    const qo = new Float64Array(3);
    for (let bz = 0; bz < NB; bz++) for (let by = 0; by < NB; by++) for (let bx = 0; bx < NB; bx++) {
      if (!live[bx + NB * (by + NB * bz)]) continue;
      const i1 = min(bx * BS + BS - 1, NC - 1), j1 = min(by * BS + BS - 1, NC - 1), k1 = min(bz * BS + BS - 1, NC - 1);
      for (let k = bz * BS; k <= k1; k++) for (let j = by * BS; j <= j1; j++) for (let i = bx * BS; i <= i1; i++) {
        const p0 = i + NP * (j + NP * k);
        // corner values in bit order (x, y, z)
        const c0 = vals[p0], c1 = vals[p0 + 1], c2 = vals[p0 + NP], c3 = vals[p0 + NP + 1],
          c4 = vals[p0 + NP * NP], c5 = vals[p0 + NP * NP + 1], c6 = vals[p0 + NP * NP + NP], c7 = vals[p0 + NP * NP + NP + 1];
        const mask = (c0 < 0 ? 1 : 0) | (c1 < 0 ? 2 : 0) | (c2 < 0 ? 4 : 0) | (c3 < 0 ? 8 : 0) |
          (c4 < 0 ? 16 : 0) | (c5 < 0 ? 32 : 0) | (c6 < 0 ? 64 : 0) | (c7 < 0 ? 128 : 0);
        if (mask === 0 || mask === 255) continue;
        cv[0] = c0; cv[1] = c1; cv[2] = c2; cv[3] = c3; cv[4] = c4; cv[5] = c5; cv[6] = c6; cv[7] = c7;
        // edge crossings
        let n = 0, mx = 0, my = 0, mz = 0;
        const wx = bx0 + i, wy = by0 + j, wz = bz0 + k;
        for (let e = 0; e < 24; e += 2) {
          const a = EDGES[e], b = EDGES[e + 1], va = cv[a], vb = cv[b];
          if ((va < 0) === (vb < 0)) continue;
          const t = va / (va - vb);
          const ax = a & 1, ay = (a >> 1) & 1, az = (a >> 2) & 1, dx = (b & 1) - ax, dy = ((b >> 1) & 1) - ay, dz = ((b >> 2) & 1) - az;
          const px = wx + ax + dx * t, py = wy + ay + dy * t, pz = wz + az + dz * t;
          cx[n * 3] = px; cx[n * 3 + 1] = py; cx[n * 3 + 2] = pz;
          ce[n * 8] = wx + ax; ce[n * 8 + 1] = wy + ay; ce[n * 8 + 2] = wz + az; ce[n * 8 + 3] = dx; ce[n * 8 + 4] = dy; ce[n * 8 + 5] = dz;
          ce[n * 8 + 6] = va; ce[n * 8 + 7] = vb; n++;
          mx += px; my += py; mz += pz;
        }
        mx /= n; my /= n; mz /= n;
        let vx = mx, vy = my, vz = mz;
        const id = mat(mx, my, mz), ruin = id === 2 ? 1 : 0;
        if (nv >= MAXV) continue;
        const o3 = nv * 3;
        if (ruin) {
          // dual contouring: exact crossings + their normals -> QEF, clamped to the cell
          mx = my = mz = 0;
          for (let e = 0; e < n; e++) {
            const e8 = e * 8, t = refine(ce[e8], ce[e8 + 1], ce[e8 + 2], ce[e8 + 3], ce[e8 + 4], ce[e8 + 5], ce[e8 + 6], ce[e8 + 7]);
            const px = ce[e8] + ce[e8 + 3] * t, py = ce[e8 + 1] + ce[e8 + 4] * t, pz = ce[e8 + 2] + ce[e8 + 5] * t;
            cx[e * 3] = px; cx[e * 3 + 1] = py; cx[e * 3 + 2] = pz; mx += px; my += py; mz += pz;
            gradN(sdfM, px, py, pz, .02, tmp, 0); cn[e * 3] = tmp[0]; cn[e * 3 + 1] = tmp[1]; cn[e * 3 + 2] = tmp[2];
          }
          mx /= n; my /= n; mz /= n;
          qef(n, mx, my, mz, qo);
          vx = min(max(qo[0], wx), wx + 1); vy = min(max(qo[1], wy), wy + 1); vz = min(max(qo[2], wz), wz + 1);
          gradN(sdfM, vx, vy, vz, .08, vN, o3);
        } else {
          // smooth surfaces: mass point, then one Newton step onto the surface (limited to .4 m, kept in the cell)
          const e = .3, a = sdfM(vx + e, vy - e, vz - e), b = sdfM(vx - e, vy - e, vz + e), c = sdfM(vx - e, vy + e, vz - e), d = sdfM(vx + e, vy + e, vz + e);
          let gx = a - b - c + d, gy = -a - b + c + d, gz = -a + b - c + d;
          const gl = sqrt(gx * gx + gy * gy + gz * gz);
          if (gl > 1e-9) { gx /= gl; gy /= gl; gz /= gl; } else { gx = 0; gy = 1; gz = 0; }
          const gm = gl / (4 * e);                                        // gradient magnitude
          if (gm > .3) {
            const f = sdfM(vx, vy, vz), st = max(-.4, min(.4, f / gm));
            vx = min(max(vx - gx * st, wx), wx + 1); vy = min(max(vy - gy * st, wy), wy + 1); vz = min(max(vz - gz * st, wz), wz + 1);
          }
          vN[o3] = gx; vN[o3 + 1] = gy; vN[o3 + 2] = gz;
        }
        vP[o3] = vx; vP[o3 + 1] = vy; vP[o3 + 2] = vz;
        const nx = vN[o3], ny = vN[o3 + 1], nz = vN[o3 + 2];
        const o4 = nv * 4;
        vA[o4] = id; vA[o4 + 1] = aoAt(vx, vy, vz, nx, ny, nz); vA[o4 + 2] = cavAt(vx, vy, vz, nx, ny, nz); vA[o4 + 3] = 0;
        vRuin[nv] = ruin;
        cellV[i + NC * (j + NC * k)] = nv++;
      }
    }
    if (!nv) return null;
    // 4) quads: each owned sign-changing lattice edge joins the 4 cells around it
    let ni = 0, miss = 0;
    const split = new Map();
    const quad = new Int32Array(4);
    // vertex for a quad corner: shared smooth vertex, or (ruin creases) a duplicate carrying the face normal
    const corner = (v, fx, fy, fz) => {
      if (!vRuin[v] || fx === 2) return v;
      const o3 = v * 3;
      if (vN[o3] * fx + vN[o3 + 1] * fy + vN[o3 + 2] * fz > .82) return v;
      const key = v * 2097152 + (floor(fx * 63.5 + 64) * 16384 + floor(fy * 63.5 + 64) * 128 + floor(fz * 63.5 + 64));
      let w = split.get(key);
      if (w !== undefined) return w;
      if (nv >= MAXV) return v;
      w = nv++;
      const w3 = w * 3, w4 = w * 4, o4 = v * 4;
      vP[w3] = vP[o3]; vP[w3 + 1] = vP[o3 + 1]; vP[w3 + 2] = vP[o3 + 2];
      vN[w3] = fx; vN[w3 + 1] = fy; vN[w3 + 2] = fz;
      vA[w4] = vA[o4]; vA[w4 + 1] = vA[o4 + 1]; vA[w4 + 2] = vA[o4 + 2]; vA[w4 + 3] = 0;
      vRuin[w] = 1;
      split.set(key, w);
      return w;
    };
    const tri = (a, b, c) => {
      const a3 = a * 3, b3 = b * 3, c3 = c * 3;
      const ux = vP[b3] - vP[a3], uy = vP[b3 + 1] - vP[a3 + 1], uz = vP[b3 + 2] - vP[a3 + 2];
      const wx = vP[c3] - vP[a3], wy = vP[c3 + 1] - vP[a3 + 1], wz = vP[c3 + 2] - vP[a3 + 2];
      const qx = uy * wz - uz * wy, qy = uz * wx - ux * wz, qz = ux * wy - uy * wx;
      if (qx * qx + qy * qy + qz * qz < 1e-10) return;         // degenerate
      idx[ni++] = a; idx[ni++] = b; idx[ni++] = c;
    };
    // emit one quad from 4 cell indices (CCW around +axis), flipped when the solid is on the + side
    const emit = (axis, i, j, k, c0, c1, c2, c3, flip) => {
      const q0 = cellV[c0], q1 = cellV[c1], q2 = cellV[c2], q3 = cellV[c3];
      if (q0 < 0 || q1 < 0 || q2 < 0 || q3 < 0) { miss++; return; }
      let fx = 2, fy = 0, fz = 0;
      if (vRuin[q0] | vRuin[q1] | vRuin[q2] | vRuin[q3]) {
        // face normal = field gradient at this edge's crossing point
        const a = i + NP * (j + NP * k), b = a + (axis === 0 ? 1 : axis === 1 ? NP : NP * NP);
        const ex = axis === 0 ? 1 : 0, ey = axis === 1 ? 1 : 0, ez = axis === 2 ? 1 : 0;
        const t = refine(bx0 + i, by0 + j, bz0 + k, ex, ey, ez, vals[a], vals[b]);
        gradN(sdfM, bx0 + i + ex * t, by0 + j + ey * t, bz0 + k + ez * t, .02, tmp, 0);
        fx = tmp[0]; fy = tmp[1]; fz = tmp[2];
      }
      quad[0] = corner(q0, fx, fy, fz); quad[1] = corner(q1, fx, fy, fz); quad[2] = corner(q2, fx, fy, fz); quad[3] = corner(q3, fx, fy, fz);
      if (flip) { const s = quad[1]; quad[1] = quad[3]; quad[3] = s; }
      // split along the shorter diagonal
      const A = quad[0] * 3, B = quad[1] * 3, C = quad[2] * 3, D = quad[3] * 3;
      const d02 = (vP[A] - vP[C]) ** 2 + (vP[A + 1] - vP[C + 1]) ** 2 + (vP[A + 2] - vP[C + 2]) ** 2;
      const d13 = (vP[B] - vP[D]) ** 2 + (vP[B + 1] - vP[D + 1]) ** 2 + (vP[B + 2] - vP[D + 2]) ** 2;
      if (d02 <= d13) { tri(quad[0], quad[1], quad[2]); tri(quad[0], quad[2], quad[3]); }
      else { tri(quad[0], quad[1], quad[3]); tri(quad[1], quad[2], quad[3]); }
    };
    const CI = (i, j, k) => i + NC * (j + NC * k);
    for (let k = 0; k < NC; k++) for (let j = 0; j < NC; j++) for (let i = 0; i < NC; i++) {
      if (cellV[CI(i, j, k)] < 0) continue;
      const p = i + NP * (j + NP * k), v0 = vals[p];
      // x-edge from point (i,j,k): owned when i <= 15 and j,k >= 1; cells (i,j-1,k-1) (i,j,k-1) (i,j,k) (i,j-1,k)
      if (i < CS && j >= 1 && k >= 1) {
        const v1 = vals[p + 1];
        if ((v0 < 0) !== (v1 < 0)) emit(0, i, j, k, CI(i, j - 1, k - 1), CI(i, j, k - 1), CI(i, j, k), CI(i, j - 1, k), !(v0 < 0));
      }
      // y-edge: owned when j <= 15 and i,k >= 1; plane axes (z, x): cells (i-1,j,k-1) (i-1,j,k) (i,j,k) (i,j,k-1)
      if (j < CS && i >= 1 && k >= 1) {
        const v1 = vals[p + NP];
        if ((v0 < 0) !== (v1 < 0)) emit(1, i, j, k, CI(i - 1, j, k - 1), CI(i - 1, j, k), CI(i, j, k), CI(i, j, k - 1), !(v0 < 0));
      }
      // z-edge: owned when k <= 15 and i,j >= 1; plane axes (x, y): cells (i-1,j-1,k) (i,j-1,k) (i,j,k) (i-1,j,k)
      if (k < CS && i >= 1 && j >= 1) {
        const v1 = vals[p + NP * NP];
        if ((v0 < 0) !== (v1 < 0)) emit(2, i, j, k, CI(i - 1, j - 1, k), CI(i, j - 1, k), CI(i, j, k), CI(i - 1, j, k), !(v0 < 0));
      }
    }
    if (!ni) return null;
    // 5) compact: keep only referenced vertices, pack the 20-byte interleaved format
    const remap = new Int32Array(nv).fill(-1);
    let nu = 0;
    for (let q = 0; q < ni; q++) { const v = idx[q]; if (remap[v] < 0) remap[v] = nu++; }
    const vb = new ArrayBuffer(nu * 20), F = new Float32Array(vb), S8 = new Int8Array(vb), U8 = new Uint8Array(vb);
    let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
    const st = { v: [0, 0, 0, 0, 0], t: [0, 0, 0, 0, 0] };
    for (let v = 0; v < nv; v++) {
      const u = remap[v];
      if (u < 0) continue;
      const v3 = v * 3, v4 = v * 4, f = u * 5, b = u * 20;
      const px = vP[v3], py = vP[v3 + 1], pz = vP[v3 + 2];
      F[f] = px; F[f + 1] = py; F[f + 2] = pz;
      S8[b + 12] = Math.round(vN[v3] * 127); S8[b + 13] = Math.round(vN[v3 + 1] * 127); S8[b + 14] = Math.round(vN[v3 + 2] * 127); S8[b + 15] = 0;
      U8[b + 16] = vA[v4] * 51; U8[b + 17] = Math.round(vA[v4 + 1] * 255); U8[b + 18] = Math.round(vA[v4 + 2] * 255); U8[b + 19] = 0;
      st.v[vA[v4]]++;
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; if (pz < z0) z0 = pz; if (pz > z1) z1 = pz;
    }
    const big = nu > 65535, ib = new ArrayBuffer(ni * (big ? 4 : 2)), I = big ? new Uint32Array(ib) : new Uint16Array(ib);
    for (let q = 0; q < ni; q++) I[q] = remap[idx[q]];
    for (let q = 0; q < ni; q += 3) st.t[vA[idx[q] * 4]]++;
    return {
      vb, ib, it: big ? 1 : 0, ni, nv: nu, key: ci + ',' + cj + ',' + ck,
      c: [(x0 + x1) * .5, (y0 + y1) * .5, (z0 + z1) * .5], r: .5 * sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2 + (z1 - z0) ** 2) + .01,
      ms: Date.now() - t0, miss, st
    };
  }

  // ---------------- light volume ----------------
  // 112 x 44 x 112 voxels of 3 m covering LO = (-168,-126,-168) .. LO + (336,132,336). RG8, index = x + W*(y + H*z).
  //   g = clamp((sdf + 4) / 16, 0, 1) at the voxel centre
  //   r = soft sun visibility: swept top-down along SUWJ, vis(p) = vis(p + SUWJ*step) * att(distance along the way),
  //       then blurred once ([1 2 1] per axis) so the shadows are soft.
  const LW = 112, LH = 44, LDp = 112, LS = 3, LX = -168, LY = -126, LZ = -168;
  function lightVolume() {
    const N = LW * LH * LDp, Dg = new Float32Array(N);
    // distance grid with 12 m block culling (values outside -4..12 saturate anyway; the sweep only needs them near 0)
    const hd = 4.5 * sqrt(3) * LIP + MARGIN;
    for (let bz = 0; bz < LDp / 4; bz++) for (let by = 0; by < LH / 4; by++) for (let bx = 0; bx < LW / 4; bx++) {
      const c = sdf(LX + LS * (bx * 4 + 2), LY + LS * (by * 4 + 2), LZ + LS * (bz * 4 + 2));
      const sat = c - hd > 12 ? 13 : c + hd < -4 ? -5 : 0;
      for (let k = bz * 4; k < bz * 4 + 4; k++) for (let j = by * 4; j < by * 4 + 4; j++) for (let i = bx * 4; i < bx * 4 + 4; i++)
        Dg[i + LW * (j + LH * k)] = sat || sdf(LX + LS * (i + .5), LY + LS * (j + .5), LZ + LS * (k + .5));
    }
    // sun sweep, top layer (y = +4.5, above the water) fully lit
    const vis = new Float32Array(N);
    const ox = SUWJ[0] / SUWJ[1], oz = SUWJ[2] / SUWJ[1];        // voxel offset per layer up
    const step = LS / SUWJ[1];                                     // ray length per layer
    for (let k = 0; k < LDp; k++) for (let i = 0; i < LW; i++) vis[i + LW * (LH - 1 + LH * k)] = 1;
    for (let j = LH - 2; j >= 0; j--) {
      const yc = LY + LS * (j + .5);
      for (let k = 0; k < LDp; k++) {
        const fz = min(k + oz, LDp - 1), k0 = floor(fz), tz = fz - k0, k1 = min(k0 + 1, LDp - 1);
        for (let i = 0; i < LW; i++) {
          const fx = min(i + ox, LW - 1), i0 = floor(fx), tx = fx - i0, i1 = min(i0 + 1, LW - 1);
          const u = j + 1, a = i0 + LW * (u + LH * k0), b = i1 + LW * (u + LH * k0), c = i0 + LW * (u + LH * k1), d = i1 + LW * (u + LH * k1);
          const w00 = (1 - tx) * (1 - tz), w10 = tx * (1 - tz), w01 = (1 - tx) * tz, w11 = tx * tz;
          const vUp = vis[a] * w00 + vis[b] * w10 + vis[c] * w01 + vis[d] * w11;
          const p = i + LW * (j + LH * k);
          if (yc > 0 || vUp <= 0) { vis[p] = yc > 0 ? 1 : 0; continue; }
          let dd = Dg[a] * w00 + Dg[b] * w10 + Dg[c] * w01 + Dg[d] * w11;
          // near the surface: also test the true field half way up the step (catches walls thinner than a voxel)
          if (min(dd, Dg[p]) < 4) {
            const h = step * .5;
            dd = min(dd, sdf(LX + LS * (i + .5) + SUWJ[0] * h, yc + SUWJ[1] * h, LZ + LS * (k + .5) + SUWJ[2] * h));
          }
          let t = clamp01((dd + .3) / 1.3);
          t = t * t * (3 - 2 * t);
          vis[p] = vUp * t;
        }
      }
    }
    // Solid voxels: their swept value is meaningless (0 below the first layer), but the shader samples trilinearly AT
    // surfaces, half-way between an open and a solid voxel. Give the two outermost solid layers the mean of their
    // already-valid 6-neighbours (open voxels first), so a sunlit floor reads ~1 and a sealed cave wall ~0.
    const tmpv = new Float32Array(N), ok = new Uint8Array(N);
    for (let p = 0; p < N; p++) ok[p] = Dg[p] >= 0 ? 1 : 0;
    for (let pass = 0; pass < 2; pass++) {
      const add = [];
      for (let k = 0; k < LDp; k++) for (let j = 0; j < LH; j++) for (let i = 0; i < LW; i++) {
        const p = i + LW * (j + LH * k);
        if (ok[p]) continue;
        let s = 0, n = 0;
        if (i > 0 && ok[p - 1]) { s += vis[p - 1]; n++; }
        if (i < LW - 1 && ok[p + 1]) { s += vis[p + 1]; n++; }
        if (j > 0 && ok[p - LW]) { s += vis[p - LW]; n++; }
        if (j < LH - 1 && ok[p + LW]) { s += vis[p + LW]; n++; }
        if (k > 0 && ok[p - LW * LH]) { s += vis[p - LW * LH]; n++; }
        if (k < LDp - 1 && ok[p + LW * LH]) { s += vis[p + LW * LH]; n++; }
        if (n) { tmpv[p] = s / n; add.push(p); }
      }
      for (const p of add) { vis[p] = tmpv[p]; ok[p] = 1; }
    }
    // blur once: separable [1 2 1] / 4 along x, z, y (clamped at the borders)
    const blur = (src, dst, s, n, axisIdx) => {
      for (let k = 0; k < LDp; k++) for (let j = 0; j < LH; j++) for (let i = 0; i < LW; i++) {
        const p = i + LW * (j + LH * k), c = axisIdx === 0 ? i : axisIdx === 1 ? j : k;
        const a = c > 0 ? src[p - s] : src[p], b = c < n - 1 ? src[p + s] : src[p];
        dst[p] = (a + 2 * src[p] + b) * .25;
      }
    };
    blur(vis, tmpv, 1, LW, 0); blur(tmpv, vis, LW * LH, LDp, 2); blur(vis, tmpv, LW, LH, 1);
    const out = new Uint8Array(N * 2);
    for (let p = 0; p < N; p++) {
      out[p * 2] = Math.round(clamp01(tmpv[p]) * 255);
      out[p * 2 + 1] = Math.round(clamp01((Dg[p] + 4) / 16) * 255);
    }
    return out;
  }

  return { plan, meshChunk, lightVolume, chunkCentre, CS, OX, OY, OZ, NCX, NCY, NCZ, LW, LH, LD: LDp };
}

// =====================================================================================================================
// Worker body (shipped as source together with geoLib and wdMeshLib).
// Message in : { list: [[ci,cj,ck], ...], lv: bool }   (a small batch; the main thread hands out the next batch on 'done',
//              so both workers stay busy and the global nearest-first order is kept)
// Messages out: { t:'lv', buf, ms } | { t:'chunk', r } (r = meshChunk result or { key, empty: 1 }) | { t:'done', ms }
// =====================================================================================================================
function wdWorkerMain(geoLibF, meshLibF) {
  const M = meshLibF(geoLibF());
  self.onmessage = e => {
    const d = e.data, t0 = Date.now();
    if (d.lv) {
      const lv = M.lightVolume();
      self.postMessage({ t: 'lv', buf: lv.buffer, ms: Date.now() - t0 }, [lv.buffer]);
    }
    for (const c of d.list) {
      const r = M.meshChunk(c[0], c[1], c[2]);
      if (r) self.postMessage({ t: 'chunk', r }, [r.vb, r.ib]);
      else self.postMessage({ t: 'chunk', r: { key: c.join(), empty: 1 } });
    }
    self.postMessage({ t: 'done', ms: Date.now() - t0 });
  };
}

// =====================================================================================================================
// Static meshes built on the main thread: hall columns and the far seabed ring (same vertex format).
// Each returns a list of { vb, ib, it, ni, nv, c, r } draw pieces.
// =====================================================================================================================
// pack plain arrays (pos, nrm, attr 0..1 floats) into a draw piece
function wdPack(pos, nrm, att, ind) {
  const nv = pos.length / 3, vb = new ArrayBuffer(nv * 20), F = new Float32Array(vb), S8 = new Int8Array(vb), U8 = new Uint8Array(vb);
  let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
  for (let v = 0; v < nv; v++) {
    const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2], b = v * 20;
    F[v * 5] = x; F[v * 5 + 1] = y; F[v * 5 + 2] = z;
    for (let a = 0; a < 3; a++) S8[b + 12 + a] = Math.round(nrm[v * 3 + a] * 127);
    for (let a = 0; a < 4; a++) U8[b + 16 + a] = Math.round(Math.min(Math.max(att[v * 4 + a], 0), 1) * 255);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  const big = nv > 65535, ib = (big ? new Uint32Array(ind) : new Uint16Array(ind)).buffer;
  return {
    vb, ib, it: big ? 1 : 0, ni: ind.length, nv, c: [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2],
    r: .5 * Math.hypot(x1 - x0, y1 - y0, z1 - z0) + .01
  };
}

// Fluted hall columns (matching PIL / the column distance in geo.js): 72 segments = 24 flutes x (arris + 2 flute
// points), rings at every profile break (each profile section has its own vertices so plinth / torus / capital edges
// stay crisp), flutes fade out near both ends of the shaft. Grouped into 4 draw pieces along z.
function wdColumns(G) {
  const NS = 72, pieces = [], groups = [[], [], [], []];
  G.PIL.forEach(p => groups[Math.min(3, Math.max(0, Math.floor((p[2] + 20) / 32)))].push(p));
  // ring heights: profile breaks + extra shaft rings (for AO variation and flute fade)
  const hs = [...new Set(G.COLP.map(q => q[0]).concat([1.6, 5.1, 8.65]))].sort((a, b) => a - b);
  const sst = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
  const flute = h => .045 * sst(1.25, 1.6, h) * sst(9.0, 8.65, h);
  // break heights where the shading should be crisp (slope changes): every original profile point
  const crisp = new Set(G.COLP.map(q => q[0]));
  for (const grp of groups) {
    const pos = [], nrm = [], att = [], ind = [];
    for (const [px, y0, pz] of grp) {
      // build sections between crisp heights; inside a section rings share vertices
      let sec = [];
      const flush = () => {
        if (sec.length < 2) return;
        const base = pos.length / 3, nr = sec.length;
        const P = [];
        for (const h of sec) {
          const R = G.colR(h), fd = flute(h);
          for (let s = 0; s < NS; s++) {
            const a = s / NS * Math.PI * 2, rr = R - (s % 3 ? fd : 0);
            P.push([px + Math.cos(a) * rr, y0 + h, pz + Math.sin(a) * rr, s % 3 ? 1 : 0]);
          }
        }
        const N = P.map(() => [0, 0, 0]);
        const at = (r, s) => r * NS + (s % NS);
        for (let r = 0; r < nr - 1; r++) for (let s = 0; s < NS; s++) {
          // quad (r,s) (r,s+1) (r+1,s+1) (r+1,s): outward winding
          const q = [at(r, s), at(r + 1, s), at(r + 1, s + 1), at(r, s + 1)];
          for (const [a, b, c] of [[q[0], q[1], q[2]], [q[0], q[2], q[3]]]) {
            const A = P[a], B = P[b], C = P[c];
            const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2], wx = C[0] - A[0], wy = C[1] - A[1], wz = C[2] - A[2];
            let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
            // make sure the face points away from the column axis
            const ox = (A[0] + B[0] + C[0]) / 3 - px, oz = (A[2] + B[2] + C[2]) / 3 - pz;
            const flip = nx * ox + nz * oz < 0;
            if (flip) { nx = -nx; ny = -ny; nz = -nz; ind.push(base + a, base + c, base + b); } else ind.push(base + a, base + b, base + c);
            for (const v of [a, b, c]) { N[v][0] += nx; N[v][1] += ny; N[v][2] += nz; }
          }
        }
        let ao = 1;
        P.forEach((v, i) => {
          const n = N[i], l = Math.hypot(n[0], n[1], n[2]) || 1, nx = n[0] / l, ny = n[1] / l, nz = n[2] / l;
          pos.push(v[0], v[1], v[2]); nrm.push(nx, ny, nz);
          // AO from the field WITHOUT the columns (floor / vault contact), evaluated on the arrises and reused for the
          // two flute vertices that follow; cavity from the flutes
          if (i % 3 === 0) {
            const s1 = G.sdfM(v[0] + nx * 1.2, v[1] + ny * 1.2, v[2] + nz * 1.2), s2 = G.sdfM(v[0] + nx * 3, v[1] + ny * 3, v[2] + nz * 3);
            ao = Math.min(Math.max((.5 * Math.min(Math.max(s1 / 1.2, 0), 1) + .5 * Math.min(Math.max(s2 / 3, 0), 1)) * 1.06, 0), 1);
          }
          att.push(2 / 5, ao, v[3] ? .5 - flute(v[1] - y0) * 4 : .5 + flute(v[1] - y0) * 3, 1);
        });
      };
      for (const h of hs) {
        sec.push(h);
        if (crisp.has(h) && sec.length > 1) { flush(); sec = [h]; }
      }
      flush();
    }
    pieces.push(wdPack(pos, nrm, att, ind));
  }
  return pieces;
}

// Far seabed: polar ring r = 156..700 following the analytic dune height (material 0). Inside the meshed square
// (and 2 m beyond its edge) it is lowered by up to .5 m so the voxel mesh always wins the depth test there.
// 16 angular sectors x 2 radial bands = 32 draw pieces.
function wdFarSeabed(G, M) {
  const NA = 192, NR = 44, R0 = 156, R1 = 700, pieces = [];
  const X0 = M.OX + 1, X1 = M.OX + M.NCX * M.CS, Z0 = M.OZ + 1, Z1 = M.OZ + M.NCZ * M.CS;
  const sst = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
  const hgt = (x, z) => {
    const e = Math.min(x - X0, X1 - x, z - Z0, Z1 - z);           // > 0 inside the meshed square
    return G.duneY(x, z) - .5 * sst(-3, 1, e);
  };
  const rad = k => R0 * Math.pow(R1 / R0, k / NR);
  for (let band = 0; band < 2; band++) for (let sct = 0; sct < 16; sct++) {
    const pos = [], nrm = [], att = [], ind = [], k0 = band * NR / 2, k1 = k0 + NR / 2, a0 = sct * NA / 16, a1 = a0 + NA / 16;
    for (let k = k0; k <= k1; k++) for (let a = a0; a <= a1; a++) {
      const r = rad(k), th = a / NA * Math.PI * 2, x = r * Math.cos(th), z = r * Math.sin(th), e = .5;
      const hx = (hgt(x + e, z) - hgt(x - e, z)) / (2 * e), hz = (hgt(x, z + e) - hgt(x, z - e)) / (2 * e), l = Math.hypot(hx, 1, hz);
      pos.push(x, hgt(x, z), z); nrm.push(-hx / l, 1 / l, -hz / l); att.push(0, .97, .5, 0);
    }
    const W = a1 - a0 + 1;
    for (let k = 0; k < k1 - k0; k++) for (let a = 0; a < a1 - a0; a++) {
      const p = k * W + a;
      // (r, th) -> (r+dr, th) -> (r, th+dth) is clockwise seen from above; this order makes the faces point up (+y)
      ind.push(p, p + W + 1, p + W, p, p + 1, p + W + 1);
    }
    pieces.push(wdPack(pos, nrm, att, ind));
  }
  return pieces;
}

// =====================================================================================================================
// Main-thread state, streaming, upload and drawing
// =====================================================================================================================
let wdGeo = null, wdM = null, wdP = null, wdPQ = -1,
  wdChunks = [],          // uploaded draw pieces { vao, vb, ib, n, type, c, r }
  wdQueue = [],           // results waiting for upload
  wdTotal = 1, wdDone = 0, wdLVDone = 0,
  wdWorkers = [], wdGot = new Set(), wdPlan = [], wdPend = [], wdLocal = null,
  wdStats = { tris: 0, verts: 0, chunks: 0, t0: 0, tReady: 0, workMs: [] },
  wdVis = [];             // scratch list of visible pieces

// Upload one draw piece into its own VAO (vertex format above).
function wdUpload(r) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vb = gl.createBuffer();
  gl.bindBuffer(34962, vb); gl.bufferData(34962, r.vb, 35044);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, 5126, false, 20, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, 5120, true, 20, 12);
  gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, 5121, true, 20, 16);
  const ib = gl.createBuffer();
  gl.bindBuffer(34963, ib); gl.bufferData(34963, r.ib, 35044);
  gl.bindVertexArray(null);
  gl.bindBuffer(34962, null);
  wdChunks.push({ vao, vb, ib, n: r.ni, type: r.it ? 5125 : 5123, c: r.c, r: r.r, d: 0 });
  wdStats.tris += r.ni / 3; wdStats.verts += r.nv;
}
// Upload the light volume into LV (texture unit 1), exactly as main.js describes.
function wdUploadLV(buf) {
  gl.activeTexture(33985); gl.bindTexture(32879, LV);
  gl.pixelStorei(3317, 1);
  gl.texImage3D(32879, 0, 33323, wdM.LW, wdM.LH, wdM.LD, 0, 33319, 5121, new Uint8Array(buf));
  gl.activeTexture(33984);
  wdLVDone = 1;
}
function wdProgress() {
  worldPct = Math.min(1, (wdLVDone ? .1 : 0) + .9 * wdDone / wdTotal);
  if (worldPct >= 1 && !wdStats.tReady) wdStats.tReady = performance.now() - wdStats.t0;
}
// Handle one message from a worker (or from the local fallback).
function wdOnResult(d) {
  if (d.t === 'lv') wdQueue.unshift({ lv: d.buf });
  else if (d.t === 'chunk') {
    wdGot.add(d.r.key);
    if (d.r.empty) wdDone++; else wdQueue.push(d.r);
  }
}
// Fall back to meshing on the main thread (time-sliced) if workers are unavailable or fail.
function wdFallback() {
  for (const w of wdWorkers) w.terminate();
  wdWorkers = [];
  wdLocal = { list: wdPlan.filter(c => !wdGot.has(c.join())), lv: !wdLVDone && !wdQueue.some(q => q.lv) };
}
// Per-frame: run the local fallback slice, then upload queued results within a few milliseconds.
function wdPump() {
  const t0 = performance.now();
  if (wdLocal) {
    if (wdLocal.lv) { wdOnResult({ t: 'lv', buf: wdM.lightVolume().buffer }); wdLocal.lv = false; }
    while (wdLocal.list.length && performance.now() - t0 < 8) {
      const c = wdLocal.list.shift(), r = wdM.meshChunk(c[0], c[1], c[2]);
      wdOnResult({ t: 'chunk', r: r || { key: c.join(), empty: 1 } });
    }
  }
  while (wdQueue.length && performance.now() - t0 < 4) {
    const r = wdQueue.shift();
    if (r.lv) wdUploadLV(r.lv);
    else { wdUpload(r); if (r.key) wdDone++; }
  }
  wdProgress();
}

function worldInit() {
  wdStats.t0 = performance.now();
  wdGeo = geoLib(); wdM = wdMeshLib(wdGeo);
  // chunk plan (centre test only, ~4k evaluations), nearest to SPAWN first
  wdPlan = wdM.plan(SPAWN[0], SPAWN[1], SPAWN[2]);
  wdTotal = wdPlan.length; wdStats.chunks = wdTotal;
  // static pieces: columns + far seabed (cheap, built here, uploaded through the same queue)
  for (const p of wdColumns(wdGeo)) wdQueue.push(p);
  for (const p of wdFarSeabed(wdGeo, wdM)) wdQueue.push(p);
  // workers: 2 when the CPU has >= 4 threads. Worker 0 bakes the light volume first (needed by every shader), then both
  // pull batches of 6 chunks from the shared nearest-first queue.
  const nw = (navigator.hardwareConcurrency || 2) >= 4 ? 2 : 1;
  wdPend = wdPlan.slice();
  try {
    const src = '(' + wdWorkerMain.toString() + ')(' + geoLib.toString() + ',' + wdMeshLib.toString() + ');';
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    for (let w = 0; w < nw; w++) {
      const wk = new Worker(url);
      wdStats.workMs[w] = 0;
      wk.onmessage = e => {
        if (e.data.t !== 'done') return wdOnResult(e.data);
        wdStats.workMs[w] += e.data.ms;
        if (wdPend.length) wk.postMessage({ lv: false, list: wdPend.splice(0, 6) });
        else console.log('world worker', w, 'busy for', wdStats.workMs[w], 'ms');
      };
      wk.onerror = e => { console.warn('world worker failed, meshing on the main thread', e.message); wdFallback(); };
      wdWorkers.push(wk);
    }
    wdWorkers.forEach((wk, w) => wk.postMessage({ lv: w === 0, list: wdPend.splice(0, w === 0 && nw > 1 ? 0 : 6) }));
  } catch (e) {
    console.warn('no workers, meshing on the main thread', e);
    wdFallback();
  }
}

// Draw terrain chunks + columns + far seabed. Honours the GL state contract of main.js
// (depth test LEQUAL + depth write on, blend off, cull face off on entry and on return).
function worldDraw(t) {
  wdPump();
  if (!wdP || wdPQ !== QL) {
    if (wdP) gl.deleteProgram(wdP);
    wdP = P(TERR_VS, TERR_FS); wdPQ = QL;
  }
  if (PB() || !wdChunks.length) return;
  // camera basis = columns of MB (right, up, forward), set by render() for this frame
  const px = cam.p[0], py = cam.p[1], pz = cam.p[2];
  const rx = MB[0], ry = MB[1], rz = MB[2], ux = MB[3], uy = MB[4], uz = MB[5], fx = MB[6], fy = MB[7], fz = MB[8];
  const F = .8, A = RW / RH, kx = Math.sqrt(1 + F * F * A * A), ky = Math.sqrt(1 + F * F);
  // under water nothing beyond VIS (130 m) needs drawing; above water allow 400 m (spires, far seabed through the surface)
  const under = cam.sub > .5, maxD = under ? 130 : 400, hAir = Math.max(py, .1);
  wdVis.length = 0;
  for (const ch of wdChunks) {
    const dx = ch.c[0] - px, dy = ch.c[1] - py, dz = ch.c[2] - pz, r = ch.r;
    const z = dx * fx + dy * fy + dz * fz;
    if (z < -r) continue;                                            // behind the camera
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist - r > maxD) continue;                                   // beyond visibility
    if (!under && ch.c[1] + r < 0) {
      // seen from the air: the submerged part of the sight line is at least (dist - r) * depth / (depth + height)
      const dTop = -(ch.c[1] + r);
      if ((dist - r) * dTop / (dTop + hAir) > 130) continue;
    }
    const x = dx * rx + dy * ry + dz * rz, y = dx * ux + dy * uy + dz * uz;
    if (Math.abs(x) - z * F * A > r * kx) continue;                  // left / right planes
    if (Math.abs(y) - z * F > r * ky) continue;                      // top / bottom planes
    ch.d = dist;
    wdVis.push(ch);
  }
  wdVis.sort((a, b) => a.d - b.d);                                   // front to back for early-z
  U(wdP);
  gl.enable(2884); gl.cullFace(1029); gl.frontFace(2305);           // back faces culled (CCW = front, outward normals)
  for (const ch of wdVis) {
    gl.bindVertexArray(ch.vao);
    gl.drawElements(4, ch.n, ch.type, 0);
  }
  gl.bindVertexArray(null);
  gl.disable(2884);
}
