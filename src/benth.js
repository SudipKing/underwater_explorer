// BENTH — benthic & reef ecosystem for the v3 forward mesh renderer.
//
// Everything is real instanced geometry generated once in JS:
//  * 21 static mesh "kinds" (type x variant), each with a hi and a lo LOD mesh: staghorn corals (3), brain/boulder
//    corals (2), sea fans (3), table/plate corals (2), sponges (2), anemones & soft coral (3), glow polyps /
//    feather-duster worms (2), urchins, starfish (2), gastropod shells (3);
//  * 3 dynamic kinds updated on the CPU every frame: clams (gape, snap shut + puff), crabs and hermit crabs.
// Placement: clustered "reef gardens" are seeded per zone (garden, plateau, hall, ruins, caves, grottoes, oculus, stair,
// well, trench). Every instance is projected onto the JS sdf()=0 surface; the sdf gradient is its normal. The work is
// time-sliced: bnINIT_MS inside benthInit (nearest zones first), then bnFRAME_MS per frame until done.
// Culling: static instances are binned into bnCELL-metre cells. When the set of visible cells (range + frustum, with
// a hi/lo LOD flag per cell) changes, the instances of those cells are packed kind-major into ONE instance buffer,
// so a frame costs one drawElementsInstanced per kind and LOD (<= 42) + 3 dynamic draws + the puff points.
// The vertex shader also shrinks instances to nothing near the range limit (no popping).
// Animation (current sway, fan flex, tentacle undulation + retraction near the player, polyp pulse, arm curl, valve
// gape, crab gait / claws / eyes) is all vertex-shader work driven by uT, a global current and a per-instance phase.
// Lighting is per vertex (lit(p,n) + a soft diver lamp); fragments add a cheap texture detail and fog().

// ------------------------------------------------------------------ tuning knobs
const bnCELL = 12,                    // cell size (m) for static instance binning (also the LOD granularity)
  bnRANGE = [48, 64, 84],             // draw range (m) of the big colonies by QL; smaller kinds use a fraction (bnTRF)
  bnLOD = [6, 10, 18],                // cells / items nearer than this (m) use the hi mesh, by QL
  bnTIER = [.35, .65],                // instance tiers: QL0 draws tier 0 (35%), QL1 tiers 0-1 (65%), QL2 all
  bnINIT_MS = 150, bnFRAME_MS = 4,    // placement time budget: inside benthInit, then per frame until done
  bnLIGHT = 1,                        // overall light multiplier on benthic life (lit() already includes the lamp)
  bnGLc = { AB: 34962, EAB: 34963, SD: 35044, DD: 35048, F: 5126, US: 5123 };

// ------------------------------------------------------------------ GLSL
// Per-vertex: bVp local position, bVn local normal, bVa = (bend 0..1, tip/glow 0..1, part id, param),
//             bVb = (pivot xyz | shell coords, ambient occlusion).
// Per-instance: bI0 = (surface point, scale), bI1 = (surface normal, yaw), bI2 = (albedo rgb, seed 0..1),
//               bI3 = static: (emissive rgb, wrap curvature 1/m) | clam: (open, snap time, glow, 0) |
//                     crab/hermit: (excite, gait phase, glow, moving 0..1).
// Uniforms: bY animation mode (0 rigid sway, 1 fan, 2 tentacles/polyps, 3 clam, 4 crab/hermit, 5 starfish),
//           bD fragment detail (0 generic, 1 brain grooves, 2 pores, 3 starfish, 4 shell, 5 clam, 6 sponge),
//           bK = (sway amount, tip whitening, sink depth m, draw range m), bG = (specular, pulse rate, hermit flag, light gain).
const bnVS = /*glsl*/`
layout(location=0) in vec3 bVp;
layout(location=1) in vec3 bVn;
layout(location=2) in vec4 bVa;
layout(location=3) in vec4 bVb;
layout(location=4) in vec4 bI0;
layout(location=5) in vec4 bI1;
layout(location=6) in vec4 bI2;
layout(location=7) in vec4 bI3;
uniform int bY;
uniform int bD;
uniform vec4 bK;
uniform vec4 bG;
out vec3 bWp;
out vec3 bLt;
out vec3 bAl;
out vec3 bEm;
out vec4 bQd;
// rotate the (a,b) pair by angle w: a' = a cos - b sin, b' = a sin + b cos
vec2 bRo(vec2 v,float w){float c=cos(w),s=sin(w);return vec2(v.x*c-v.y*s,v.x*s+v.y*c);}
void main(){
vec3 P=bI0.xyz,N=normalize(bI1.xyz);
float s=bI0.w,sd=bI2.w,ph=sd*6.2832,D=distance(P,uP),fade=1.-smoothstep(bK.w*.8,bK.w,D);
bWp=P;bLt=vec3(0.);bAl=vec3(0.);bEm=vec3(0.);bQd=vec4(0.);
if(fade<=0.){gl_Position=vec4(0.,0.,2.,1.);return;}
vec3 l=bVp,n=bVn,pv=bVb.xyz;
float b=bVa.x,tip=bVa.y,prt=bVa.z,prm=bVa.w;
// instance frame: local x,y,z -> T,N,B (must match bnFrame() in JS)
vec3 T=normalize(cross(abs(N.y)>.7?vec3(1.,0.,0.):vec3(0.,1.,0.),N)),B=cross(T,N);
float cy=cos(bI1.w),sy=sin(bI1.w);
T=T*cy+B*sy;B=cross(T,N);
// global current, slowly gusting, expressed in the local frame
vec3 W=vec3(.7,0.,.5)*(.55+.45*sin(uT*.29+P.x*.06+P.z*.045)),w=vec3(dot(W,T),dot(W,N),dot(W,B));
vec3 al=bI2.rgb,em=vec3(0.);
float pulse=.6+.4*sin(uT*bG.y+ph+prm*2.5+pv.x*9.);
if(bY==1){
// sea fan: the lace flexes along its plane normal (local z), more toward the crown
float f=b*b;
l.z+=f*(w.z*.2+.085*sin(uT*.85+ph+b*1.7));
l.x+=f*(w.x*.05+.03*sin(uT*.6+ph*1.3));
em=bI3.rgb*tip*pulse;
}else if(bY==2){
// tentacles / polyps: undulate; everything retracts when the player comes within ~2 m
float ex=mix(.15,1.,smoothstep(1.3,2.7,D)),sq=mix(.62,1.,ex),q=dot(pv,vec3(7.13,3.71,5.37));
if(prt<.5)l.y*=sq;
else if(prt<1.5){
vec3 o=vec3(sin(q*3.7+ph),0.,cos(q*3.7+ph));
l=pv*vec3(1.,sq,1.)+(l-pv)*ex+(o*sin(uT*1.9-prm*4.5+q)*.15+w*.22)*prm*prm*ex;
}else{
l=pv*vec3(1.,sq,1.)+(l-pv)*(1.+.18*sin(uT*2.1+q+ph))*mix(.6,1.,ex);
}
em=bI3.rgb*tip*pulse*pulse*1.3;
}else if(bY==3){
// clam: top valve (part 1) gapes about the hinge axis (local x through the pivot); mantle (part 2) swells
float op=bI3.x,a=op*.6+op*.05*sin(uT*.7+ph);
if(prt>.5&&prt<1.5){l.zy=pv.zy+bRo(l.zy-pv.zy,a);n.zy=bRo(n.zy,a);}
if(prt>1.5)l.y=mix(-.03,l.y+.012*sin(uT*1.7+prm*9.),op);
al=prt>1.5?bI2.rgb:vec3(.8,.76,.68)*(.75+.25*h1(sd*91.));
em=bI2.rgb*tip*bI3.z*(.4+.6*op)*pulse;
}else if(bY==4){
// crab / hermit: alternating-tetrapod gait from the travelled-distance phase, raised snapping claws, eye stalks
float ex=bI3.x,g=bI3.y,mv=bI3.w;
if(prt>.5&&prt<8.5){
float li=prt-1.,sg=li<3.5?-1.:1.,p=g+3.1416*mod(li+step(0.,sg),2.)+mod(li,4.)*.35;
float lift=max(sin(p),0.)*.5*mv,sw=cos(p)*.32*mv;
vec3 v=l-pv;
if(bG.z>.5)v*=mix(1.,.35,ex);
v.xy=bRo(v.xy,lift*sg);n.xy=bRo(n.xy,lift*sg);
v.xz=bRo(v.xz,sw);n.xz=bRo(n.xz,sw);
l=pv+v;
}else if(prt>8.5&&prt<12.5){
float sg=mod(prt-9.,2.)<.5?-1.:1.;
if(prt>10.5){float a=.1+.45*ex*(.5+.5*sin(uT*9.+ph));l.zy=pv.zy+bRo(l.zy-pv.zy,a);n.zy=bRo(n.zy,a);}
vec3 sh=vec3(.16*sg,.1,.18);
float a=(bG.z>.5?-.3:.75)*ex+.08*sin(uT*1.3+ph);
l.zy=sh.zy+bRo(l.zy-sh.zy,a);n.zy=bRo(n.zy,a);
}else if(prt>12.5){l.x+=.018*sin(uT*2.7+ph+prm*2.)*b;l.z+=.01*sin(uT*2.1+ph)*b;}
l.y+=.01*sin(g*2.)*mv;
al*=prt>.5?1.12:1.;
em=vec3(.25,.85,1.)*tip*bI3.z;
}else if(bY==5){
// starfish: slow arm curl, one phase per arm
l.y+=(.16*sin(uT*.33+ph+prt*1.26)+.05)*b*b;
em=bI3.rgb*tip*pulse;
}else{
em=bI3.rgb*tip*pulse;
}
// sway in the current: shear that grows with the square of the height along the structure
if(bY!=1)l.xz+=(w.xz*.1+.05*vec2(sin(uT*1.07+ph),sin(uT*.83+ph*1.7)))*bK.x*b*b;
vec3 o=(T*l.x+N*l.y+B*l.z)*(s*fade),nw=normalize(T*n.x+N*n.y+B*n.z);
// starfish on a hall pillar: wrap the local tangent plane around a vertical cylinder of curvature k
float k=bY==5?bI3.w:0.;
if(k>0.){
vec3 h=cross(vec3(0.,1.,0.),N);
if(dot(h,h)>.01){
h=normalize(h);
float u=dot(o,h),v=dot(o,N),a=u*k,nu=dot(nw,h),nv=dot(nw,N);
vec3 r=o-h*u-N*v,nr=N*cos(a)+h*sin(a),hr=h*cos(a)-N*sin(a);
o=h*(sin(a)/k)+N*((cos(a)-1.)/k)+nr*v+r;
nw=nw-h*nu-N*nv+nr*nv+hr*nu;
}
}
vec3 X=P-N*bK.z+o,V=uP-X;
V=normalize(V);
if(dot(nw,V)<0.)nw=-nw;
// light: ATMO's lit(p,n) (sun, caustics, ambient, landmark glow, diver lamp) x baked ambient occlusion x bG.w
vec3 L=lit(X,nw)*(bVb.w*bG.w);
em+=L*pow(max(dot(reflect(-V,nw),SUW),0.),24.)*bG.x;
al=mix(al,vec3(1.,.96,.9)*(.35+.65*max(al.r,max(al.g,al.b))),tip*bK.y);
bWp=X;bLt=L;bAl=al;bEm=em;
bQd=vec4(bD==4?bVb.xyz:bD==5?vec3(bVp.xz,prt):bVp,sd);
gl_Position=proj(X);
}
`,
  bnFS = /*glsl*/`
in vec3 bWp;
in vec3 bLt;
in vec3 bAl;
in vec3 bEm;
in vec4 bQd;
uniform int bD;
void main(){
vec3 al=bAl,q=bQd.xyz;
float sd=bQd.w;
if(bD==1){
// brain coral: meandering grooves = iso-lines of a smooth noise field
float g=sin(nz(q.xz*.23+sd*7.).r*64.+q.y*3.);
al*=.38+.62*smoothstep(-.55,.45,g);
}else if(bD==2){
// boulder / plate coral: polyp cups (cellular)
al*=.55+.45*smoothstep(.1,.42,nz(q.xz*.6+q.y*.3+sd*5.).a);
}else if(bD==3){
// starfish: pale tubercles on a mottled skin
float c=nz(q.xz*.8+sd*3.).a;
al=mix(al*(.8+.3*nz(q.xz*.3+sd).b),vec3(1.,.92,.8)*.9,(1.-smoothstep(.05,.22,c))*.55);
}else if(bD==4){
// shell (q = growth fraction, angle round the whorl): zig-zag growth bands, pearly pink aperture
al*=.68+.32*smoothstep(-.3,.3,sin(q.x*70.+sin(q.y*25.13)*1.6));
al*=.9+.1*sin(q.y*43.98);
if(!gl_FrontFacing)al=vec3(1.,.8,.76)*(.85+.15*sin(q.y*31.4+q.x*9.));
}else if(bD==5){
// clam (q.z = part): iridescent spotted mantle, nacre inside the valves, rough outside
if(q.z>1.5)al*=.5+.85*smoothstep(.08,.5,nz(q.xy*1.7+sd*9.).a);
else if(!gl_FrontFacing)al=vec3(.93,.9,.98);
else al*=.75+.35*nz(q.xy*2.+sd).g;
}else if(bD==6){
// sponge: pores
al*=.58+.42*smoothstep(.06,.3,nz(q.xz*1.2+q.y*.7+sd*5.).a);
}else{
al*=.7+.6*nz(q.xz*.5+q.y*.35+sd*3.).g;
}
o=vec4(fog(al*bLt+bEm,bWp),1.);
}
`,
  // clam snap puffs: 8 silt blobs + 6 bubbles per puff (points, additive, no depth write)
  bnUVS = /*glsl*/`
layout(location=0) in vec4 bU0;
layout(location=1) in vec4 bU1;
out vec3 bUc;
out float bUk;
void main(){
float a=uT-bU0.w,i=float(gl_VertexID),e=step(7.5,i),s=bU1.w;
vec3 N=bU1.xyz,j=vec3(h1(i*1.71+bU0.x),h1(i*2.37+bU0.z),h1(i*3.13+bU0.y))-.5,p=bU0.xyz+N*s*.3;
if(e>.5)p+=N*a*(.45+.5*j.y+.3*a)+j*s*.6+vec3(sin(a*7.+i),0.,cos(a*6.+i))*.03;
else p+=(N*.3+j*1.5)*s*(1.-exp(-a*3.5));
bUc=vec3(0.);bUk=e;
gl_PointSize=1.;
gl_Position=vec4(0.,0.,2.,1.);
if(a<0.||a>1.8)return;
float f=1.-a/1.8,d=distance(p,uP);
bUc=fog(lit(p)*(e>.5?.8:.3)*f,p)-fog(vec3(0.),p);
gl_PointSize=clamp(uR.y*s*(e>.5?.1:.35+a*.5)/max(d,.3),1.,96.);
gl_Position=proj(p);
}
`,
  bnUFS = /*glsl*/`
in vec3 bUc;
in float bUk;
void main(){
float r=length(gl_PointCoord*2.-1.);
float m=bUk>.5?(1.-smoothstep(.75,1.,r))*(.3+.7*r*r):(1.-smoothstep(0.,1.,r))*.5;
o=vec4(bUc*m,1.);
}
`;

