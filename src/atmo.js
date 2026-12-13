// ATMO — all shading and atmosphere for the v3 forward mesh renderer.
//
// Owns: the shared GLSL library ATMO (wave, caustics, depth palette, lit(), fog(), sky), the terrain material
// (TERR_VS / TERR_FS, compiled and drawn by world.js), the background (skyDraw), the water surface (seaDraw),
// the god-ray shafts (raysDraw) and the post pass (POST).
//
// Nothing here marches the scene. Occlusion comes from the baked light volume (vis / sdv, one 3D fetch each),
// detail from the tiling noise texture nz(). All scene shaders output linear HDR; only POST tonemaps.
//
// Naming: GLSL globals start with "a", JS globals with "at" (plus the contract names wave/caus/causC/lit/fog,
// TERR_VS/TERR_FS/POST, atmoInit/skyDraw/seaDraw/raysDraw, waveH). GLSL locals never start with g/w/l/b so they
// cannot shadow anything from GEO / world / life / benth.

// ================================================================================================================
// Shared GLSL library: prepended (after the host header and GEO) to BOTH stages of every program.
// Everything in here must be legal in a vertex shader: no dFdx/fwidth/discard/gl_FragCoord/o.
// ================================================================================================================
const ATMO = /*glsl*/`
// ---------------------------------------------------------------- tuning knobs
const float aFogK=.7;                       // water fog density multiplier (extinction per metre x this)
const float aHazeK=.0007;                   // aerial haze per metre above water
const float aCausGain=2.6;                  // caustic brightness on sunlit surfaces
const vec3 aSunAir=vec3(2.,1.85,1.6);       // direct sunlight above the water
const vec3 aLamp=vec3(.8,.95,1.)*1.5;       // diver headlamp colour / strength (scaled by submerged-ness uC.x)
const float aSeaR=680.;                     // radius of the sea grid when the camera is above water (m)
const vec2 aV=vec2(.3779,.3463);            // SUW.xz/SUW.y: xz shear per metre of height along the in-water sun

// ---------------------------------------------------------------- swell
// 4 analytic sines, |h| <= .48 — mirrored EXACTLY by waveH() in JS
float wave(vec2 p){return .22*sin(p.x*.19+p.y*.11+uT*.9)+.13*sin(p.y*.37-p.x*.23+uT*1.3)+.08*sin(p.x*.61+p.y*.52-uT*1.9)+.05*sin(p.x*.9-p.y*1.3+uT*2.6);}
// analytic gradient (d/dx, d/dz) of wave()
vec2 aWg(vec2 p){
float c1=cos(p.x*.19+p.y*.11+uT*.9),c2=cos(p.y*.37-p.x*.23+uT*1.3),c3=cos(p.x*.61+p.y*.52-uT*1.9),c4=cos(p.x*.9-p.y*1.3+uT*2.6);
return vec2(.0418*c1-.0299*c2+.0488*c3+.045*c4,.0242*c1+.0481*c2+.0416*c3-.065*c4);
}

// ---------------------------------------------------------------- depth palette & water optics
// in-scatter radiance by height: turquoise sunlit shallows -> teal/blue -> indigo -> midnight purple at -120 m
vec3 aP(float y){
float z=-y;
vec3 c=mix(vec3(.05,.52,.55),vec3(.012,.19,.34),smoothstep(3.,35.,z));
c=mix(c,vec3(.025,.045,.16),smoothstep(30.,75.,z));
return mix(c,vec3(.035,.012,.062),smoothstep(70.,120.,z));
}
// extinction per metre at height y: red dies first; in the deep green follows -> violet murk
vec3 aX(float y){return aFogK*mix(vec3(.05,.027,.023),vec3(.056,.042,.031),smoothstep(20.,90.,-y));}
// ambient light at height y (palette + a faint violet floor so the abyss never goes pitch black)
vec3 aA(float y){return aP(y)*.6+vec3(.012,.008,.03);}
// sunlight left after d metres of water column
vec3 aD(float d){return vec3(1.9,1.75,1.5)*exp(-d*vec3(.07,.022,.015));}
// in-scattered water colour seen along direction d at height y: brighter toward the surface, forward lobe toward the sun
vec3 aS(vec3 d,float y){
float c=max(dot(d,SUW),0.);
return aP(y)*(.68+.32*d.y+.7*pow(c,5.))+aD(max(-y,0.))*(.06*pow(c,24.));
}
// aerial haze colour (above water), warmer toward the sun
vec3 aHz(vec3 d){return mix(vec3(.74,.8,.86),vec3(.98,.86,.7),.4*pow(max(dot(d,SUN),0.),6.));}
// in-scatter of a water segment starting at s along d, dw metres long. Darkened where the sun cannot reach
// (caves: vis at the segment's representative point) and tinted by nearby coloured lights.
// skyDraw uses aInS(d,uP,1e4) under water, which is exactly what fog() converges to at infinity.
vec3 aInS(vec3 d,vec3 s,float dw){
vec3 m=s+d*(min(dw,30.)*.5);
return aS(d,m.y)*mix(.12,1.,vis(m))+glow(m)*.05;
}

// ---------------------------------------------------------------- caustics
// Two scrolling lookups of the tiling noise; the zero-sets of two independent differences form a moving web of
// crisp filaments. Projected along the in-water sun. Per-channel level offset = slight chromatic split.
// Measured on the host noise texture: mean ~.09, ~10% of the area in filaments (~.9), crossings ~2.5.
vec3 causC(vec3 p){
vec2 q=(p.xz-aV*p.y)*.075;
q+=.05*vec2(sin(q.y*9.+uT*.31),sin(q.x*8.-uT*.27));
vec4 c1=nz(q+uT*vec2(.009,.014)),c2=nz(q*1.17+vec2(.37,.61)-uT*vec2(.012,.006));
vec3 k=vec3(-.007,0.,.007);
vec3 e=exp(-abs(c1.r-c2.g+k)*50.)+exp(-abs(c1.g-c2.r+k)*50.);
return pow(e,vec3(1.5))*.9;
}
float caus(vec3 p){return dot(causC(p),vec3(.3333));}

// ---------------------------------------------------------------- lighting
// diver headlamp intensity at p (soft cone around the view direction, inverse-square-ish falloff)
vec3 aLampI(vec3 p){
vec3 dv=p-uP;
float r2=dot(dv,dv),cn=.3+.7*smoothstep(.6,.93,dot(dv*inversesqrt(r2+1e-4),uM[2]));
return aLamp*(uC.x*cn/(1.+.05*r2));
}
// light arriving at a point (particles, fish, kelp): sun x vis x caustics + depth-graded ambient + coloured lights + lamp
vec3 lit(vec3 p){
float dp=max(-p.y,0.),sb=step(p.y,wave(p.xz)),sv=vis(p);
vec3 sun=mix(aSunAir,aD(dp)*(.3+aCausGain*caus(p)*exp(-dp*.035)),sb)*sv;
vec3 amb=mix(vec3(.25,.33,.45),aA(p.y)*mix(.25,1.,sv),sb);
return sun*.75+amb+glow(p)+aLampI(p)*.5;
}
// same for a surface with normal n: wrapped N.L, hemisphere ambient, light-volume AO (sdv 2.2 m off the surface)
vec3 lit(vec3 p,vec3 n){
float dp=max(-p.y,0.),sb=step(p.y,wave(p.xz)),sv=vis(p+n*1.2);
float ao=mix(.35,1.,smoothstep(0.,2.2,sdv(p+n*2.2)));
vec3 sl=normalize(mix(SUN,SUW,sb));
float nw=clamp((dot(n,sl)+.25)/1.25,0.,1.);
vec3 sun=mix(aSunAir,aD(dp)*(.3+aCausGain*caus(p)*exp(-dp*.035)),sb)*sv*nw;
vec3 amb=mix(vec3(.25,.33,.45),aA(p.y)*mix(.2,1.,sv),sb)*(.6+.4*n.y)*ao;
return sun+amb+glow(p)*ao+aLampI(p)*max(dot(n,normalize(uP-p)),0.);
}

// ---------------------------------------------------------------- fog
// water part of a view segment: transmittance tw and in-scatter iw for dw metres from s along d.
// Forced to fully opaque at VIS so geometry melts into the background before it is culled.
void aFogW(vec3 s,vec3 d,float dw,out vec3 tw,out vec3 iw){
tw=exp(-dw*aX(s.y+d.y*min(dw,30.)*.5))*(1.-smoothstep(VIS*.72,VIS,dw));
iw=aInS(d,s,dw);
}
// full camera->p segment: splits it at the water surface (linear in water-relative height), fogs the submerged
// part with water, the part in air with light haze, in the right order. tr = transmittance, ins = added light.
void aFog2(vec3 p,out vec3 tr,out vec3 ins){
vec3 dv=p-uP;
float dl=length(dv)+1e-4;
vec3 d=dv/dl;
float ha=uP.y-wave(uP.xz),hb=p.y-wave(p.xz),dh=ha-hb;
float fx=clamp(ha/(abs(dh)<1e-5?1e-5:dh),0.,1.);     // where the segment crosses the surface (if it does)
float cw=step(ha,0.),pw=step(hb,0.);                  // camera / point under water
float fw=cw*pw+cw*(1.-pw)*fx+(1.-cw)*pw*(1.-fx);      // fraction of the segment that is under water
float dw=dl*fw,da=dl-dw;
vec3 s=uP+dv*((1.-cw)*(1.-fw));                       // start of the submerged part
vec3 tw,iw;
aFogW(s,d,dw,tw,iw);
float ta=exp(-da*aHazeK);
vec3 ia=aHz(d);
tr=tw*ta;
ins=mix(ia*(1.-ta)+ta*(1.-tw)*iw,iw*(1.-tw)+tw*(1.-ta)*ia,cw);
}
vec3 fog(vec3 c,vec3 p){vec3 tr,ins;aFog2(p,tr,ins);return c*tr+ins;}

// ---------------------------------------------------------------- sky dome (above water)
// zenith gradient, horizon haze, warm sun-side glow, high cirrus + self-shadowed low cumulus, sun halo + disc.
// 3 noise lookups.
vec3 aK(vec3 d){
float y=max(d.y,0.),s=max(dot(d,SUN),0.),m=smoothstep(0.,.18,y);
vec2 pr=d.xz/(y+.1);
vec3 c=mix(vec3(.5,.7,.9),vec3(.05,.2,.6),pow(y,.5));
c=mix(c,vec3(.93,.9,.86),.6*exp(-y*12.));
c+=vec3(1.,.62,.35)*(.3*pow(s,5.)*exp(-y*3.));
float ci=smoothstep(.52,.8,nz(pr*vec2(.018,.045)+uT*vec2(.0021,.0008)).r)*m;
c=mix(c,vec3(1.,.97,.94),ci*.5);
vec2 cu=pr*.055+uT*vec2(.0035,.002);
float k=nz(cu).g,ks=nz(cu+SUN.xz*.012).g;
float cv=smoothstep(.53,.7,k)*m;
float sh=clamp(.8-(ks-k)*6.,.25,1.15);
vec3 cc=mix(vec3(.34,.4,.52),vec3(1.06,1.,.94),sh)+vec3(1.,.75,.45)*(pow(s,8.)*.6);
c=mix(c,cc,cv*.92);
c+=vec3(1.,.85,.6)*((pow(s,6.)*.22+pow(s,90.)*.9)*(1.-cv*.7));
c+=vec3(1.,.95,.85)*(smoothstep(.9995,.9998,s)*30.*(1.-cv));
return c;
}

// ---------------------------------------------------------------- player foam rings
// x = radial slope (for normals), y = foam amount. A: burst ring spawned at the last surface crossing, expanding at
// 2.4 m/s; B: continuous bobbing rings while at the surface; C: splash crown right after the crossing.
vec2 aRing(vec2 xz){
float r=length(xz-uP.xz),s=uC.y,e=r-1.2-s*2.4,ph=r*6.-uT*3.5;
float ra=abs(uC.w)*exp(-s*.7)*smoothstep(-3.5,-.5,e)*(1.-smoothstep(-.3,.4,e));
float rb=exp(-abs(uP.y-wave(uP.xz))*1.2)*(1.-.6*uC.x)*(.5+.25*min(uC.z,2.))*exp(-r*.35)*smoothstep(0.,.8,r);
float rc=step(.5,abs(uC.w))*exp(-s*1.6)*(1.-smoothstep(.4,1.4+s*2.,r));
return vec2(.42*ra*cos(e*7.)+.15*rb*cos(ph),ra*pow(max(sin(e*7.),0.),3.)*1.3+rb*pow(max(sin(ph),0.),6.)*.5+rc*.9);
}
`;

