// LIFE v3 — midwater life for the forward-rendered mesh renderer.
//   pass 0 (opaque):  kelp groves, seagrass meadows, boid fish (schools / reef clouds / solitary), mantas + stingrays, sea turtles
//   pass 1 (blended): jellyfish bells (alpha), jelly tentacles (additive), bubble streams, marine snow, glow spores, plankton
// Meshes are generated in vertex shaders from gl_VertexID (no vertex buffers); only per-instance data is uploaded.
// All shaders output LINEAR HDR colour, already fogged with fog(). Nothing is ever placed above y = -0.8.
// Tuning knobs: lfSP (fish species table), lfJelly (jelly placement), lfKelp / lfGrass (planting), lfCnt (per-quality counts).

// ---------------------------------------------------------------------------------------------------------------
// shared GLSL helpers.  lfG goes in front of vertex shaders only; lfH (sun colour) in front of fragment shaders.
const lfG = /*glsl*/`
vec2 lg(int i,int n){int q=i/6,c=i%6;return vec2(float(q%n+int(c==1||c==3||c==4)),float(q/n+int(c==2||c>3)));}
bool lcull(vec3 c,float r,float md){
vec3 d=(c-uP)*uM;float a=uR.x/uR.y;
return length(d)>md+r||d.z<-r||abs(d.x)>d.z*F*a+r*1.7||abs(d.y)>d.z*F+r*1.7;}
`,
lfH = /*glsl*/`
vec3 lsun(float y){return vec3(1.9,1.75,1.5)*exp(-max(-y,0.)*vec3(.07,.022,.015));}
`,
// ---- kelp: 7-segment triangle strip (16 verts / blade), midrib shaded in the fragment stage, air bladders as width bulges.
// lI = root xyz, height. Instances are compacted in JS (near + in view only), so per-blade randoms hash the root position.
lfKV = /*glsl*/`
layout(location=0)in vec4 lI;
out vec3 lp,ln;
out vec4 lq;
void main(){
float H=lI.w,id=lI.x*7.13+lI.z*3.71,r=h1(id),r2=h1(id+.37),r3=h1(id*1.7+.11);
int vi=gl_VertexID;
float k=float(vi/2)/7.,s=float(vi%2)*2.-1.,y=k*H;
float e=lI.x*.31+lI.z*.37+r*6.,n=r*6.2832,w=n+y*.4+sin(uT*.5+e)*.6;
vec3 Rv=vec3(cos(w),0.,sin(w)),N0=vec3(-sin(w),0.,cos(w));
vec2 sw=vec2(sin(uT*.7+e+y*.35)+.5*sin(uT*1.3+e*1.7+y*.8),cos(uT*.6+e*1.3+y*.3)+.5*sin(uT*1.1+e+y*.7))*.1+vec2(.25,.1)*(1.+.5*sin(uT*.2+lI.x*.05));
float bl=pow(max(sin(y*2.3+r3*6.2832),0.),10.)*step(.3,k)*step(.35,r2);
float hw=(.2+.22*r3)*(.35+.65*sin(min(k*5.,1.)*1.5708))*(1.-.7*k*k)*(1.+.7*bl);
vec3 p=lI.xyz;
p.xz+=sw*k*k*H+vec2(cos(n),sin(n))*k*(.3+.8*r2);
p+=Rv*(s*hw)+N0*(sin(y*2.7-uT*1.6+e)*.09*s*k+bl*.1);
p.y+=y;
lp=p;ln=normalize(N0+Rv*(s*.9));lq=vec4(k,s,r,bl);
gl_Position=proj(p);}
`,
lfKF = /*glsl*/`
in vec3 lp,ln;
in vec4 lq;
void main(){
vec3 V=normalize(uP-lp),n=normalize(ln);
if(dot(n,V)<0.)n=-n;
float k=lq.x,s=lq.y,rib=1.-smoothstep(0.,.18,abs(s)),m=nz(vec2(k*2.5,lq.z*7.+s*.3)).r;
vec3 c=mix(vec3(.05,.065,.012),vec3(.52,.46,.08),k*k*(.5+.7*lq.z));
c*=.75+.5*m;
c*=1.-.18*(.5+.5*sin(k*70.+abs(s)*16.));
c=mix(c,vec3(.45,.4,.08),rib*.55);
c=mix(c,vec3(.8,.55,.12),lq.w*.8);
float tr=pow(max(dot(-V,SUW),0.),2.)*(.3+.7*k)*vis(lp);
vec3 col=c*lit(lp,n)+c*vec3(.7,1.,.3)*lsun(lp.y)*tr*1.4;
o=vec4(fog(col,lp),1.);}
`,
// ---- seagrass: tufts of 4 blades x 9 verts (quad + pointed tip), 36 verts / tuft. lI = root xyz, height. Compacted in JS.
lfGV = /*glsl*/`
layout(location=0)in vec4 lI;
out vec3 lp,ln;
out vec3 lq;
void main(){
int vi=gl_VertexID,b=vi/9,i=vi%9;
vec2 g=i<6?lg(i,1):vec2(float(i==7),float(i==8)+1.);
float id=lI.x*5.3+lI.z*9.1,fb=float(b),r=h1(id*3.1+fb*1.7),r2=h1(id+fb*7.3);
float k=g.y/2.,s=g.x*2.-1.,h=lI.w*(.55+.6*r),a=r2*6.2832,rad=.07+.22*h1(id+fb);
vec3 p=lI.xyz+vec3(cos(a)*rad,0.,sin(a)*rad);
float e=lI.x*.7+lI.z*.9+fb;
vec2 sw=vec2(sin(uT*1.1+e),cos(uT*.9+e*1.3))*.12+vec2(.1,.04)*sin(uT*.4+lI.x*.1);
p.xz+=(sw+vec2(cos(a),sin(a))*(.12+.2*r))*k*k*h;
p.y+=k*h*(1.-.15*k);
p+=vec3(-sin(a),0.,cos(a))*(s*(.04+.03*r)*(1.-k));
ln=normalize(vec3(cos(a),.6,sin(a)));
lq=vec3(k,r,fb);lp=p;
gl_Position=proj(p);}
`,
lfGF = /*glsl*/`
in vec3 lp,ln;
in vec3 lq;
void main(){
vec3 n=normalize(ln);
if(dot(n,uP-lp)<0.)n=-n;
vec3 c=mix(vec3(.03,.08,.02),vec3(.35,.55,.12),lq.x)*(.8+.4*lq.y);
float tr=pow(max(dot(normalize(lp-uP),SUW),0.),2.)*vis(lp);
o=vec4(fog(c*lit(lp,n)*1.1+c*lsun(lp.y)*tr*.5,lp),1.);}
`,
// ---- jellyfish: bell+skirt grid 8x4 (verts 0-191, alpha pass) + 6 tentacle ribbons x 4 segments (verts 192-335, additive pass; the first 2
// are wide frilly oral arms). Instances are compacted in JS. lI = centre xyz, size; lJ = rgb, phase; lK = drift amplitude, drift rate, bell height ratio, pulse rate
lfJV = /*glsl*/`
layout(location=0)in vec4 lI;
layout(location=1)in vec4 lJ;
layout(location=2)in vec4 lK;
out vec3 lp,ln,lc,ll;
out vec2 lu;
out float lw;
void main(){
float ph=lJ.w,t=uT*lK.w+ph,dq=uT*lK.y;
vec3 dr=vec3(sin(dq+ph*2.)+.35*sin(dq*2.3+ph),.3*sin(dq*.8+ph*3.),cos(dq*.9+ph)+.35*cos(dq*1.9+ph*2.))*lK.x;
vec3 c=lI.xyz+dr+vec3(0.,.12*sin(t-2.),0.),L;
int j=gl_VertexID-192;
ln=vec3(0.,-1.,0.);
lw=pow(.5-.5*sin(t-.8),2.);
if(j<0){
lu=lg(gl_VertexID,8)/vec2(8.,4.);
float n=lu.x*6.2832,b=min(lu.y*2.,1.)*1.5708,e=max(lu.y*2.-1.,0.),q=sin(t-b-e*3.),r=sin(b)*(1.+.16*q*b)*(1.-.5*e);
L=vec3(cos(n)*r,cos(b)*(lK.z-.1*q)-e,sin(n)*r)+e*.35*vec3(sin(t*.6-e*4.),0.,cos(t*.5-e*3.));
ln=vec3(cos(n)*sin(b),cos(b)+.15,sin(n)*sin(b));
lp=c+L*lI.w;
}else{
int g=j/6,m=j%6;
float s=float(g%4+int(m==2||m>3))/4.,d=float(g/4),wd=float(m==1||m>2&&m<5)*2.-1.,a=d*1.0472+.3*h1(d+ph),oa=1.-step(1.5,d);
float len=mix(2.5+3.*h1(d*5.+ph),1.5+1.2*h1(d*3.+ph),oa);
L=vec3(cos(a),0.,sin(a))*(.5+.126*sin(t-4.57))+vec3(.35*sin(t*.6-4.),-1.,.35*cos(t*.5-3.))
+vec3(cos(a)*.3+.2*sin(uT*1.7-s*6.+d*2.),-len*(1.+.1*sin(t-s*3.)),sin(a)*.3+.2*cos(uT*1.4-s*5.+d*1.3))*s;
lp=c+L*lI.w+uM[0]*wd*(.012+.003*length(c-uP))*(1.-.4*s)*(1.+2.5*oa);
lu=vec2(-2.-wd-3.*oa,s);
}
lc=lJ.rgb;ll=lit(c);
gl_Position=proj(lp);}
`,
lfJF = /*glsl*/`
in vec3 lp,ln,lc,ll;
in vec2 lu;
in float lw;
void main(){
if(lu.x<0.){
float ar=step(lu.x,-3.5),s=lu.y,w=lu.x+2.+ar*3.,k=1.-w*w;
o=vec4(max(fog(lc*(.3+1.7*k*k)*(1.-.9*s)*(.6+.4*sin(s*16.-uT*3.))*(1.+2.5*lw)*.5*(1.+.6*ar),lp)-fog(vec3(0.),lp),0.),1.);
return;}
float e=max(lu.y*2.-1.,0.),f=1.-abs(dot(normalize(ln),normalize(uP-lp))),x=lu.x*6.2832,
gon=1.-smoothstep(0.,.07,abs(lu.y-.22+.03*sin(x*4.))),
m=e>0.?pow(.5+.5*sin(x*7.),6.)*(1.-e)*.8:.2+.7*f*f+.4*pow(.5+.5*sin(x*8.),4.)*lu.y+.4*gon;
vec3 c=max(lc+.4*f*cos(6.2832*(f+vec3(0.,.33,.67))+lu.y*3.),0.);
c=c*(.2*ll+.5+1.5*f*f)*(1.+1.6*lw)+lc*gon*1.5;
o=vec4(fog(c,lp),min(m*(1.+.4*lw),.95));}
`,
// ---- fish: body 6x4 grid spindle (verts 0-143) + dorsal fin (144-155) + 2 pectoral fins (156-167). Instances compacted in JS.
// lI = pos xyz, wag phase; lJ = velocity xyz, group id + per-fish random (w = g + frac).  lFS[3*g+0..2] = (len,height,thick,tail) (rgb1,pattern) (rgb2,fin height)
lfFV = /*glsl*/`
layout(location=0)in vec4 lI;
layout(location=1)in vec4 lJ;
uniform vec4 lFS[51];
out vec3 lp,ln;
out vec4 lq;
flat out vec4 lc1;
flat out vec4 lc2;
void main(){
int g=int(floor(lJ.w));
vec4 A=lFS[g*3],B=lFS[g*3+1],C=lFS[g*3+2];
float hr=fract(lJ.w),id=hr*57.3,len=A.x*(.85+.3*hr),ph=lI.w;
vec3 f=normalize(lJ.xyz+vec3(1e-4,0.,1e-4)),r=normalize(cross(f,vec3(0.,1.,0.))+vec3(1e-5,0.,0.)),w=cross(r,f);
int vi=gl_VertexID;
float u=0.,cn=0.,sn=0.,part=0.;
vec3 l=vec3(0.),nl=vec3(0.);
if(vi<144){
vec2 k=lg(vi,6)/vec2(6.,4.);
float a=k.y*6.2832,b;
u=k.x;cn=cos(a);sn=sin(a);
b=pow(abs(sin(min(u/.8,1.)*3.1416)),.7);
float hh=A.y*b+max(u-.8,0.)*A.w,zz=A.z*b*(1.-.85*smoothstep(.78,.92,u));
l=vec3(.5-u,cn*hh,sn*zz+sin(ph-u*4.)*.13*u*u);
nl=w*cn+r*sn*1.3;
}else if(vi<156){
vec2 k=lg(vi-144,2)/vec2(2.,1.);
u=mix(.2,.62,k.x);cn=1.;part=1.;
float b=pow(abs(sin(min(u/.8,1.)*3.1416)),.7),pr=sin(k.x*3.1416)*.75+.25*(1.-k.x);
l=vec3(.5-u,A.y*b+k.y*C.w*pr,sin(ph-u*4.)*.13*u*u);
nl=r;
}else{
int j=vi-156;
float sd=j<6?1.:-1.;
vec2 k=lg(j%6,1);
float fa=.5+.5*sin(uT*5.+id*3.);
u=.27+.11*k.x+.08*k.x*k.y;sn=sd;part=2.;
l=vec3(.5-u,-.05-.07*k.y,sd*(A.z*.9+k.y*(.1+.16*fa)));
nl=r*sd+w*.3;
}
lp=lI.xyz+(f*l.x+w*l.y+r*l.z)*len;
ln=nl;
lq=vec4(u,cn,sn,part);
lc1=B;lc2=vec4(C.rgb,hr);
gl_Position=proj(lp);}
`,
lfFF = /*glsl*/`
in vec3 lp,ln;
in vec4 lq;
flat in vec4 lc1;
flat in vec4 lc2;
void main(){
vec3 V=normalize(uP-lp),n=normalize(ln);
if(dot(n,V)<0.)n=-n;
float u=lq.x,t=lq.y,sd=lq.z,pt=lq.w,pat=lc1.w,hr=lc2.w;
vec3 c1=lc1.rgb,c2=lc2.rgb,c=c1,em=vec3(0.);
float belly=smoothstep(.1,1.,-t),gt=0.;
if(pat<.5){c=mix(c2,c1,smoothstep(-.5,.5,t));}
else if(pat<1.5){c=mix(c1,c2,step(.5,fract(u*6.+.35))*smoothstep(-.9,.2,t));c=mix(c,vec3(.9),belly*.5);}
else if(pat<2.5){c=mix(c1,c2,1.-smoothstep(.12,.3,abs(t-.1)));c=mix(c,vec3(.95,.92,.8),belly*.55);}
else if(pat<3.5){float sp=1.-smoothstep(.1,.2,nz(vec2(u*1.3,t*.22+sd*.3+hr)).a);c=mix(c1,c2,sp);c=mix(c,c1*1.4,belly*.5);}
else if(pat<4.5){c=mix(vec3(.82,.86,.9),vec3(.1,.16,.26),smoothstep(.15,.95,t));gt=pow(.5+.5*sin(uT*8.+hr*90.+u*10.),12.)*.9;}
else if(pat<5.5){c=mix(c1,c2,smoothstep(.6,.7,u));}
else{float sp=1.-smoothstep(.08,.16,nz(vec2(u*1.1,t*.2+sd*.3+hr)).a);c=c1;em=c2*sp*(.8+.8*sin(uT*2.+hr*30.))*1.2;}
if(pt>.5)c=mix(c2,c1,.3)*(pt>1.5?1.1:.9);
float ed=length(vec2((u-.1)*1.2,(t-.1)*.45)),eye=step(.65,abs(sd))*step(pt,.5)*(1.-smoothstep(.035,.05,ed));
c=mix(c*(.9+.2*hr),vec3(.02),eye);
vec3 L=lit(lp,n),S=lsun(lp.y)*vis(lp);
float sp=pow(max(dot(n,normalize(SUW+V)),0.),40.);
vec3 col=c*L+S*(sp*(pat>3.5&&pat<4.5?1.2:.35)+gt)+em;
o=vec4(fog(col,lp),1.);}
`,
// ---- rays: stateless closed paths (kind lI.x: 0 shaft helix, 1 loops over seabed, 2 massif circuit, 3 stingray gliding over the sand
// (follows the seabed height table lSB), 4 manta descending in the abyssal trench). lI = kind, phase, size, direction
// mesh: 10x5 diamond wing grid, top sheet (verts 0-299) + belly sheet (300-599) + tail ribbon (600-623)
lfMV = /*glsl*/`
layout(location=0)in vec4 lI;
uniform float lSB[72];
out vec3 lp,ln,lq;
flat out float lk;
float lsb(vec2 q){
vec2 g=clamp((q-vec2(-20.,93.))/5.,vec2(0.),vec2(7.99,6.99)),f=fract(g);
ivec2 i=ivec2(floor(g));
int b=i.y*9+i.x;
return mix(mix(lSB[b],lSB[b+1],f.x),mix(lSB[b+9],lSB[b+10],f.x),f.y);}
vec3 lm(vec4 I,float t){
float k=I.x,a=I.y+I.w*t*(k<.5?.4:k<1.5?.13:k<2.5?.022:k<3.5?.09:.12);
if(k<.5)return vec3(2.5*cos(a),-26.5+18.5*sin(t*.06+I.y),-26.+2.5*sin(a));
if(k<1.5)return vec3(22.*cos(a)*(1.+.1*sin(a*3.)),-14.+3.*sin(a*1.5+I.y),112.+17.*sin(a));
if(k<2.5)return vec3(cos(a),0.,sin(a))*(112.+4.*sin(a*5.+I.y))+vec3(0.,-16.+3.*sin(a*3.),0.);
if(k<3.5){float x=15.*sin(a)*(1.+.1*sin(a*2.+I.y)),z=112.+10.*sin(a*2.+.8);return vec3(x,lsb(vec2(x,z))+2.6+.25*sin(a*3.+I.y),z);}
float u=16.+5.*sin(a),b=1.2*sin(a*2.),th=u/118.;
vec2 q=118.*vec2(cos(th),sin(th));
float r=118.+b-3.*sin(q.y*.08+q.x*.03);
return vec3(r*cos(th),-84.+10.*sin(t*.05+I.y),r*sin(th));}
void main(){
int j=gl_VertexID,h=j/300;
float t=uT,st=step(2.5,lI.x)*(1.-step(3.5,lI.x)),W=(1.75-.75*st)*lI.z,x,y,z,s,c,e=1.-2.*float(h);
vec3 p0=lm(lI,t-.6),p1=lm(lI,t),p2=lm(lI,t+.6);
if(lcull(p1,W*4.,VIS)){gl_Position=vec4(2.,2.,2.,1.);return;}
vec3 f=normalize(p2-p0),r=normalize(cross(f,vec3(0.,1.,0.))),u=cross(r,f);
float k=clamp(6.*cross(p1-p0,p2-p1).y/dot(p1-p0,p2-p1),-.7,.7);
vec3 R=r*cos(k)+u*sin(k),V=u*cos(k)-r*sin(k),nn=V;
if(h<2){
vec2 g=lg(j%300,10)/vec2(10.,5.);
s=g.x*2.-1.;c=g.y;
float a=abs(s);
if(st>.5){
float ra=sqrt(max(1.-a*a,0.));
x=mix(.8,-.8,c)*ra-.1*a*c;z=s;
y=.2*pow(a,1.2)*sin(t*2.4-a*3.-c*1.5+lI.y*3.)-.07*a+.14*pow(max(1.-a,0.),2.)*sin(c*3.1416)*e;
}else{
x=mix(.4-.5*a,-.45+.28*a,c);z=s;
y=(.3+.12*sin(t*.3+lI.y))*pow(a,1.5)*sin(t*3.6-a*2.5+lI.y*3.)-.1*a+.2*pow(max(1.-a,0.),2.)*sin(c*3.1416)*e;
}
nn=V*e;
lq=vec3(s,c,float(h));
}else{
int i=j-600,m=i%6;
float ee=float(i/6+int(m==2||m>3))/4.,wd=float(m==1||m>2&&m<5)*2.-1.;
x=-(st>.5?.8:.45)-ee*(st>.5?2.6:2.2);
y=.12*ee*sin(t*2.-ee*3.+lI.y);
z=.15*ee*sin(t*1.3-ee*2.)+wd*(st>.5?.012:.02)*(1.-.7*ee)/W;
lq=vec3(0.,0.,2.);
}
lp=p1+(f*x+R*z+V*y)*W;ln=nn;lk=lI.x;
gl_Position=proj(lp);}
`,
lfMF = /*glsl*/`
in vec3 lp,ln,lq;
flat in float lk;
void main(){
vec3 V=normalize(uP-lp),n=normalize(ln),c;
if(dot(n,V)<0.)n=-n;
float s=abs(lq.x),m=smoothstep(.6,.72,n3(vec3(s*7.,lq.y*5.,lq.z*3.)));
if(lk>2.5&&lk<3.5){
float sp=nz(vec2(lq.x*2.,lq.y*2.)).r,dots=1.-smoothstep(.12,.2,nz(vec2(lq.x*3.+.3,lq.y*3.)).a);
if(lq.z>1.5)c=vec3(.2,.16,.1);
else if(lq.z>.5)c=mix(vec3(.85,.8,.68),vec3(.55,.5,.4),s*.5);
else c=mix(vec3(.28,.22,.13),vec3(.5,.42,.27),sp)*(1.-.25*dots);
}else{
if(lq.z>1.5)c=vec3(.04,.05,.07);
else if(lq.z>.5)c=mix(vec3(.85,.88,.9)*(1.-.3*s),vec3(.12,.14,.18),m*.7);
else c=mix(vec3(.05,.07,.1),vec3(.5,.55,.6),m*smoothstep(.2,.8,lq.y)*.8);
if(lk>3.5)c=c*vec3(.75,.95,1.5)+vec3(0.,.02,.05);
}
vec3 col=c*lit(lp,n)+pow(max(dot(n,normalize(SUW+V)),0.),20.)*lsun(lp.y)*vis(lp)*.25;
o=vec4(fog(col,lp),1.);}
`,
// ---- sea turtles: stateless oval paths between the surface and the plateau.  lI = centre xyz, phase; lJ = radius x, radius z, size, direction
// mesh: carapace 12x8 (verts 0-575), head 6x4 (576-719), 4 flippers x 18 (720-791)
lfTV = /*glsl*/`
layout(location=0)in vec4 lI;
layout(location=1)in vec4 lJ;
out vec3 lp,ln;
out vec4 lq;
vec3 lt(vec4 I,vec4 J,float t){
float a=I.w+J.w*t*.045;
return vec3(I.x+J.x*cos(a)*(1.+.12*sin(2.*a+I.w)),I.y+3.2*sin(a*.8+I.w*2.),I.z+J.y*sin(a));}
void main(){
int j=gl_VertexID;
float t=uT,S=lJ.z,ph=lI.w;
vec3 p0=lt(lI,lJ,t-.6),p1=lt(lI,lJ,t),p2=lt(lI,lJ,t+.6);
if(lcull(p1,S*2.,VIS)){gl_Position=vec4(2.,2.,2.,1.);return;}
vec3 f=normalize(p2-p0),r=normalize(cross(f,vec3(0.,1.,0.))),u=cross(r,f);
float k=clamp(6.*cross(p1-p0,p2-p1).y/dot(p1-p0,p2-p1),-.5,.5);
vec3 R=r*cos(k)+u*sin(k),V=u*cos(k)-r*sin(k),l=vec3(0.),nl=vec3(0.,1.,0.);
vec4 q=vec4(0.);
if(j<576){
vec2 g=lg(j,12)/vec2(12.,8.);
float fi=g.x*6.2832,th=g.y*3.1416,ct=cos(th),sh=sin(th),sy=sh*sin(fi),a=ct>0.?.5:.42,b=sy>0.?.24:.08;
l=vec3(a*ct,b*sy,.4*sh*cos(fi));
nl=vec3(l.x/(a*a),l.y/(b*b),l.z/.16);
q=vec4(g.y,g.x,0.,float(sy<0.));
}else if(j<720){
vec2 g=lg(j-576,6)/vec2(6.,4.);
float fi=g.x*6.2832,th=g.y*3.1416,ct=cos(th),sh=sin(th);
vec3 c0=vec3(.58,.03+.03*sin(t*.8+ph),.03*sin(t*.6+ph)),e=vec3(.15*ct,.09*sh*sin(fi),.085*sh*cos(fi));
l=c0+e;
nl=vec3(e.x/.0225,e.y/.0081,e.z/.007225);
q=vec4(g.y,g.x,1.,0.);
}else{
int jj=j-720,fl=jj/18,q6=jj%18,sg=q6/6,cc=q6%6;
float s=float(sg+int(cc==2||cc>3))/3.,col=float(int(cc==1||cc==3||cc==4)),sd=(fl%2==0)?1.:-1.;
bool fr=fl<2;
float L=fr?.55:.3,ch=fr?.17:.12,al=(fr?.55:.3)*(sin(t*1.5+ph+(fr?0.:1.8))+.25*sin(t*3.+ph*2.))+(fr?.1:0.);
vec3 rt=fr?vec3(.26,-.02,.3*sd):vec3(-.28,-.02,.2*sd);
l=vec3(rt.x-col*ch*(1.-.6*s)-.2*L*s*s,rt.y+s*L*sin(al),rt.z+sd*s*L*cos(al));
nl=vec3(0.,sd*cos(al),-sin(al));
q=vec4(s,col,2.,0.);
}
lp=p1+(f*l.x+R*l.z+V*l.y)*S;
ln=f*nl.x+R*nl.z+V*nl.y;
lq=q;
gl_Position=proj(lp);}
`,
lfTF = /*glsl*/`
in vec3 lp,ln;
in vec4 lq;
void main(){
vec3 V=normalize(uP-lp),n=normalize(ln),c;
if(dot(n,V)<0.)n=-n;
float pt=lq.z,gloss=0.;
if(pt<.5){
float seam=smoothstep(.5,.78,nz(vec2(lq.x*2.4,lq.y*1.6)).a);
vec3 top=mix(vec3(.2,.15,.05),vec3(.42,.3,.09),nz(vec2(lq.x*5.,lq.y*3.)).r);
top=mix(top,vec3(.55,.5,.2),seam*.6);
vec3 low=vec3(.75,.68,.45)*(1.-.3*seam);
c=mix(top,low,smoothstep(.3,.7,lq.w));gloss=1.;
}else{
float spot=1.-smoothstep(.1,.2,nz(vec2(lq.x*3.,lq.y*2.+pt)).a);
c=mix(vec3(.25,.3,.12),vec3(.5,.45,.2),spot*.7);
if(pt>1.5)c=mix(c,vec3(.55,.5,.28),lq.y*.5);
}
vec3 col=c*lit(lp,n)+pow(max(dot(n,normalize(SUW+V)),0.),24.)*lsun(lp.y)*vis(lp)*.25*gloss;
o=vec4(fog(col,lp),1.);}
`,
// ---- bubble streams: 12 vents (lVN = x,y,z,column height), (24+12Q) bubbles each, stateless phase along the column. Point sprites.
lfBV = /*glsl*/`
uniform vec4 lVN[12];
out vec4 lc;
void main(){
int NI=24+12*Q,id=gl_VertexID,v=id/NI,jx=id%NI;
vec4 V=lVN[v];
float fi=float(id),NP=float(NI),hv=h1(float(v)*3.7),hb=h1(fi*.37);
float ph=fract(float(jx)/NP+hv*.5+uT*(.026+.012*hv)+hb*.4/NP);
float ang=uT*(2.+2.*hb)+fi*5.,rad=.06+.28*ph*(.6+.8*hb);
vec3 p=vec3(V.x+rad*cos(ang)+.024*ph*ph*V.w,V.y+ph*V.w,V.z+rad*sin(ang*1.13));
float d=length(p-uP);
bool hid=V.w<.1||d>VIS*.6||sdv(p)<.05||p.y>wave(p.xz)-.2;
vec3 tr=max(fog(lit(p)*.5+vec3(.02,.04,.05),p)-fog(vec3(0.),p),0.);
lc=vec4(tr*smoothstep(0.,.05,ph)*(1.-smoothstep(.88,1.,ph))*smoothstep(.2,1.,d),1.);
gl_Position=hid?vec4(9.,9.,9.,1.):proj(p);
gl_PointSize=clamp(uR.y*(.03+.045*ph*(.5+hb))/(1.6*d),2.,48.);}
`,
lfBF = /*glsl*/`
in vec4 lc;
void main(){
vec2 q=gl_PointCoord*2.-1.;
float r=dot(q,q);
if(r>1.)discard;
float rim=smoothstep(.35,.9,r)*(1.-smoothstep(.9,1.,r)),hl=1.-smoothstep(0.,.22,length(q-vec2(-.4,-.4)));
o=vec4(lc.rgb*(.12+rim*1.5+hl*3.),1.);}
`,
// ---- marine snow (ids < 1e5), glow spores (1e5..2e5) and sparkling plankton (2e5..): stateless hash lattice wrapped around the camera.
// Plankton lights up as the camera comes close.  sdv() hides particles inside rock and concentrates spores near walls.
lfSV = /*glsl*/`
out vec4 lc;
void main(){
float i=float(gl_VertexID),cl=floor((i+.5)/1e5);
i-=cl*1e5;
float z=step(.5,cl)*(1.-step(1.5,cl)),pl=step(1.5,cl),k=h1(i*.731),b=step(.985,k)*(1.-z)*(1.-pl),L=24.+4.*z-5.*pl;
vec3 p=vec3(h1(i),h1(i+.3),h1(i+.7))*L+uT*mix(vec3(.12,b*(.6+.6*k)-.04,.07),vec3(.05,.03,-.04),z)+mix(.25,1.,z)*sin(uT*(.3+k)*vec3(.9,.7,1.1)+i);
p=mod(p-uP,L)-L*.5+uP;
float d=length(p-uP),m=sdv(p);
vec3 s;
if(pl>.5){
float tw=pow(.5+.5*sin(uT*(3.+7.*k)+i*7.1),8.);
s=mix(vec3(.2,.9,1.),vec3(.7,1.,.8),step(.5,h1(i*2.3)))*(.3+4.*(1.-smoothstep(1.5,10.,d))*(.4+.6*tw)+1.5*tw*(1.-smoothstep(4.,16.,d)));
}else if(z>.5){
s=mix(mix(vec3(.1,.9,1.),vec3(.3,1.,.4),step(.33,k)),vec3(.7,.3,1.),step(.66,k))*(.3+2.5*pow(.5+.5*sin(uT*(.5+k)+i*3.),2.));
}else{
s=lit(p)*.35+glow(p)*step(k,.4)*3.;
}
vec3 tr=max(fog(s*(.6+.4*sin(uT*(2.+k*4.)+i)),p)-fog(vec3(0.),p),0.);
float fe=L*.5;
lc=vec4(tr*(1.-smoothstep(fe-4.,fe,d))*smoothstep(.2,1.5,d),b);
bool hid=m<.1||p.y>wave(p.xz)-.1||(z>.5&&h1(i*1.37)>1.-.9*smoothstep(3.,12.,m));
gl_Position=hid?vec4(9.,9.,9.,1.):proj(p);
gl_PointSize=clamp(uR.y*mix(.01+.012*k+.03*b+z*(.025+.03*k),.005+.004*k,pl)/d,1.5,50.);}
`,
lfSF = /*glsl*/`
in vec4 lc;
void main(){
vec2 q=gl_PointCoord*2.-1.;
float r=dot(q,q),s=max(1.-r,0.);
o=vec4(lc.rgb*s*mix(s,.3+2.5*r*r,lc.w),1.);}
`;