// ------------------------------------------------------------------ small math / random helpers
const bnAdd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  bnSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  bnMul = (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  bnDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  bnCross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  bnLen = a => Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]),
  bnNorm = a => { const l = bnLen(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
  bnMix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
  bnClamp = (x, a, b) => Math.min(Math.max(x, a), b),
  bnSmoothstep = (a, b, x) => { const t = bnClamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
// two unit vectors perpendicular to unit d
function bnPerp(d) {
  const u = bnNorm(bnCross(d, Math.abs(d[1]) < .9 ? [0, 1, 0] : [1, 0, 0]));
  return [u, bnCross(d, u)];
}
// the vertex shader's instance frame: local x -> T, local z -> B for unit normal N and yaw. Also returns T0, B0 (yaw 0).
function bnFrame(N, yaw) {
  const T0 = bnNorm(bnCross(Math.abs(N[1]) > .7 ? [1, 0, 0] : [0, 1, 0], N)), B0 = bnCross(T0, N),
    T = bnAdd(bnMul(T0, Math.cos(yaw)), bnMul(B0, Math.sin(yaw)));
  return [T, bnCross(T, N), T0, B0];
}
// deterministic PRNG (mulberry32)
let bnRs = 1;
function bnSeedRng(s) { bnRs = s | 0; }
function bnRand() {
  let t = (bnRs = (bnRs + 0x6D2B79F5) | 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const bnRr = (a, b) => a + (b - a) * bnRand(),
  bnRi = (a, b) => a + Math.floor(bnRand() * (b - a + 1)),
  bnPick = a => a[Math.floor(bnRand() * a.length)];
// index drawn with probability proportional to weights w (-1 if all zero); skip = optional index set to ignore
function bnWeighted(w, skip) {
  if (!w) return -1;
  let s = 0;
  for (let i = 0; i < w.length; i++) if (!(skip && skip[i])) s += w[i];
  if (!(s > 0)) return -1;
  s *= bnRand();
  for (let i = 0; i < w.length; i++) if (!(skip && skip[i]) && (s -= w[i]) <= 0 && w[i] > 0) return i;
  for (let i = w.length; i--;) if (w[i] > 0 && !(skip && skip[i])) return i;
  return -1;
}
// smooth 3D value noise 0..1
function bnHash(x, y, z) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function bnNoise(x, y, z) {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), u = x - i, v = y - j, w = z - k,
    a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v), c = w * w * (3 - 2 * w), H = bnHash,
    l = (p, q, t) => p + (q - p) * t;
  return l(l(l(H(i, j, k), H(i + 1, j, k), a), l(H(i, j + 1, k), H(i + 1, j + 1, k), a), b),
    l(l(H(i, j, k + 1), H(i + 1, j, k + 1), a), l(H(i, j + 1, k + 1), H(i + 1, j + 1, k + 1), a), b), c);
}

// ------------------------------------------------------------------ mesh building
// Vertex = 14 floats: position(3) normal(3) A(4: bend, tip, part, param) B(4: pivot xyz | shell coords, ao)
const bnVF = 14;
function bnMB() {
  const mb = { v: [], ix: [] };
  mb.vert = (p, n, a) => {
    const pv = a.pv || [0, 0, 0];
    mb.v.push(p[0], p[1], p[2], n[0], n[1], n[2], a.bend || 0, a.tip || 0, a.part || 0, a.prm || 0, pv[0], pv[1], pv[2], a.ao == null ? 1 : a.ao);
    return mb.v.length / bnVF - 1;
  };
  mb.n = () => mb.v.length / bnVF;
  mb.p = i => [mb.v[i * bnVF], mb.v[i * bnVF + 1], mb.v[i * bnVF + 2]];
  // triangle, flipped if needed so that its geometric normal points along ref (counter-clockwise = front = outside)
  mb.tri = (a, b, c, ref) => {
    if (ref) {
      const A = mb.p(a), f = bnCross(bnSub(mb.p(b), A), bnSub(mb.p(c), A));
      if (bnDot(f, ref) < 0) { const t = b; b = c; c = t; }
    }
    mb.ix.push(a, b, c);
  };
  mb.quad = (a, b, c, d, ref) => { mb.tri(a, b, c, ref); mb.tri(a, c, d, ref); };
  // triangle oriented away from point o
  mb.triO = (a, b, c, o) => mb.tri(a, b, c, bnSub(bnMul(bnAdd(bnAdd(mb.p(a), mb.p(b)), mb.p(c)), 1 / 3), o));
  return mb;
}
// recompute (area-weighted, smooth) normals of vertices >= from from the triangles that use them
function bnSmooth(mb, from) {
  const v = mb.v, ix = mb.ix, n = mb.n(), acc = new Float64Array(Math.max(n - from, 0) * 3);
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t], b = ix[t + 1], c = ix[t + 2];
    if (a < from && b < from && c < from) continue;
    const A = mb.p(a), f = bnCross(bnSub(mb.p(b), A), bnSub(mb.p(c), A));
    for (const k of [a, b, c]) if (k >= from) { const j = (k - from) * 3; acc[j] += f[0]; acc[j + 1] += f[1]; acc[j + 2] += f[2]; }
  }
  for (let i = from; i < n; i++) {
    const j = (i - from) * 3, l = Math.hypot(acc[j], acc[j + 1], acc[j + 2]);
    if (l > 1e-12) { v[i * bnVF + 3] = acc[j] / l; v[i * bnVF + 4] = acc[j + 1] / l; v[i * bnVF + 5] = acc[j + 2] / l; }
  }
}
// transform positions (fp) and normals (fn) of vertices >= from
function bnXform(mb, from, fp, fn) {
  const v = mb.v;
  for (let i = from; i < mb.n(); i++) {
    const o = i * bnVF, p = fp([v[o], v[o + 1], v[o + 2]]), n = bnNorm(fn([v[o + 3], v[o + 4], v[o + 5]]));
    v[o] = p[0]; v[o + 1] = p[1]; v[o + 2] = p[2]; v[o + 3] = n[0]; v[o + 4] = n[1]; v[o + 5] = n[2];
  }
}
// Tapered tube through pts (>= 2 points) with radii rad. at(i) -> vertex attributes of ring i.
// Rings are parallel-transported; faces point outward (inward if o.inward). o.cap: cone tip; o.N0: initial ring frame;
// o.ribs/o.ribAmp: longitudinal ribs. Returns { rings, frames }.
function bnTube(mb, pts, rad, sides, at, o = {}) {
  const n = pts.length, rings = [], frames = [];
  let N0 = o.N0 || null, t = [0, 1, 0];
  for (let i = 0; i < n; i++) {
    const i0 = Math.max(i - 1, 0), i1 = Math.min(i + 1, n - 1), dd = bnSub(pts[i1], pts[i0]), ds = bnLen(dd) || 1;
    t = bnMul(dd, 1 / ds);
    N0 = N0 ? bnSub(N0, bnMul(t, bnDot(N0, t))) : bnCross(t, Math.abs(t[1]) < .9 ? [0, 1, 0] : [1, 0, 0]);
    if (bnLen(N0) < 1e-6) N0 = bnPerp(t)[0];
    N0 = bnNorm(N0);
    frames.push(N0);
    const B0 = bnCross(t, N0), dr = (rad[i1] - rad[i0]) / ds, a = at(i), ring = [];
    for (let j = 0; j < sides; j++) {
      const th = j / sides * 6.2832, rd = bnAdd(bnMul(N0, Math.cos(th)), bnMul(B0, Math.sin(th))),
        r = rad[i] * (1 + (o.ribs ? o.ribAmp * Math.cos(th * o.ribs) : 0));
      let nn = bnNorm(bnSub(rd, bnMul(t, dr)));
      if (o.inward) nn = bnMul(nn, -1);
      ring.push(mb.vert(bnAdd(pts[i], bnMul(rd, r)), nn, a));
    }
    rings.push(ring);
  }
  for (let i = 0; i + 1 < n; i++) for (let j = 0; j < sides; j++) {
    const a = rings[i][j], b = rings[i][(j + 1) % sides], c = rings[i + 1][(j + 1) % sides], d = rings[i + 1][j];
    if (o.inward) mb.ix.push(a, c, b, a, d, c); else mb.ix.push(a, b, c, a, c, d);
  }
  if (o.cap) {
    const e = bnAdd(pts[n - 1], bnMul(t, rad[n - 1] * (o.capLen || 1.5))), k = mb.vert(e, t, Object.assign({}, at(n - 1), o.capAttr || {}));
    for (let j = 0; j < sides; j++) mb.ix.push(rings[n - 1][j], rings[n - 1][(j + 1) % sides], k);
  }
  return { rings, frames };
}
// open cone from a base ring (radius r at base) to a tip point
function bnCone(mb, base, tip, r, sides, atB, atT) {
  const d = bnNorm(bnSub(tip, base)), [u, w] = bnPerp(d), ring = [];
  for (let j = 0; j < sides; j++) {
    const th = j / sides * 6.2832, rd = bnAdd(bnMul(u, Math.cos(th)), bnMul(w, Math.sin(th)));
    ring.push(mb.vert(bnAdd(base, bnMul(rd, r)), bnNorm(bnAdd(rd, bnMul(d, .35))), atB));
  }
  const k = mb.vert(tip, d, atT);
  for (let j = 0; j < sides; j++) mb.triO(ring[j], ring[(j + 1) % sides], k, base);
}
// ellipsoid (centre c, radii r) on a lat/long grid with single-vertex poles; deform(dir) scales the radius
function bnBlob(mb, c, r, nLon, nLat, at, deform) {
  const from = mb.n(), P = d => { const m = deform ? deform(d) : 1; return [c[0] + d[0] * r[0] * m, c[1] + d[1] * r[1] * m, c[2] + d[2] * r[2] * m]; },
    S = mb.vert(P([0, -1, 0]), [0, -1, 0], at([0, -1, 0])), N = mb.vert(P([0, 1, 0]), [0, 1, 0], at([0, 1, 0])), rows = [];
  for (let i = 1; i < nLat; i++) {
    const ph = -1.5708 + 3.1416 * i / nLat, row = [];
    for (let j = 0; j < nLon; j++) {
      const la = j / nLon * 6.2832, d = [Math.cos(ph) * Math.cos(la), Math.sin(ph), Math.cos(ph) * Math.sin(la)];
      row.push(mb.vert(P(d), d, at(d)));
    }
    rows.push(row);
  }
  for (let j = 0; j < nLon; j++) {
    const j1 = (j + 1) % nLon;
    mb.triO(S, rows[0][j], rows[0][j1], c);
    mb.triO(N, rows[rows.length - 1][j1], rows[rows.length - 1][j], c);
    for (let i = 0; i + 1 < rows.length; i++) { mb.triO(rows[i][j], rows[i][j1], rows[i + 1][j1], c); mb.triO(rows[i][j], rows[i + 1][j1], rows[i + 1][j], c); }
  }
  bnSmooth(mb, from);
}
// curving tentacle / filament from root along dir, bending by curl each segment; part, pivot for the shader
function bnTentacle(mb, root, dir, len, r0, segs, sides, part, pv, bend0, curl) {
  if (!segs) {   // lo LOD: one 3-sided cone along the curled chord
    const tip = bnAdd(root, bnMul(bnNorm(bnAdd(bnNorm(dir), bnMul(curl, .5))), len));
    bnCone(mb, root, tip, r0, 3, { bend: bend0, tip: 0, part, prm: 0, pv, ao: .6 }, { bend: 1, tip: 1, part, prm: 1, pv, ao: 1 });
    return;
  }
  const pts = [], rad = [];
  let p = root, d = bnNorm(dir);
  for (let i = 0; i <= segs; i++) {
    pts.push(p); rad.push(r0 * (1 - .7 * i / segs));
    d = bnNorm(bnAdd(d, bnMul(curl, 1 / segs)));
    p = bnAdd(p, bnMul(d, len / segs));
  }
  bnTube(mb, pts, rad, sides, i => ({ bend: bend0 + (1 - bend0) * i / segs, tip: (i / segs) ** 2, part, prm: i / segs, pv, ao: .6 + .4 * i / segs }),
    { cap: 1, capLen: 1.4, capAttr: { tip: 1, prm: 1, bend: 1 } });
}

// ------------------------------------------------------------------ meshes (local frame: y = surface normal)
// Staghorn / elkhorn / finger corals: recursive forked tapered tubes. The tree is grown once per variant, independent
// of the LOD (lo LOD: 3 sides, deepest level dropped and leaves stretched over it).
function bnMeshStag(v, lod) {
  const P = [
    { roots: 2, lv: 4, sp: .5, up: .5, len: .36, dec: .8, r: .075, rd: .72, k3: .25, tilt: .45 },   // bushy staghorn
    { roots: 3, lv: 3, sp: .95, up: .1, len: .45, dec: .82, r: .085, rd: .7, k3: .35, tilt: .9 },   // spreading elkhorn
    { roots: 4, lv: 3, sp: .3, up: .9, len: .38, dec: .8, r: .1, rd: .8, k3: 0, tilt: .2 }          // finger / pillar coral
  ][v], mb = bnMB(), nodes = [];
  bnSeedRng(101 + v * 977);
  const grow = (p, d, len, r, lvl, s0) => {
    const e = bnAdd(p, bnMul(d, len)), nd = { p, e, r0: r, r1: r * .82, lvl, s1: s0 + len, s0, kids: 0 };
    nodes.push(nd);
    if (lvl + 1 < P.lv) {
      const nk = bnRand() < P.k3 ? 3 : 2, [u1, u2] = bnPerp(d), a0 = bnRand() * 6.2832;
      nd.kids = nk;
      for (let k = 0; k < nk; k++) {
        const a = a0 + k * 6.2832 / nk + bnRr(-.4, .4), sp = P.sp * bnRr(.7, 1.2),
          dc = bnNorm(bnAdd(bnAdd(bnMul(d, Math.cos(sp)), bnMul(bnAdd(bnMul(u1, Math.cos(a)), bnMul(u2, Math.sin(a))), Math.sin(sp))), [0, P.up, 0]));
        grow(bnSub(e, bnMul(d, r * .4)), dc, len * P.dec * bnRr(.85, 1.12), r * P.rd, lvl + 1, nd.s1);
      }
    }
  };
  for (let k = 0; k < P.roots; k++) {
    const a = k * 6.2832 / P.roots + bnRr(-.5, .5), tl = P.tilt * bnRr(.6, 1.2);
    grow([Math.cos(a) * .05, -.15, Math.sin(a) * .05], [Math.sin(tl) * Math.cos(a), Math.cos(tl), Math.sin(tl) * Math.sin(a)], P.len * bnRr(.9, 1.15), P.r, 0, 0);
  }
  const Smax = Math.max(...nodes.map(n => n.s1)), sides = lod ? 3 : 4, cut = lod ? Math.max(P.lv - 2, 2) : P.lv;
  for (const nd of nodes) {
    if (nd.lvl >= cut) continue;
    const leaf = nd.lvl == cut - 1, e = leaf && lod && nd.kids ? bnAdd(nd.e, bnMul(bnSub(nd.e, nd.p), .45)) : nd.e,
      at = i => ({ bend: (i ? nd.s1 : nd.s0) / Smax, tip: leaf && i ? .5 : 0, ao: .45 + .55 * bnClamp((i ? e : nd.p)[1] / .9 + .2, 0, 1) });
    bnTube(mb, [nd.p, e], [nd.r0, nd.r1], sides, at, leaf ? { cap: 1, capLen: 1.6, capAttr: { tip: 1 } } : {});
  }
  return mb;
}
// Brain coral (meandering grooves in the fragment shader) and lumpy boulder coral: lobed domes with a buried skirt.
function bnMeshBrain(v, lod) {
  const mb = bnMB(), NJ = lod ? 8 : 20, NL = lod ? 3 : 8, H = v ? .8 : .6, A = v ? .14 : .07, rows = [],
    lump = d => 1 + A * (bnNoise(d[0] * 2.3 + 11 + v * 7, d[1] * 2.3 + 5, d[2] * 2.3 + 3) * 2 - 1);
  for (let i = 0; i < NL; i++) {
    const ph = -.3 + i / NL * 1.8708, row = [];
    for (let j = 0; j < NJ; j++) {
      const la = j / NJ * 6.2832, d = [Math.cos(ph) * Math.cos(la), Math.sin(ph), Math.cos(ph) * Math.sin(la)], m = lump(d),
        p = [d[0] * m, d[1] * H * m, d[2] * m];
      row.push(mb.vert(p, d, { bend: bnClamp(p[1], 0, 1) * .2, ao: .5 + .5 * bnClamp(p[1] / H + .15, 0, 1) }));
    }
    rows.push(row);
  }
  const top = mb.vert([0, H * lump([0, 1, 0]), 0], [0, 1, 0], { bend: H * .2, ao: 1 }), o = [0, -.5, 0];
  for (let j = 0; j < NJ; j++) {
    const j1 = (j + 1) % NJ;
    for (let i = 0; i + 1 < NL; i++) { mb.triO(rows[i][j], rows[i][j1], rows[i + 1][j1], o); mb.triO(rows[i][j], rows[i + 1][j1], rows[i + 1][j], o); }
    mb.triO(rows[NL - 1][j], rows[NL - 1][j1], top, o);
  }
  bnSmooth(mb, 0);
  return mb;
}
// Sea fans: a flat, slightly cupped lace of dichotomous branches (ribbons in the local xy plane) plus cross-links;
// the trunk gets a second, crossed ribbon so it never vanishes edge-on. Height normalised to 1.
function bnMeshFan(v, lod) {
  const P = [
    { lv: 6, sp: .5, len: .2, dec: .83, w: .032, links: 34 },   // broad lace fan
    { lv: 6, sp: .32, len: .23, dec: .82, w: .028, links: 24 }, // tall, narrow
    { lv: 7, sp: .4, len: .17, dec: .85, w: .027, links: 60 }   // dense lace
  ][v], mb = bnMB(), segs = [];
  bnSeedRng(301 + v * 613);
  const grow = (p, a, len, w, lvl, par) => {
    const e = [p[0] + Math.sin(a) * len, p[1] + Math.cos(a) * len], sg = { p, e, w0: w, w1: w * .8, lvl, par };
    segs.push(sg);
    if (lvl + 1 < P.lv) {
      const k = bnRand() < .14 ? 1 : 2;
      for (let i = 0; i < k; i++) {
        const sp = k == 1 ? bnRr(-.15, .15) : (i ? 1 : -1) * P.sp * bnRr(.6, 1.2);
        grow(e, bnClamp(a + sp - a * .12, -1.4, 1.4), len * P.dec * bnRr(.85, 1.15), sg.w1, lvl + 1, sg);
      }
    }
  };
  grow([0, -.12], bnRr(-.1, .1), .24, P.w, 0, null);
  const ymax = Math.max(...segs.map(s => s.e[1])), sc = 1 / ymax, zf = (x, y) => .06 * Math.sin(x * 3.1 + v) + .07 * y * y * (v == 1 ? -1 : 1),
    cut = lod ? P.lv - 2 : P.lv, wm = lod ? 1.9 : 1;
  const ribbon = (a, b, wa, wb, ta, tb, crossed) => {
    const A = [a[0] * sc, a[1] * sc], B = [b[0] * sc, b[1] * sc], dx = B[0] - A[0], dy = B[1] - A[1], l = Math.hypot(dx, dy) || 1,
      px = -dy / l, py = dx / l, Pt = (q, s, w) => crossed ? [q[0], q[1], zf(q[0], q[1]) + s * w * .5] : [q[0] + px * s * w * .5, q[1] + py * s * w * .5, zf(q[0], q[1])],
      n = crossed ? [px, py, 0] : [0, 0, 1], at = (q, t) => ({ bend: bnClamp(Math.hypot(q[0], q[1] + .12), 0, 1), tip: t, ao: .6 + .4 * bnClamp(q[1], 0, 1) }),
      i0 = mb.vert(Pt(A, -1, wa), n, at(A, ta)), i1 = mb.vert(Pt(A, 1, wa), n, at(A, ta)), i2 = mb.vert(Pt(B, 1, wb), n, at(B, tb)), i3 = mb.vert(Pt(B, -1, wb), n, at(B, tb));
    mb.quad(i0, i1, i2, i3, n);
  };
  const live = segs.filter(s => s.lvl < cut);
  for (const s of live) {
    const leaf = s.lvl == cut - 1, ta = .15 + .1 * s.lvl, tb = leaf ? .9 : .15 + .1 * (s.lvl + 1);
    ribbon(s.p, s.e, s.w0 * wm, s.w1 * wm, ta, tb, 0);
    if (s.lvl < 2) ribbon(s.p, s.e, s.w0 * wm, s.w1 * wm, ta, tb, 1);
  }
  if (!lod) {
    // lace: link nearby branch points that are not parent / child of each other
    const pts = segs.filter(s => s.lvl >= 3), used = new Set();
    let nl = 0;
    for (let i = 0; i < pts.length && nl < P.links; i++) {
      let best = -1, bd = .11 / sc;
      for (let j = 0; j < pts.length; j++) {
        if (i == j || pts[j].par == pts[i] || pts[i].par == pts[j] || pts[i].par == pts[j].par) continue;
        const d = Math.hypot(pts[i].e[0] - pts[j].e[0], pts[i].e[1] - pts[j].e[1]);
        if (d < bd && !used.has(j * 1000 + i)) { bd = d; best = j; }
      }
      if (best >= 0) { used.add(i * 1000 + best); ribbon(pts[i].e, pts[best].e, .007, .007, .6, .6, 0); nl++; }
    }
  }
  return mb;
}
// Table / plate corals: a stalk carrying wavy, rim-curled plates (single plate, or three stacked tiers).
function bnMeshTable(v, lod) {
  const mb = bnMB(), A = lod ? 7 : (v ? 14 : 18), K = lod ? 1 : (v ? 2 : 3);
  const plate = (c, R, ph, th) => {
    const from = mb.n(), rim = a => R * (1 + .1 * Math.sin(5 * a + ph) + .05 * Math.sin(11 * a + ph * 2)),
      yT = (f, a) => c[1] + .04 * (1 - f) + .14 * R * f * f + .03 * R * Math.sin(7 * a + ph) * f,
      ct = mb.vert([c[0], yT(0, 0), c[2]], [0, 1, 0], { bend: c[1] * .3, ao: .8 }),
      cb = mb.vert([c[0], yT(0, 0) - th, c[2]], [0, -1, 0], { bend: c[1] * .3, ao: .4 }), top = [], bot = [];
    for (let k = 1; k <= K; k++) {
      const f = k / K, rt = [], rb = [];
      for (let j = 0; j < A; j++) {
        const a = j / A * 6.2832, x = c[0] + Math.cos(a) * rim(a) * f, z = c[2] + Math.sin(a) * rim(a) * f, y = yT(f, a), bd = c[1] * .3 + f * R * .4;
        rt.push(mb.vert([x, y, z], [0, 1, 0], { bend: bd, tip: f * f * f, ao: .75 + .25 * f }));
        rb.push(mb.vert([x, y - th * (1 - .6 * f), z], [0, -1, 0], { bend: bd, ao: .4 + .2 * f }));
      }
      top.push(rt); bot.push(rb);
    }
    for (let j = 0; j < A; j++) {
      const j1 = (j + 1) % A;
      mb.tri(ct, top[0][j], top[0][j1], [0, 1, 0]); mb.tri(cb, bot[0][j], bot[0][j1], [0, -1, 0]);
      for (let k = 0; k + 1 < K; k++) { mb.quad(top[k][j], top[k][j1], top[k + 1][j1], top[k + 1][j], [0, 1, 0]); mb.quad(bot[k][j], bot[k][j1], bot[k + 1][j1], bot[k + 1][j], [0, -1, 0]); }
      const a = (j + .5) / A * 6.2832;
      mb.quad(top[K - 1][j], top[K - 1][j1], bot[K - 1][j1], bot[K - 1][j], [Math.cos(a), 0, Math.sin(a)]);
    }
    bnSmooth(mb, from);
  };
  const at = i => ({ bend: i * .1, ao: .35 + .25 * i });
  if (!v) {
    bnTube(mb, [[0, -.15, 0], [0, .1, 0], [0, .3, 0]], [.1, .075, .09], lod ? 3 : 6, at);
    plate([0, .3, 0], 1, 0, .05);
  } else {
    bnTube(mb, [[0, -.15, 0], [.05, .25, .02], [.2, .5, .1], [-.1, .72, -.05]], [.1, .08, .065, .05], lod ? 3 : 5, at);
    plate([0, .25, 0], .75, 1, .045); plate([.25, .5, .12], .5, 2.3, .04); plate([-.12, .74, -.06], .36, 4.1, .035);
  }
  return mb;
}
// Sponges: a cluster of bulging open tubes (outer wall, inner wall, lip, inner floor), or one big ribbed barrel.
function bnMeshSponge(v, lod) {
  const mb = bnMB();
  bnSeedRng(501 + v * 89);
  const tube = (base, h, r, lean, la, sides, rings, ribs) => {
    const pts = [], rad = [];
    for (let i = 0; i <= rings; i++) {
      const f = i / rings;
      pts.push([base[0] + Math.cos(la) * lean * f * f * h, base[1] + f * h, base[2] + Math.sin(la) * lean * f * f * h]);
      rad.push(r * (1 + .25 * Math.sin(f * 2.8) - .08 * f));
    }
    const ro = { ribs, ribAmp: ribs ? .07 : 0 },
      out = bnTube(mb, pts, rad, sides, i => ({ bend: i / rings * h, ao: .45 + .55 * i / rings }), ro);
    if (lod) {
      // lo LOD: outer wall + a dark, sunken (glowing) mouth instead of the inner wall
      const top = out.rings[rings], up = bnNorm(bnSub(pts[rings], pts[rings - 1])), cv = mb.vert(bnSub(pts[rings], bnMul(up, h * .25)), up, { bend: h, tip: 1, ao: .15 });
      for (let j = 0; j < sides; j++) mb.tri(top[j], top[(j + 1) % sides], cv, up);
      return;
    }
    const m = Math.floor(rings / 2), ip = pts.slice(m), ir = rad.slice(m).map(x => x * .7),
      inn = bnTube(mb, ip, ir, sides, i => ({ bend: (m + i) / rings * h, tip: (i / (ip.length - 1)) ** 2, ao: .3 + .35 * i / (ip.length - 1) }),
        Object.assign({ inward: 1, N0: out.frames[m] }, ro)),
      ot = out.rings[rings], it = inn.rings[inn.rings.length - 1], up = bnNorm(bnSub(pts[rings], pts[rings - 1])),
      fl = mb.vert(bnAdd(ip[0], bnMul(up, .02)), up, { bend: m / rings * h, tip: 0, ao: .2 });
    for (let j = 0; j < sides; j++) {
      const j1 = (j + 1) % sides;
      mb.quad(ot[j], ot[j1], it[j1], it[j], up);
      mb.tri(inn.rings[0][j], inn.rings[0][j1], fl, up);
    }
  };
  if (!v) {
    const n = 4;
    for (let k = 0; k < n; k++) {
      const a = k / n * 6.2832 + bnRr(-.4, .4), d = k ? bnRr(.12, .24) : 0;
      tube([Math.cos(a) * d, -.15, Math.sin(a) * d], bnRr(.55, 1.05) * (k ? 1 : 1.15), bnRr(.085, .13), k ? .22 : .05, a, lod ? 4 : 6, lod ? 1 : 3, 0);
    }
  } else tube([0, -.15, 0], .85, .42, 0, 0, lod ? 8 : 18, lod ? 1 : 4, lod ? 0 : 9);
  return mb;
}
// Anemones (column + oral disc + two rings of tentacles), anemone clusters, and soft coral (branching trunk with
// polyp tufts). Part 0 = column / trunk (squashes when retracting), part 1 = tentacles (pivot = tentacle root).
function bnAnemone(mb, c, sc, nt, segs, sides, colSides) {
  const top = c[1] + .27 * sc,
    col = bnTube(mb, [[c[0], c[1] - .15 * sc, c[2]], [c[0], c[1] + .08 * sc, c[2]], [c[0], top, c[2]]], [.17 * sc, .13 * sc, .16 * sc], colSides,
      i => ({ bend: i * .1, ao: .45 + .25 * i })),
    cv = mb.vert([c[0], top + .025 * sc, c[2]], [0, 1, 0], { bend: .2, tip: .35, ao: .8 }), rr = col.rings[2];
  for (let j = 0; j < colSides; j++) mb.tri(rr[j], rr[(j + 1) % colSides], cv, [0, 1, 0]);
  for (let t = 0; t < nt; t++) {
    const inner = t % 2, a = t / nt * 6.2832, ro = (inner ? .09 : .14) * sc, out = [Math.cos(a), 0, Math.sin(a)],
      root = [c[0] + out[0] * ro, top + (inner ? .02 : 0) * sc, c[2] + out[2] * ro];
    bnTentacle(mb, root, bnAdd(bnMul(out, inner ? .35 : .75), [0, 1, 0]), (inner ? .36 : .42) * sc, .028 * sc, segs, sides, 1, root, .3,
      bnAdd(bnMul(out, inner ? .5 : .8), [0, -.25, 0]));
  }
}
function bnMeshAnemone(v, lod) {
  const mb = bnMB();
  bnSeedRng(701 + v * 37);
  if (v == 0) bnAnemone(mb, [0, 0, 0], 1, lod ? 8 : 14, lod ? 0 : 2, 3, lod ? 4 : 8);
  else if (v == 1) {
    for (let k = 0; k < 4; k++) {
      const a = k * 1.7 + bnRr(0, .5), d = k ? bnRr(.25, .38) : 0;
      bnAnemone(mb, [Math.cos(a) * d, 0, Math.sin(a) * d], bnRr(.45, .6), lod ? 4 : 7, lod ? 0 : 1, 3, lod ? 3 : 5);
    }
  } else {
    // soft coral: fleshy branching trunk, a tuft of polyp tentacles on every twig
    const sides = lod ? 3 : 4, tufts = [];
    const br = (p, d, len, r, lvl) => {
      const e = bnAdd(p, bnMul(d, len));
      if (lod) bnTube(mb, [p, e], [r, r * .75], sides, i => ({ bend: (p[1] + (e[1] - p[1]) * i + .1) * .9, ao: .5 + .2 * lvl + .2 * i }));
      else bnTube(mb, [p, bnAdd(p, bnMul(d, len * .5)), e], [r, r * .9, r * .75], sides, i => ({ bend: (p[1] + (e[1] - p[1]) * i / 2 + .1) * .9, ao: .5 + .2 * lvl + .1 * i }));
      if (lvl < 2) for (let k = 0; k < (lvl ? 2 : 3); k++) {
        const a = bnRand() * 6.2832, dc = bnNorm(bnAdd(d, [Math.cos(a) * .7, .3, Math.sin(a) * .7]));
        br(bnSub(e, bnMul(d, r)), dc, len * .7, r * .62, lvl + 1);
      } else tufts.push([e, d]);
    };
    br([0, -.15, 0], [0, 1, 0], .45, .1, 0);
    for (const [e, d] of tufts) {
      const n = lod ? 2 : 4;
      for (let k = 0; k < n; k++) {
        const a = k / n * 6.2832, o = [Math.cos(a), 0, Math.sin(a)];
        bnTentacle(mb, e, bnAdd(bnMul(o, .8), d), .12, .014, lod ? 0 : 1, 3, 1, e, .8, bnMul(o, .5));
      }
    }
  }
  return mb;
}
// Glow polyps (stalked pulsing bulbs, part 2) and feather-duster worms (tube + funnel crown of filaments, part 1).
function bnMeshPolyp(v, lod) {
  const mb = bnMB();
  bnSeedRng(901 + v * 53);
  if (!v) {
    for (let k = 0; k < 7; k++) {
      const a = bnRand() * 6.2832, d = k ? bnRr(.08, .3) : 0, h = bnRr(.2, .45), b = [Math.cos(a) * d, -.06, Math.sin(a) * d],
        lean = [Math.cos(a) * d * .5, 0, Math.sin(a) * d * .5], m = bnAdd(bnAdd(b, [0, h * .55, 0]), bnMul(lean, .4)), e = bnAdd(bnAdd(b, [0, h, 0]), lean),
        rb = bnRr(.045, .075);
      if (lod) bnCone(mb, b, e, .02, 3, { bend: b[1] / .45, ao: .5 }, { bend: h / .45, tip: .1, ao: 1 });
      else bnTube(mb, [b, m, e], [.02, .016, .012], 3, i => ({ bend: (b[1] + h * i / 2) / .45, tip: i * .08, ao: .5 + .25 * i }));
      bnBlob(mb, bnAdd(e, [0, rb * .8, 0]), [rb, rb * 1.25, rb], lod ? 3 : 5, lod ? 2 : 3, () => ({ part: 2, pv: bnAdd(e, [0, rb * .8, 0]), tip: 1, bend: h / .45, ao: 1 }));
    }
  } else {
    for (let k = 0; k < 3; k++) {
      const a = k * 2.1 + bnRr(0, .6), d = k ? bnRr(.1, .18) : 0, h = bnRr(.28, .42), b = [Math.cos(a) * d, -.08, Math.sin(a) * d],
        e = [b[0] + Math.cos(a) * .04, b[1] + h, b[2] + Math.sin(a) * .04], nf = lod ? 5 : 8;
      bnTube(mb, [b, e], [.03, .026], lod ? 3 : 5, i => ({ bend: i * h, ao: .5 + .3 * i }));
      for (let f = 0; f < nf; f++) {
        const t = f / nf * 6.2832, o = [Math.cos(t), 0, Math.sin(t)];
        bnTentacle(mb, e, bnAdd(bnMul(o, .75), [0, 1, 0]), .17, .011, lod ? 0 : 1, 3, 1, e, .7, bnAdd(bnMul(o, .3), [0, -.1, 0]));
      }
    }
  }
  return mb;
}
// Sea urchin: squashed body with a fibonacci spray of spines (spine tips sway and may glow).
function bnMeshUrchin(v, lod) {
  const mb = bnMB(), c = [0, .2, 0], ns = lod ? 10 : 30;
  bnBlob(mb, c, [.42, .32, .42], lod ? 5 : 8, lod ? 2 : 4, d => ({ ao: .45 + .55 * (d[1] * .5 + .5) }));
  bnSeedRng(1101);
  for (let i = 0; i < ns; i++) {
    const y = 1 - (i + .5) / ns * 1.4, r = Math.sqrt(Math.max(1 - y * y, 0)), a = i * 2.39996, d = [Math.cos(a) * r, y, Math.sin(a) * r],
      base = bnAdd(c, [d[0] * .38, d[1] * .29, d[2] * .38]), tip = bnAdd(c, bnMul(d, bnRr(.85, 1.05)));
    bnCone(mb, base, tip, .035, 3, { bend: 0, ao: .5 }, { bend: 1, tip: 1, ao: 1 });
  }
  return mb;
}
// Starfish: a thick five-armed star (radial grid, arm ridges, flat underside); part = arm index for the curl.
function bnMeshStar(v, lod) {
  const mb = bnMB(), A = lod ? 10 : 30, K = lod ? 1 : 3, inner = v ? .2 : .34, pw = v ? 3.2 : 1.7, th = v ? .1 : .16,
    R = a => inner + (1 - inner) * Math.pow(.5 + .5 * Math.cos(5 * a), pw), arm = a => ((Math.round(a / 1.2566) % 5) + 5) % 5,
    ct = mb.vert([0, th + .015, 0], [0, 1, 0], { ao: 1 }), cb = mb.vert([0, -.01, 0], [0, -1, 0], { ao: .4 }), rings = [];
  for (let k = 1; k <= K; k++) {
    const f = k / K, ring = [];
    for (let j = 0; j < A; j++) {
      const a = j / A * 6.2832, rid = Math.pow(.5 + .5 * Math.cos(5 * a), .5);
      ring.push(mb.vert([Math.cos(a) * R(a) * f, .015 + th * (1 - Math.pow(f, 1.4)) * (.45 + .55 * rid), Math.sin(a) * R(a) * f], [0, 1, 0],
        { part: arm(a), bend: f, tip: f * f * f, ao: .7 + .3 * (1 - f) }));
    }
    rings.push(ring);
  }
  for (let j = 0; j < A; j++) {
    const j1 = (j + 1) % A;
    mb.tri(ct, rings[0][j], rings[0][j1], [0, 1, 0]);
    for (let k = 0; k + 1 < K; k++) mb.quad(rings[k][j], rings[k][j1], rings[k + 1][j1], rings[k + 1][j], [0, 1, 0]);
    mb.tri(cb, rings[K - 1][j1], rings[K - 1][j], [0, -1, 0]);
  }
  bnSmooth(mb, 0);
  return mb;
}
// Gastropod shells: a log-spiral (Raup) tube - generating circle in the plane of the coiling axis (x), growing as
// exp(k*theta) - with shoulder knobs, a flared lip and an open aperture. Shell coords (growth, angle) go in the pivot slot.
const bnShellP = [
  { k: .16, turns: 3.3, R0: .25, rho: .27, H: .62, flare: .6, knob: .3, nr: 21, ns: 6 },   // conch
  { k: .075, turns: 5.2, R0: .12, rho: .13, H: .95, flare: .12, knob: 0, nr: 28, ns: 5 },  // auger / turret
  { k: .23, turns: 2.6, R0: .17, rho: .3, H: .16, flare: .18, knob: 0, nr: 18, ns: 6 }     // moon snail
];
function bnShellInto(mb, S, lod, at) {
  const from = mb.n(), Th = S.turns * 6.2832, NR = lod ? Math.round(S.nr * .3) : S.nr, NS = lod ? 3 : S.ns, rings = [], cs = [];
  for (let i = 0; i <= NR; i++) {
    const f = Math.pow(i / NR, .72), th = Th * f, g = Math.exp(S.k * (th - Th)), ca = Math.cos(th), sa = Math.sin(th),
      C = [-S.H * g, S.R0 * g * ca, S.R0 * g * sa], rd = [0, ca, sa], fl = S.flare * bnSmoothstep(Th - 1.6, Th, th), ring = [];
    for (let j = 0; j < NS; j++) {
      const ph = j / NS * 6.2832, kn = S.knob * Math.pow(Math.max(0, Math.sin(th * 4)), 6) * Math.max(0, Math.cos(ph - .5)) ** 2,
        d = bnAdd(bnMul(rd, Math.cos(ph)), [Math.sin(ph), 0, 0]), r = S.rho * g * (1 + kn + fl * (.5 + .5 * Math.cos(ph - .3)));
      ring.push(mb.vert(bnAdd(C, bnMul(d, r)), d, Object.assign(at(f), { pv: [f, j / NS, 0] })));
    }
    rings.push(ring); cs.push(C);
  }
  for (let i = 0; i < NR; i++) for (let j = 0; j < NS; j++) {
    const j1 = (j + 1) % NS, o = bnMul(bnAdd(cs[i], cs[i + 1]), .5);
    mb.triO(rings[i][j], rings[i][j1], rings[i + 1][j1], o); mb.triO(rings[i][j], rings[i + 1][j1], rings[i + 1][j], o);
  }
  const ap = mb.vert(bnAdd(cs[0], [S.H * .05, 0, 0]), [1, 0, 0], Object.assign(at(0), { pv: [0, 0, 0] }));
  for (let j = 0; j < NS; j++) mb.triO(rings[0][j], rings[0][(j + 1) % NS], ap, bnSub(cs[0], [S.H * .2, 0, 0]));
  bnSmooth(mb, from);
  return Th;
}
function bnMeshShell(v, lod) {
  const mb = bnMB(), S = bnShellP[v], Th = bnShellInto(mb, S, lod, f => ({ bend: 0, tip: f > .92 ? .4 : 0, ao: .55 + .45 * f, prm: f })),
    al = 3.1416 - .5 - Th, c = Math.cos(al), s = Math.sin(al), rot = p => [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
  // lay it on its side with the aperture toward the ground, length 1, resting on y = 0
  bnXform(mb, 0, rot, rot);
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (let i = 0; i < mb.n(); i++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], mb.v[i * bnVF + k]); hi[k] = Math.max(hi[k], mb.v[i * bnVF + k]); }
  const L = Math.max(hi[0] - lo[0], hi[2] - lo[2], .01);
  bnXform(mb, 0, p => [(p[0] - (lo[0] + hi[0]) / 2) / L, (p[1] - lo[1]) / L - .03, (p[2] - (lo[2] + hi[2]) / 2) / L], n => n);
  return mb;
}
// Clam: two ribbed valves hinged along a short line at z = -.42 (top valve = part 1, pivot on the hinge) whose
// zig-zag margins interlock when shut, and a ruffled mantle (part 2) between them.
function bnMeshClam(lod) {
  const mb = bnMB(), NU = lod ? 2 : 6, NV = lod ? 6 : 14, hz = -.42, hinge = [0, 0, hz];
  const pos = (u, v, sg) => {
    const ph = v * 1.15, L = .9 * (1 - .12 * v * v), rib = .5 - .5 * Math.cos((v + 1) * 3.1416 * 5), w = 1 - v * v,
      dome = Math.pow(Math.max(Math.sin(3.1416 * u) * w, 0), .7),
      y = sg * (.27 * dome + .035 * rib * Math.sqrt(u) * (1 - Math.pow(u, 6)) * Math.pow(w, .3)) + .03 * (rib - .5) * w * Math.pow(u, 4);
    return [Math.sin(ph) * L * (.15 + .85 * u), y, hz + Math.cos(ph) * L * u];
  };
  for (const sg of [-1, 1]) {
    const from = mb.n(), g = [];
    for (let iu = 0; iu <= NU; iu++) {
      const u = iu / NU, row = [];
      for (let iv = 0; iv <= NV; iv++) row.push(mb.vert(pos(u, -1 + 2 * iv / NV, sg), [0, sg, 0], { part: sg > 0 ? 1 : 0, pv: hinge, bend: 0, ao: .6 + .4 * u }));
      g.push(row);
    }
    for (let iu = 0; iu < NU; iu++) for (let iv = 0; iv < NV; iv++) mb.quad(g[iu][iv], g[iu][iv + 1], g[iu + 1][iv + 1], g[iu + 1][iv], [0, sg, 0]);
    bnSmooth(mb, from);
  }
  // mantle: centre + a loop along the inside of the margin (u=.85) and back along the hinge side (u=.15)
  const from = mb.n(), m = [], NM = lod ? 4 : 12, cv = mb.vert([0, .01, hz + .45], [0, 1, 0], { part: 2, tip: .3, ao: 1 });
  for (let k = 0; k <= NM; k++) m.push([.85, -.9 + 1.8 * k / NM]);
  for (let k = NM - 1; k > 0; k--) m.push([.15, -.9 + 1.8 * k / NM]);
  const ring = m.map(([u, v], k) => { const p = pos(u, v, 0); return mb.vert([p[0], .01 + .014 * Math.sin(k * 2.3), p[2]], [0, 1, 0], { part: 2, prm: k / m.length, tip: u > .5 ? .9 : .4, ao: 1 }); });
  for (let k = 0; k < ring.length; k++) mb.tri(cv, ring[k], ring[(k + 1) % ring.length], [0, 1, 0]);
  bnSmooth(mb, from);
  return mb;
}
// Crab (and hermit crab): carapace (or a spiral shell), 8 (6) two-segment legs (part 1..8, pivot = hip, prm 0/1 =
// upper/lower), claws (part 9/10 about the shoulder (+-.16,.1,.18) - must match the shader) with a movable finger
// (part 11/12, pivot = finger hinge) and eye stalks (part 13, glowing eyeballs).
function bnMeshCrab(lod, hermit) {
  const mb = bnMB(), ls = lod ? 3 : 4, sph = lod ? [5, 3] : [10, 5];
  if (!hermit) bnBlob(mb, [0, .13, 0], [.26, .085, .2], sph[0], sph[1], d => ({ ao: .5 + .5 * (d[1] * .5 + .5) }),
    d => 1 + .06 * Math.cos(d[0] * 9) * Math.max(d[1], 0));
  else {
    const from = mb.n(), S = bnShellP[0];
    bnShellInto(mb, S, 1, f => ({ ao: .55 + .45 * f, tip: 0 }));   // small: always the lo-res spiral
    // shell axis (x) -> pointing back and up; aperture toward the front (+z)
    const c = Math.cos(1.9), s = Math.sin(1.9), R = p => [p[2], p[1] * c - p[0] * s, -(p[1] * s + p[0] * c)];
    bnXform(mb, from, p => bnAdd(bnMul(R(p), .62), [0, .32, -.12]), R);
    bnBlob(mb, [0, .1, .1], [.1, .07, .1], lod ? 4 : 6, lod ? 2 : 3, () => ({ ao: .6 }));
  }
  const legs = hermit ? [0, 1, 2] : [0, 1, 2, 3];
  for (const sg of [-1, 1]) for (const k of legs) {
    const li = (sg < 0 ? 0 : 4) + k, hip = hermit ? [sg * .08, .1, .16 - k * .07] : [sg * .2, .1, .12 - k * .08],
      knee = [sg * (hermit ? .3 : .42), .22, hip[2] * 1.4], foot = [sg * (hermit ? .42 : .58), 0, hip[2] * 1.9], a = { part: li + 1, pv: hip };
    if (lod) { bnCone(mb, hip, knee, .03, 3, Object.assign({ ao: .6 }, a), Object.assign({ ao: .8 }, a)); bnCone(mb, knee, foot, .022, 3, Object.assign({ prm: 1, ao: .7 }, a), Object.assign({ prm: 1, ao: .9 }, a)); continue; }
    bnTube(mb, [hip, knee], [.028, .022], ls, () => Object.assign({ prm: 0, ao: .6 }, a));
    bnTube(mb, [knee, foot], [.022, .007], ls, i => Object.assign({ prm: 1, ao: .6 + .3 * i, bend: 1 }, a), { cap: 1, capLen: 1 });
  }
  for (const sg of [-1, 1]) {
    const sh = [sg * .16, .1, .18], el = [sg * .26, .16, .3], cc = [sg * .25, .17, .4], p9 = sg < 0 ? 9 : 10;
    if (lod) bnCone(mb, sh, cc, .035, 3, { part: p9, ao: .7 }, { part: p9, ao: .8 });
    else bnTube(mb, [sh, el, cc], [.035, .03, .03], ls, () => ({ part: p9, ao: .7 }));
    bnBlob(mb, cc, [.06, .045, .095], sph[0] - 2, sph[1] - 1, () => ({ part: p9, ao: .9 }));
    bnCone(mb, [sg * .27, .15, .47], [sg * .25, .14, .58], .02, 3, { part: p9, ao: .9 }, { part: p9, ao: 1 });
    const fh = [sg * .23, .19, .47];
    bnCone(mb, fh, [sg * .22, .18, .58], .018, 3, { part: p9 + 2, pv: fh, ao: .9 }, { part: p9 + 2, pv: fh, ao: 1 });
    const es = [sg * .06, .19, .19], et = [sg * .08, .28, .22];
    if (!lod) bnTube(mb, [es, et], [.012, .01], 3, i => ({ part: 13, prm: sg, bend: i, ao: .8 }));
    bnBlob(mb, et, [.024, .024, .024], lod ? 3 : 5, lod ? 2 : 3, () => ({ part: 13, prm: sg, bend: 1, tip: 1, ao: 1 }));
  }
  return mb;
}