// ================================================================================================================
// Terrain material (world.js compiles P(TERR_VS, TERR_FS) and draws its chunks with it).
// Vertex format (contract): loc 0 vec3 position; loc 1 vec4 normal (xyz); loc 2 vec4 = (material id/5, baked AO,
// cavity 0..1 with .5 = flat, pillar/architecture flag).
// Per vertex: light-volume AO (1 lv), fog transmittance + in-scatter (1 lv), glow().
// Per fragment: 4 noise fetches (biplanar x 2 scales) + 2 caustics = 6 nz, 1 lv (sun visibility).
// ================================================================================================================
const TERR_VS = /*glsl*/`
layout(location=0) in vec3 aIP;
layout(location=1) in vec4 aIN;
layout(location=2) in vec4 aIM;
out vec3 aqP;      // world position
out vec3 aqN;      // geometric normal
out vec4 aqM;      // material attributes as given
out vec3 aqT;      // fog transmittance camera -> vertex
out vec3 aqI;      // fog in-scatter camera -> vertex
out vec3 aqG;      // coloured light field glow()
out float aqO;     // coarse ambient occlusion from the light-volume distance
void main(){
vec3 p=aIP,n=aIN.xyz;
float nl=length(n);
n=nl>1e-3?n/nl:vec3(0.,1.,0.);
aqP=p;aqN=n;aqM=aIM;
aqO=mix(.35,1.,smoothstep(0.,2.2,sdv(p+n*2.2)));
aqG=glow(p);
vec3 tr,ins;
aFog2(p,tr,ins);
aqT=tr;aqI=ins;
gl_Position=proj(p);
}
`;

