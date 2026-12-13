# Handoff — Abyssal Labyrinth v3 (mesh renderer)

## Goal
User wants a "breathtaking, rich" single-file `index.html` underwater labyrinth for GitHub Pages
(repo: https://github.com/SudipKing/underwater_explorer.git, branch `main`). Budget ≤ 350 KB, locked 60+ FPS on
integrated graphics (this machine: AMD Vega 10). Vanilla JS + WebGL2, no external assets. When done: commit and push.

## State right now
- Last pushed commit `ee85966` is the OLD raymarched version. **All v3 work is uncommitted** in the working tree.
- v3 = no raymarching: JS `sdf` → surface-nets meshes in Web Workers + baked 3D light volume + forward shaders + one post pass.
- Read `CONTRACT.md` (v3 interface) and `src/main.js` (host, authoritative) first.
- Modules: `src/geo.js`, `src/world.js` (done), `src/atmo.js` (done), `src/life.js` (done), `src/ctrl.js` + `src/ui.html`
  (unchanged from v2), `src/benth.js` (**sea-floor agent was still rewriting it when I stopped** — check whether the file is
  complete: `node --check src/benth.js`, look for `benthInit`/`benthDraw`, spatial-cell culling, sea fans, starfish on `PIL` pillars).
- Build: `node build.js` (readable) or `node build.js --min` (terser). Current build ≈ 248 KB, compiles with no shader errors.

## Measured (Medium shaders, GPU-synchronised ms/frame, Vega 10)
- Pane size (846x590 target): whole frame 6–8 ms.
- 1080p-equivalent internal res: Medium 7–13 ms, High 9–19 ms. Old renderer was 17–34 ms at a much smaller size.
- Per pass (approx): terrain 4–7, sky 1–3, sea 1–3, life < 1.5, benth (interim version) 1.5–3, post ~1–2.
- World load: ~10–17 s until `worldPct` = 1 in the pane (streams nearest-first; playable immediately).

## Changes I made after the agents delivered (keep them)
- main.js: `render(dt)` factored out; sky drawn after opaque passes with `gl.depthRange(1,1)`; res scale `[.55,.75,1]`, dpr cap `[1,1.25,2]`.
- atmo.js: single `gY` rune evaluation in TERR_FS; bloom taps `4+4*(Q/2)`; `aFogK=.7`; `AT_RAY_GAIN=.16` (these last two not yet viewed).

## Dev tooling (git-ignored)
- `serve.js` + `.claude/launch.json` ("reef", port 8377) serve `index.html` and inject `dbg.js`.
- `dbg.js` helpers in the page: `hideMenu()`, `shot(x,y,z,yaw,pitch)` (renders synchronously — needed because the pane throttles rAF;
  take the screenshot ~1 s after), `bench(n, skipFns)`, `bv()` (ms/frame at the viewpoints in `V`), `go(...)`, `RT`, `worldPct`.
- The pane's FPS counter is unreliable; trust `bench`. Add `?raw` to load without dbg.js.
- `ref/` holds the old raymarched sources for reference.

## Remaining steps
1. Confirm `src/benth.js` is finished (or finish it per the brief in CONTRACT.md: dense reef, cell-based culling, ≤ ~2.5 ms).
2. `node build.js`, reload, check console for shader errors, run `bv()` at all three quality levels (set `QL`, wait for `!PB()`).
3. Visual tour with `shot(...)`: spawn, seabed garden (3,-25.5,116), hall (0,-27,60), grotto (-52,-48,-14), oculus (0,-30,-26, pitch 1.2),
   abyss (115,-104,30), surface (0,.5,128). Tune fog/rays/brightness if needed (knobs listed at top of atmo.js).
4. Known gaps to check: Oculus shaft floor gets no direct sun in the light volume (may want ambient skylight); spires may pop at 400 m
   above water; audio, pointer lock and live creature reactions have never been verified by a human; 2-worker load time.
5. Final `node build.js`, test `/?raw`, update .gitignore if needed (HANDOFF.md can be deleted), commit and push to `main`.
