# Abyssal Labyrinth — module contract (v3: mesh renderer)

Product: ONE self-contained `index.html` for GitHub Pages. Vanilla JS + WebGL2 + GLSL ES 3.00. Zero external assets,
libraries, fonts or network requests. Budget: up to **350 KB**, readable un-minified code is fine. Target: **locked 60+ FPS on
integrated graphics** (reference machine: AMD Vega 10 iGPU, ~1100x800 canvas) at Medium quality.

`build.js` concatenates into one classic `<script>`, in this order:
`src/geo.js`, `src/world.js`, `src/atmo.js`, `src/life.js`, `src/benth.js`, `src/ctrl.js`, `src/main.js` (`src/ui.html` goes in `<body>` first).
All top-level names are shared globals. **Read `src/main.js` first — it is the host and is authoritative.**
The previous (raymarched) implementation is kept for reference in `ref/` (old_geo.js, old_atmo.js, old_main.js, old_CONTRACT.md).

## v3 architecture — NO raymarching anywhere
The old version sphere-traced an SDF per pixel. That is gone. Now:
- The labyrinth's JS signed distance function is polygonised at load time into chunked triangle meshes (world.js, in a Web Worker,
  streamed nearest-first), plus a baked 3D **light volume** texture (soft sun visibility + coarse distance).
- Everything is forward-rendered with cheap vertex/fragment shaders into an off-screen HDR target with a real depth buffer; one
  post pass tonemaps to the canvas. See the frame order and the GL state contract in `main.js`.
- There is NO GLSL `map()`, `gQ()` or `surf()` any more. Shaders get occlusion from `vis(p)` / `sdv(p)` (one 3D texture fetch) and
  detail from the tiling noise texture `nz(uv)`. Never march or loop over the scene in a shader.

## World conventions
- Metres, +Y up, mean water surface y = 0, camera `cam = {p:[x,y,z], v:[x,y,z], yaw, pitch, sub, tx, td}` (ctrl.js).
  yaw=0,pitch=0 looks down -Z; forward = (sin yaw·cos pitch, sin pitch, -cos yaw·cos pitch).
- Quality `QL` = 0 Low | 1 Medium | 2 High (ctrl.js). Shaders get `#define Q <QL>`; JS reads `QL`. Modules that bake `Q` into
  programs rebuild them when QL changes (see how life.js does it). `paused` (ctrl.js).
- Layout (unchanged): seabed y≈-28; rock massif radius ~90 at the origin, plateau y≈-5; SPAWN [0,-7,128,0] facing -Z; grand hall on
  x=0 from z=100 to z=-24 (12 m wide, floor -30, ceiling -20, colonnade of pillars r=0.7 at x=±3.8 every 8 m: z = 4+8k);
  tier-2 ruin corridors on x,z=±18,±54 (floor -30, 5.2 m wide, 6 m high, door frames); coral-cave tiers at y≈-15 and y≈-48;
  Oculus shaft (0,-26) r=7 from y=-52 up to open water; Well (-54,-20) r=3.5; grand stair from (0,-30,-28) down to (0,-48,-69);
  grottoes Azure (52,-19,-52) r9, Orchid (-52,-50,-26) r13, Emerald (52,-38,26) r12, Amber (0,-50,-80) r12; surface-breaking
  spires at (±17,88) and (-34,-8); abyssal trench curving round the east side at r≈118, floor y≈-120, landmark (115,-112,30).

## GLSL available to every shader (host header — do NOT redeclare)
Uniforms `uT uR uP uM uC uS uL uN`; consts `F ZN ZF VIS SUN SUW LO LD`; macro `Z0` (use `for(int i=Z0;...)` for loops);
`h1 h2 h3 n3 fbm rot ray proj lv vis sdv nz` — see `HDR` in main.js for exact meaning. Fragment stage has `out vec4 o;`.
The header, then `GEO`, then `ATMO` are prepended to BOTH stages of every program made with `P(vs,fs)`, so GEO and ATMO must be
valid in a vertex shader (no dFdx/fwidth/discard/gl_FragCoord/`o`). `texture()` is fine in vertex shaders.
**All scene shaders output linear HDR colour, already fogged with `fog()`. Do NOT tonemap — the post pass does.**

## JS available (host)
`gl`, `P(vs,fs)`, `PB()`, `U(prog)`, `T`, `LV` (3D light-volume texture, unit 1), `FVS` (fullscreen-triangle vertex shader, gives
`in vec2 v`), `fvao`. Texture unit 0 is free for module use inside a draw call (restore `gl.activeTexture(33984)` afterwards).

## Modules