// ------------------------------------------------------------------ kinds, types, palettes
// Static kinds (one hi + one lo mesh each). t = type, m = animation mode (bY), d = detail (bD), sw = sway, pl = tip
// whitening, sk = sink depth (m) below the surface point, sp = specular, pu = emissive pulse rate.
const bnKD = [
  { n: 'staghorn', t: 0, m: 0, d: 0, sw: .7, pl: .6, sk: .25, sp: .05, pu: 1.3, f: l => bnMeshStag(0, l) },
  { n: 'elkhorn', t: 0, m: 0, d: 0, sw: .5, pl: .5, sk: .25, sp: .05, pu: 1.3, f: l => bnMeshStag(1, l) },
  { n: 'finger', t: 0, m: 0, d: 2, sw: .4, pl: .45, sk: .25, sp: .05, pu: 1.1, f: l => bnMeshStag(2, l) },
  { n: 'brain', t: 1, m: 0, d: 1, sw: 0, pl: 0, sk: .2, sp: .08, pu: .8, f: l => bnMeshBrain(0, l) },
  { n: 'boulder', t: 1, m: 0, d: 2, sw: 0, pl: 0, sk: .22, sp: .06, pu: .8, f: l => bnMeshBrain(1, l) },
  { n: 'fan', t: 2, m: 1, d: 0, sw: 1, pl: .25, sk: .25, sp: 0, pu: 1.1, f: l => bnMeshFan(0, l) },
  { n: 'fanTall', t: 2, m: 1, d: 0, sw: 1, pl: .25, sk: .25, sp: 0, pu: 1.1, f: l => bnMeshFan(1, l) },
  { n: 'fanLace', t: 2, m: 1, d: 0, sw: 1, pl: .25, sk: .25, sp: 0, pu: 1.1, f: l => bnMeshFan(2, l) },
  { n: 'table', t: 3, m: 0, d: 2, sw: .2, pl: .35, sk: .22, sp: .05, pu: .9, f: l => bnMeshTable(0, l) },
  { n: 'tiers', t: 3, m: 0, d: 2, sw: .25, pl: .35, sk: .22, sp: .05, pu: .9, f: l => bnMeshTable(1, l) },
  { n: 'tubeSponge', t: 4, m: 0, d: 6, sw: .35, pl: 0, sk: .22, sp: .03, pu: 1, f: l => bnMeshSponge(0, l) },
  { n: 'barrelSponge', t: 4, m: 0, d: 6, sw: .08, pl: 0, sk: .25, sp: .03, pu: .9, f: l => bnMeshSponge(1, l) },
  { n: 'anemone', t: 5, m: 2, d: 0, sw: .8, pl: .5, sk: .14, sp: .15, pu: 1.7, f: l => bnMeshAnemone(0, l) },
  { n: 'anemones', t: 5, m: 2, d: 0, sw: .8, pl: .5, sk: .12, sp: .15, pu: 1.7, f: l => bnMeshAnemone(1, l) },
  { n: 'softCoral', t: 5, m: 2, d: 6, sw: 1.2, pl: .4, sk: .18, sp: .1, pu: 1.4, f: l => bnMeshAnemone(2, l) },
  { n: 'glowPolyps', t: 6, m: 2, d: 0, sw: 1, pl: .7, sk: .08, sp: .2, pu: 1.9, f: l => bnMeshPolyp(0, l) },
  { n: 'featherDusters', t: 6, m: 2, d: 0, sw: .9, pl: .6, sk: .1, sp: .1, pu: 1.6, f: l => bnMeshPolyp(1, l) },
  { n: 'urchin', t: 7, m: 0, d: 0, sw: .5, pl: .3, sk: .08, sp: .25, pu: 1.2, f: l => bnMeshUrchin(0, l) },
  { n: 'starfish', t: 8, m: 5, d: 3, sw: 0, pl: 0, sk: .04, sp: .12, pu: .7, f: l => bnMeshStar(0, l) },
  { n: 'brittleStar', t: 8, m: 5, d: 3, sw: 0, pl: 0, sk: .03, sp: .12, pu: .7, f: l => bnMeshStar(1, l) },
  { n: 'conch', t: 9, m: 0, d: 4, sw: 0, pl: 0, sk: .05, sp: .5, pu: .6, f: l => bnMeshShell(0, l) },
  { n: 'auger', t: 9, m: 0, d: 4, sw: 0, pl: 0, sk: .04, sp: .5, pu: .6, f: l => bnMeshShell(1, l) },
  { n: 'moonSnail', t: 9, m: 0, d: 4, sw: 0, pl: 0, sk: .04, sp: .5, pu: .6, f: l => bnMeshShell(2, l) }
],
  // dynamic kinds: clams, crabs, hermit crabs (hi + lo mesh; culled & LOD'd per item in JS every frame)
  bnDD = [
    { n: 'clam', m: 3, d: 5, sw: 0, pl: 0, sk: .06, sp: .4, pu: 1.2, cap: 650, rf: .45, f: l => bnMeshClam(l) },
    { n: 'crab', m: 4, d: 0, sw: 0, pl: 0, sk: .03, sp: .25, pu: 1, cap: 110, rf: .45, f: l => bnMeshCrab(l, 0) },
    { n: 'hermit', m: 4, d: 0, sw: 0, pl: 0, sk: .03, sp: .3, pu: 1, cap: 60, rf: .35, f: l => bnMeshCrab(l, 1) }
  ],
  // draw range per type as a fraction of bnRANGE: big colonies to the fog, small things only nearby
  //        stag brain fan table sponge anemone polyp urchin star shell
  bnTRF = [1, .85, 1, 1, .85, .6, .55, .4, .38, .33],
  bnRFU = [...new Set(bnTRF)].filter(f => f < 1),
  // types: k = kinds (kw = weights), sc = scale range (m), big = [chance, min, max] huge specimens in open zones,
  // ft = footprint radius / scale, cls = allowed surfaces (1 floor, 2 wall, 4 ceiling), up = lean toward +y,
  // gl = emissive strength factor, pal = fixed palette (else the zone's), dyn = dynamic kind index
  bnTY = [
    { n: 'staghorn', k: [0, 1, 2], kw: [5, 3, 2], sc: [.55, 1.25], ft: .55, cls: 3, up: .6, gl: .5 },
    { n: 'brain', k: [3, 4], kw: [3, 2], sc: [.3, .85], ft: .9, cls: 3, up: 0, gl: .25 },
    { n: 'fan', k: [5, 6, 7], kw: [3, 2, 3], sc: [.7, 1.45], big: [.16, 1.6, 2.5], ft: .25, cls: 3, up: .5, gl: .6 },
    { n: 'table', k: [8, 9], kw: [3, 2], sc: [.45, 1.15], ft: .85, cls: 3, up: .7, gl: .4 },
    { n: 'sponge', k: [10, 11], kw: [3, 1], sc: [.4, 1], ft: .45, cls: 3, up: .5, gl: .9 },
    { n: 'anemone', k: [12, 13, 14], kw: [3, 2, 2], sc: [.3, .65], ft: .4, cls: 7, up: .3, gl: .9 },
    { n: 'polyp', k: [15, 16], kw: [3, 2], sc: [.25, .55], ft: .3, cls: 7, up: .2, gl: 2 },
    { n: 'urchin', k: [17], kw: [1], sc: [.11, .22], ft: .9, cls: 3, up: 0, gl: .7, pal: 'urchin' },
    { n: 'star', k: [18, 19], kw: [3, 1], sc: [.09, .22], ft: .9, cls: 3, up: 0, gl: .45, pal: 'star' },
    { n: 'shell', k: [20, 21, 22], kw: [3, 2, 2], sc: [.08, .26], ft: .6, cls: 1, up: 0, gl: .2, pal: 'shell' },
    { n: 'clam', dyn: 0, sc: [.18, .5], ft: .6, cls: 1, up: 0, gl: 1, pal: 'mantle' },
    { n: 'crab', dyn: 1, sc: [.13, .3], ft: .5, cls: 1, up: 0, gl: 1, pal: 'crab' },
    { n: 'hermit', dyn: 2, sc: [.1, .17], ft: .5, cls: 1, up: 0, gl: 1, pal: 'shell' }
  ],
  bnPAL = {
    reef: [[1, .28, .55], [.95, .2, .7], [.62, .25, .95], [1, .45, .12], [1, .8, .18], [.95, .25, .22], [.55, .9, .25], [.2, .78, .72], [.78, .55, 1], [1, .6, .65]],
    ruin: [[.25, .75, .85], [.6, .35, .9], [.9, .4, .65], [.9, .62, .3], [.4, .85, .6], [.85, .3, .45]],
    deep: [[.35, .22, .62], [.15, .42, .62], [.55, .16, .5], [.2, .52, .55], [.3, .3, .7]],
    glow: [[.15, .9, 1], [.6, .3, 1], [1, .25, .85], [.3, 1, .55], [.25, .45, 1]],
    warmGlow: [[1, .55, .2], [1, .3, .5], [.3, .9, 1], [.9, .9, .3]],
    shell: [[.95, .86, .72], [.88, .58, .38], [.96, .65, .55], [.72, .48, .3], [.98, .92, .85], [.8, .4, .3]],
    star: [[1, .42, .1], [.92, .16, .14], [.58, .22, .78], [.2, .42, .95], [1, .7, .2]],
    urchin: [[.2, .08, .25], [.12, .1, .14], [.7, .16, .12], [.45, .2, .55]],
    mantle: [[.12, .45, 1], [.1, .8, .75], [.55, .25, .95], [.4, .85, .3], [.9, .7, .2]],
    crab: [[.85, .25, .1], [.95, .5, .15], [.62, .2, .5], [.8, .15, .2]]
  },
  // ecology: weights per type [stag brain fan table sponge anemone polyp urchin star shell clam crab hermit]
  bnECO = {
    reefFloor: [10, 6, 4, 4, 4, 6, 2, 4, 4, 5, 2.5, 1.4, .9],
    reefWall: [3, 3, 8, 3, 5, 5, 2, 2, 3, 0, 0, .3, 0],
    sand: [0, 0, 0, 0, 0, 1, 0, 2, 3, 8, 4, 1.2, 1.5],
    ruinFloor: [2, 2, 2, 1, 3, 5, 6, 3, 3, 4, 1, 1, .5],
    ruinWall: [1, 1, 5, 1, 3, 4, 5, 1, 4, 0, 0, 0, 0],
    ruinCeil: [0, 0, 0, 0, 1, 3, 8, 0, 0, 0, 0, 0, 0],
    caveFloor: [3, 2, 3, 1, 4, 6, 6, 3, 2, 3, 1, .8, .3],
    caveWall: [1, 1, 6, 1, 4, 5, 5, 1, 2, 0, 0, 0, 0],
    caveCeil: [0, 0, 0, 0, 1, 3, 10, 0, 0, 0, 0, 0, 0],
    grottoFloor: [4, 3, 4, 2, 4, 6, 6, 2, 2, 2, 2, .8, .3],
    grottoWall: [2, 1, 6, 2, 4, 5, 6, 1, 2, 0, 0, 0, 0],
    grottoCeil: [0, 0, 1, 0, 1, 4, 8, 0, 0, 0, 0, 0, 0],
    trenchFloor: [1, 1, 3, 0, 4, 4, 6, 3, 2, 4, 2, .8, .3],
    trenchWall: [1, 1, 6, 2, 4, 4, 5, 1, 2, 0, 0, 0, 0]
  },
  bnWALKER = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1],   // never a cluster's primary type
  bnLOOK = {
    reef: { pal: 'reef', gp: 'warmGlow', glow: .12 },
    ruin: { pal: 'ruin', gp: 'glow', glow: .55 },
    cave: { pal: 'reef', gp: 'glow', glow: .7 },
    deep: { pal: 'deep', gp: 'glow', glow: 1.1 }
  };

