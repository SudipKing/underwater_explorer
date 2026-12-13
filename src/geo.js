// GEO — world definition: the analytic labyrinth distance field + organic displacement + materials + landmarks.
// Layout (metres, +Y up, water surface y=0):
//  seabed y~-28; rock massif r~90 around origin, plateau y~-5; gate spires at (+-17,88) + lone spire (-34,-8) break the surface.
//  Tier 2 (y -30..-24): ruin corridor grid (lines x,z = +-18,+-54) + grand hall on x=0 (z -24..100, entrance faces +Z).
//  Tier 1 (y~-15) and tier 3 (y~-48): warped-grid coral caves (26 m cells).
//  Oculus sky shaft (0,-26) r7 links all tiers; Well (-54,-20) r3.5 links tiers 1-2 and drops into the magenta grotto;
//  grand stair from the oculus (z=-33,y=-30) down to the amber crypt (z=-69,y=-48).
//  Abyssal trench: rift arcing round the east flank (centre radius ~118 from the origin), floor y~-120, 4 rock arches across it.
//
// v3 (mesh renderer): all pure-JS world maths lives inside ONE self-contained function, geoLib(), so the main thread can
// use it directly and world.js can ship geoLib.toString() into a Web Worker. Nothing inside geoLib refers to outer names.
//
// GLSL: only glow() (coloured light field of landmarks / colonnade / door frames / abyss) and gY() (rune glyph strokes).

const GEO = /*glsl*/`
const vec3 gA=vec3(52,-19,-52),gC=vec3(-52,-50,-26),gD=vec3(52,-38,26),gE=vec3(0,-50,-80);
// rune glyphs: stroke distance (m) on a .5 x .7 m cell grid; stave + up to 4 random strokes (diagonals, loop, bar)
float gY(vec2 u){
vec2 c=u*vec2(2,1.4286),l=fract(c)-.5;
float h=h2(floor(c)),d=abs(l.x-.2*fract(h*9.)+.1);
vec4 s=1.-step(.5,fract(h*vec4(3,7,17,31)));
d=min(min(d,abs(l.x-l.y)*.7+s.x),min(abs(l.x+l.y)*.7+s.y,abs(length(l-vec2(0,.12))-.2)+s.z));
d=min(d,abs(l.y+.6*fract(h*5.)-.3)+s.w);
return h<.2?.5:max(d,max(abs(l.x)-.3,abs(l.y)-.38))*.55;
}
// smooth 30 m falloff used for the grotto lights
float gW(vec3 q){float w=max(1.-dot(q,q)/900.,0.);return w*w*w;}
vec3 glow(vec3 p){
float j=floor(p.z*.125);
// hall colonnade: one light per pillar (both rows), cyan/violet alternating every 8 m, zero at cell borders
vec3 q=vec3(abs(p.x)-3.8,(p.y+25.)*.6,mod(p.z,8.)-4.);
float a=max(1.-dot(q,q)*.0625,0.)*step(abs(j-4.5),8.);
// ruin-corridor door frames: light under each lintel
vec2 u=abs(mod(p.xz,36.)-18.);
float b=max(u.x,u.y);
q=vec3(min(u.x,u.y),p.y+24.5,abs(b-9.)-3.);
float d=max(1.-dot(q,q)*.111,0.)*clamp(59.-max(abs(p.x),abs(p.z)),0.,1.);
vec3 C=vec3(.15,.85,1),V=vec3(.6,.25,1);
return 1.6*(vec3(.1,.9,1)*gW(p-gA)+vec3(1,.15,.8)*gW(p-gC)+vec3(.2,1,.3)*gW(p-gD)+vec3(1,.6,.1)*gW(p-gE))
+1.5*(a*a*mix(C,V,mod(j,2.))*(.8+.2*sin(uT*1.5+j))+d*d*mix(C,V,step(b,9.))*(.8+.2*sin(uT*1.2+b)))
// the abyss: violet glow rising from the trench floor
+vec3(.45,.12,1)*clamp((-88.-p.y)*.04,0.,1.);
}
`;