### src/geo.js — world definition (WORLD agent)
- JS: `sdf0(x,y,z)` (the existing analytic labyrinth distance, unchanged shape), `sdf(x,y,z)` = `sdf0` minus large-scale organic
  displacement (crags/lumps, wavelength ≥ 3 m, amplitude ≤ ~0.6 m, from multi-octave simplex/gradient noise with domain warping;
  none on ruin masonry). **`sdf` is the single source of truth**: the mesh is its isosurface, collision uses it, life is placed on it.
  `mat(x,y,z)` → material id (0 sand, 1 rock, 2 ruin masonry, 3 coral cave, 4 abyss basalt). `LM` landmarks `[x,y,z,r,g,b,'Name']`
  (keep all 8), `SPAWN`, `PIL` = hall pillars `[[x, yBase, z, height, radius], ...]`, `SUWJ=[.3363,.8899,.3082]`.
  All of these must also be constructible inside the Worker (e.g. define them inside one function whose source is shipped to the worker).
- GLSL `const GEO`: `vec3 glow(vec3 p)` (coloured landmark / pillar / abyss light field — keep the existing one) and
  `float gY(vec2 u)` (rune glyph stroke distance — keep). Nothing else heavy.

### src/world.js — mesher, light volume, terrain drawing (WORLD agent)
- `let worldPct` (0..1 load progress), `worldInit()`, `worldDraw(t)`.
- Terrain vertex format (interleaved, 20 bytes): location 0 `vec3` position (FLOAT); location 1 `vec4` (BYTE, normalized) xyz = normal;
  location 2 `vec4` (UNSIGNED_BYTE, normalized): x = material id / 5 (so the shader reads `m = a.x*5.`; may be interpolated across a
  material boundary), y = baked ambient occlusion 0..1, z = cavity/crevice 0..1 (0.5 = flat), w = 1 for pillar/architectural pieces else 0.
- Draws with the program `P(TERR_VS, TERR_FS)` whose sources come from atmo.js.

### src/atmo.js — all shading and atmosphere (ATMO agent)
- `const ATMO` GLSL library, valid in both stages, at least:
  `float wave(vec2 xz)` (keep the existing 4-sine swell; JS `waveH(x,z,t)` exact mirror);
  `float caus(vec3 p)` animated caustic intensity at p (texture-based, cheap);
  `vec3 lit(vec3 p)` light arriving at a point: depth-attenuated sun × `vis(p)` × caustics + depth-graded ambient + `glow(p)`;
  `vec3 lit(vec3 p, vec3 n)` same with a wrapped N·L term for surfaces;
  `vec3 fog(vec3 col, vec3 p)` depth-graded water fog + in-scatter between camera and p; must work when the camera is above water
  (only the submerged part of the segment is fogged, plus light aerial haze) and for points above water.
- `const TERR_VS, TERR_FS` (terrain material shader), `const POST` (fragment main for the post pass; reads `uS`, has `in vec2 v`).
- `function atmoInit()`, `skyDraw(t)`, `seaDraw(t)`, `raysDraw(t)` — see frame order in main.js.

### src/life.js — midwater life (LIFE agent): `lifeInit()`, `lifeDraw(t, dt, pass)` — pass 0 = opaque, pass 1 = translucent/additive.
### src/benth.js — sea-floor ecosystem (BENTH agent): `benthInit()`, `benthDraw(t, dt)` (opaque).
### src/ctrl.js + src/ui.html — physics, controls, audio, HUD (unchanged; uses `sdf`, `waveH`, `LM`, `SPAWN`).

## Rules for everyone
- Edit ONLY your own files. Do not run build.js, git, servers or a browser (the integrator does all runtime testing).
  Validate JS with `node --check`; unit-test logic in node with stubs (throwaway scripts in the scratchpad directory you are given).
- GLSL lives only in backtick template literals that start with `/*glsl*/`, with no `${}` and no backticks inside.
- Name prefixes for your globals — GLSL: geo `g…`, world `w…`, atmo `a…`, life `l…`, benth `b…`; JS: world `wd…`, atmo `at…`, life `lf…`, benth `bn…`.
- GLSL ES 3.00 strictness (you cannot compile-test): float literals need a dot, no implicit int/float conversion, every path returns,
  matching in/out varyings, `flat` for integer varyings, initialise everything. Desk-check twice.
- Draw functions return immediately while `PB()` is true (programs still compiling) and honour the GL state contract in main.js.
- Performance rules: no per-fragment loops over the scene, at most ~6 texture fetches + simple math per fragment for large surfaces,
  keep overdraw of blended effects low, use instancing, cull by distance (> VIS) and behind-camera in JS or the vertex shader.
- Code clarity over byte-golfing: descriptive names for JS, comments where the logic is not obvious. Sizes are no longer a concern.