// ------------------------------------------------------------------ sdf helpers (JS sdf() is the single source of truth)
let bnSdfCalls = 0;
const bnSdf = (x, y, z) => (bnSdfCalls++, sdf(x, y, z));
// unit gradient (tetrahedral taps) and the mean distance of the taps: [nx, ny, nz, d] or null
function bnGrad(x, y, z) {
  const h = .04, a = bnSdf(x + h, y - h, z - h), b = bnSdf(x - h, y - h, z + h), c = bnSdf(x - h, y + h, z - h), d = bnSdf(x + h, y + h, z + h),
    nx = a - b - c + d, ny = -a - b + c + d, nz = -a + b - c + d, l = Math.sqrt(nx * nx + ny * ny + nz * nz);
  return l > 1e-9 && l == l ? [nx / l, ny / l, nz / l, (a + b + c + d) * .25] : null;
}
// project a point near the surface onto sdf=0, first along the guess direction g; [x,y,z,nx,ny,nz] or null (~6 calls)
function bnSnap(x, y, z, gx, gy, gz) {
  let d = bnSdf(x, y, z);
  if (!(Math.abs(d) < 3)) return null;
  x -= gx * d; y -= gy * d; z -= gz * d;
  const g = bnGrad(x, y, z);
  if (!g) return null;
  x -= g[0] * g[3]; y -= g[1] * g[3]; z -= g[2] * g[3];
  d = bnSdf(x, y, z);
  if (Math.abs(d) > .03) { x -= g[0] * d; y -= g[1] * d; z -= g[2] * d; d = bnSdf(x, y, z); }
  return Math.abs(d) <= .045 ? [x, y, z, g[0], g[1], g[2]] : null;
}
// sphere-trace from an open-water point along unit u (at most maxT metres) and snap the hit
function bnMarch(x, y, z, ux, uy, uz, maxT) {
  let d = bnSdf(x, y, z), t = 0;
  if (!(d > .15)) return null;
  for (let i = 0; i < 48 && d > .04; i++) {
    const s = Math.max(d * .9, .04);
    t += s;
    if (t > maxT) return null;
    x += ux * s; y += uy * s; z += uz * s;
    d = bnSdf(x, y, z);
  }
  return d < .3 ? bnSnap(x, y, z, -ux, -uy, -uz) : null;
}
const bnClass = ny => ny > .55 ? 0 : ny < -.45 ? 2 : 1;   // 0 floor, 1 wall, 2 ceiling
function bnPillars() {
  if (typeof PIL != 'undefined' && PIL && PIL.length) return PIL;
  const r = [];   // fallback: the hall colonnade
  for (let z = -20; z <= 92; z += 8) for (const x of [-3.8, 3.8]) r.push([x, -29.9, z, 9.8, .7]);
  return r;
}