// ---------------------------------------------------------------------------------------------------------------------
// geoLib(): builds and returns every pure-JS world function / constant. Self-contained (shipped to the mesher Worker).
//   sdf0(x,y,z)   the original analytic labyrinth distance (unchanged shape, hall pillars carved as before)
//   sdfM(x,y,z)   the MESHED field: sdf0 without the hall pillars, minus organic displacement
//   sdf(x,y,z)    the truth used by collision / placement / AO: sdfM united with the crisp hall columns (PIL)
//   mat(x,y,z)    material id: 0 sand, 1 rock, 2 ruin masonry, 3 coral cave, 4 abyss basalt
//   duneY(x,z)    analytic seabed height (used for the far seabed ring)
//   colR(h)       hall column radius profile at height h above its base (shared by sdf and the column mesh)
//   LM, SPAWN, PIL, SUWJ, COLP (column profile table)
// ---------------------------------------------------------------------------------------------------------------------
function geoLib() {
  'use strict';
  const sin = Math.sin, sqrt = Math.sqrt, abs = Math.abs, min = Math.min, max = Math.max, floor = Math.floor, atan2 = Math.atan2;
  const mod = (a, b) => a - b * floor(a / b);
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  // smoothstep that also works with a > b (falling edge)
  const sstep = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
  // polynomial smooth minimum (same as the old GLSL gS)
  const smin = (a, b, k) => { const h = max(k - abs(a - b), 0) / k; return min(a, b) - h * h * k * .25; };
  const len2 = (a, b) => sqrt(a * a + b * b);
  const len3 = (a, b, c) => sqrt(a * a + b * b + c * c);

  // ---------------- landmarks, spawn, sun ----------------
  const LM = [
    [0, -24, 92, .6, .9, 1, 'Sunken Gate'],
    [0, -22, -26, .7, .95, 1, 'The Oculus'],
    [52, -19, -52, .1, .9, 1, 'Azure Grotto'],
    [-52, -50, -26, 1, .15, .8, 'Orchid Vault'],
    [52, -38, 26, .2, 1, .3, 'Emerald Cistern'],
    [0, -50, -80, 1, .6, .1, 'Amber Crypt'],
    [-54, -28, -20, .5, .4, 1, 'The Well'],
    [115, -112, 30, .5, .2, 1, 'The Abyss']
  ];
  const SPAWN = [0, -7, 128, 0];
  const SUWJ = [.3363, .8899, .3082];          // unit vector toward the sun as seen under water (refracted)

  // ---------------- hall columns ----------------
  // Columns stand at x = +-3.8, z = 4 + 8k (k = -3..11, i.e. z = -20..92), from y = -30.2 (embedded .3 m in the floor)
  // to y = -19.8 (embedded in the vault). Radius profile (height above base -> radius): plinth, torus, fluted shaft,
  // echinus, abacus. The mesh adds 24 shallow flutes on the shaft (<= .045 m deep, ignored by the distance).
  const COL_Y0 = -30.2, COL_H = 10.4, COL_R = .7;
  // (every slope |dr/dh| <= .67 so the .82-scaled distance below stays 1-Lipschitz)
  const COLP = [[0, 1.0], [.45, 1.0], [.6, .9], [.75, .9], [1.05, .72], [1.25, .7], [9.0, .7], [9.25, .76], [9.55, .92],
    [9.6, .95], [9.75, 1.05], [10.4, 1.05]];
  function colR(h) {
    if (h <= 0) return COLP[0][1];
    for (let i = 1; i < COLP.length; i++) {
      const a = COLP[i - 1], b = COLP[i];
      if (h <= b[0]) return a[1] + (b[1] - a[1]) * (h - a[0]) / (b[0] - a[0]);
    }
    return COLP[COLP.length - 1][1];
  }
  const PIL = [];
  for (let k = -3; k <= 11; k++) for (const sx of [-1, 1]) PIL.push([sx * 3.8, COL_Y0, 4 + 8 * k, COL_H, COL_R]);
  // Distance (lower bound, scaled .82 for the profile slopes) to the nearest column. If the cheap bound (widest radius)
  // is already >= 'cap' the exact profile cannot matter for min(cap, colD) and the bound is returned: continuous.
  function colD(x, y, z, cap) {
    const k = max(-3, min(11, floor((z - 4) / 8 + .5))), dx = abs(x) - 3.8, dz = z - (4 + 8 * k);
    const dy = abs(y - (COL_Y0 + COL_H * .5)) - COL_H * .5, rr = len2(dx, dz);
    const lb = max(rr - 1.05, dy) * .82;
    if (lb >= cap) return lb;
    return max(rr - colR(y - COL_Y0), dy) * .82;
  }

  // ---------------- the analytic labyrinth ----------------
  // ev() returns the undisplaced distance and leaves side outputs for displacement / material:
  //   eK  continuous rock-ness 0 (sand) .. 1 (rock) — drives the displacement recipe
  //   eRu distance-like value to the ruin voids (hall/corridors/stair): ~0 on masonry walls, > 3.5 well away from them
  //   eId discrete material id (before the abyss-basalt depth rule)
  let eK = 0, eRu = 99, eId = 0;
  function ev(x, y, z, pil) {
    const r = sqrt(x * x + z * z);
    const g = (y + 28 - 1.2 * sin(x * .06) * sin(z * .045 + 1) - 3 * sin(x * .011) * sin(z * .013)) * .95;
    const m = min(-.8 * smin(90 - r - (y + 28) * .35 - 5 * sin(x * .05 + 1) * sin(z * .05), 2 * sin(x * .06 + 1) * sin(z * .05) - y - 5, 6),
      .95 * min(len2(abs(x) - 17, z - 88) + (y - 8) * .22, len2(x + 34, z + 8) + (y - 10) * .2));
    let s = smin(g, m, 5);
    eK = clamp01(.5 + (g - m) * .25); eRu = 99; eId = eK < .5 ? 0 : 1;
    if (s > 5) return s;
    if (r < 104) {
      // coral caves: warped grid, folded in y for tiers 1 & 3
      const e = y + 31.5, o = Math.sign(e) * 2,
        qx = abs(mod(x + 4 * sin(z * .1 + o) + 13, 26) - 13), qz = abs(mod(z + 4 * sin(x * .1 + o) + 13, 26) - 13),
        c = max(.65 * (len2(min(qx, qz), abs(e) - 16.5 + 1.5 * sin(x * .07 + z * .05)) - 3 - 2 * sin(x * .09 + e * .1) * sin(z * .08 + 1)), len2(x - 10, z) - 80),
        // ruin corridor grid with door frames
        ux = abs(mod(x, 36) - 18), uz = abs(mod(z, 36) - 18), a = min(ux, uz), b = max(ux, uz),
        R = max(a - 2.6, abs(y + 27) - 3, max(abs(x), abs(z)) - 58, min(.4 - abs(abs(b - 9) - 3), max(a - 1.7, y + 25))),
        // grand hall (optionally with the carved colonnade of the original field)
        H0 = max(len2(max(abs(x) - 3, 0), max(abs(y + 25) - 2, 0)) - 3, abs(z - 38) - 62),
        H = pil ? max(H0, .7 - len2(abs(x) - 3.8, mod(z, 8) - 4)) : H0,
        // oculus + well shafts
        O = min(max(len2(x, z + 26) - 7, -52 - y), max(len2(x + 54, z + 20) - 3.5, abs(y + 28.5) - 16.5)),
        // grand stair
        t = z + 69, n = floor(t * .5), l = y + 48 - n,
        T = .9 * max(abs(x) - 3, -min(l, max(2 - t + 2 * n, l - 1)), y + 42 - .5 * t, abs(t - 18) - 23),
        // grottoes
        G = min(len3(x - 52, y + 19, z + 52) - 9, len3(x + 52, y + 50, z + 26) - 13, len3(x - 52, y + 38, z - 26) - 12, len3(x, y + 50, z + 80) - 12),
        V = min(c, G, O), K = min(R, H, T), cv = -min(V, K);
      eRu = K;
      if (cv > s) { s = cv; eId = K < V ? 2 : 3; }
    }
    if (r > 95 && r < 140) {
      // abyssal trench: b = signed offset across the rift, u = arc length along it; ledges = width waves in y
      const u = atan2(z, x) * 118, b = r - 118 + 3 * sin(z * .08 + x * .03), i = floor(u / 30 + .5), f = i * .618 - floor(i * .618),
        w = max(.55 * (abs(b) - 8 - 1.8 * sin(y * .4 + b * .2 + u * .04)), .9 * max(-120 - y + 1.5 * sin(u * .2), abs(u - 15) - 70 - (y + 28) * .3)),
        // rock arches spanning it (one per 30 m of arc, sagging toward the walls)
        ar = .8 * max(len2(u - 30 * i, y + 45 + 60 * f + .03 * b * b) - 2.2, abs(b) - 12, abs(u - 15) - 70);
      eK = max(eK, clamp01(.5 + (-w - s) * .25));
      if (-w > s) { s = -w; eId = 1; }
      eK = max(eK, clamp01(.5 + (s - ar) * .25));
      if (ar < s) { s = ar; eId = 1; }
    }
    return s;
  }
  function sdf0(x, y, z) { return ev(x, y, z, true); }

  // ---------------- gradient noise (Perlin 'improved' noise, fixed seed => identical in every thread) ----------------
  const PERM = new Uint8Array(512);
  {
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    let seed = 1234567;
    for (let i = 255; i > 0; i--) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      const j = (seed >>> 8) % (i + 1), t = p[i]; p[i] = p[j]; p[j] = t;
    }
    for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
  }
  function grad(h, x, y, z) {
    h &= 15;
    const u = h < 8 ? x : y, v = h < 4 ? y : h == 12 || h == 14 ? x : z;
    return ((h & 1) ? -u : u) + ((h & 2) ? -v : v);
  }
  // returns roughly -1..1 (typical |n| < .6)
  function noise(x, y, z) {
    let X = floor(x), Y = floor(y), Z = floor(z);
    x -= X; y -= Y; z -= Z; X &= 255; Y &= 255; Z &= 255;
    const u = x * x * x * (x * (x * 6 - 15) + 10), v = y * y * y * (y * (y * 6 - 15) + 10), w = z * z * z * (z * (z * 6 - 15) + 10);
    const A = PERM[X] + Y, AA = PERM[A] + Z, AB = PERM[A + 1] + Z, B = PERM[X + 1] + Y, BA = PERM[B] + Z, BB = PERM[B + 1] + Z;
    const x1 = x - 1, y1 = y - 1, z1 = z - 1;
    const a0 = grad(PERM[AA], x, y, z), a1 = grad(PERM[BA], x1, y, z), a2 = grad(PERM[AB], x, y1, z), a3 = grad(PERM[BB], x1, y1, z);
    const b0 = grad(PERM[AA + 1], x, y, z1), b1 = grad(PERM[BA + 1], x1, y, z1), b2 = grad(PERM[AB + 1], x, y1, z1), b3 = grad(PERM[BB + 1], x1, y1, z1);
    const c0 = a0 + u * (a1 - a0), c1 = a2 + u * (a3 - a2), c2 = b0 + u * (b1 - b0), c3 = b2 + u * (b3 - b2);
    const d0 = c0 + v * (c1 - c0), d1 = c2 + v * (c3 - c2);
    return d0 + w * (d1 - d0);
  }

  // ---------------- organic displacement ----------------
  // D > 0 grows the rock / sand into the water. Applied only within 4.5 m of the analytic surface (smooth fade 2..4.5 m),
  // faded to zero on ruin masonry (eRu < .3) and blended sand <-> rock with the continuous rock-ness eK.
  //  rock / coral / basalt: domain-warped 3-octave gradient noise, lattice 9 / 4.2 / 2.1 m (features >= ~3 m), |D| <= ~.6
  //  sand: wind ripples (wavelength ~3.9 m, ~.15 m) + low mounds, faded out near the edge of the meshed region
  function disp(x, y, z, s) {
    const as = abs(s);
    if (as >= 4.5) return 0;
    const fr = sstep(.3, 3.5, eRu);
    if (fr <= 0) return 0;
    const k = eK;
    let D = 0;
    if (k > 0) {
      const wp = noise(x * .043, y * .061 + 17.3, z * .043);
      const qx = x + 5.5 * wp, qy = y - 3.5 * wp, qz = z + 4.5 * wp;
      const n1 = noise(qx * .111, qy * .14, qz * .111);
      const n2 = noise(qx * .238 + 31.7, qy * .238, qz * .238 + 11.1);
      const n3 = noise(qx * .476 + 5.3, qy * .476 + 71.9, qz * .476);
      D += k * 1.15 * (.62 * n1 + .3 * (.32 - abs(n2)) * 1.6 + .14 * n3);
    }
    if (k < 1) {
      const rf = sstep(160, 150, max(abs(x), abs(z)));
      if (rf > 0) {
        const m = noise(x * .07, 3.7, z * .07);
        const rip = sin((x * .82 + z * .57) * 1.6 + 3 * m);
        D += (1 - k) * rf * (.15 * (.6 + .5 * noise(x * .05 + 9.1, 1.3, z * .05)) * rip + .22 * noise(x * .083 + 3.3, 7.7, z * .083));
      }
    }
    return D * fr * (as <= 2 ? 1 : sstep(4.5, 2, as));
  }

  // the meshed field (no pillars)
  function sdfM(x, y, z) {
    const s = ev(x, y, z, false);
    return s - disp(x, y, z, s);
  }
  // the truth: mesh field + crisp hall columns
  function sdf(x, y, z) {
    const s = sdfM(x, y, z), c = colD(x, y, z, s);
    return c < s ? c : s;
  }
  // material id at a (surface) point
  function mat(x, y, z) {
    if (colD(x, y, z, .3) < .3) return 2;
    ev(x, y, z, false);
    let id = eId;
    if ((id == 1 || id == 3) && y < -70 + 4 * sin(x * .1 + z * .13)) id = 4;
    return id;
  }
  // analytic seabed height (zero of the dune term g)
  function duneY(x, z) { return -28 + 1.2 * sin(x * .06) * sin(z * .045 + 1) + 3 * sin(x * .011) * sin(z * .013); }

  return { sdf0, sdfM, sdf, mat, duneY, colR, colD, noise, LM, SPAWN, PIL, SUWJ, COLP, COL_Y0, COL_H };
}

const { sdf0, sdf, mat, LM, SPAWN, PIL, SUWJ } = geoLib();