const TERR_FS = /*glsl*/`
in vec3 aqP;
in vec3 aqN;
in vec4 aqM;
in vec3 aqT;
in vec3 aqI;
in vec3 aqG;
in float aqO;
const float aSc=.0625,aSf=.3;   // noise scales: coarse = 16 m tile (crags, patches), fine = 3.3 m tile (pits, grit)
void main(){
vec3 p=aqP,ng=normalize(aqN);
vec3 dv=p-uP;
float dist=length(dv);
vec3 vd=dv/max(dist,1e-4),vw=-vd;          // view direction (eye -> p), and toward the eye
// ---- material weights (the id is interpolated across material borders: tent weights sum to 1)
float mt=aqM.x*5.;
float mS=clamp(1.-abs(mt),0.,1.),mR=clamp(1.-abs(mt-1.),0.,1.),mM=clamp(1.-abs(mt-2.),0.,1.),
mC=clamp(1.-abs(mt-3.),0.,1.),mB=clamp(1.-abs(mt-4.),0.,1.);

// ---- biplanar projection: the two planes most facing the normal (the dropped plane always has weight 0, so
// switching planes is seamless). Explicit gradients keep mip selection correct across the switches.
vec3 an=abs(ng),dpx=dFdx(p),dpy=dFdy(p);
vec2 u1,u2,x1,y1,x2,y2;
vec3 e1u,e1v,e2u,e2v;
float t1,t2;
if(an.x<=an.y&&an.x<=an.z){
u1=p.xz;x1=dpx.xz;y1=dpy.xz;e1u=vec3(1.,0.,0.);e1v=vec3(0.,0.,1.);t1=an.y-an.x;
u2=p.xy;x2=dpx.xy;y2=dpy.xy;e2u=vec3(1.,0.,0.);e2v=vec3(0.,1.,0.);t2=an.z-an.x;
}else if(an.y<=an.z){
u1=p.zy;x1=dpx.zy;y1=dpy.zy;e1u=vec3(0.,0.,1.);e1v=vec3(0.,1.,0.);t1=an.x-an.y;
u2=p.xy;x2=dpx.xy;y2=dpy.xy;e2u=vec3(1.,0.,0.);e2v=vec3(0.,1.,0.);t2=an.z-an.y;
}else{
u1=p.zy;x1=dpx.zy;y1=dpy.zy;e1u=vec3(0.,0.,1.);e1v=vec3(0.,1.,0.);t1=an.x-an.z;
u2=p.xz;x2=dpx.xz;y2=dpy.xz;e2u=vec3(1.,0.,0.);e2v=vec3(0.,0.,1.);t2=an.y-an.z;
}
t1*=t1;t2*=t2;
float tn=1./(t1+t2+1e-6);
t1*=tn;t2*=tn;
// [nz 1-4]
vec4 c1=textureGrad(uN,u1*aSc,x1*aSc,y1*aSc),c2=textureGrad(uN,u2*aSc+.5,x2*aSc,y2*aSc);
vec4 f1=textureGrad(uN,u1*aSf+.25,x1*aSf,y1*aSf),f2=textureGrad(uN,u2*aSf+.75,x2*aSf,y2*aSf);
vec4 cN=c1*t1+c2*t2,fN=f1*t1+f2*t2;                 // blended channels: r,g fbm, b smooth noise, a cellular
// fbm values used as slopes in each plane -> world-space perturbation vectors
vec3 pc=t1*((c1.r-.5)*e1u+(c1.g-.5)*e1v)+t2*((c2.r-.5)*e2u+(c2.g-.5)*e2v);
vec3 pf=t1*((f1.r-.5)*e1u+(f1.g-.5)*e1v)+t2*((f2.r-.5)*e2u+(f2.g-.5)*e2v);
// high-frequency detail fades out with distance (no shimmer)
float fdF=1.-smoothstep(22.,42.,dist),fdC=1.-smoothstep(70.,120.,dist);
float kC=(.5*mS+2.2*mR+.5*mM+2.4*mC+1.4*mB)*fdC,kF=(.4*mS+1.5*mR+.6*mM+1.8*mC+.8*mB)*fdF;
vec3 pert=pc*kC+pf*kF;

float up=smoothstep(.35,.85,ng.y),dn=smoothstep(.3,.75,-ng.y),cav=aqM.z;
// ---- sand ripples (analytic, up-facing sand only)
float rph=dot(p.xz,vec2(2.1,1.3))+9.*(cN.r-.5)+.6*sin(p.x*.37+p.z*.21),rip=sin(rph);
pert+=vec3(2.1,0.,1.3)*(cos(rph)*.07*mS*smoothstep(.5,.9,ng.y)*fdF);

// ---- ruin masonry: running-bond blocks (2.5 x 1.25 x 2.5 m), seams, bevels, chips, runes
float seam=1.,runeD=1.,runeJ=0.,chip=0.;
vec3 kb=vec3(0.);
if(mM>.01){
float cy=floor(p.y*.8+.5);
vec3 qb=vec3(p.x*.4,p.y*.8,p.z*.4)+vec3(cy*.5,.5,cy*.5);
vec3 mf=fract(qb);
kb=floor(qb);
vec3 md=(.5-abs(mf-.5))/vec3(.4,.8,.4);            // metres to the nearest block face, per axis
vec3 inPl=1.-smoothstep(.5,.8,an);                  // only axes lying in the face produce visible seams
pert-=sign(mf-.5)*(1.-smoothstep(0.,.12,md))*inPl*(.35*mM*fdC);   // chamfered edges
md+=(1.-inPl)*9.;
seam=min(md.x,min(md.y,md.z));
chip=smoothstep(.55,.7,fN.r)*(1.-smoothstep(0.,.18,seam));
// runes: hall pillars (x=+-3.8, z=4+8k, band y -28..-22) and a band on the ruin walls around y=-27.2
vec2 pq=vec2(abs(p.x)-3.8,mod(p.z,8.)-4.);
float onPil=step(.5,aqM.w)*step(length(pq),1.1)*step(abs(p.z-38.),66.)*step(abs(p.x),5.);
// one glyph evaluation only (pillar wrap or wall band), and none outside the rune bands
bool pil=onPil>.5;
float band=pil?step(3.,abs(p.y+25.)):step(1.,abs(p.y+27.2));
runeD=band>.5?1.:gY(pil?vec2(atan(pq.y,-pq.x)*.6366,p.y):vec2(p.x+p.z,p.y));
runeJ=mix(floor((p.x+p.z)*.125),floor(p.z*.125),onPil);
}
float rn=(1.-smoothstep(.012,.04,runeD))*mM,halo=exp(-runeD*30.)*mM;

// ---- final normal
vec3 n=normalize(ng-(pert-ng*dot(pert,ng)));

// ---- albedo
float crk=1.-smoothstep(0.,.035,abs(cN.r-.5));                    // crack / vein network (iso-line of the fbm)
vec3 alg=vec3(.16,.34,.1)*(.7+.6*fN.g);                            // algae / moss
vec3 cor=mix(mix(vec3(.95,.32,.52),vec3(.55,.2,.72),smoothstep(.35,.65,cN.b)),vec3(1.,.5,.15),smoothstep(.6,.78,cN.g)); // coralline pink/purple/orange
float encr=smoothstep(.48,.6,cN.g+.25*(fN.r-.5));                 // encrustation coverage
float pbn=(1.-smoothstep(.08,.16,fN.a))*step(.55,fract(fN.b*7.3));  // pale barnacle specks at cell centres
// sand: rippled, mottled, algae tufts
vec3 cSa=vec3(.78,.7,.54)*(.75+.35*cN.r)*(.9+.1*rip);
cSa=mix(cSa,alg,.55*smoothstep(.62,.75,cN.g));
// rock: dark stone, algae on top faces, coralline patches, barnacles, darkening toward basalt in the deep
vec3 cRo=vec3(.3,.26,.23)*(.6+.8*cN.r);
cRo=mix(cRo,alg,up*smoothstep(.45,.62,cN.b)*.85);
cRo=mix(cRo,cor*(.55+.5*fN.r),encr*.55);
cRo=mix(cRo,vec3(.86,.83,.76),pbn*.8);
cRo=mix(cRo,vec3(.09,.075,.12)*(.7+.6*cN.r),.7*clamp(-.025*(p.y+45.),0.,1.));
// masonry: per-block tint, dark mortar, chips, moss on tops, crust, carved rune grooves
vec3 cMa=vec3(.52,.53,.47)*(.7+.25*h3(kb)+.3*(cN.r-.5))*(.45+.55*smoothstep(0.,.1,seam));
cMa*=1.-.45*chip;
cMa=mix(cMa,alg*.9,up*smoothstep(.45,.62,cN.g)*.9);
cMa=mix(cMa,cor*.8,.5*encr*smoothstep(.55,.7,cN.b));
cMa*=1.-.5*rn;
// coral cave: vividly encrusted
vec3 cCo=mix(vec3(.32,.25,.27)*(.6+.8*cN.r),cor*(.6+.6*fN.r),.5+.5*encr);
cCo=mix(cCo,vec3(.95,.9,.82),pbn);
cCo=mix(cCo,alg,up*.4*smoothstep(.5,.65,cN.b));
// abyss basalt: near-black, faintly purple
vec3 cBa=vec3(.07,.06,.09)*(.7+.6*cN.r+.4*fN.g);
vec3 alb=cSa*mS+cRo*mR+cMa*mM+cCo*mC+cBa*mB;
// edge wear on convex ridges
alb*=1.+.25*smoothstep(.45,.15,cav);

// ---- occlusion: baked AO x cavity x light-volume AO x fine pits
float ao=aqM.y*mix(1.,.45,smoothstep(.55,.95,cav))*aqO*(.72+.28*smoothstep(.3,.5,fN.r));

// ---- lighting
float sb=step(p.y,wave(p.xz)),dp=max(-p.y,0.);
vec3 sl=normalize(mix(SUN,SUW,sb));
float sv=vis(p+ng*1.2);                                                 // [lv 1] sun visibility
vec3 cs=causC(p);                                                       // [nz 5-6] caustics
float cf=exp(-dp*.03)*(1.-smoothstep(45.,90.,dist));
vec3 sunC=mix(aSunAir,aD(dp)*(.32+aCausGain*mix(vec3(.09),cs,cf)*exp(-dp*.035)),sb)*sv;
float ndl=dot(n,sl),nw=clamp((ndl+.25)/1.25,0.,1.);
vec3 amb=mix(vec3(.25,.33,.45),aA(p.y)*mix(.2,1.,sv),sb)*(.55+.45*n.y);
vec3 hl=aLampI(p);
vec3 col=alb*(sunC*nw+amb*ao+aqG*(ao*.6)+hl*max(dot(n,vw),0.));

// ---- wet specular: sun + headlamp glints, sparkling grains
float spk=.25*mS+.35*mR+.2*mM+.45*mC+.9*mB,shn=mix(30.,90.,mB);
float spa=1.+5.*smoothstep(.8,.9,fN.b)*fdF;
vec3 hv=normalize(sl+vw);
col+=spk*spa*ao*(sunC*(pow(max(dot(n,hv),0.),shn)*step(0.,ndl))+hl*pow(max(dot(n,vw),0.),shn*.6));
// shell grit on sand twinkles as the view moves
float grit=(1.-smoothstep(.04,.09,fN.a))*step(.72,fract(dot(vd,vec3(31.,17.,23.))+fN.r*9.))*mS*fdF;
col+=grit*(sunC+hl)*.8;

// ---- emissive
float fv=1.-max(dot(n,vw),0.);
vec3 iri=.65+.45*cos(6.2832*(fv*1.2+vec3(0.,.33,.67))+p.y*.5+uT*.4);   // thin-film hue shift with view angle
// bioluminescent flora: patches on floors and in ceiling cracks, brightest in dim tunnels; per-patch pulse
float dim=1.-smoothstep(.2,.7,sv);
float pat=smoothstep(.63,.71,cN.r*.6+cN.b*.4+.15*(fN.g-.5));
float flo=pat*(up+dn*smoothstep(.5,.8,cav+crk*.4))*(.2+.8*dim)*(1.-.5*mS);
float hue=fract(cN.b*2.3+p.y*.05);
vec3 flc=mix(mix(vec3(.1,.9,1.),vec3(.3,1.,.35),smoothstep(.3,.5,hue)),vec3(.7,.3,1.),smoothstep(.6,.8,hue));
vec3 em=flc*(flo*(.3+1.4*pow(.5+.5*sin(uT*1.3+cN.r*18.),2.))*.9)*iri;
// glowing veins along the crack network, fed by nearby landmark / grotto / abyss light
em+=aqG*(crk*(.8+.4*sin(uT*.9+cN.g*12.))*1.1*(mR+mC+mB+mM*.3))*iri;
// runes (alternating cyan / violet every 8 m, gently pulsing) + faint glowing masonry seams
vec3 rc=mix(vec3(.15,.85,1.),vec3(.6,.25,1.),mod(runeJ,2.));
em+=rc*((2.6*rn+.35*halo)*(.75+.25*sin(uT*2.+runeJ))+.12*mM*(1.-smoothstep(0.,.05,seam)));
// abyss basalt: violet rim light
em+=vec3(.45,.12,1.)*(mB*pow(fv,3.)*(.35+.8*clamp((-80.-p.y)*.03,0.,1.)));
col+=em;

o=vec4(col*aqT+aqI,1.);
}
`;