// ------------------------------------------------------------------ state
let bnReady = 0, bnQ = -1, bnProg = null, bnUProg = null, bnJobs = [], bnJobI = 0, bnZ = [],
  bnCells = [], bnCellMap = new Map(), bnCount = [], bnDirty = 0, bnDirtyWait = 0, bnSig = null, bnSigQ = -1,
  bnMesh = [], bnVao = [], bnDL = [], bnInstBuf = null, bnInstCap = 0, bnStage = new Float32Array(16 * 1024),
  bnDyn = [], bnPuffs = [], bnPuffBuf = null, bnPuffVao = null, bnPuffData = new Float32Array(48 * 8),
  bnOcc = new Map(), bnStats = { initMs: 0, genMs: 0, packMs: 0, packs: 0 };

// ------------------------------------------------------------------ placement
// occupancy grid (1.5 m cells) so big colonies do not interpenetrate
function bnFree(p, r) {
  const i = Math.floor(p[0] / 1.5), j = Math.floor(p[1] / 1.5), k = Math.floor(p[2] / 1.5);
  for (let a = -1; a < 2; a++) for (let b = -1; b < 2; b++) for (let c = -1; c < 2; c++) {
    const L = bnOcc.get((i + a) * 73856093 ^ (j + b) * 19349663 ^ (k + c) * 83492791);
    if (L) for (const q of L) { const dx = q[0] - p[0], dy = q[1] - p[1], dz = q[2] - p[2], m = (q[3] + r) * .75; if (dx * dx + dy * dy + dz * dz < m * m) return 0; }
  }
  return 1;
}
function bnMark(p, r) {
  const key = Math.floor(p[0] / 1.5) * 73856093 ^ Math.floor(p[1] / 1.5) * 19349663 ^ Math.floor(p[2] / 1.5) * 83492791;
  let L = bnOcc.get(key);
  if (!L) bnOcc.set(key, L = []);
  L.push([p[0], p[1], p[2], r]);
}
// colour: albedo from the zone (or type) palette, emissive from the zone glow palette; deeper = darker & glowier
function bnColour(z, T, y) {
  const L = z.look, deep = bnClamp((-y - 38) / 30, 0, 1), dp = L.deep || bnRand() < deep * .85;
  let al = bnPick(bnPAL[T.pal || (dp ? 'deep' : L.pal)]), em = bnPick(bnPAL[dp ? 'glow' : L.gp]);
  if (L.tint && bnRand() < .7) { al = bnMix(al, L.tint, .5); em = bnMix(em, L.tint, .75); }
  al = al.map(c => bnClamp(c * bnRr(.82, 1.12), 0, 1));
  const g = (L.glow + deep * .9) * T.gl * bnRr(.6, 1.3);
  return [al, em.map(c => c * g), g];
}
// put a static instance into its cell. rec = [x,y,z,s, nx,ny,nz,yaw, r,g,b,seed, er,eg,eb,curvature]
function bnAddStatic(kind, rec, z) {
  const cx = Math.floor(rec[0] / bnCELL), cy = Math.floor(rec[1] / bnCELL), cz = Math.floor(rec[2] / bnCELL),
    key = (cx + 512) + (cy + 512) * 1024 + (cz + 512) * 1048576;
  let c = bnCellMap.get(key);
  if (!c) {
    c = { i: bnCells.length, lo: [1e9, 1e9, 1e9], hi: [-1e9, -1e9, -1e9], k: bnKD.map(() => [[], [], []]), n: 0 };
    bnCells.push(c); bnCellMap.set(key, c);
  }
  const r = bnRand(), tier = r < bnTIER[0] ? 0 : r < bnTIER[1] ? 1 : 2, L = c.k[kind][tier];
  for (let i = 0; i < 16; i++) L.push(rec[i]);
  for (let i = 0; i < 3; i++) { c.lo[i] = Math.min(c.lo[i], rec[i]); c.hi[i] = Math.max(c.hi[i], rec[i]); }
  c.n++; bnCount[kind]++; bnDirty = 1;
  if (z) z.cnt[bnKD[kind].t]++;
}
// dynamic instance (clam / crab / hermit)
function bnAddDyn(d, p, n, sc, z) {
  const D = bnDyn[d];
  if (D.n >= D.cap) return 0;
  const T = bnTY[[10, 11, 12][d]], [al, , g] = bnColour(z, T, p[1]), r = bnRand(), tier = r < bnTIER[0] ? 0 : r < bnTIER[1] ? 1 : 2,
    [T0] = bnFrame(n, 0), it = {
      p: p.slice(), n: n.slice(), s: sc, yaw: bnRand() * 6.2832, al, seed: bnRand(), glow: Math.min(g, 3),
      op: 1, snap: -99, hold: 0, home: p.slice(), h: T0, gait: 0, ex: 0, mv: 0, fr: bnRi(0, 3), turn: 0
    };
  if (d && z.look.deep) it.al = bnMix(it.al, [.85, .85, .95], .6);   // pale ghost crabs in the deep
  D.t[tier].push(it); D.n++; D.order = null;
  z.cnt[[10, 11, 12][d]]++;
  return 1;
}
// one organism of type t at surface hit q in zone z
function bnSpawn(t, q, z) {
  const T = bnTY[t];
  let sc = bnRr(T.sc[0], T.sc[1]);
  if (T.big && z.big && bnRand() < T.big[0]) sc = bnRr(T.big[1], T.big[2]);
  if (T.up) sc *= z.scMul;
  const p = [q[0], q[1], q[2]], n = [q[3], q[4], q[5]], fr = T.ft * sc;
  if (!bnFree(p, fr)) return 0;
  // clams want sand (or a flat hollow on rock)
  if (t == 10 && n[1] < .85 && typeof mat == 'function' && mat(p[0], p[1], p[2]) != 0) return 0;
  if (T.dyn != null) { if (bnAddDyn(T.dyn, p, n, sc, z)) bnMark(p, fr); return 0; }
  const N = T.up && n[1] > -.2 ? bnNorm(bnAdd(n, [0, T.up, 0])) : n,
    kind = T.k[bnWeighted(T.kw)];
  let yaw = bnRand() * 6.2832;
  if (t == 2) {
    // sea fans face the prevailing current (their plane normal = local z = B)
    const [, , T0, B0] = bnFrame(N, 0), W = [.7, 0, .5];
    yaw = Math.atan2(-bnDot(W, T0), bnDot(W, B0)) + bnRr(-.35, .35);
  }
  const [al, em] = bnColour(z, T, p[1]);
  bnAddStatic(kind, [p[0], p[1], p[2], sc, N[0], N[1], N[2], yaw, al[0], al[1], al[2], bnRand(), em[0], em[1], em[2], 0], z);
  bnMark(p, fr);
  return 1;
}
// a patchy community: a primary type dominates, the rest follows the zone's ecology for the local surface class
function bnGrowCluster(z, h, count, R) {
  const prim = bnWeighted(z.eco[bnClass(h[4])], bnWALKER);
  if (prim < 0) return;
  const [u, v] = bnPerp([h[3], h[4], h[5]]);
  for (let i = 0; i < count; i++) {
    let q = h;
    if (i) {
      const a = bnRand() * 6.2832, r = R * Math.sqrt(bnRand()), ca = Math.cos(a) * r, sa = Math.sin(a) * r;
      q = bnSnap(h[0] + u[0] * ca + v[0] * sa, h[1] + u[1] * ca + v[1] * sa, h[2] + u[2] * ca + v[2] * sa, h[3], h[4], h[5]);
      if (!q) continue;
    }
    if (q[1] > -1.6) continue;
    const c = bnClass(q[4]), w = z.eco[c];
    let t = i == 0 || bnRand() < .55 ? prim : bnWeighted(w);
    if (t < 0 || !(bnTY[t].cls & (1 << c))) { t = bnWeighted(w); if (t < 0 || !(bnTY[t].cls & (1 << c))) continue; }
    bnSpawn(t, q, z);
  }
}
function bnCluster(z) {
  let h = null;
  for (let k = 0; k < 4 && !h; k++) h = z.seed();
  if (h) bnGrowCluster(z, h, bnRi(z.size[0], z.size[1]), bnRr(z.rad[0], z.rad[1]));
}
// a random march direction: down with probability wd, up with wu, else horizontal (side(): optional preferred x/z sign)
function bnDir(wd, wu, side) {
  const r = bnRand();
  if (r < wd) return bnNorm([bnRr(-.35, .35), -1, bnRr(-.35, .35)]);
  if (r < wd + wu) return bnNorm([bnRr(-.35, .35), 1, bnRr(-.35, .35)]);
  if (side) return bnNorm(side());
  const a = bnRand() * 6.2832;
  return bnNorm([Math.cos(a), bnRr(-.3, .3), Math.sin(a)]);
}
// zones in priority order (nearest the spawn first); each has a seed() returning a surface hit or null
function bnMakeZones() {
  const Z = [], E = bnECO, open = (x, y, z, m) => bnSdf(x, y, z) > m,
    patch = (x, z) => bnNoise(x * .055 + 3.1, 3.7, z * .055 + 1.3) * .7 + bnNoise(x * .17, 9.1, z * .17) * .3,
    add = (name, anchor, jobs, seed, o) => Z.push(Object.assign({ name, anchor, jobs, seed, size: [5, 13], rad: [1.2, 3], look: bnLOOK.reef, scMul: 1, big: 0, cnt: bnTY.map(() => 0) }, o));
  // 1 reef garden on the seabed between the spawn and the gate: patchy gardens, bare sand between
  const gardenSeed = (x0, x1, z0, z1, thr) => () => {
    for (let k = 0; k < 10; k++) {
      const x = bnRr(x0, x1), z = bnRr(z0, z1);
      if (patch(x, z) < thr) continue;
      const h = bnMarch(x, -1.2, z, 0, -1, 0, 70);
      if (h) return h;
    }
    return null;
  };
  add('garden', [0, -20, 115], 420, gardenSeed(-50, 50, 84, 156, .5), { eco: [E.reefFloor, E.reefWall, null], size: [6, 16], rad: [1.5, 3.8], big: 1 });
  add('sand', [0, -26, 120], 150, () => { const x = bnRr(-50, 50), z = bnRr(84, 156); return bnMarch(x, -1.2, z, 0, -1, 0, 70); },
    { eco: [E.sand, null, null], size: [1, 4], rad: [.6, 2] });
  // 2 the massif plateau and its flanks near the gate
  add('plateau', [0, -6, 60], 230, gardenSeed(-46, 46, 26, 88, .5), { eco: [E.reefFloor, E.reefWall, null], size: [5, 14], rad: [1.2, 3.2], big: 1 });
  // 3 the grand hall: floor edges, walls, ceiling, pillar bases; starfish wrapped round the columns
  const ruin = { eco: [E.ruinFloor, E.ruinWall, E.ruinCeil], look: bnLOOK.ruin, size: [4, 10], rad: [.8, 2.2], scMul: .8 };
  add('hall', [0, -27, 40], 240, () => {
    for (let k = 0; k < 8; k++) {
      const z = bnRr(-22, 98), sx = bnRand() < .5 ? -1 : 1, x = sx * bnRr(1.2, 5.6), y = bnRr(-29.4, -21);
      if (!open(x, y, z, .3)) continue;
      const d = bnDir(.5, .15, () => [sx, bnRr(-.3, .3), bnRr(-.4, .4)]), h = bnMarch(x, y, z, d[0], d[1], d[2], 9);
      if (h) return h;
    }
    return null;
  }, ruin);
  const hall = Z[Z.length - 1];
  hall.extra = [];
  for (const pl of bnPillars()) {
    const [px, yb, pz, ph, pr] = pl;
    // a small community round the pillar foot
    hall.extra.push(() => {
      const a = bnRand() * 6.2832, h = bnSnap(px + Math.cos(a) * (pr + .35), yb + .25, pz + Math.sin(a) * (pr + .35), 0, -1, 0);
      if (h) bnGrowCluster(hall, h, bnRi(4, 9), bnRr(.6, 1.5));
    });
    // starfish clinging to the column, placed on the cylinder analytically and wrapped round it in the shader
    hall.extra.push(() => {
      for (let k = bnRi(2, 4); k--;) {
        const a = bnRand() * 6.2832, y = yb + ph * bnRr(.15, .84), n = [Math.cos(a), 0, Math.sin(a)], p = [px + n[0] * pr, y, pz + n[2] * pr];
        if (Math.abs(bnSdf(p[0], p[1], p[2])) > .045) continue;
        const sc = bnRr(.1, .19), T = bnTY[8], [al, em] = bnColour(hall, T, y);
        bnAddStatic(T.k[bnWeighted(T.kw)], [p[0], p[1], p[2], sc, n[0], n[1], n[2], bnRand() * 6.2832, al[0], al[1], al[2], bnRand(), em[0], em[1], em[2], 1 / pr], hall);
      }
    });
  }
  // 4 the Oculus: rim on the plateau and the shaft walls
  add('oculusRim', [0, -6, -26], 70, () => {
    const a = bnRand() * 6.2832, r = bnRr(7.3, 14);
    return bnMarch(Math.cos(a) * r, -1.2, -26 + Math.sin(a) * r, 0, -1, 0, 30);
  }, { eco: [E.reefFloor, E.reefWall, null], size: [4, 10], rad: [1, 2.2] });
  add('oculusShaft', [0, -30, -26], 90, () => {
    const a = bnRand() * 6.2832, y = bnRr(-50, -8), x = Math.cos(a) * 2, z = -26 + Math.sin(a) * 2;
    return open(x, y, z, .5) ? bnMarch(x, y, z, Math.cos(a), bnRr(-.2, .2), Math.sin(a), 12) : null;
  }, { eco: [E.caveFloor, E.caveWall, E.caveCeil], look: bnLOOK.cave, size: [4, 9], rad: [.8, 2], scMul: .9 });
  // 5 tier-2 ruin corridors (x, z = +-18, +-54)
  const lines = [-54, -18, 18, 54];
  add('corridors', [0, -27, 0], 230, () => {
    for (let k = 0; k < 8; k++) {
      const c = bnPick(lines), s = bnRr(-56, 56), ax = bnRand() < .5, j = bnRr(-2.2, 2.2), y = bnRr(-29.4, -24.6),
        x = ax ? s : c + j, z = ax ? c + j : s, sj = j < 0 ? -1 : 1;
      if (!open(x, y, z, .3)) continue;
      const d = bnDir(.5, .15, () => ax ? [bnRr(-.3, .3), bnRr(-.3, .3), sj] : [sj, bnRr(-.3, .3), bnRr(-.3, .3)]), h = bnMarch(x, y, z, d[0], d[1], d[2], 8);
      if (h) return h;
    }
    return null;
  }, Object.assign({}, ruin, { scMul: .75 }));
  // 6 coral-cave tunnels on tier 1 (y~-15) and tier 3 (y~-48)
  const caveSeed = up => () => {
    for (let k = 0; k < 10; k++) {
      const a = bnRand() * 6.2832, r = 78 * Math.sqrt(bnRand()), x = 10 + Math.cos(a) * r, z = Math.sin(a) * r,
        e = 16.5 - 1.5 * Math.sin(x * .07 + z * .05), y = -31.5 + (up ? e : -e) + bnRr(-2, 2);
      if (!open(x, y, z, .6)) continue;
      const d = bnDir(.55, .2), h = bnMarch(x, y, z, d[0], d[1], d[2], 10);
      if (h) return h;
    }
    return null;
  }, cave = { eco: [E.caveFloor, E.caveWall, E.caveCeil], look: bnLOOK.cave, size: [4, 11], rad: [.9, 2.4], scMul: .85 };
  add('caves1', [10, -15, 0], 240, caveSeed(1), cave);
  // 7 the grand stair down to the Amber Crypt
  add('stair', [0, -40, -48], 55, () => {
    for (let k = 0; k < 8; k++) {
      const z = bnRr(-67, -30), x = bnRr(-2.6, 2.6), y = -48 + Math.floor((z + 69) * .5) + 2.2;
      if (!open(x, y, z, .3)) continue;
      const d = bnRand() < .65 ? [bnRr(-.2, .2), -1, bnRr(-.2, .2)] : [x < 0 ? -1 : 1, bnRr(-.3, .3), bnRr(-.2, .2)], h = bnMarch(x, y, z, ...bnNorm(d), 6);
      if (h) return h;
    }
    return null;
  }, Object.assign({}, ruin, { size: [3, 7], scMul: .7 }));
  // 8 grottoes, themed to their landmark colour
  const GR = { Azure: 9, Orchid: 13, Emerald: 12, Amber: 12 };
  for (const m of LM) {
    const key = Object.keys(GR).find(k => String(m[6]).indexOf(k) >= 0);
    if (!key) continue;
    const R = GR[key], c = [m[0], m[1], m[2]], tint = [m[3], m[4], m[5]];
    add('grotto' + key, c, 80, () => {
      for (let k = 0; k < 6; k++) {
        const o = bnMul(bnNorm([bnRr(-1, 1), bnRr(-1, 1), bnRr(-1, 1)]), R * .4 * bnRand()), p = bnAdd(c, o);
        if (!open(p[0], p[1], p[2], 1)) continue;
        const d = bnRand() < .55 ? bnNorm([bnRr(-.6, .6), -1, bnRr(-.6, .6)]) : bnNorm([bnRr(-1, 1), bnRr(-1, 1), bnRr(-1, 1)]),
          h = bnMarch(p[0], p[1], p[2], d[0], d[1], d[2], R * 2.2);
        if (h) return h;
      }
      return null;
    }, { eco: [E.grottoFloor, E.grottoWall, E.grottoCeil], look: { pal: 'reef', gp: 'glow', glow: .9, tint }, size: [6, 14], rad: [1, 2.6], big: 1 });
  }
  add('caves3', [10, -48, 0], 240, caveSeed(0), Object.assign({}, cave, { look: { pal: 'deep', gp: 'glow', glow: 1, deep: 1 } }));
  // 9 the Well
  add('well', [-54, -28, -20], 25, () => {
    const a = bnRand() * 6.2832, y = bnRr(-44, -13), x = -54 + Math.cos(a), z = -20 + Math.sin(a);
    return open(x, y, z, .5) ? bnMarch(x, y, z, Math.cos(a), bnRr(-.2, .2), Math.sin(a), 6) : null;
  }, Object.assign({}, cave, { size: [3, 7] }));
  // 10 the abyssal trench: ledges, walls and floor, bioluminescent
  add('trench', [115, -100, 30], 300, () => {
    for (let k = 0; k < 10; k++) {
      const u = bnRr(-27, 57), th = u / 118, rr = 118 + bnRr(-9, 9), x = Math.cos(th) * rr, z = Math.sin(th) * rr, y = bnRr(-118, -34);
      if (!open(x, y, z, .5)) continue;
      const sg = bnRand() < .5 ? -1 : 1, d = bnDir(.55, .05, () => [Math.cos(th) * sg, bnRr(-.4, .2), Math.sin(th) * sg]), h = bnMarch(x, y, z, d[0], d[1], d[2], 25);
      if (h) return h;
    }
    return null;
  }, { eco: [E.trenchFloor, E.trenchWall, E.caveCeil], look: bnLOOK.deep, size: [5, 13], rad: [1.2, 3], big: 1 });
  return Z;
}
// run placement jobs for up to ms milliseconds
function bnWork(ms) {
  const t0 = performance.now();
  while (bnJobI < bnJobs.length) {
    bnJobs[bnJobI++]();
    if (performance.now() - t0 > ms) break;
  }
  bnStats.genMs += performance.now() - t0;
  if (bnJobI >= bnJobs.length) {
    // generation finished: freeze the cell lists into typed arrays (fast packing)
    for (const c of bnCells) c.k = c.k.map(t => t.map(a => a instanceof Float32Array ? a : new Float32Array(a)));
    bnDirty = 1;
  }
}