// ---------------------------------------------------------------------------------------------------------------
// JS state
const LFMAX = 1400,                       // fish buffer capacity = High quality count
  // per-quality budgets. kelp / grass / jelly / fish are CPU-culled (range + view cone) and compacted into dynamic buffers each frame, so
  // only the nearest `cap` instances are submitted; ray / turtle counts are paths drawn whole.
  lfCnt = { fish: [300, 700, 1400], kelp: [350, 700, 1400], grass: [500, 1000, 2000], jelly: [40, 80, 140], ray: [5, 7, 9], turtle: [1, 2, 2],
    snow: [1000, 2000, 3500], spore: [700, 1600, 2500], plank: [800, 1900, 3000] },
  lfRange = { kelp: 80, grass: 32, jelly: 75 },   // metres
  // fish species / groups.  kd: 0 school (roams, darts, reforms), 1 reef cloud (hovers around its anchor), 2 solitary (follows a path)
  // L = [body length m, height, thickness, tail flare]; pat: 0 gradient back, 1 vertical bars, 2 lateral band, 3 spots, 4 silver baitball,
  // 5 two-tone (front/back), 6 abyssal glow spots; vc = cruise speed; orb = home tolerance radius; amp = home path amplitude (verified vs sdf)
  lfSP = [
    { n: 400, kd: 0, at: [16, -12, 114], rad: 8, L: [.2, .24, .11, 1.4], pat: 4, c1: [.6, .66, .72], c2: [.9, .95, 1], fin: .1, vc: 2.2, orb: 3.5, amp: [10, 2.5, 9] },
    { n: 150, kd: 0, at: [-24, -13, 100], rad: 10, L: [.5, .2, .085, 1.3], pat: 2, c1: [.95, .78, .1], c2: [.15, .4, .95], fin: .16, vc: 1.5, orb: 6, amp: [16, 3, 14] },
    { n: 100, kd: 0, at: [30, -20, 102], rad: 10, L: [.42, .32, .07, 1.1], pat: 5, c1: [.04, .2, .9], c2: [.02, .02, .05], fin: .22, vc: 1.3, orb: 5, amp: [12, 2, 12] },
    { n: 110, kd: 0, at: [-20, -3.5, 42], rad: 14, L: [.3, .2, .08, 1.5], pat: 3, c1: [.95, .38, .3], c2: [1, .85, .55], fin: .15, vc: 1.1, orb: 5, amp: [14, .5, 14] },
    { n: 70, kd: 0, at: [0, -14, 130], rad: 12, L: [.85, .2, .09, 1.5], pat: 0, c1: [.4, .5, .55], c2: [.92, .92, .82], fin: .1, vc: 3, orb: 9, amp: [26, 4, 18] },
    { n: 90, kd: 0, at: [-42, -14, 118], rad: 10, L: [.5, .26, .1, 1], pat: 0, c1: [.08, .55, .5], c2: [.75, .92, .7], fin: .12, vc: 1.4, orb: 6, amp: [14, 3, 12] },
    { n: 80, kd: 0, at: [42, -20, 120], rad: 8, L: [.26, .28, .08, 1], pat: 1, c1: [.05, .05, .07], c2: [.9, .92, .95], fin: .2, vc: 1.1, orb: 4, amp: [10, 2, 10] },
    { n: 70, kd: 0, at: [-8, -22, 122], rad: 8, L: [.3, .24, .1, 1], pat: 3, c1: [1, .4, .06], c2: [.95, .95, .95], fin: .14, vc: 1, orb: 4, amp: [8, 2, 8] },
    { n: 50, kd: 0, at: [116, -96, 18], rad: 8, L: [.45, .2, .08, 1.2], pat: 6, c1: [.05, .08, .2], c2: [.3, .65, 1], fin: .1, vc: .9, orb: 5, amp: [2, 6, 4] },
    { n: 80, kd: 1, at: [0, -24, 105], rad: 5, L: [.26, .3, .09, 1.2], pat: 1, c1: [.95, .8, .1], c2: [.1, .2, .75], fin: .18, vc: .7, orb: 3.5, amp: [2, .8, 2] },
    { n: 60, kd: 1, at: [7, -25, 112], rad: 5, L: [.22, .2, .08, 1.2], pat: 0, c1: [.05, .5, .95], c2: [.4, .95, .9], fin: .12, vc: .8, orb: 3, amp: [2, .8, 2] },
    { n: 50, kd: 1, at: [28, -5, 48], rad: 10, L: [.3, .22, .09, 1.2], pat: 3, c1: [.9, .25, .55], c2: [1, .75, .85], fin: .14, vc: .7, orb: 3, amp: [2, .4, 2] },
    { n: 40, kd: 1, at: [52, -19, -52], rad: 5, L: [.25, .22, .08, 1.2], pat: 0, c1: [.08, .6, 1], c2: [.8, .95, 1], fin: .14, vc: .7, orb: 3, amp: [1.5, .8, 1.5] },
    { n: 40, kd: 1, at: [52, -38, 26], rad: 5, L: [.25, .22, .08, 1.2], pat: 0, c1: [.15, .85, .3], c2: [.9, 1, .5], fin: .14, vc: .7, orb: 3, amp: [1.5, .8, 1.5] },
    { n: 3, kd: 2, c: [0, -25, 44], amp: [1.2, 1, 50], f: [.043, .061, .017], sp: [0, .8, 16], L: [1.5, .28, .14, .9], pat: 3, c1: [.42, .3, .18], c2: [.22, .14, .07], fin: .18, vc: .55, orb: 2 },
    { n: 3, kd: 2, c: [0, -24, 108], amp: [16, 2, 9], f: [.021, .035, .027], sp: [4, 1, 4], L: [1.4, .27, .13, .9], pat: 3, c1: [.5, .22, .15], c2: [.3, .1, .06], fin: .18, vc: .55, orb: 2 },
    { n: 4, kd: 2, c: [-14, -18, 104], amp: [22, 4, 10], f: [.025, .04, .031], sp: [4, 2, 4], L: [1, .22, .1, 1.2], pat: 0, c1: [.1, .7, .55], c2: [.9, .4, .6], fin: .15, vc: .8, orb: 2 }
  ],
  lfNG = lfSP.length,
  lfFIX = { 30: 14, 55: 15, 90: 16, 140: 14, 200: 15, 280: 16, 380: 16, 520: 14, 700: 15, 950: 16 },   // fish slots reserved for the solitary groups
  lfD = new Float32Array(LFMAX * 8),     // fish instances: x,y,z,phase, vx,vy,vz,group
  lfW = new Float32Array(LFMAX * 4),     // cached wall force xyz + last probed distance per fish
  lfT = new Float32Array(LFMAX),         // per-fish startle 0..1
  lfO = new Float32Array(LFMAX * 3),     // per-fish constant offset from the group home
  lfZ = new Float32Array(lfNG * 16),     // per-group accumulators (0-6: x,y,z,count,vx,vy,vz) and last-frame centroid (8-10) / mean velocity (12-14)
  lfFS = new Float32Array(lfNG * 12),    // fish uniform table lFS
  lfSB = new Float32Array(72),           // seabed height grid for the stingray path (9 x 8, spacing 5 m, x from -20, z from 93)
  lfVN = new Float32Array(48),           // bubble vents (x,y,z,column height)
  lfGr = [], lfV = [], lfC = [0, 0, 0, 0],
  lfKO = new Float32Array(1400 * 4), lfGO = new Float32Array(2000 * 4), lfJO = new Float32Array(140 * 12), lfFO = new Float32Array(LFMAX * 8),   // compacted per-frame copies
  lfCamX = 0;