// ================================================================================================================
// Background: under water the fog in-scatter for each view ray; above water the sky dome, or the deep-water colour
// (plus the Fresnel sky beyond the sea grid) for rays looking down. Drawn first, no depth write.
// ================================================================================================================
const AT_SKY_FS = /*glsl*/`
void main(){
vec3 d=ray(v),a=uP+d*.3;
float sub=step(a.y,wave(a.xz));                         // this pixel looks out from under the water
vec3 rf=vec3(d.x,abs(d.y),d.z);
vec3 sk=aK(rf);
// looking down from the air: the limit of fog() for an infinitely deep point
float hc=max(uP.y-wave(uP.xz),.01),th=min(hc/max(-d.y,1e-4),1e4),ta=exp(-th*aHazeK);
vec3 deep=aHz(d)*(1.-ta)+ta*aInS(d,uP+d*th,1e4);
// beyond the sea grid: continue its composite (Fresnel sky over the deep colour, hazed)
float fr=.02+.98*pow(1.-abs(d.y),5.);
float fa=smoothstep(aSeaR*.9,aSeaR,th*length(d.xz));
vec3 sea=mix(deep,ta*fr*sk+fr*(1.-ta)*aHz(d)+(1.-fr)*deep,fa);
vec3 air=mix(sk,sea,step(d.y,0.));
o=vec4(mix(air,aInS(d,uP,1e4),sub),1.);
}
`;

