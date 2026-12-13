// HOST (owned by the integrator). Loaded LAST. All files are concatenated into ONE classic <script>,
// so top-level names are shared globals. Build order: geo, world, atmo, life, benth, ctrl, main.
//
// v3 architecture: NO raymarching. The world is triangle meshes (world.js) shaded by forward shaders (atmo.js),
// rendered into an off-screen HDR target with a real depth buffer, then one cheap post pass to the canvas.
const C = document.getElementById('c'),
  gl = C.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });

// ---- GLSL prepended to BOTH stages of every program made with P(vs,fs) (followed by GEO, then ATMO) ----
const HDR = /*glsl*/`
uniform float uT;                 // seconds (sim time)
uniform vec2 uR;                  // current render target size (px)
uniform vec3 uP;                  // camera position
uniform mat3 uM;                  // camera basis: columns right, up, forward
uniform vec4 uC;                  // x submerged-ness 0..1, y seconds since last surface crossing, z speed m/s, w crossing dir (+1 up, -1 down, 0 none)
uniform sampler2D uS;             // post pass only: the scene colour
uniform highp sampler3D uL;       // baked light volume: r = soft sun visibility 0..1, g = coarse signed distance (see sdv)
uniform sampler2D uN;             // 256x256 tiling noise, mipmapped, REPEAT. r,g = two independent 4-octave fbm (0..1, mean .5);
                                  // b = single-octave smooth noise (0..1); a = cellular F1 distance (0 at cell centres .. 1), 12 cells per tile
#define Z0 int(min(uT,0.))
const float F=.8,ZN=.15,ZF=700.,VIS=130.;       // tan(half fov y), near, far, max distance at which anything needs drawing under water
const vec3 SUN=vec3(.4472,.7950,.4099);         // unit vector toward the sun (in air)
const vec3 SUW=vec3(.3363,.8899,.3082);         // unit vector toward the sun as seen under water (refracted)
const vec3 LO=vec3(-168.,-126.,-168.),LD=vec3(336.,132.,336.);   // light volume origin and size (m)
float h1(float n){return fract(sin(n)*43758.5453);}
float h2(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float h3(vec3 p){p=fract(p*.3183+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float n3(vec3 p){vec3 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),
mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+1.),f.x),f.y),f.z);}
float fbm(vec3 p){float a=.5,s=0.;for(int i=Z0;i<4;i++){s+=a*n3(p);p=p*2.03+7.1;a*=.5;}return s;}
mat2 rot(float a){float c=cos(a),s=sin(a);return mat2(c,-s,s,c);}
vec3 ray(vec2 v){vec2 q=(v*2.-1.)*F;q.x*=uR.x/uR.y;return normalize(uM*vec3(q,1));}      // world ray through uv (0..1)
vec4 proj(vec3 w){vec3 d=(w-uP)*uM;return vec4(d.x*uR.y/(F*uR.x),d.y/F,(d.z*(ZF+ZN)-2.*ZF*ZN)/(ZF-ZN),d.z);}  // world -> clip
vec2 lv(vec3 p){return texture(uL,(p-LO)/LD).rg;}
float vis(vec3 p){return lv(p).r;}              // soft sun visibility at p (1 = open to the sun, 0 = deep inside caves)
float sdv(vec3 p){return lv(p).g*16.-4.;}       // coarse signed distance to rock/sand in metres, clamped to -4..12 (3 m voxels, smooth)
vec4 nz(vec2 u){return texture(uN,u);}          // tiling noise lookup (cheap: prefer this over h*/n3/fbm in fragment shaders)
`;

// ---- programs: compiled in the background; PB() is true while any is still compiling ----
const PL = [], KP = gl.getExtension('KHR_parallel_shader_compile'),
  LDE = document.body.appendChild(Object.assign(document.createElement('div'), {
    style: 'position:fixed;left:0;right:0;bottom:9%;text-align:center;color:#9ef;font:12px system-ui;letter-spacing:.3em;pointer-events:none'
  }));