let lfKS = [], lfGS = [], lfJS = [], lfCam = [0, 0, 0, 0, 0, -1];   // source instance arrays (kelp, grass, jelly), camera cull data
let lfVerts = 0;   // vertices submitted by the last frame (both passes); reset when pass 0 starts
let lfP = [], lfQ = -1, lfN = 0, lfS = 7;
const lfR = () => (lfS = lfS * 16807 % 2147483647) / 2147483647,
  lfX = (i, m, f, c, n) => { U(lfP[i]); gl.bindVertexArray(lfV[i]); gl.drawArraysInstanced(m, f, c, n); },
  // VAO + buffer holding n instanced vec4 attributes (locations 0..n-1)
  lfA = (d, n, u) => {
    const v = gl.createVertexArray(), b = gl.createBuffer();
    gl.bindVertexArray(v); gl.bindBuffer(34962, b); gl.bufferData(34962, d, u || 35044);
    for (let i = 0; i < n; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 4, 5126, false, n * 16, i * 16); gl.vertexAttribDivisor(i, 1); }
    v.b = b; return v;
  },
  // simple gaussian-ish random in about -1..1
  lfGs = () => (lfR() + lfR() + lfR() - 1.5) * .8,
  // seabed height estimate (JS mirror of the dune term in the labyrinth sdf) used only as a start height for marching
  lfSea = (x, z) => -28 + 1.2 * Math.sin(x * .06) * Math.sin(z * .045 + 1) + 3 * Math.sin(x * .011) * Math.sin(z * .013);