// ================================================================================================================
// Water surface: camera-centred radial grid generated from gl_VertexID (quadratic ring spacing: centimetres at the
// camera, metres far out), displaced by wave(). aSq = (rings, segments, radius, camera submerged 0/1).
// ================================================================================================================
const AT_SEA_VS = /*glsl*/`
uniform vec4 aSq;
out vec3 asP;
void main(){
int ns=int(aSq.y+.5);
int qi=gl_VertexID/6,k=gl_VertexID-qi*6;
int ri=qi/ns,sj=qi-ri*ns;
int di=(k==1||k==2||k==4)?1:0,dj=(k==2||k==4||k==5)?1:0;
float f=float(ri+di)/aSq.x,r=aSq.z*f*f,an=float(sj+dj)*6.2831853/aSq.y;
vec2 xz=uP.xz+r*vec2(cos(an),sin(an));
// local grid spacing: fade the displacement where the grid is too coarse for the swell (no aliasing / swimming)
float sp=max(2.*aSq.z*f/aSq.x,r*6.2831853/aSq.y);
asP=vec3(xz.x,wave(xz)*(1.-smoothstep(1.5,7.,sp)),xz.y);
gl_Position=proj(asP);
}
`;

const AT_SEA_FS = /*glsl*/`
uniform vec4 aSq;
in vec3 asP;
void main(){
vec3 p=asP,dv=p-uP;
float dist=length(dv);
vec3 d=dv/max(dist,1e-4);
// ---- normal: analytic swell + two scrolling noise slope fields (fine ripples) + the player's rings
vec2 sw=aWg(p.xz)*(1.-smoothstep(250.,600.,dist));
float rf=exp(-dist*.025);
vec4 r1=nz(p.xz*.045+uT*vec2(.011,.004)),r2=nz(p.xz*.13-uT*vec2(.006,.017));
vec2 sl=sw+((r1.rg-.5)*.7+(r2.gr-.5)*.45)*rf;
vec2 rg=aRing(p.xz),rd=p.xz-uP.xz;
sl+=rg.x*rd/max(length(rd),1e-3);
vec3 n=normalize(vec3(-sl.x,1.,-sl.y));
float above=1.-aSq.w;
// ---- from above: reflection
vec3 rr=reflect(d,n);
rr.y=abs(rr.y);
float frA=.02+.98*pow(1.-clamp(abs(dot(n,d)),0.,1.),5.);
// ---- from below: Snell's window (refraction into the air) or total internal reflection
vec3 nd=-n,tr=refract(d,nd,1.33);
float tir=step(dot(tr,tr),.5);
float ci=clamp(-dot(d,nd),0.,1.),ct=clamp(dot(tr,n),0.,1.);
float frB=mix(.02+.98*pow(1.-min(ci,ct),5.),1.,tir);
vec3 sd=above>.5?rr:(tir>.5?vec3(0.,1.,0.):normalize(tr));
vec3 sk=aK(sd);
float sg=pow(max(dot(sd,SUN),0.),900.)*60.*(1.-tir*(1.-above));   // sun glitter on ripple facets
// ---- foam: where rock meets the surface (light-volume distance ~0) + player rings / splash crown
float sv0=sdv(p);
float sh=1.-smoothstep(.2,3.,sv0);
float ff=r1.b*.6+(1.-r2.a)*.55;
float fo=clamp(sh*smoothstep(.55,.85,ff+sh*.35+.12*sin(uT*1.4-sv0*2.5))+rg.y*(.45+.8*r1.b),0.,1.);
if(above>.5){
// premultiplied: Fresnel sky + glitter over the already drawn (and fogged) underwater scene, plus a faint
// subsurface teal glow; alpha = how much of the underwater scene is hidden
vec3 src=frA*(sk+sg)+(1.-frA)*vec3(.0,.05,.06)*(.4+.6*max(dot(n,SUN),0.));
float al=frA;
src=mix(src,vec3(.85,.9,.95)*1.1,fo);
al=mix(al,1.,fo);
float ta=exp(-dist*aHazeK);
src=ta*src+al*(1.-ta)*aHz(d);
float ed=1.-smoothstep(aSeaR*.9,aSeaR,length(rd));
o=vec4(src*ed,al*ed);
}else{
// opaque from below: sky through the window (with glitter), the deep in-scatter mirrored outside it
vec3 deep=aInS(reflect(d,nd),p,1e4);
vec3 c=mix((sk+sg*.5)*(1.-frB)+frB*deep,deep,tir);
c=mix(c,vec3(.45,.7,.75)*(.5+.5*(1.-tir)),fo*.8);
vec3 tw,iw;
aFogW(uP,d,dist,tw,iw);
o=vec4(c*tw+iw,1.);
}
}
`;