function PB() {
  for (let i = PL.length; i--;) {
    const p = PL[i];
    if (gl.isProgram(p)) {
      if (KP && !gl.getProgramParameter(p, 37297)) return 1;
      if (!gl.getProgramParameter(p, 35714)) console.error(gl.getProgramInfoLog(p), p.s.map(x => gl.getShaderInfoLog(x)).join('\n'), p.n);
    }
    PL.splice(i, 1);
  }
  return 0;
}
// Compile a program. HDR+GEO+ATMO are prepended to BOTH stages; the fragment stage also gets `out vec4 o;`.
// Never blocks: check PB() before first use (draw functions simply return while PB() is true).
function P(vs, fs) {
  const p = gl.createProgram(),
    h = '#version 300 es\nprecision highp float;precision highp int;precision highp sampler3D;\n#define Q ' + QL + '\n' + HDR + GEO + ATMO;
  p.s = [[35633, vs], [35632, 'out vec4 o;\n' + fs]].map(([k, s]) => {
    const x = gl.createShader(k);
    gl.shaderSource(x, h + s); gl.compileShader(x);
    gl.attachShader(p, x); return x;
  });
  gl.linkProgram(p); PL.push(p);
  p.n = fs.slice(0, 80);
  p.c = {}; p.l = n => p.c[n] ??= gl.getUniformLocation(p, n);
  return p;
}
// Use program p and set every shared uniform for the current render target.
let T = 0, RW = 1, RH = 1, MB = new Float32Array(9);
function U(p) {
  gl.useProgram(p);
  gl.uniform1f(p.l('uT'), T); gl.uniform2f(p.l('uR'), RW, RH);
  gl.uniform3fv(p.l('uP'), cam.p); gl.uniformMatrix3fv(p.l('uM'), false, MB);
  gl.uniform4f(p.l('uC'), cam.sub, T - (cam.tx ?? -99), Math.hypot(...cam.v), cam.td || 0);
  gl.uniform1i(p.l('uS'), 0); gl.uniform1i(p.l('uL'), 1); gl.uniform1i(p.l('uN'), 2);
  return p;
}

// ---- shared textures ----
// LV: the 3D light volume on texture unit 1. Starts as a 1x1x1 "fully lit, far from rock" texel; world.js replaces it
// (gl.activeTexture(33985); gl.bindTexture(32879, LV); gl.texImage3D(32879,0,33323 /*RG8*/,w,h,d,0,33319 /*RG*/,5121,data); gl.activeTexture(33984))
const LV = gl.createTexture(), NT = gl.createTexture();
gl.activeTexture(33985); gl.bindTexture(32879, LV);
gl.pixelStorei(3317, 1);
gl.texImage3D(32879, 0, 33323, 1, 1, 1, 0, 33319, 5121, new Uint8Array([255, 255]));
[10241, 10240].map(k => gl.texParameteri(32879, k, 9729));
[10242, 10243, 32882].map(k => gl.texParameteri(32879, k, 33071));
// NT: tiling noise on unit 2 (see uN above)
{
  const N = 256, d = new Uint8Array(N * N * 4), H = (x, y, s) => { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(s, 2147483647); h = Math.imul(h ^ h >>> 13, 1274126177); return ((h ^ h >>> 16) >>> 0) / 4294967296; },
    vn = (x, y, per, s) => { const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v), w = (X, Y) => H((X % per + per) % per, (Y % per + per) % per, s); return (w(i, j) * (1 - a) + w(i + 1, j) * a) * (1 - b) + (w(i, j + 1) * (1 - a) + w(i + 1, j + 1) * a) * b; },
    fb = (x, y, s) => { let a = .5, t = 0, per = 8; for (let k = 0; k < 4; k++) { t += a * vn(x * per, y * per, per, s + k); per *= 2; a *= .5; } return t / .9375; };
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = x / N, v = y / N, o = (y * N + x) * 4;
    let m = 9;
    for (let j = -1; j < 2; j++) for (let i = -1; i < 2; i++) { const cx = Math.floor(u * 12) + i, cy = Math.floor(v * 12) + j, px = cx + H((cx + 12) % 12, (cy + 12) % 12, 91), py = cy + H((cx + 12) % 12, (cy + 12) % 12, 92); m = Math.min(m, Math.hypot(u * 12 - px, v * 12 - py)); }
    d[o] = fb(u, v, 1) * 255; d[o + 1] = fb(u, v, 7) * 255; d[o + 2] = vn(u * 32, v * 32, 32, 13) * 255; d[o + 3] = Math.min(m, 1) * 255;
  }
  gl.activeTexture(33986); gl.bindTexture(3553, NT);
  gl.texImage2D(3553, 0, 32856, N, N, 0, 6408, 5121, d); gl.generateMipmap(3553);
  gl.texParameteri(3553, 10241, 9987); gl.texParameteri(3553, 10240, 9729);
  gl.activeTexture(33984);
}