// camera position + unit forward for the JS culling tests
function lfCamUpdate() {
  const y = cam.yaw || 0, p = cam.pitch || 0, cp = Math.cos(p);
  lfCam = [cam.p[0], cam.p[1], cam.p[2], Math.sin(y) * cp, Math.sin(p), -Math.cos(y) * cp];
}
// is the sphere (x,y,z,r) within md metres of the camera and inside a (conservative, ~63 deg half-angle) view cone?
function lfSee(x, y, z, r, md) {
  const c = lfCam, dx = x - c[0], dy = y - c[1], dz = z - c[2], d2 = dx * dx + dy * dy + dz * dz, m = md + r;
  if (d2 > m * m) return false;
  const d = Math.sqrt(d2);
  return d < r * 1.5 || dx * c[3] + dy * c[4] + dz * c[5] > .45 * d - 1.3 * r;
}
// copy the visible instances of src (4 floats each: xyz + height) into out, at most cap; r = hs*height + rc
function lfPack4(src, out, cap, md, hs, rc) {
  let n = 0;
  for (let i = 0; i < src.length && n < cap; i += 4) {
    const h = src[i + 3];
    if (lfSee(src[i], src[i + 1] + h * hs, src[i + 2], h * hs + rc, md)) { out[n * 4] = src[i]; out[n * 4 + 1] = src[i + 1]; out[n * 4 + 2] = src[i + 2]; out[n * 4 + 3] = h; n++; }
  }
  return n;
}
// visible jellies (12 floats each), nearest first, at most cap
function lfPackJ(out, cap) {
  const S = lfJS, c = lfCam, v = [];
  for (let i = 0; i < S.length; i += 12) {
    const x = S[i], y = S[i + 1], z = S[i + 2];
    if (lfSee(x, y, z, S[i + 3] * 5 + S[i + 8] * 1.6, lfRange.jelly)) v.push([(x - c[0]) ** 2 + (y - c[1]) ** 2 + (z - c[2]) ** 2, i]);
  }
  v.sort((a, b) => a[0] - b[0]);
  const n = Math.min(v.length, cap);
  for (let k = 0; k < n; k++) for (let q = 0; q < 12; q++) out[k * 12 + q] = S[v[k][1] + q];
  return n;
}
// visible fish (8 floats each) of the active fish; each group has its own max distance (tiny fish vanish sooner)
function lfPackF(out) {
  let k = 0;
  for (const G of lfGr) for (let a = 0; a < G.m; a++) {
    const o = G.mem[a] * 8;
    if (lfSee(lfD[o], lfD[o + 1], lfD[o + 2], G.len * 2, G.cd)) { for (let q = 0; q < 8; q++) out[k * 8 + q] = lfD[o + q]; k++; }
  }
  return k;
}
// First surface below y0 at (x,z) (sphere tracing the sdf), or null if the start is inside rock / nothing is found.
function lfGround(x, z, y0) {
  let y = y0, d = sdf(x, y, z);
  if (d < .3) return null;
  for (let j = 0; j < 40; j++) {
    y -= Math.max(d * .9, .05); d = sdf(x, y, z);
    if (d < .03) return y;
    if (y < -135) return null;
  }
  return d < .15 ? y : null;
}
// start height for lfGround: just above the dunes outside the massif, above the plateau inside it
const lfStart = (x, z) => Math.hypot(x, z) > 93 ? lfSea(x, z) + 3 : -1.5,
  // approximate surface normal.y from one extra sdf call (|grad| ~ 1)
  lfNy = (x, y, z) => Math.min((sdf(x, y + .5, z) - sdf(x, y, z)) / .5, 1);