// ================================================================================================================
// God rays: camera-facing ribbons around the SUW axis on a world-anchored jittered lattice (instanced, 4 verts each).
// aRq = (lattice size K, cell size m, lattice centre x, z); aRl = (base shaft length m, global strength).
// ================================================================================================================
const AT_RAY_VS = /*glsl*/`
uniform vec4 aRq;
uniform vec2 aRl;
out vec3 arP;      // world position
out vec2 arU;      // x across the shaft -1..1, y along it 0 (surface) .. 1 (tip)
out vec3 arH;      // x per-shaft seed, y weight, z length (m)
void main(){
int kk=int(aRq.x+.5),id=gl_InstanceID;
int iz=id/kk,ix=id-iz*kk;
vec2 ce=floor(aRq.zw/aRq.y)+vec2(float(ix),float(iz))-floor(aRq.x*.5);
float hA=h2(ce+.31),hB=h2(ce*1.73+11.2),hC=h2(ce*.71+27.9),hD=h2(ce*2.39+5.7);
vec2 top=(ce+.1+.8*vec2(hA,hB))*aRq.y;                 // jittered shaft top in this lattice cell
float sl=aRl.x*(.75+.5*hC),hw=.6+1.5*hB*hD;            // length, half width
float rim=aRq.y*(aRq.x*.5-1.);
// fade toward the lattice rim (continuous as the camera moves: no popping), ~20% of cells empty
float wt=(1.-smoothstep(.45,1.,length(top-aRq.zw)/rim))*step(.2,hD)*(.6+.8*hA);
float sd=float(gl_VertexID&1)*2.-1.,al=float(gl_VertexID>>1);
vec3 tp=vec3(top.x,-.25,top.y),mid=tp-SUW*(sl*.5);
vec3 sx=cross(SUW,mid-uP);
float sn=length(sx);
sx=sn>1e-3?sx/sn:uM[0];
vec3 p=tp-SUW*(sl*al)+sx*(hw*sd);
arP=p;arU=vec2(sd,al);arH=vec3(hC*7.31+hA*3.7,wt,sl);
gl_Position=(wt>.001&&length(mid-uP)<VIS*.8+sl*.5)?proj(p):vec4(2.,2.,2.,1.);
}
`;