// ------------------------------------------------------------------ GPU resources
function bnUpload(mb) {
  const vbo = gl.createBuffer(), ibo = gl.createBuffer(), data = new Float32Array(mb.v), idx = new Uint16Array(mb.ix);
  gl.bindBuffer(bnGLc.AB, vbo); gl.bufferData(bnGLc.AB, data, bnGLc.SD);
  gl.bindBuffer(bnGLc.EAB, ibo); gl.bufferData(bnGLc.EAB, idx, bnGLc.SD);
  return { vbo, ibo, n: idx.length, tris: idx.length / 3, verts: data.length / bnVF, data, idx };
}
// VAO = mesh attributes (0-3) + instance attributes (4-7) at byte offset off of buffer ib
function bnMakeVao(m, ib, off) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(bnGLc.AB, m.vbo);
  [[0, 3, 0], [1, 3, 12], [2, 4, 24], [3, 4, 40]].forEach(([l, n, o]) => { gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, n, bnGLc.F, false, 56, o); gl.vertexAttribDivisor(l, 0); });
  gl.bindBuffer(bnGLc.EAB, m.ibo);
  gl.bindBuffer(bnGLc.AB, ib);
  for (let j = 0; j < 4; j++) { gl.enableVertexAttribArray(4 + j); gl.vertexAttribPointer(4 + j, 4, bnGLc.F, false, 64, off + j * 16); gl.vertexAttribDivisor(4 + j, 1); }
  gl.bindVertexArray(null);
  return vao;
}