// the open-water point (largest sdf) among `tries` random samples around c; returns [x,y,z,sdf]
function lfOpen(c, rad, tries) {
  let b = null, bd = -1e9;
  for (let j = 0; j < tries; j++) {
    const p = [c[0] + (lfR() * 2 - 1) * rad, Math.min(c[1] + (lfR() * 2 - 1) * rad * .5, -2.5), c[2] + (lfR() * 2 - 1) * rad], d = sdf(p[0], p[1], p[2]);
    if (d > bd) bd = d, b = p;
  }
  return [b[0], b[1], b[2], bd];
}
// home path point of fish group G at time t
const lfHome = (G, t, o) => { for (let k = 0; k < 3; k++) o[k] = G.c[k] + G.a[k] * Math.sin(G.f[k] * t + G.p[k]); return o; };
// does the home path (plus the members' fixed offsets) stay >= `need` metres from rock/sand? shrinks the amplitude until it does
function lfPathFix(G, need, offs) {
  const q = [0, 0, 0];
  for (let tries = 0; tries < 9; tries++) {
    let ok = true;
    for (let t = 0; t < 1500 && ok; t += 6) {
      lfHome(G, t, q);
      for (let m = 0; m < offs.length && ok; m++) if (sdf(q[0] + offs[m][0], q[1] + offs[m][1], q[2] + offs[m][2]) < need) ok = false;
    }
    if (ok) return true;
    G.a = G.a.map(v => v * .72);
  }
  G.a = [0, 0, 0]; return false;
}
// build the fish groups: species table -> groups, per-fish slots, homes, offsets and starting positions
function lfFishInit() {
  const N = LFMAX, cnt = lfSP.map(() => 0), free = lfSP.reduce((a, s) => a + (s.kd < 2 ? s.n : 0), 0);
  let ii = 0;
  lfGr.length = 0;
  for (let g = 0; g < lfNG; g++) {
    const s = lfSP[g], kd = s.kd, o = lfFS, b = g * 12;
    o.set([...s.L, ...s.c1, s.pat, ...s.c2, s.fin], b);
    lfGr.push({
      kd, mem: [], m: 0, len: s.L[0], cd: Math.min(90, s.L[0] * 160), vc: s.vc, orb: s.orb, h: [0, 0, 0], dx: 0, dz: 0,
      kc: [.3, .5, 0][kd], kh: [.4, .8, .6][kd], wd: [0, 1.1, .3][kd], fr: [1, .8, .6][kd], fs: [1, .8, .25][kd], dart: kd ? 0 : s.pat == 4 ? 1.5 : 1,
      sep2: Math.pow(s.L[0] * (s.pat == 4 ? 1.5 : 3), 2), nr2: [16, 9, 4][kd], sz: s.pat == 4 ? 1.2 : 2 + s.orb * .7, lc: s.pat == 4 ? 1 : .45, vmin: kd == 1 ? .2 : s.vc * .35, c: [0, 0, 0], a: [0, 0, 0], f: [0, 0, 0], p: [0, 0, 0], sp: s.sp
    });
  }
  // assign instances to groups so that any prefix of the buffer contains every group in proportion
  for (let i = 0; i < N; i++) {
    let g = lfFIX[i];
    if (g == null) {
      let bd = -1e9;
      for (let j = 0; j < lfNG; j++) {
        if (lfSP[j].kd == 2) continue;
        const df = lfSP[j].n / free * (ii + 1) - cnt[j];
        if (df > bd) bd = df, g = j;
      }
      ii++;
    }
    cnt[g]++; lfGr[g].mem.push(i); lfD[i * 8 + 7] = g + lfR() * .99;
  }
  // homes, home paths, offsets, start positions
  for (let g = 0; g < lfNG; g++) {
    const s = lfSP[g], G = lfGr[g], kd = s.kd, offs = [];
    if (kd == 2) { G.c = s.c.slice(); G.a = s.amp.slice(); G.f = s.f.slice(); }
    else {
      const op = lfOpen(s.at, s.rad, 80); G.c = [op[0], op[1], op[2]]; G.a = s.amp.slice();
      const fr = .8 + .4 * lfR(); G.f = [.017 * fr, .013 * fr, .015 * fr];
    }
    G.p = [lfR() * 6.28, lfR() * 6.28, lfR() * 6.28];
    G.mem.forEach((i, k) => {
      let u = [0, 0, 0];
      if (kd == 1) u = [lfGs() * s.orb * .8, lfGs() * s.orb * .35, lfGs() * s.orb * .8];
      else if (kd == 2) { const e = G.mem.length > 1 ? (k + .5) / G.mem.length * 2 - 1 : 0; u = [e * s.sp[0] * (k % 2 ? -1 : 1), e * s.sp[1], e * s.sp[2]]; }
      lfO.set(u, i * 3); if (kd == 2 || k < 24) offs.push(u);
    });
    lfPathFix(G, kd == 1 ? 1.6 : 2.2, kd == 2 ? offs : [[0, 0, 0]]);
    lfHome(G, 0, G.h);
    lfZ.set([G.h[0], G.h[1], G.h[2]], g * 16 + 8);
    const sp = kd == 0 ? G.orb * .6 + 1 : kd == 1 ? 1 : 0;
    G.mem.forEach(i => {
      let x, y, z;
      for (let tr = 0; tr < 10; tr++) {
        x = G.h[0] + lfO[i * 3] + lfGs() * sp * 2; y = G.h[1] + lfO[i * 3 + 1] + lfGs() * sp; z = G.h[2] + lfO[i * 3 + 2] + lfGs() * sp * 2;
        if (y < -1.5 && sdf(x, y, z) > .8) break;
        x = G.h[0] + lfO[i * 3]; y = G.h[1] + lfO[i * 3 + 1]; z = G.h[2] + lfO[i * 3 + 2];
      }
      lfD.set([x, Math.min(y, -1.5), z, lfR() * 6.28, lfR() - .5, 0, lfR() - .5], i * 8);
    });
  }
  lfAct();
}
// active members per group for the current quality (members are stored in ascending instance order)
function lfAct() {
  const n = lfCnt.fish[QL];
  lfGr.forEach(G => { let m = 0; while (m < G.mem.length && G.mem[m] < n) m++; G.m = m; });
}
// Boids step. Per fish: 6 random same-group samples (separation / local alignment + cohesion), group centroid cohesion, home path
// attraction, adaptive sdf wall probes (1 call in open water, 4 only near walls; probed every 6/12/24 frames by last distance),
// player flee (sideways off the player's velocity line, so schools part and reform), startle, per-kind wander / spontaneous darts.
function lfStep(dt, t) {
  const D = lfD, W = lfW, Z = lfZ, O = lfO, c = cam.p, v = cam.v || [0, 0, 0], H = (a, b, c) => Math.sqrt(a * a + b * b + c * c),
    vs = H(v[0], v[1], v[2]), ux = v[0] / (vs + 1e-6), uy = v[1] / (vs + 1e-6), uz = v[2] / (vs + 1e-6);
  lfN++;
  for (let g = 0; g < lfNG; g++) {
    const G = lfGr[g], z = g * 16;
    lfHome(G, t, G.h);
    if (G.kd == 0) {   // spontaneous school-wide dart (x,z force)
      const e = t / (2.5 + g * .7), k = Math.floor(e), p = e - k, r = Math.abs(Math.sin(k * 12.99 + g * 78.2) * 43758.5) % 1,
        a = Math.abs(Math.sin(k * 4.1 + g * 9.7) * 9e3) % 1 * 6.2832, f = r > .35 && p < .18 ? Math.sin(p / .18 * 3.1416) * 9 * G.dart : 0;
      G.dx = f * Math.cos(a); G.dz = f * Math.sin(a);
    }
    if (Z[z + 3] > 0) {
      const q = 1 / Z[z + 3];
      Z[z + 8] = Z[z] * q; Z[z + 9] = Z[z + 1] * q; Z[z + 10] = Z[z + 2] * q; Z[z + 12] = Z[z + 4] * q; Z[z + 13] = Z[z + 5] * q; Z[z + 14] = Z[z + 6] * q;
    }
    Z.fill(0, z, z + 7);
  }
  for (let g = 0; g < lfNG; g++) {
    const G = lfGr[g], m = G.m, z = g * 16, mem = G.mem, B = Math.hypot(G.dx, G.dz) / 9, fr = G.fr, fs = G.fs, hh = G.h;
    for (let a = 0; a < m; a++) {
      const i = mem[a], o = i * 8, w = i * 4;
      let x = D[o], y = D[o + 1], zz = D[o + 2], vx = D[o + 4], vy = D[o + 5], vz = D[o + 6], st = Math.max(lfT[i] - dt * .7, 0),
        ax = G.dx, ay = 0, az = G.dz, cx = 0, cy = 0, cz = 0, mx = 0, my = 0, mz = 0, k = 0, dx, dy, dz, d, f, e;
      Z[z] += x; Z[z + 1] += y; Z[z + 2] += zz; Z[z + 3]++; Z[z + 4] += vx; Z[z + 5] += vy; Z[z + 6] += vz;
      if (m > 1) for (let s = 0; s < 6; s++) {   // neighbour samples
        const p = mem[(a + 1 + (s * 17 + lfN * 5 + a * 3) % (m - 1)) % m] * 8;
        dx = D[p] - x; dy = D[p + 1] - y; dz = D[p + 2] - zz; d = dx * dx + dy * dy + dz * dz;
        if (d < G.nr2) {
          k++; cx += dx; cy += dy; cz += dz; mx += D[p + 4]; my += D[p + 5]; mz += D[p + 6];
          if (d < G.sep2 * (1 + .8 * st)) { f = Math.min(3 / (d + 1e-4), 60) * (1 + st * 1.5); ax -= dx * f; ay -= dy * f; az -= dz * f; }   // separation
        }
      }
      if (k && G.kd < 2) {   // local cohesion + alignment
        f = .35 / k * (1 - .6 * st) * G.lc; d = .8 / k;
        ax += cx * f + mx * d - vx * .8; ay += cy * f + my * d - vy * .8; az += cz * f + mz * d - vz * .8;
      }
      {   // walls: adaptive sdf probe a little ahead of the fish
        const dl = W[w + 3], iv = dl < 4 ? 6 : dl < 8 ? 12 : 24;
        if (!((i + lfN) % iv)) {
          const l = iv == 24 ? .5 : .3, px = x + vx * l, py = y + vy * l, pz = zz + vz * l, ee = .4;
          d = sdf(px, py, pz); W[w + 3] = d;
          if (d < 3) {
            dx = sdf(px + ee, py, pz) - d; dy = sdf(px, py + ee, pz) - d; dz = sdf(px, py, pz + ee) - d;
            f = 1 / (H(dx, dy, dz) + 1e-6); dx *= f; dy *= f; dz *= f;
            f = (3 - d) * 2.5; W[w] = dx * f; W[w + 1] = dy * f; W[w + 2] = dz * f;
            if (d < .4) { f = .4 - d; x += dx * f; y += dy * f; zz += dz * f; }
          } else W[w] = W[w + 1] = W[w + 2] = 0;
        }
      }
      ax += W[w]; ay += W[w + 1]; az += W[w + 2];
      if (y > -2.5) ay -= (y + 2.5) * 4;   // surface
      // group centroid (schools / reef clouds regroup after being split)
      if (G.kc) {
        dx = Z[z + 8] - x; dy = Z[z + 9] - y; dz = Z[z + 10] - zz;
        d = H(dx, dy, dz) + 1e-6; f = Math.min(Math.max(d - G.sz, 0), 8) * G.kc * .6 / d * (1 - st);
        ax += dx * f; ay += dy * f; az += dz * f;
      }
      // home (moving along its verified path) + this fish's fixed offset
      dx = hh[0] + O[i * 3] - x; dy = hh[1] + O[i * 3 + 1] - y; dz = hh[2] + O[i * 3 + 2] - zz;
      d = H(dx, dy, dz) + 1e-6; f = Math.min(Math.max(d - G.orb, 0), 8) * G.kh / d;
      ax += dx * f; ay += dy * f * 2; az += dz * f;
      if (G.wd) {   // erratic wandering (reef fish dart about, solitary fish meander)
        ax += Math.sin(t * (.7 + (i % 7) * .13) + i * 3.1) * G.wd; ay += Math.sin(t * (.5 + (i % 5) * .11) + i * 1.7) * G.wd * .4; az += Math.cos(t * (.6 + (i % 9) * .1) + i * 2.3) * G.wd;
      }
      // flee the player: radial when close, sideways off the velocity line when moving
      dx = x - c[0]; dy = y - c[1]; dz = zz - c[2]; d = H(dx, dy, dz) + 1e-6;
      if (d < 6 * fr) {
        if (d < 4 * fr) { f = (4 * fr - d) * 9 * fs / d; ax += dx * f; ay += dy * f; az += dz * f; st = Math.max(st, fs); }
        if (vs > .4) {
          e = dx * ux + dy * uy + dz * uz;   // offset along the path (+ = ahead of the player)
          let qx = dx - e * ux, qy = (dy - e * uy) * .6, qz = dz - e * uz, q = H(qx, qy, qz);
          if (q < .3) qx = Math.cos(i * 2.4), qy = 0, qz = Math.sin(i * 2.4), q = 1;   // dead on the path: pick a side
          f = (6 * fr - d) * 5 * fs * (e > -2 ? 1 : .3) / q; ax += qx * f; ay += qy * f; az += qz * f; st = Math.max(st, fs);
        }
      }
      lfT[i] = st;
      // relax to cruise speed (burst while startled / darting), integrate, clamp
      d = H(vx, vy, vz) + 1e-6; f = (G.vc + st * 3 + B * 2 - d) * 2 / d;
      vx += (ax + vx * f) * dt + 1e-5; vy = (vy + (ay + vy * f) * dt) * (1 - dt); vz += (az + vz * f) * dt;
      d = H(vx, vy, vz); f = Math.min(Math.max(d, G.vmin), G.vc * 1.6 + 1.5 + st * 2.5 + B) / (d + 1e-6); vx *= f; vy *= f; vz *= f;
      x += vx * dt; y += vy * dt; zz += vz * dt;
      if (y > -.8) y = -.8, vy = -Math.abs(vy);
      D[o] = x; D[o + 1] = y; D[o + 2] = zz; D[o + 3] = (D[o + 3] + dt * Math.min(2 + d * f * 2.5 / Math.max(G.len, .2), 30)) % 6.2832;
      D[o + 4] = vx; D[o + 5] = vy; D[o + 6] = vz;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// placement helpers (all run once in lifeInit, using the real sdf)
// kelp: clustered groves (gate approach, plateau, massif ring); strand i belongs to grove i % groves.length so any prefix covers all groves
function lfKelp() {
  const S = SPAWN, gr = [], a = [];
  for (let i = 0; i < 10; i++) {   // gate approach: leave the lane x in +-8 free so the entrance stays open
    let x = (lfR() * 2 - 1) * 48, z = 104 + lfR() * 46;
    if (Math.abs(x) < 10 && z < 140) x = x < 0 ? x - 12 : x + 12;
    gr.push({ x, z, r: 5 + lfR() * 4 });
  }
  for (let i = 0; i < 7; i++) { const t = lfR() * 6.283, r = 12 + lfR() * 62; gr.push({ x: Math.cos(t) * r, z: Math.sin(t) * r, r: 6 + lfR() * 4 }); }   // plateau
  for (let i = 0; i < 7; i++) { const t = .9 + lfR() * 4.6, r = 96 + lfR() * 12; gr.push({ x: Math.cos(t) * r, z: Math.sin(t) * r, r: 5 + lfR() * 4 }); }   // massif ring (not the trench arc)
  for (let i = 0; i < 5200 && a.length < 4600 * 4; i++) {
    const G = gr[i % gr.length], x = G.x + lfGs() * G.r * 1.6, z = G.z + lfGs() * G.r * 1.6;
    if (Math.abs(x) < 8 && z > 98 && z < 140) continue;
    const y = lfGround(x, z, lfStart(x, z));
    if (y == null || y < -34 || lfNy(x, y, z) < .7) continue;
    const H = Math.min(4 + 12 * Math.pow(lfR(), .8), -1.8 - y);
    if (H >= 2) a.push(x + lfR() * .3, y - .15, z + lfR() * .3, H);
  }
  return a;
}
// seagrass: meadow clumps on the sand near SPAWN and the gate approach; tuft i belongs to meadow i % meadows
function lfGrass() {
  const S = SPAWN, gr = [], a = [], mat0 = typeof mat == 'function' ? (x, y, z) => mat(x, y, z) == 0 : () => true;
  for (let i = 0; i < 20; i++) gr.push({ x: S[0] + (lfR() * 2 - 1) * 55, z: S[2] - lfR() * 55, r: 4 + lfR() * 5 });
  for (let i = 0; i < 9000 && a.length < 7000 * 4; i++) {
    const G = gr[i % gr.length], x = G.x + lfGs() * G.r * 1.6, z = G.z + lfGs() * G.r * 1.6;
    if (Math.abs(x) < 6 && z > 96 && z < 125) continue;
    const y = lfGround(x, z, lfStart(x, z));
    if (y == null || y < -33 || y > -20 || lfNy(x, y, z) < .88 || !mat0(x, y + .1, z)) continue;
    a.push(x, y - .05, z, .5 + .6 * lfR());
  }
  return a;
}
// jellyfish: shaft bloom, coloured grotto clusters, landmark clusters, open-water drifters near SPAWN, abyss lanterns.
// drift amplitude is respected: a jelly is only placed where sdf > 1.5*amp + 1.3*size + .3
function lfJelly() {
  const S = SPAWN, fx = Math.sin(S[3]), fz = -Math.cos(S[3]), out = [];
  const put = (cx, cy, cz, rx, ry, rz, size, col, amp, shape, rate, pulse, tries, cyl) => {
    for (let j = 0; j < tries; j++) {
      let x, z;
      if (cyl) { const a = lfR() * 6.2832, r = Math.sqrt(lfR()) * rx; x = cx + Math.cos(a) * r; z = cz + Math.sin(a) * r; }
      else { x = cx + (lfR() * 2 - 1) * rx; z = cz + (lfR() * 2 - 1) * rz; }
      const y = Math.min(cy + (lfR() * 2 - 1) * ry, -2), am = amp * (.4 + .6 * lfR());
      if (sdf(x, y, z) > 1.5 * am + 1.3 * size + .3) {
        const d = .75 / Math.max(col[0], col[1], col[2], .01);
        out.push(x, y, z, size, col[0] * d + lfR() * .25, col[1] * d + lfR() * .25, col[2] * d + lfR() * .25, lfR() * 6.28, am, rate * (.7 + .6 * lfR()), shape, pulse * (.85 + .3 * lfR()));
        return;
      }
    }
  };
  const shp = () => { const r = lfR(); return r < .35 ? .38 : r < .8 ? .75 : 1.05; };   // moon / standard / tall bell
  for (let i = 0; i < 70; i++) put(0, -29, -26, 4.8, 19, 4.8, .22 + .3 * lfR(), lfR() < .7 ? [.3, .75, 1] : [1, .5, .9], 1, shp(), .08, 1.5, 12, 1);   // Oculus bloom
  for (const L of LM.slice(2, 6)) for (let i = 0; i < 22; i++) put(L[0], L[1], L[2], 8, 5, 8, .35 + .45 * lfR(), [L[3], L[4], L[5]], 1.2, shp(), .07, 1.4, 14, 1);   // grotto clusters
  for (const L of LM) for (let i = 0; i < 3; i++) put(L[0], L[1], L[2], 9, 6, 9, .35 + .45 * lfR(), [L[3], L[4], L[5]], 1.2, shp(), .07, 1.4, 12, 0);   // landmark clusters
  for (let i = 0; i < 22; i++) put(S[0] + fx * 14, -10, S[2] + fz * 14, 24, 4, 24, .4 + .5 * lfR(), [.3, .6, 1], 1.5, shp(), .06, 1.4, 12, 0);   // drifters ahead of SPAWN
  for (let i = 0; i < 6; i++) put(115, -100, 30, 20, 25, 20, 1.2 + .7 * lfR(), [.5, .2, 1], .8, .8, .05, .9, 120, 0);   // abyss lanterns
  for (let i = 0; i < 5; i++) put(S[0] + (lfR() * 2 - 1) * 45, -12, S[2] + 8 + lfR() * 12, 4, 4, 4, 1.1 + .5 * lfR(), [.4, .8, 1], 1.5, .8, .05, .9, 20, 0);   // a few big lanterns
  for (let i = out.length / 12 - 1; i > 0; i--) {   // shuffle so every prefix is representative
    const j = lfR() * (i + 1) | 0;
    for (let k = 0; k < 12; k++) { const t = out[i * 12 + k]; out[i * 12 + k] = out[j * 12 + k]; out[j * 12 + k] = t; }
  }
  return out;
}
// bubble vents: seabed near the gate, plateau, grotto floors, oculus floor
function lfVents() {
  const cand = [[-14, 118, -18], [16, 108, -18], [26, 126, -18], [-30, 124, -18], [6, 134, -18], [30, 48, -2], [-25, 60, -2]], v = [];
  for (const L of LM.slice(2, 6)) { const o = lfOpen([L[0], L[1], L[2]], 4, 30); cand.push([o[0], o[2], o[1]]); }
  cand.push([2, -26, -40]);
  for (const c of cand) {
    const y = lfGround(c[0], c[1], c[2]);
    if (y != null && y > -125) v.push(c[0], y + .1, c[1], Math.min(12 + 5 * lfR(), -1.5 - y));
  }
  lfVN.fill(0); lfVN.set(v.slice(0, 48));
}
// seabed height table for the stingrays: the max sand height in a 5 m cell neighbourhood (conservative)
function lfSeabed() {
  for (let iz = 0; iz < 8; iz++) for (let ix = 0; ix < 9; ix++) {
    const x = -20 + ix * 5, z = 93 + iz * 5;
    let m = -40;
    for (const o of [[0, 0], [2.5, 0], [-2.5, 0], [0, 2.5], [0, -2.5]]) { const y = lfGround(x + o[0], z + o[1], -10); if (y != null) m = Math.max(m, y); }
    lfSB[iz * 9 + ix] = m < -39 ? -26 : m;
  }
}
function lifeInit() {
  lfSeabed();
  lfKS = new Float32Array(lfKelp()); lfGS = new Float32Array(lfGrass()); lfJS = new Float32Array(lfJelly());
  lfC[0] = lfKS.length / 4; lfC[1] = lfGS.length / 4; lfC[2] = lfJS.length / 12;
  lfV[0] = lfA(lfKO, 1, 35048); lfV[5] = lfA(lfGO, 1, 35048); lfV[1] = lfA(lfJO, 3, 35048);
  lfFishInit();
  lfV[2] = lfA(lfFO, 2, 35048);
  lfV[3] = gl.createVertexArray();   // attribute-less (points)
  // rays: kind, phase, size, direction. First 3 cover the original path kinds, then the two stingrays, then the abyss manta, then repeats.
  lfV[4] = lfA(new Float32Array([0, 0, 1, 1, 1, 0, 1.1, 1, 2, 0, 1.15, 1, 3, 0, .85, 1, 3, 3.4, 1, -1, 4, 0, .8, 1, 0, 3.1416, .9, 1, 1, 3.1416, 1, -1, 2, 3.1416, 1.05, -1]), 1);
  // turtles: centre xyz, phase / radius x, radius z, size, direction  (ovals near SPAWN between the surface and the plateau)
  lfV[6] = lfA(new Float32Array([-8, -6, 116, 0, 16, 11, 1, 1, 14, -6.5, 110, 2.5, 13, 10, .85, -1]), 2);
  lfVents();
  gl.bindVertexArray(null);
}
// upload n instances (f floats each) of arr into VAO i's buffer, then draw them with program i (U() sets the shared uniforms)
function lfDyn(i, arr, n, f, mode, cnt) {
  if (!n) return;
  gl.bindVertexArray(lfV[i]); gl.bindBuffer(34962, lfV[i].b); gl.bufferSubData(34962, 0, arr, 0, n * f);
  U(lfP[i]);
  if (i == 2) gl.uniform4fv(lfP[2].l('lFS'), lfFS);
  gl.drawArraysInstanced(mode, 0, cnt, n); lfVerts += cnt * n;
}
function lifeDraw(t, dt, pass) {
  const q = QL;
  if (lfQ != q) {   // programs carry `#define Q`, so rebuild when quality changes (also the first build)
    lfP.map(p => gl.deleteProgram(p));
    lfQ = q;
    lfP = [P(lfG + lfKV, lfH + lfKF), P(lfG + lfJV, lfH + lfJF), P(lfG + lfFV, lfH + lfFF), P(lfSV, lfSF), P(lfG + lfMV, lfH + lfMF),
      P(lfG + lfGV, lfH + lfGF), P(lfG + lfTV, lfH + lfTF), P(lfBV, lfBF)];
    lfAct();
  }
  if (PB()) return;
  lfCamUpdate();
  if (pass == 0) {
    lfVerts = 0;
    if (!paused) lfStep(dt, t);
    lfDyn(0, lfKO, lfPack4(lfKS, lfKO, lfCnt.kelp[q], lfRange.kelp, .5, 2.5), 4, 5, 16);        // kelp (triangle strips)
    lfDyn(5, lfGO, lfPack4(lfGS, lfGO, lfCnt.grass[q], lfRange.grass, .5, 1.2), 4, 4, 36);      // seagrass
    lfDyn(2, lfFO, lfPackF(lfFO), 8, 4, 168);                                                   // fish
    U(lfP[4]); gl.uniform1fv(lfP[4].l('lSB'), lfSB);                                            // rays + stingrays + abyss manta
    gl.bindVertexArray(lfV[4]); gl.drawArraysInstanced(4, 0, 624, lfCnt.ray[q]); lfVerts += 624 * lfCnt.ray[q];
    lfX(6, 4, 0, 792, lfCnt.turtle[q]); lfVerts += 792 * lfCnt.turtle[q];                       // turtles
  } else {
    gl.enable(3042); gl.depthMask(false); gl.blendFunc(770, 771);
    const jn = lfPackJ(lfJO, lfCnt.jelly[q]);
    if (jn) {
      gl.bindVertexArray(lfV[1]); gl.bindBuffer(34962, lfV[1].b); gl.bufferSubData(34962, 0, lfJO, 0, jn * 12);
      U(lfP[1]); gl.drawArraysInstanced(4, 0, 192, jn);                                           // jelly bells (alpha)
      gl.blendFunc(1, 1);
      gl.drawArraysInstanced(4, 192, 144, jn); lfVerts += 336 * jn;                               // tentacles (additive; same program + VAO)
    }
    gl.blendFunc(1, 1);
    if (cam.p[1] < 14) {                                        // particles are only visible near / under the water
      const NI = 24 + 12 * q;
      U(lfP[7]); gl.uniform4fv(lfP[7].l('lVN'), lfVN);
      gl.bindVertexArray(lfV[3]);
      for (let v = 0; v < 12; v++) if (lfVN[v * 4 + 3] > .1 && lfSee(lfVN[v * 4], lfVN[v * 4 + 1] + lfVN[v * 4 + 3] * .5, lfVN[v * 4 + 2], lfVN[v * 4 + 3] * .5 + 1, 70)) { gl.drawArrays(0, v * NI, NI); lfVerts += NI; }   // bubble streams of nearby vents
      lfX(3, 0, 0, lfCnt.snow[q], 1); lfX(3, 0, 1e5, lfCnt.spore[q], 1); lfX(3, 0, 2e5, lfCnt.plank[q], 1);   // snow, spores, plankton
      lfVerts += lfCnt.snow[q] + lfCnt.spore[q] + lfCnt.plank[q];
    }
    gl.disable(3042); gl.depthMask(true);
  }
  gl.bindVertexArray(null);
}