// ---- off-screen scene target (HDR colour + depth) and the post pass ----
const FVS = `out vec2 v;void main(){v=vec2(gl_VertexID&1,gl_VertexID>>1)*2.;gl_Position=vec4(v*2.-1.,0,1);}`,   // fullscreen triangle; v = uv 0..1
  fvao = gl.createVertexArray(), fb = gl.createFramebuffer(), tx = gl.createTexture(), rb = gl.createRenderbuffer(),
  HF = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
let pP, nP, W = 0, H = 0, fw = 0, fh = 0, lq = -1, last = 0, drawn = 0;
function size() {
  const d = Math.min(devicePixelRatio || 1, [1, 1.25, 2][QL]), w = innerWidth * d | 0, h = innerHeight * d | 0;
  if (w == W && h == H && lq == QL) return;
  C.width = W = w; C.height = H = h;
  if (lq != QL) { nP = P(FVS, 'in vec2 v;' + POST); lq = QL; }
  const s = [.55, .75, 1][QL]; fw = W * s | 0; fh = H * s | 0;
  gl.bindTexture(3553, tx);
  gl.texImage2D(3553, 0, HF ? 34842 : 32856, fw, fh, 0, 6408, HF ? 5131 : 5121, null);
  gl.texParameteri(3553, 10241, 9729); gl.texParameteri(3553, 10240, 9729);
  gl.texParameteri(3553, 10242, 33071); gl.texParameteri(3553, 10243, 33071);
  gl.bindRenderbuffer(36161, rb); gl.renderbufferStorage(36161, 33190, fw, fh);
  gl.bindFramebuffer(36160, fb); gl.framebufferTexture2D(36160, 36064, 3553, tx, 0);
  gl.framebufferRenderbuffer(36160, 36096, 36161, rb);
  drawn = 0;
}
function frame(ms) {
  requestAnimationFrame(frame);
  const t = ms / 1e3, dt = Math.min(t - last, .05); last = t;
  size();
  ctrlStep(dt, T);
  const b = PB(), ld = worldPct < 1;
  LDE.hidden = !(b || ld);
  if (b || ld) LDE.textContent = 'GROWING THE REEF… ' + (worldPct * 100 | 0) + '%';
  if (nP && !b) { gl.deleteProgram(pP); pP = nP; nP = 0; drawn = 0; }
  if (b || ld) drawn = 0;
  if (paused && drawn) return;
  if (!paused) T += dt;
  drawn = 1;
  render(dt);
}
// Draw one complete frame (scene pass + post pass) with the current camera.
function render(dt) {
  const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  // columns: right, up, forward. yaw=0,pitch=0 looks down -Z.
  MB.set([cy, 0, sy, -sy * sp, cp, cy * sp, sy * cp, sp, -cy * cp]);
  gl.activeTexture(33985); gl.bindTexture(32879, LV); gl.activeTexture(33986); gl.bindTexture(3553, NT); gl.activeTexture(33984);
  // Scene pass. State contract for every draw function below — on entry AND on return:
  // scene framebuffer bound, viewport set, depth test ON (LEQUAL), depth mask ON, blend OFF, cull face OFF.
  gl.bindFramebuffer(36160, fb); gl.viewport(0, 0, RW = fw, RH = fh);
  gl.enable(2929); gl.depthFunc(515); gl.depthMask(true); gl.disable(3042); gl.disable(2884);
  gl.clearColor(0, 0, 0, 1); gl.clear(16640);
  worldDraw(T);          // world: terrain chunks + pillars + far seabed
  benthDraw(T, dt);      // benth: sea-floor ecosystem (opaque)
  lifeDraw(T, dt, 0);    // life: opaque pass (kelp, fish, rays)
  // background last among the opaque passes, pinned to the far plane, so it only shades pixels nothing else covered
  gl.depthRange(1, 1); skyDraw(T); gl.depthRange(0, 1);
  seaDraw(T);            // atmo: the water surface, seen from below and above
  lifeDraw(T, dt, 1);    // life: translucent / additive pass (jellyfish, particles, spores)
  raysDraw(T);           // atmo: god-ray shafts and other additive atmosphere
  // Post pass to the canvas
  gl.bindFramebuffer(36160, null); gl.viewport(0, 0, RW = W, RH = H);
  gl.disable(2929); gl.disable(3042);
  if (pP) { gl.bindVertexArray(fvao); U(pP); gl.bindTexture(3553, tx); gl.drawArrays(4, 0, 3); }
}
ctrlInit(C); worldInit(); atmoInit(); lifeInit(); benthInit(); requestAnimationFrame(frame);