// ------------------------------------------------------------------ visibility & packing
// Frustum constants (camera basis MB from main.js: columns right, up, forward; tan(half fov y) = .8), with the
// half-angle tangents widened by factor w. bnFr (w = 1.12) is used for dynamic items.
let bnFr = null;
function bnFrustumK(w) {
  const asp = RW / Math.max(RH, 1), kx = .8 * asp * w, ky = .8 * w;
  return { kx, ky, nx: Math.sqrt(1 + kx * kx), ny: Math.sqrt(1 + ky * ky) };
}
function bnFrustum() { bnFr = bnFrustumK(1.12); }
// is the sphere (centre relative to the camera v, radius rad) inside the frustum F (default bnFr)?
function bnInView(vx, vy, vz, rad, F = bnFr) {
  const fz = vx * MB[6] + vy * MB[7] + vz * MB[8], fx = vx * MB[0] + vy * MB[1] + vz * MB[2], fy = vx * MB[3] + vy * MB[4] + vz * MB[5];
  return !(fz < -rad || (Math.abs(fx) - fz * F.kx) / F.nx > rad || (Math.abs(fy) - fz * F.ky) / F.ny > rad);
}
// visible cells: [cellIndex, distance from the camera to the cell's box] for every cell within range and in the
// frustum widened by w
function bnVisible(w) {
  const c = cam.p, R = bnRANGE[QL], out = [], M = 2.5, F = bnFrustumK(w);
  for (const cl of bnCells) {
    if (!cl.n) continue;
    const dx = Math.max(cl.lo[0] - M - c[0], 0, c[0] - cl.hi[0] - M), dy = Math.max(cl.lo[1] - M - c[1], 0, c[1] - cl.hi[1] - M),
      dz = Math.max(cl.lo[2] - M - c[2], 0, c[2] - cl.hi[2] - M), d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > R) continue;
    const ex = (cl.hi[0] - cl.lo[0]) * .5 + M, ey = (cl.hi[1] - cl.lo[1]) * .5 + M, ez = (cl.hi[2] - cl.lo[2]) * .5 + M;
    if (!bnInView((cl.lo[0] + cl.hi[0]) * .5 - c[0], (cl.lo[1] + cl.hi[1]) * .5 - c[1], (cl.lo[2] + cl.hi[2]) * .5 - c[2], Math.sqrt(ex * ex + ey * ey + ez * ez), F)) continue;
    out.push([cl.i, d]);
  }
  return out;
}
// visibility signature: which cells, their LOD and which per-kind range bands they fall in
function bnSignature(vis) {
  const R = bnRANGE[QL], LD = bnLOD[QL], sig = new Int32Array(vis.length);
  vis.forEach(([i, d], j) => {
    let band = 0;
    for (const f of bnRFU) if (d > R * f) band++;
    sig[j] = i * 64 + band * 2 + (d < LD ? 0 : 1);
  });
  return sig;
}
// pack the visible cells' instances kind-major / LOD-minor into the shared instance buffer and re-point the VAOs.
// Each kind only takes cells within its own range (small things stop at ~35-45% of the coral range).
function bnPack(vis) {
  const t0 = performance.now(), q = QL, nk = bnKD.length, R = bnRANGE[q], LD = bnLOD[q];
  let total = 0;
  for (const [i] of vis) total += bnCells[i].n;
  if (bnStage.length < total * 16) bnStage = new Float32Array(Math.ceil(total * 1.3) * 16);
  let off = 0;
  for (let k = 0; k < nk; k++) {
    const Rk = R * bnTRF[bnKD[k].t];
    for (let L = 0; L < 2; L++) {
      const start = off;
      for (const [i, d] of vis) {
        if (d > Rk || (d < LD ? 0 : 1) != L) continue;
        const lists = bnCells[i].k[k];
        for (let t = 0; t <= q; t++) { const a = lists[t]; if (a.length) { bnStage.set(a, off * 16); off += a.length / 16; } }
      }
      bnDL[k][L] = { start, n: off - start };
    }
  }
  gl.bindBuffer(bnGLc.AB, bnInstBuf);
  if (off * 64 > bnInstCap) { bnInstCap = Math.ceil(off * 1.3 + 64) * 64; gl.bufferData(bnGLc.AB, bnInstCap, bnGLc.DD); }
  if (off) gl.bufferSubData(bnGLc.AB, 0, bnStage, 0, off * 16);
  for (let k = 0; k < nk; k++) for (let L = 0; L < 2; L++) {
    const d = bnDL[k][L];
    if (!d.n) continue;
    gl.bindVertexArray(bnVao[k][L]);
    for (let j = 0; j < 4; j++) gl.vertexAttribPointer(4 + j, 4, bnGLc.F, false, 64, d.start * 64 + j * 16);
  }
  gl.bindVertexArray(null);
  bnStats.packMs = performance.now() - t0; bnStats.packs++; bnStats.packed = off;
}
// Repack only when needed, with hysteresis: the packed set (built with a 1.4x frustum) stays valid while it contains
// every cell of the 1.12x frustum and nothing outside a 1.9x frustum (same LOD / range band per cell).
function bnCull() {
  let need = !bnSig || bnSigQ != QL;
  if (!need) {
    for (const c of bnSignature(bnVisible(1.12))) if (!bnSig.has(c)) { need = true; break; }
    if (!need) {
      const loose = new Set(bnSignature(bnVisible(1.9)));
      for (const c of bnSig) if (!loose.has(c)) { need = true; break; }
    }
  }
  // new instances: repack at once when generation is done, otherwise at most every 12 frames
  if (bnDirty) { if (bnJobI >= bnJobs.length || bnDirtyWait <= 0) need = true; else bnDirtyWait--; }
  if (need) { const vis = bnVisible(1.4); bnPack(vis); bnSig = new Set(bnSignature(vis)); bnSigQ = QL; bnDirty = 0; bnDirtyWait = 12; }
}