const AT_RAY_FS = /*glsl*/`
uniform vec2 aRl;
in vec3 arP;
in vec2 arU;
in vec3 arH;
void main(){
vec3 p=arP,dv=p-uP;
float dist=length(dv);
vec3 d=dv/max(dist,1e-4);
float sd=arU.x,al=arU.y;
// streaks: noise stretched along the shaft and drifting; a second lookup flickers across the width over time
float st=nz(vec2(sd*.2+arH.x,al*arH.z*.0008-uT*.003)).r;
float fl=nz(vec2(sd*.15-arH.x*1.3,uT*.05+arH.x)).b;
float k=smoothstep(.38,.72,st)*(.5+fl);
float ed=1.-sd*sd;
ed*=ed;
float ends=smoothstep(0.,.1,al)*(1.-smoothstep(.4,1.,al));
float cs=max(dot(d,SUW),0.);
float ph=.22+1.4*pow(cs,4.)+1.2*pow(cs,20.);             // much stronger looking toward the sun
float sv=vis(p);                                         // cut by rock, pours through the Oculus / cave mouths
float fd=smoothstep(1.,7.,dist)*(1.-smoothstep(VIS*.35,VIS*.75,dist));
vec3 tr=exp(-dist*aX(p.y));
vec3 c=aD(max(-p.y,0.))*mix(vec3(1.),aP(p.y)*2.2,.4);
o=vec4(c*tr*(k*ed*ends*ph*sv*fd*arH.y*aRl.y*mix(.3,1.,uC.x)),0.);
}
`;

// ================================================================================================================
// Post pass (canvas): lens effects, chromatic aberration, bloom, meniscus, vignette, filmic tonemap, split-tone, dither.
// main.js compiles P(FVS, 'in vec2 v;' + POST); reads the HDR scene from uS.
// ================================================================================================================
const POST = /*glsl*/`
const float aExpo=1.1;     // exposure
vec3 aTone(vec3 c){c=max(c,0.)*aExpo;return clamp(c*(2.51*c+.03)/(c*(2.43*c+.59)+.14),0.,1.);}
void main(){
vec2 rs=vec2(textureSize(uS,0)),q=v,dx=vec2(0.);
vec3 d=ray(v),a=uP+d*.3;
// hh<0: this pixel looks out from under the water (same test as skyDraw)
float hh=a.y-wave(a.xz),u=step(hh,0.),ar=uR.x/uR.y,hi=0.;
float sW=step(.5,uC.w)*clamp(1.-uC.y/2.5,0.,1.);       // just surfaced
float sB=step(uC.w,-.5)*clamp(1.-uC.y,0.,1.);          // just dived
if(sW>0.){
// water sheet draining down the lens with a wobbly meniscus edge
float e=1.25-uC.y*.6+.04*sin(v.x*17.+uT*2.)+.02*sin(v.x*41.),k=e-v.y;
// rivulets: one per random column, a drop head sliding down with a lensing trail above it
float cl=floor(v.x*16.),hn=h1(cl),f=fract(v.x*16.)-.5-.2*sin(v.y*8.+hn*40.),y=v.y-1.1+uC.y*(.35+.5*hn),m=step(.4,hn);
vec2 dp=vec2(f,y*16./ar);
float t=(1.-smoothstep(.24,.32,length(dp)))*m;
dx=step(0.,k)*.01*vec2(sin(v.y*37.+v.x*9.+uT*3.),cos(v.x*29.-v.y*13.-uT*2.))+vec2(0.,1.5*k*exp(-k*k*2500.));
dx.x+=m*f*(1.-smoothstep(.03,.12,abs(f)))*step(0.,y)*exp(-min(y,4.)*2.)*.06;
dx=(dx-dp*t*.08)*sW;
hi=t*(1.-smoothstep(0.,.12,length(dp-vec2(-.08,.1))))*sW;
}
if(sB>0.){
// burst of rising bubbles that refract the view
for(int i=Z0;i<2;i++){
float z=7.+float(i)*6.;
vec2 pp=vec2(v.x*ar,v.y-uC.y*(.5+float(i)*.3))*z,ce=floor(pp),fp=fract(pp)-.5-(vec2(h2(ce),h2(ce+5.))-.5)*.4;
float rr=.12+.2*h2(ce+9.),rl=length(fp),mm=(1.-smoothstep(rr-.05,rr,rl))*step(.3,h2(ce+3.))*sB;
dx+=fp*mm*.25/z;
hi+=mm*(1.-smoothstep(0.,.04,abs(rl-rr+.03)))*.6;
}
}
// subtle underwater wobble + chromatic aberration (stronger under water)
q+=dx+u*.0022*vec2(sin(v.y*31.+uT*1.7),cos(v.x*23.+uT*1.3));
vec2 e=(q-.5)*(.0015+u*.005)+dx*.3;
vec3 c=vec3(texture(uS,q+e).r,texture(uS,q).g,texture(uS,q-e).b);
// 8-tap bloom of bright HDR values (two rings, 3 and 8.5 scene pixels)
vec3 sm=vec3(0.);
for(int i=Z0;i<4+4*(Q/2);i++){
float an=float(i)*1.5708+(i<4?.39:1.18),rr=i<4?3.:8.5;
sm+=max(texture(uS,q+vec2(cos(an),sin(an))*rr/rs).rgb-.85,0.)*(i<4?1.:.7);
}
c+=sm*.06;
// meniscus line where the waterline crosses the lens, droplet / bubble highlights
c+=vec3(.5,.8,.8)*(1.-smoothstep(0.,.008,abs(hh)))+hi*vec3(.7,.85,.9);
// vignette
c*=1.-dot(q-.5,q-.5)*(.45+u*.65);
c=pow(aTone(c),vec3(.4545));
// gentle split-tone: purple shadows, teal highlights (pure black untouched)
float yl=dot(c,vec3(.3,.59,.11));
c+=(vec3(.03,-.012,.05)*(1.-yl)+vec3(-.02,.02,.012)*yl)*min(yl*6.,1.);
o=vec4(c+(h2(v*uR+uT)-.5)/255.,1.);
}
`;