// ------------------------------------------------------------------ dynamic life: clams, crabs, hermits
// Items live in tier order (QL prefix). Every frame the visible ones are written compactly: near ones (hi mesh) into
// region 0 of the kind's buffer, far ones (lo mesh) into region 1 (byte offset cap*64); invisible ones cost nothing.
function bnDynOrder(D) { if (!D.order) D.order = D.t[0].concat(D.t[1], D.t[2]); return D.order; }
const bnDynCount = D => QL == 0 ? D.t[0].length : QL == 1 ? D.t[0].length + D.t[1].length : D.n;
function bnWriteRec(X, o, it, a, b, c, d) {
  X[o] = it.p[0]; X[o + 1] = it.p[1]; X[o + 2] = it.p[2]; X[o + 3] = it.s;
  X[o + 4] = it.n[0]; X[o + 5] = it.n[1]; X[o + 6] = it.n[2]; X[o + 7] = it.yaw;
  X[o + 8] = it.al[0]; X[o + 9] = it.al[1]; X[o + 10] = it.al[2]; X[o + 11] = it.seed;
  X[o + 12] = a; X[o + 13] = b; X[o + 14] = c; X[o + 15] = d;
}
// cull + LOD one dynamic item; returns 0 (hidden), or the slot base (in floats) to write it to
function bnDynSlot(D, it, Rk) {
  const c = cam.p, vx = it.p[0] - c[0], vy = it.p[1] - c[1], vz = it.p[2] - c[2], d = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (d > Rk || !bnInView(vx, vy, vz, 1.5)) return -1;
  return d < bnLOD[QL] ? D.nh++ * 16 : (D.cap + D.nl++) * 16;
}
// clams gape slowly and snap shut (with a puff) when the player comes within ~3 m
function bnClams(t, dt, Rk) {
  const D = bnDyn[0], L = bnDynOrder(D), n = bnDynCount(D), c = cam.p;
  for (let i = 0; i < n; i++) {
    const it = L[i], dx = it.p[0] - c[0], dy = it.p[1] - c[1], dz = it.p[2] - c[2], r2 = dx * dx + dy * dy + dz * dz;
    if (r2 < 9) {
      if (it.op > .5 && t - it.snap > 1.5) {
        it.snap = t;
        if (bnPuffs.length < 48) bnPuffs.push([it.p[0] + it.n[0] * it.s * .1, it.p[1] + it.n[1] * it.s * .1, it.p[2] + it.n[2] * it.s * .1, t, it.n[0], it.n[1], it.n[2], it.s]);
      }
      it.op = Math.max(it.op - dt * 9, 0); it.hold = t + 2.5;
    } else if (t > it.hold && r2 > 12.25) it.op = Math.min(it.op + dt * .18, 1);
    const o = bnDynSlot(D, it, Rk);
    if (o >= 0) bnWriteRec(D.data, o, it, it.op, it.snap, it.glow, 0);
  }
}
// crabs wander round their home, sidestep away from the player within ~5 m, re-projected onto sdf=0 as they go;
// hermits shuffle slowly forward and tuck in within ~3 m. Only walkers within 75 m are simulated.
function bnWalkers(D, hermit, t, dt, Rk) {
  const L = bnDynOrder(D), n = bnDynCount(D), c = cam.p;
  for (let i = 0; i < n; i++) {
    const it = L[i], dx = it.p[0] - c[0], dy = it.p[1] - c[1], dz = it.p[2] - c[2], r = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (r < 75) {
      const N = it.n;
      let des = null, sp = 0, ex = 0;
      if (!hermit && r < 5) { des = [dx, dy, dz]; sp = (1.4 + (5 - r) * .3) * (.6 + 2 * it.s); ex = 1; }
      else if (hermit && r < 3) ex = 1;
      else {
        const H = bnSub(it.home, it.p);
        if (bnLen(H) > 6) { des = H; sp = .35; }
        else {
          const w = it.seed * 40 + Math.sin(t * .13 + it.seed * 9) * 3, [, , T0, B0] = bnFrame(N, 0);
          des = bnAdd(bnMul(T0, Math.cos(w)), bnMul(B0, Math.sin(w)));
          sp = .3 * Math.max(Math.sin(t * .37 + it.seed * 30), 0);
        }
        if (hermit) sp *= .25;
      }
      it.ex += (ex - it.ex) * Math.min(dt * 4, 1);
      let moved = 0;
      if (des && sp > 0) {
        const dl0 = bnLen(des);
        des = bnSub(des, bnMul(N, bnDot(des, N)));
        // threat straight above: bolt along the current heading instead
        if (bnLen(des) < .25 * dl0) des = bnMul(it.h, ex ? 1 : 0);
        const dl = bnLen(des);
        if (dl > 1e-4) {
          des = bnMul(des, 1 / dl);
          // crabs walk sideways along their local x (either flank may lead); hermits walk forward (local z)
          const sg = hermit ? 1 : bnDot(it.h, des) >= 0 ? 1 : -1, tgt = hermit ? bnCross(N, des) : bnMul(des, sg),
            ca = bnClamp(bnDot(it.h, tgt), -1, 1), ang = Math.acos(ca), turn = Math.min(ang, dt * 3.5);
          if (ang > 1e-4) {
            const sd = bnDot(bnCross(it.h, tgt), N) >= 0 ? 1 : -1, cs = Math.cos(turn * sd), sn = Math.sin(turn * sd), b = bnCross(N, it.h);
            it.h = bnNorm(bnAdd(bnMul(it.h, cs), bnMul(b, sn)));
          }
          const fw = hermit ? bnCross(it.h, N) : bnMul(it.h, sg), step = sp * dt * Math.max(bnDot(fw, des), 0);
          if (step > 1e-5) {
            let q = bnAdd(it.p, bnMul(fw, step)), nn = N, d = bnSdf(q[0], q[1], q[2]);
            q = bnSub(q, bnMul(N, d));
            if ((++it.fr & 3) == 0 || Math.abs(d) > .03) {
              const g = bnGrad(q[0], q[1], q[2]);
              if (g) { nn = [g[0], g[1], g[2]]; q = bnSub(q, bnMul(nn, g[3])); }
            }
            const e = bnSdf(q[0], q[1], q[2]);
            if (Math.abs(e) < .045 && nn[1] > -.2 && q[1] < -1.2 && bnLen(bnSub(q, it.home)) < 9) {
              it.p = q; it.n = nn; moved = step;
              it.gait += step / (it.s * .3) * 3.1416;
            } else it.h = bnMul(it.h, -1);   // blocked: turn round
          }
        }
      }
      it.mv += ((moved ? 1 : 0) - it.mv) * Math.min(dt * 6, 1);
      // keep the heading tangent and derive the shader yaw from it
      let h = bnSub(it.h, bnMul(it.n, bnDot(it.h, it.n)));
      const [, , T0, B0] = bnFrame(it.n, 0);
      h = bnLen(h) > 1e-4 ? bnNorm(h) : T0;
      it.h = h; it.yaw = Math.atan2(bnDot(h, B0), bnDot(h, T0));
      it.gait %= 62.832;
    }
    const o = bnDynSlot(D, it, Rk);
    if (o >= 0) bnWriteRec(D.data, o, it, it.ex, it.gait, it.glow, it.mv);
  }
}
function bnSimulate(t, dt) {
  const R = bnRANGE[QL];
  for (const D of bnDyn) D.nh = D.nl = 0;
  bnClams(t, dt, R * bnDD[0].rf);
  bnWalkers(bnDyn[1], 0, t, dt, R * bnDD[1].rf);
  bnWalkers(bnDyn[2], 1, t, dt, R * bnDD[2].rf);
  for (const D of bnDyn) {
    gl.bindBuffer(bnGLc.AB, D.buf);
    if (D.nh) gl.bufferSubData(bnGLc.AB, 0, D.data, 0, D.nh * 16);
    if (D.nl) gl.bufferSubData(bnGLc.AB, D.cap * 64, D.data, D.cap * 16, D.nl * 16);
  }
  bnPuffs = bnPuffs.filter(p => t - p[3] < 1.8 && t >= p[3]);
  if (bnPuffs.length) {
    bnPuffs.forEach((p, i) => bnPuffData.set(p, i * 8));
    gl.bindBuffer(bnGLc.AB, bnPuffBuf); gl.bufferSubData(bnGLc.AB, 0, bnPuffData, 0, bnPuffs.length * 8);
  }
}

// ------------------------------------------------------------------ init & draw
function benthInit() {
  const t0 = performance.now();
  bnSeedRng(20261117);
  bnMesh = bnKD.map(k => [0, 1].map(l => bnUpload(k.f(l))));
  bnInstBuf = gl.createBuffer();
  bnVao = bnMesh.map(m => [bnMakeVao(m[0], bnInstBuf, 0), bnMakeVao(m[1], bnInstBuf, 0)]);
  bnDL = bnKD.map(() => [{ start: 0, n: 0 }, { start: 0, n: 0 }]);
  bnCount = bnKD.map(() => 0);
  bnDyn = bnDD.map(k => {
    const m = [bnUpload(k.f(0)), bnUpload(k.f(1))], buf = gl.createBuffer(), data = new Float32Array(k.cap * 32);
    gl.bindBuffer(bnGLc.AB, buf); gl.bufferData(bnGLc.AB, data.byteLength, bnGLc.DD);
    return { m, buf, data, vao: [bnMakeVao(m[0], buf, 0), bnMakeVao(m[1], buf, k.cap * 64)], cap: k.cap, t: [[], [], []], n: 0, order: null, nh: 0, nl: 0 };
  });
  bnPuffBuf = gl.createBuffer(); gl.bindBuffer(bnGLc.AB, bnPuffBuf); gl.bufferData(bnGLc.AB, bnPuffData.byteLength, bnGLc.DD);
  bnPuffVao = gl.createVertexArray(); gl.bindVertexArray(bnPuffVao);
  for (let j = 0; j < 2; j++) { gl.enableVertexAttribArray(j); gl.vertexAttribPointer(j, 4, bnGLc.F, false, 32, j * 16); gl.vertexAttribDivisor(j, 1); }
  gl.bindVertexArray(null);
  bnSeedRng(777);
  bnZ = bnMakeZones();
  bnJobs = [];
  for (const z of bnZ) {
    for (let j = 0; j < z.jobs; j++) bnJobs.push(() => bnCluster(z));
    if (z.extra) bnJobs.push(...z.extra);
  }
  bnJobI = 0;
  bnReady = 1;
  bnWork(Math.max(bnINIT_MS - (performance.now() - t0), 20));
  bnStats.initMs = performance.now() - t0;
}
function benthDraw(t, dt) {
  if (!bnReady) return;
  // finish placement: a bigger slice while the world is still streaming in (loading screen), a small one after
  if (bnJobI < bnJobs.length) bnWork(typeof worldPct != 'undefined' && worldPct < 1 ? bnFRAME_MS * 2.5 : bnFRAME_MS);
  if (bnQ != QL) {
    if (bnProg) { gl.deleteProgram(bnProg); gl.deleteProgram(bnUProg); }
    bnQ = QL; bnProg = P(bnVS, bnFS); bnUProg = P(bnUVS, bnUFS); bnSig = null;
  }
  if (PB()) return;
  bnFrustum();
  bnSimulate(t, dt);
  bnCull();
  const pg = U(bnProg), R = bnRANGE[QL], uY = pg.l('bY'), uD = pg.l('bD'), uK = pg.l('bK'), uG = pg.l('bG'),
    set = (K, rf, h) => { gl.uniform1i(uY, K.m); gl.uniform1i(uD, K.d); gl.uniform4f(uK, K.sw, K.pl, K.sk, R * rf); gl.uniform4f(uG, K.sp, K.pu, h, bnLIGHT); };
  bnStats.tris = 0;
  for (let k = 0; k < bnKD.length; k++) {
    const dl = bnDL[k];
    if (!dl[0].n && !dl[1].n) continue;
    set(bnKD[k], bnTRF[bnKD[k].t], 0);
    for (let L = 0; L < 2; L++) if (dl[L].n) {
      gl.bindVertexArray(bnVao[k][L]); gl.drawElementsInstanced(4, bnMesh[k][L].n, bnGLc.US, 0, dl[L].n);
      bnStats.tris += bnMesh[k][L].tris * dl[L].n;
    }
  }
  for (let d = 0; d < 3; d++) {
    const D = bnDyn[d];
    if (!D.nh && !D.nl) continue;
    set(bnDD[d], bnDD[d].rf, d == 2 ? 1 : 0);
    if (D.nh) { gl.bindVertexArray(D.vao[0]); gl.drawElementsInstanced(4, D.m[0].n, bnGLc.US, 0, D.nh); bnStats.tris += D.m[0].tris * D.nh; }
    if (D.nl) { gl.bindVertexArray(D.vao[1]); gl.drawElementsInstanced(4, D.m[1].n, bnGLc.US, 0, D.nl); bnStats.tris += D.m[1].tris * D.nl; }
  }
  if (bnPuffs.length) {
    // additive puffs: no depth write, alpha untouched; restore the state contract afterwards
    gl.enable(3042); gl.depthMask(false); gl.blendFuncSeparate(1, 1, 0, 1);
    U(bnUProg); gl.bindVertexArray(bnPuffVao); gl.drawArraysInstanced(0, 0, 14, bnPuffs.length);
    gl.disable(3042); gl.depthMask(true);
  }
  gl.bindVertexArray(null);
}