// ================================================================================================================
// JS
// ================================================================================================================

// JS mirror of GLSL wave() — same constants.
function waveH(x, z, t) {
  return .22 * Math.sin(x * .19 + z * .11 + t * .9) + .13 * Math.sin(z * .37 - x * .23 + t * 1.3) +
    .08 * Math.sin(x * .61 + z * .52 - t * 1.9) + .05 * Math.sin(x * .9 - z * 1.3 + t * 2.6);
}

const AT_RAY_GAIN = .16;          // god-ray strength
const AT_SEA_RINGS = [40, 56, 72], AT_SEA_SEGS = [64, 96, 128];   // sea grid resolution by quality
const AT_RAY_K = [5, 7, 9];       // god-ray lattice K x K = 25 / 49 / 81 shafts by quality
let atSky = 0, atSea = 0, atRay = 0, atQ = -1;

// (Re)build this module's programs whenever the quality level changes. Compiles in the background (see PB()).
function atBuild() {
  if (atQ === QL) return;
  atQ = QL;
  for (const p of [atSky, atSea, atRay]) if (p) gl.deleteProgram(p);
  atSky = P(FVS, 'in vec2 v;' + AT_SKY_FS);
  atSea = P(AT_SEA_VS, AT_SEA_FS);
  atRay = P(AT_RAY_VS, AT_RAY_FS);
}
function atmoInit() { atBuild(); }

// Background. State on entry/exit: depth test on, depth mask on, blend off — we only drop the depth mask meanwhile.
function skyDraw(t) {
  atBuild();
  if (PB()) return;
  gl.depthMask(false);
  gl.bindVertexArray(fvao);
  U(atSky);
  gl.drawArrays(4, 0, 3);
  gl.depthMask(true);
}

// Water surface. Premultiplied blending (ONE, ONE_MINUS_SRC_ALPHA): from above it is translucent (no depth write),
// from below it is opaque (alpha 1, depth written so particles above the surface are hidden).
function seaDraw(t) {
  atBuild();
  if (PB()) return;
  const x = cam.p[0], y = cam.p[1], z = cam.p[2];
  if (y < -140) return;                                  // surface is beyond the fog
  const sub = y < waveH(x, z, t), rings = AT_SEA_RINGS[QL], segs = AT_SEA_SEGS[QL];
  const radius = sub ? Math.max(30, Math.sqrt(Math.max(140 * 140 - y * y, 0)) + 10) : 680;   // 680 = aSeaR
  gl.enable(3042); gl.blendFunc(1, 771);
  gl.depthMask(sub);
  gl.bindVertexArray(fvao);
  U(atSea);
  gl.uniform4f(atSea.l('aSq'), rings, segs, radius, sub ? 1 : 0);
  gl.drawArrays(4, 0, rings * segs * 6);
  gl.depthMask(true); gl.disable(3042);
}

// God rays: additive, depth-tested, no depth write.
function raysDraw(t) {
  atBuild();
  if (PB()) return;
  const y = cam.p[1];
  if (y < -100) return;                                  // no shafts reach the abyss
  const K = AT_RAY_K[QL], cell = 64 / K,
    len = Math.min(60, Math.max(32, -y * 1.15 + 8)),
    // centre the lattice on the point of the surface that lies "up-sun" of the camera, so shafts surround it
    dd = Math.min(Math.max(-y, 0), len * .75);
  gl.enable(3042); gl.blendFunc(1, 1);
  gl.depthMask(false);
  gl.bindVertexArray(fvao);
  U(atRay);
  gl.uniform4f(atRay.l('aRq'), K, cell, cam.p[0] + .3779 * dd, cam.p[2] + .3463 * dd);
  gl.uniform2f(atRay.l('aRl'), len, AT_RAY_GAIN);
  gl.drawArraysInstanced(5, 0, 4, K * K);
  gl.depthMask(true); gl.disable(3042);
}
