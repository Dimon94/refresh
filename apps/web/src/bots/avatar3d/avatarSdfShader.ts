import { AVATAR_EYE_STYLES } from "../../../../../packages/client-runtime/src/botAvatarMotion";

const geometry = `
uniform vec4 uFace;
uniform vec4 uEye;
uniform vec2 uLook;
uniform vec3 uPin;
uniform int uAccessory;
uniform int uStyle;
${AVATAR_EYE_STYLES.map((name, index) => `const int EYE_${name.toUpperCase()} = ${index};`).join("\n")}
uniform vec2 uResolution;
uniform int uShapeA;
uniform int uShapeB;
uniform int uMaterialA;
uniform int uMaterialB;
uniform float uMorphT;
uniform vec3 uBaseColor;
uniform float uBobY;
uniform vec3 uRotation;     // x: tiltX, y: tiltY + spinY, z: rollZ
uniform vec3 uScale;
uniform vec4 uOrientation;
uniform vec2 uDetail; // articulated parts, opacity loss
uniform vec4 uPress;        // horizontal travel, influence, two shape-specific deformations
uniform vec2 uLightOffset;  // subtle cursor-driven light shift
uniform float uEnergy;      // 0..1 activity intensity
uniform float uPhase;       // animation phase
uniform float uShadowScale;
uniform float uShadowOpacity;
uniform float uShadowOffsetX;
uniform float uShowShadow;  // 1.0 for floating stage/hero/card, 0.0 for tight inline icon

const float PI = 3.14159265359;
const float TAU = 6.28318530718;

mat2 rot2(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

float smin(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-4);
  return min(a, b) - h * h * k * 0.25;
}

float smax(float a, float b, float k) {
  return -smin(-a, -b, k);
}

// --- Primitive SDF building blocks ---

float sdRoundBox(vec3 p, vec3 b, float r) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a;
  vec3 ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

float sdTorusZ(vec3 p, vec2 t) {
  vec2 q = vec2(length(p.xy) - t.x, p.z);
  return length(q) - t.y;
}

float sdEllipsoid(vec3 p, vec3 r) {
  float k0 = length(p / r);
  float k1 = length(p / (r * r));
  return k0 * (k0 - 1.0) / max(k1, 1e-4);
}

float sdHexPrism(vec3 p, vec2 h) {
  const vec3 k = vec3(-0.8660254, 0.5, 0.57735027);
  vec3 q = abs(p);
  q.xy -= 2.0 * min(dot(k.xy, q.xy), 0.0) * k.xy;
  vec2 d = vec2(
    length(q.xy - vec2(clamp(q.x, -k.z * h.x, k.z * h.x), h.x)) * sign(q.y - h.x),
    q.z - h.y
  );
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}

// --- Analytic 3D Bot Character Shapes ---

float evalShape(vec3 p, int shapeId) {
  vec3 motion = shapeId==uShapeB ? vec3(uPress.zw,uDetail.x) : vec3(0.);
  float flex=motion.x, twist=motion.y, part=motion.z;
  // 0: circle (plump sphere)
  if (shapeId == 0) {
    float sphere=length(p)-.50;
    if(uShapeB!=0 || uPress.z<=0.) return sphere;
    vec2 rim=vec2(length(p.xy),abs(p.z));
    vec2 d=rim-vec2(.30,.25);
    float wheel=length(max(d,0.))+min(max(d.x,d.y),0.)-.20;
    float groove=length(rim-vec2(.35,.46))-.034;
    return mix(sphere,smax(wheel,-groove,.022),uPress.z);
  }
  // 1: cube (rounded 3D bevelled cube at classic 3/4 view)
  if (shapeId == 1) {
    vec3 q = p;
    q.xz *= rot2(0.42);
    q.yz *= rot2(0.34);
    q.xy *= rot2(-0.18);
    if(flex!=0.) q.xz*=rot2(flex*smoothstep(-.13,.13,q.y));
    float bevel=sdRoundBox(q, vec3(0.285-.084*twist), 0.115+.13*twist);
    if(part>0.){
      vec3 lid=q-vec3(0.,.205,-.26);
      lid.yz*=rot2(1.18*part);
      float top=sdRoundBox(lid-vec3(0.,.09,.26),vec3(.32,.018,.32),.08);
      float box=sdRoundBox(q+vec3(0.,.095,0.),vec3(.285,.19,.285),.115);
      return mix(bevel,min(top,box),smoothstep(0.,.28,part));
    }
    return bevel;
  }
  // 2: donut (iconic plump upright 3D torus tilted gently toward viewer)
  if (shapeId == 2) {
    vec3 q = p;
    q.xz *= rot2(-0.18);
    q.yz *= rot2(0.24);
    q.yz*=rot2(twist*q.x*2.7);
    return sdTorusZ(q, vec2(0.325-.072*flex, 0.195+.065*flex));
  }
  // 3: pill (tilted plump capsule)
  if (shapeId == 3) {
    vec3 q = p;
    q.xy *= rot2(-0.32);
    q.xz *= rot2(-0.18);
    float halfLength=.21+.148*flex;
    q.z-=twist*q.y*.45;
    return sdCapsule(q, vec3(0.,-halfLength,0.),vec3(0.,halfLength,0.),.245);
  }
  // 4: blob (soft plump organic pebble-cushion)
  if (shapeId == 4) {
    vec3 q = p;
    q.xz *= rot2(0.18);
    q.x-=flex*(q.y*q.y*1.08-.055);
    q.y-=.085*max(twist,0.)*cos(6.*q.x);
    q.xz*=1.-.49*min(part,0.)*smoothstep(-.38,.03,q.y);
    q.yz*=1.-min(twist,0.)*1.54*(1.-smoothstep(.0,.25,abs(q.x)));
    float base = sdEllipsoid(q, vec3(0.49, 0.46, 0.37));
    float organic = 0.025 * sin(q.x * 5.2 + 0.6) * cos(q.y * 4.8);
    if(part>0.) base=smin(base,sdCapsule(q,vec3(.28,0.,0.),vec3(.32+.34*part,.25*part,.06),.095),.085);
    return base + organic;
  }
  // 5: drop (sculpted plump 3D teardrop)
  if (shapeId == 5) {
    vec3 q = p - vec3(0.0, -0.05, 0.0);
    q.x+=twist*.24*smoothstep(-.12,.49,q.y);
    q.xz*=1.+flex*(.49-.94*smoothstep(-.21,.32,q.y));
    float t = clamp((q.y + 0.32) / 0.88, 0.0, 1.0);
    float pinch = mix(1.0, 0.34, t * t);
    vec3 s = vec3(q.x / pinch, (q.y - 0.06) * 0.92, q.z / pinch);
    float body = (length(s) - 0.38) * 0.62;
    float baseSphere = length(q - vec3(0.0, -0.10, 0.0)) - 0.355;
    float tip = sdCapsule(q, vec3(0.0, 0.0, 0.0), vec3(0.0, 0.42, 0.0), mix(0.26, 0.065, clamp((q.y) / 0.42, 0.0, 1.0)));
    float drop=smin(baseSphere,min(body,tip),.14);
    if(part>0.) drop=smin(drop,length(q-vec3(.155*twist,.32+.37*part,.035))-.085*part,.045);
    return drop;
  }
  // 6: tri (sculpted rounded 3D triangular cushion / pyramid)
  if (shapeId == 6) {
    vec3 q = p - vec3(0.0, -0.05, 0.0);
    q.xz *= rot2(-0.20);
    q.yz *= rot2(0.14);
    q.z-=max(0.,flex)*max(.0,.28-.72*length(q.xy))-.28*twist*smoothstep(.04,.42,abs(q.x));
    q.y+=min(flex,0.)*.16*(1.-smoothstep(.03,.33,abs(q.x)));
    vec2 k = vec2(0.8660254, 0.5);
    vec2 a = vec2(abs(q.x), q.y + 0.06);
    float d2 = smax(dot(a,k)-0.205,-a.y-0.21,0.115);
    d2=smax(d2,a.y-0.34,0.09);
    vec2 w = vec2(d2, abs(q.z) - 0.13);
    return min(max(w.x, w.y), 0.0) + length(max(w, 0.0)) - 0.135;
  }
  // 7: cushion (puffy diamond-rotated rounded pillow)
  if (shapeId == 7) {
    vec3 q = p;
    q.xy *= rot2(PI * 0.25);
    q.xz *= rot2(0.20);
    q.yz *= rot2(0.18);
    q.z+=flex*.19*(1.-smoothstep(.02,.41,length(q.xy)))+twist*q.x*q.y*1.62+min(0.,part)*q.x*q.x*1.78;
    q.x+=max(part,0.)*q.y*q.y*.64;
    float box = sdRoundBox(q, vec3(0.27, 0.27, 0.17), 0.145);
    return box - 0.025 * (1.0 - smoothstep(0.0, 0.42, length(q.xy)));
  }
  // 8: star (plump 5-pointed puffy 3D star)
  if (shapeId == 8) {
    vec3 q = p;
    q.yz *= rot2(0.14);
    float r = length(q.xy);
    float ang = atan(q.y, q.x) - PI * 0.5;
    float sector = TAU / 5.0;
    float a = mod(ang + sector * 0.5, sector) - sector * 0.5;

    // Sharper star points with plump rounded tips.
    float starRad = mix(0.245, 0.46, pow(max(0.,0.5 + 0.5 * cos(a * 5.0)), 1.35));
    starRad += uPress.z * smoothstep(0.25,0.46,starRad);
    q.z -= uPress.w * smoothstep(0.21,0.52,r);
    float d2 = r - starRad;
    float thickness = mix(0.19, 0.11, clamp(r / 0.48, 0.0, 1.0));
    float d3 = length(vec2(max(d2, 0.0), max(abs(q.z) - thickness * 0.55, 0.0))) +
               min(max(d2, abs(q.z) - thickness * 0.55), 0.0) - 0.065;
    return min(d3, length(q) - 0.28) * 0.48;
  }
  // 9: flower (5 plump rounded petals + center dimple)
  if (shapeId == 9) {
    vec3 q = p;
    q.yz *= rot2(0.16);
    float d = 1e5;
    for (int i = 0; i < 5; i++) {
      float a = float(i) * (TAU / 5.0) + PI * 0.5;
      vec3 c = vec3(cos(a) * 0.285, sin(a) * 0.285, 0.0);
      float open=max(flex,0.)*smoothstep(-.7,.57,part+float(i)*.34-.59);
      float wind=min(flex,0.)*sin(part*3.+c.x*6.);
      float fold=max(twist,0.);
      c.xy*=1.+.22*open-.48*fold+.17*wind;
      c.z+=.19*fold-.126*open+.138*wind;
      if(i==0) c.y-=min(twist,0.)*.184;
      float petal = sdEllipsoid(q - c, vec3(0.215, 0.215, 0.185));
      d = smin(d, petal, 0.055);
    }
    float center = sdEllipsoid(q, vec3(0.21, 0.21, 0.165));
    float dimple = length(q - vec3(0.0, 0.0, 0.18)) - 0.095;
    return smax(smin(d, center, 0.06), -dimple, 0.04);
  }
  // 10: crescent (plump 3D arched crescent moon / croissant)
  if (shapeId == 10) {
    vec3 q = p - vec3(0.0, -0.08, 0.0);
    q.xy *= rot2(-0.16);
    q.yz *= rot2(0.18);
    q.z+=part*q.x*.73;
    float spread=1.24-.48*flex;
    vec2 sc = vec2(sin(spread),cos(spread));
    vec2 p2 = vec2(abs(q.x), q.y);
    float k = (sc.y * p2.x > sc.x * p2.y) ? dot(p2, sc) : length(p2);
    float dArc = sqrt(max(0.0, dot(p2, p2) + 0.35 * 0.35 - 2.0 * 0.35 * k));
    float taper = mix(0.23, 0.16, smoothstep(0.,0.48,abs(q.x)));
    float moon=length(vec2(dArc,q.z))-taper;
    return mix(moon,length(q-vec3(0.,.07,0.))-.48,twist);
  }
  // 11: twin (two softly fused plump spheres)
  if (shapeId == 11) {
    vec3 q = p;
    q.xy *= rot2(-0.22);
    q.xz *= rot2(0.16);
    vec3 shift=vec3(.096*flex,-.124*part,.045*part);
    float a = length(q+shift-vec3(-.21,.04,.02))-.31-.093*twist;
    float b = length(q-shift-vec3(.22,-.05,-.02))-.295+.093*twist;
    float pair=smin(a,b,.10);
    if(flex>0.) pair=smin(pair,sdCapsule(q,-shift,shift,.134),.068*flex);
    return pair;
  }
  // 12: pebble (smooth asymmetric river stone)
  if (shapeId == 12) {
    vec3 q = p;
    q.xy *= rot2(0.25);
    q.xz *= rot2(-0.20);
    q.z+=twist*.57*q.x*q.x;
    q.y+=flex*.31*q.x;
    return sdEllipsoid(q, vec3(0.51, 0.38, 0.34));
  }
  // 13: cloud (fluffy multi-lobe 3D cloud)
  if (shapeId == 13) {
    vec3 q = p - vec3(0.0, -0.04, 0.0);
    q.x+=min(flex,0.)*.6*q.y;
    q.y+=min(part,0.)*.088*cos(q.x*11.);
    float c1=length(q-vec3(-.23+.11*min(twist,0.),-.03,0.))-.23-.087*max(flex,0.);
    float c2=length(q-vec3(.23-.11*min(twist,0.),-.03,0.))-.22-.08*max(part,0.);
    float c3=length(q-vec3(-.04,.13-.103*min(twist,0.),.02))-.27-.092*max(twist,0.);
    float c4 = length(q - vec3(0.12, 0.09, -0.02)) - 0.21;
    float base = sdCapsule(q, vec3(-0.24, -0.08, 0.0), vec3(0.24, -0.08, 0.0), 0.185);
    return smin(smin(smin(c1, c2, 0.10), smin(c3, c4, 0.10), 0.10), base, 0.09);
  }
  // 14: ghost (cute dome body with gentle scalloped bottom)
  if (shapeId == 14) {
    vec3 q = p;
    float hem=1.-smoothstep(-.39,.04,q.y);
    q.x+=part*.135*sin(6.*q.y);
    q.xz*=1.+.34*flex*hem-.28*twist*hem;
    q.z-=twist*.22*hem;
    q.y-=.23*twist*hem;
    float dome = sdCapsule(q, vec3(0.0, -0.14, 0.0), vec3(0.0, 0.15, 0.0), 0.34);
    float wave = 0.045 * cos(q.x * 16.0) * (1.-smoothstep(-0.35,0.05,q.y));
    return dome + wave;
  }
  // 15: cat (plump round head with two softly blended rounded cat ears)
  if (shapeId == 15) {
    vec3 q = p - vec3(0.0, -0.06, 0.0);
    float head = sdEllipsoid(q, vec3(0.42, 0.38, 0.36));
    vec3 eq = vec3(abs(q.x), q.y, q.z);
    float fold = q.x < 0. ? uPress.z : uPress.w;
    eq.xy = (eq.xy - vec2(.18,.20)) * rot2(fold) + vec2(.18,.20);
    float ear = sdCapsule(eq, vec3(0.18, 0.20, 0.0), vec3(0.30, 0.44, -0.01), mix(0.13, 0.055, clamp((eq.y - 0.20) / 0.24, 0.0, 1.0)));
    return smin(head, ear, 0.09);
  }
  // 16: hex (rounded hexagonal 3D prism)
  if (shapeId == 16) {
    vec3 q = p;
    q.xz *= rot2(-0.24);
    q.yz *= rot2(0.22);
    q.xy+=mat2(twist,part,part,-twist)*q.xy*.22;
    q.z+=sign(q.z)*flex*.145*smoothstep(.18,.47,length(q.xy));
    return sdHexPrism(q, vec2(0.38, 0.18)) - 0.09;
  }
  if (shapeId == 18) {
    vec3 offset = vec3(0.165, 0., 0.);
    vec2 ring = vec2(0.29, 0.087);
    vec3 shift=offset+vec3(.148*flex,0.,.083*sin(PI*flex));
    vec3 l=p+shift,r=p-shift;
    // Independent axes keep a partially compressed ring continuous when a spin interrupts it.
    float mesh=max(twist,0.), orbit=max(-twist,0.);
    l.xz*=rot2(1.48*(.31*mesh-orbit-min(flex,0.)));
    r.yz*=rot2(1.55*orbit);
    l.yz*=rot2(TAU*orbit);
    l.xy*=rot2(TAU*mesh);
    r.xy*=rot2(-TAU*mesh);
    l.x*=1.+.09*mesh;
    r.x*=1.+.09*mesh;
    l.xy*=1.-min(0.,part)*.47;
    r.xy*=1.+max(0.,part)*.47;
    float rings = smin(sdTorusZ(r, ring), sdTorusZ(l, ring), 0.035);
    return smin(rings, sdEllipsoid(p, vec3(0.177, 0.247, 0.144)), 0.045);
  }
  // 17: bean (curved plump 3D kidney bean)
  vec3 q = p;
  q.xy *= rot2(-0.25);
  q.x+=flex*q.y*q.y*1.06+twist*.093*sin(q.y*8.);
  q.x += 0.11 * sin(q.y * 3.8);
  float bean=sdCapsule(q,vec3(-.04,-.22,0.),vec3(-.04,.22,0.),.245);
  if(part>0.) bean=smin(bean,sdCapsule(q,vec3(.06,0.,0.),vec3(.12+.28*part,.25*part,.03),.093),.06);
  return bean;
}

vec3 rotateBy(vec4 q, vec3 p){
  return p + 2. * cross(q.xyz, cross(q.xyz,p) + q.w*p);
}

vec3 toLocalSpace(vec3 p) {
  p.x-=uPress.x;
  p.y-=uBobY;
  p.xy *= rot2(-uRotation.z);
  p.xz *= rot2(uRotation.y);
  p.yz *= rot2(-uRotation.x);
  return rotateBy(vec4(-uOrientation.xyz,uOrientation.w),p)/uScale;
}

vec3 toWorld(vec3 p){
  p=rotateBy(uOrientation,p);
  p.yz *= rot2(uRotation.x);
  p.xz *= rot2(-uRotation.y);
  p.xy *= rot2(uRotation.z);
  return p;
}

// Keep a single SDF evaluation site per loop. Some WebGL drivers inline the whole
// shape library at every call, including both morph endpoints and all normal probes.
float baseField(vec3 p){
  float d=0.;
  int count=uShapeA!=uShapeB && uMorphT>0. ? 2 : 1;
  for(int i=0;i<count;i++){
    float sampleD=evalShape(p,i==0 ? uShapeA : uShapeB);
    d=i==0 ? sampleD : mix(d,sampleD,uMorphT);
  }
  return d;
}

const vec3 probes[4]=vec3[4](vec3(1,-1,-1),vec3(-1,-1,1),vec3(-1,1,-1),vec3(1,1,1));
vec3 baseNormal(vec3 p){
  vec3 n=vec3(0.);
  for(int i=0;i<4;i++){
    vec3 offset=probes[i]*0.0015;
    n+=offset*baseField(p+offset);
  }
  return normalize(n);
}
`;

export const AVATAR_SDF_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;
${geometry}
flat out vec4 leftSeat, rightSeat;
flat out vec3 leftNormal,rightNormal,mountPoint,support;
flat out vec3 leftBend,rightBend,leftEar,rightEar;

// Project each temple onto its own side of the blended head, even for asymmetric shapes.
vec3 temple(float side,float z){
  vec3 p=vec3(side*0.68,uFace.y,z);
  for(int i=0;i<20;i++){
    float d=baseField(p);
    if(abs(d)<0.0002 || abs(p.x)<0.16) break;
    p.x-=side*d*0.76;
  }
  return p;
}

vec4 seat(float side,out vec3 normal){
  vec3 p=vec3(uFace.xy+vec2(side*uFace.z,0.),0.68);
  for(int i=0;i<30;i++){
    float d=baseField(p);
    if(abs(d)<0.00005 || p.z< -0.15) break;
    p.z-=d*0.85;
  }
  normal=baseNormal(p);
  return vec4(p,(1.-smoothstep(0.0003,0.004,abs(baseField(p))))*smoothstep(0.1,0.4,normal.z));
}

void main(){
  vec2 pos=vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position=vec4(pos*2.-1.,0.,1.);
  leftSeat=seat(-1.,leftNormal);
  rightSeat=seat(1.,rightNormal);
  leftBend=leftEar=leftSeat.xyz;
  rightBend=rightEar=rightSeat.xyz;
  if(uAccessory==1){
    leftBend=temple(-1.,leftSeat.z*0.68);
    rightBend=temple(1.,rightSeat.z*0.68);
    leftEar=temple(-1.,0.);
    rightEar=temple(1.,0.);
  }
  mountPoint=uPin;
  if(uAccessory>1){
    for(int i=0;i<8;i++){
      float d=baseField(mountPoint);
      if(abs(d)<0.0002) break;
      mountPoint-=baseNormal(mountPoint)*d*0.85;
    }
  }
  // Descend along the gravity tangent from both feet, projecting back onto the morph field.
  support=vec3(0.,-0.5,0.);
  if(uShowShadow>0.5){
    vec3 gravity=toLocalSpace(vec3(uPress.x,uBobY-1.,0.))*uScale*uScale;
    vec3 feet[2];
    for(int j=0;j<2;j++){
      vec3 p=gravity*0.52+vec3(j==0?-0.26:0.26,0.,0.);
      for(int i=0;i<9;i++){
        vec3 n=baseNormal(p);
        p-=n*baseField(p);
        if(i<6) p+=(gravity-n*dot(n,gravity))*0.115;
      }
      feet[j]=toWorld(p*uScale);
    }
    support=mix(feet[0],feet[1],smoothstep(-0.06,0.06,feet[0].y-feet[1].y));
    support.y=min(feet[0].y,feet[1].y);
  }
}
`;

export const AVATAR_SDF_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
${geometry}
flat in vec4 leftSeat, rightSeat;
flat in vec3 leftNormal,rightNormal,mountPoint,support;
flat in vec3 leftBend,rightBend,leftEar,rightEar;
out vec4 fragColor;

vec3 keyLight(){
  return normalize(vec3(-0.55 + uLightOffset.x * 0.7, 0.78 + uLightOffset.y * 0.55, 0.85));
}

float stitchHeight(vec3 p){
  float longitude=atan(p.x,p.z)*7.0/PI;
  float row=p.y*16.;
  float u=fract(longitude*2.+floor(row)*0.5)-0.5;
  float v=fract(row)-0.5;
  float loop=abs(u)-0.21-0.22*v;
  return exp(-loop*loop*74.)*(1.-smoothstep(0.29,0.6,abs(v)))*smoothstep(0.04,0.21,length(p.xz));
}

float weight(int id){
  return mix(float(uMaterialA==id),float(uMaterialB==id),uMorphT);
}

float luminous(){
  return weight(7)+weight(8)+weight(10)+weight(11);
}

vec2 eyeSize(float side){
  vec2 size=vec2(0.029,0.058);
  if(uStyle==EYE_DOT) size=vec2(0.045);
  if(uStyle==EYE_OVAL) size=vec2(0.037,0.065);
  if(uStyle==EYE_PIXEL) size=vec2(0.041);
  if(uStyle==EYE_SLEEPY) size=vec2(0.048,0.032-side*0.005);
  if(uStyle==EYE_TIRED) size=vec2(0.042,0.035);
  if(uStyle==EYE_WINK) size=vec2(0.045);
  if(uStyle==EYE_SQUINT || uStyle==EYE_SMILE || (uStyle==EYE_WINK && side>0.)) size=vec2(0.058,0.014);
  size*=mix(vec2(1.),vec2(0.7,1.35),weight(6));
  size*=mix(vec2(1.),vec2(0.84,1.10),luminous()-weight(10));
  size*=uFace.w*(1.+0.26*(1.-smoothstep(32.,115.,uResolution.x)));
  size*=vec2(uEye.x,max(0.1,uEye.y*(1.+side*uEye.w)));
  return max(size,vec2(0.64/uResolution.x));
}

mat3 eyeBasis(vec3 n,float side){
  vec3 x=normalize(vec3(n.z,0.,-n.x));
  vec3 y=cross(n,x);
  float a=side*(uEye.z-(uStyle==EYE_SLEEPY?0.17:0.));
  return mat3(x*cos(a)+y*sin(a),y*cos(a)-x*sin(a),n);
}

vec3 socketPoint(vec3 p,float side){
  vec3 n=side<0.?leftNormal:rightNormal;
  vec3 seatPos=side<0.?leftSeat.xyz:rightSeat.xyz;
  vec3 q=(p-seatPos)*eyeBasis(n,side)-vec3(uLook,0.);
  if(uStyle==EYE_SMILE || (uStyle==EYE_WINK && side>0.)){
    float u=clamp(q.x/eyeSize(side).x,-1.,1.);
    q.y-=(0.016-0.032*u*u)*uFace.w*uEye.y;
  }
  return q;
}

float socket(vec3 p){
  if(uStyle==EYE_NONE) return 0.;
  float side=p.x<uFace.x?-1.:1.;
  vec4 seatPos=side<0.?leftSeat:rightSeat;
  if(distance(p,seatPos.xyz)>0.16) return 0.;
  vec3 q=socketPoint(p,side);
  vec2 size=eyeSize(side);
  float r=length(q.xy/size);
  return seatPos.w*(1.-smoothstep(0.63,1.48,r))*(1.-smoothstep(0.035,0.09,abs(q.z)));
}

// Fast deterministic 3D hash and gradient-like value noise (no texture lookups).
float hash31(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}

vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);

  float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
  float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash31(i + vec3(1.0, 1.0, 1.0));

  float nx00 = mix(n000, n100, u.x);
  float nx10 = mix(n010, n110, u.x);
  float nx01 = mix(n001, n101, u.x);
  float nx11 = mix(n011, n111, u.x);
  float nxy0 = mix(nx00, nx10, u.y);
  float nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
}

float fbm3(vec3 p) {
  float value = 0.0;
  float amp = 0.52;
  for (int i = 0; i < 3; i++) {
    value += amp * noise3(p);
    p = p * 2.07 + vec3(13.1, 7.7, 5.3);
    amp *= 0.48;
  }
  return value;
}

// 3D Voronoi returning: x = F1 distance, y = edge distance (F2 - F1), z = cell hash.
vec3 voronoi3(vec3 x) {
  vec3 n = floor(x);
  vec3 f = fract(x);
  float md1 = 8.0;
  float md2 = 8.0;
  vec3 bestCell = vec3(0.0);

  for (int k = -1; k <= 1; k++) {
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec3 g = vec3(float(i), float(j), float(k));
        vec3 o = hash33(n + g);
        vec3 r = g + (0.12 + 0.76 * o) - f;
        float d = dot(r, r);
        if (d < md1) {
          md2 = md1;
          md1 = d;
          bestCell = n + g;
        } else if (d < md2) {
          md2 = d;
        }
      }
    }
  }
  float f1 = sqrt(md1);
  float f2 = sqrt(md2);
  return vec3(f1, f2 - f1, hash31(bestCell));
}

// Voronoi cell-center offset vector for crystal flat-facet shading.
vec3 voronoiFacetDir(vec3 x) {
  vec3 n = floor(x);
  vec3 f = fract(x);
  float md = 8.0;
  vec3 bestOffset = vec3(0.0, 1.0, 0.0);
  for (int k = -1; k <= 1; k++) {
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec3 g = vec3(float(i), float(j), float(k));
        vec3 o = hash33(n + g);
        vec3 r = g + (0.15 + 0.70 * o) - f;
        float d = dot(r, r);
        if (d < md) {
          md = d;
          bestOffset = o * 2.0 - 1.0;
        }
      }
    }
  }
  return normalize(bestOffset + 1e-4);
}

// Compute physical material micro-displacement directly on the SDF for genuine tactile silhouettes.
float evalMaterialDisplacement(vec3 p, int matId, int shapeId) {
  // 1: plush: fine, cozy, high-frequency curly sherpa / teddy fleece micro-tufts!
  if (matId == 1) {
    float tuft=(noise3(p*19.5+vec3(1.4,2.1,0.8))-0.5)*0.032*smoothstep(20.,90.,uResolution.x);
    if(uResolution.x>68.) tuft+=(noise3(p*36.)-0.5)*0.016*smoothstep(68.,185.,uResolution.x);
    if(uResolution.x>175.) tuft+=(noise3(p*68.)-0.5)*0.008*smoothstep(175.,320.,uResolution.x);
    return shapeId==8 ? -0.46*tuft : -tuft;
  }
  // 3: glazed: slightly raised wavy icing/glaze drip cap cascading down the front face.
  if (matId == 3) {
    float dripLine = 0.05 + 0.095 * sin(p.x * 11.0 + 0.6) + 0.048 * cos(p.x * 19.0 - p.z * 8.0);
    float glazeMask = smoothstep(dripLine - 0.042, dripLine + 0.028, p.y);
    return -glazeMask * 0.020;
  }
  // 4: spiky: Lipschitz-safe crisp radial 3D conical spikes all over the silhouette!
  if (matId == 4) {
    vec3 v = voronoi3(p * 6.4 + vec3(2.3));
    float cone = pow(clamp(1.0 - v.x * 1.38, 0.0, 1.0), 1.95);
    return -cone * 0.082;
  }
  // 6: knitted: chunky directional cable/ribbed knit wool grooves!
  if (matId == 6) {
    return -0.011*stitchHeight(p);
  }
  // 10: wireframe: raised Voronoi organic web struts.
  if (matId == 10) {
    vec3 v = voronoi3(p * 6.2 + vec3(0.7));
    float strut = 1.0 - smoothstep(0.025, 0.11, v.y);
    return -strut * 0.004;
  }
  return 0.0;
}

float mapScene(vec3 worldP) {
  vec3 p = toLocalSpace(worldP);
  float d=baseField(p);
  // Apply physical surface displacement only near the surface to save cycles in empty space.
  if (d < 0.14) {
    float dispA = evalMaterialDisplacement(p, uMaterialA, uShapeA);
    if (uMorphT > 0.001 && uMaterialA != uMaterialB) {
      float dispB = evalMaterialDisplacement(p, uMaterialB, uShapeB);
      dispA=mix(dispA,dispB,uMorphT);
    }
    float press=socket(p);
    d+=dispA*(1.-press)+press*uFace.w*(1.-luminous())*(0.013+0.006*(weight(0)+weight(3)+weight(5)));
  }
  // Compensate for non-uniform squash/stretch so raymarching stays Lipschitz safe.
  return d * min(min(uScale.x, uScale.y),uPress.y>0.?uScale.z:2.);
}

vec3 calcNormal(vec3 p) {
  vec3 n=vec3(0.);
  for(int i=0;i<4;i++){
    vec3 offset=probes[i]*0.0022;
    n+=offset*mapScene(p+offset);
  }
  return normalize(n);
}

// 4-step analytic SDF ambient occlusion for deep donut-hole & wool-crevice richness.
float calcAO(vec3 pos, vec3 nor) {
  float occ = 0.0;
  float sca = 1.0;
  for (int i = 0; i < 4; i++) {
    float h = 0.025 + 0.055 * float(i);
    float d = mapScene(pos + h * nor);
    occ += (h - d) * sca;
    sca *= 0.72;
  }
  return clamp(1.0 - 2.35 * occ, 0.16, 1.0);
}

vec3 paletteRainbow(float t) {
  return 0.55 + 0.45 * cos(TAU * (t + vec3(0.0, 0.33, 0.67)));
}

vec3 shadeMaterial(
  vec3 worldP,
  vec3 localP,
  vec3 N,
  vec3 V,
  float ao,
  int matId,
  int shapeId,
  out float outAlpha
) {
  outAlpha = 1.0;

  // Studio 4-light rig matching dark-stage reference:
  // 1) Key softbox upper-left-front (nudged by hover cursor)
  vec3 Lkey = keyLight();
  // 2) Cool sky fill from top-right
  vec3 Lfill = normalize(vec3(0.65, 0.55, 0.35));
  // 3) Soft floor bounce from directly below (gives signature luminous under-belly!)
  vec3 Lbounce = vec3(0.0, -1.0, 0.22);
  // 4) Rim light from behind-top
  vec3 Lrim = normalize(vec3(0.12, 0.52, -0.84));

  // Convert sRGB uniform color to linear light space before PBR shading.
  vec3 base = pow(max(uBaseColor, vec3(0.001)), vec3(2.2));
  float NdotV = max(dot(N, V), 0.0);
  float fresnel = pow(1.0 - NdotV, 3.0);
  float softRim = pow(1.0 - NdotV, 2.2);


  float pulse = 1.0 + uEnergy * 0.025;

  // --- 0: CLAY (soft matte-satin polymer clay) ---
  if (matId == 0) {
    float wrapDiff = clamp((dot(N, Lkey) + 0.36) / 1.36, 0.0, 1.0);
    float fillDiff = max(dot(N, Lfill), 0.0) * 0.24;
    float bounce = clamp(dot(N, Lbounce) * 0.5 + 0.5, 0.0, 1.0) * 0.14;
    vec3 H = normalize(Lkey + V);
    float spec = pow(max(dot(N, H), 0.0), 16.0) * 0.16;
    float rim = softRim * (0.24 + 0.30 * max(dot(N, Lrim), 0.0));

    vec3 col = base * (0.16 + wrapDiff * 0.96 + fillDiff) * pow(ao, 1.2);
    col += mix(base, vec3(0.55, 0.72, 1.0), 0.42) * bounce * ao;
    col += vec3(0.95, 0.97, 1.0) * spec;
    col += mix(base, vec3(0.85, 0.92, 1.0), 0.55) * rim * 0.36;
    return col * pulse;
  }

  // --- 1: PLUSH (hero fluffy wool / fleece, matching reference blue donut!) ---
  if (matId == 1) {
    vec3 macroN=normalize(toWorld(baseNormal(localP)/uScale));
    float lod=smoothstep(95.,310.,uResolution.x);
    float cluster=noise3(localP*19.5+vec3(1.4,2.1,0.8));
    vec3 strand=shapeId==2 ? normalize(vec3(-localP.y,localP.x,0.08)):normalize(vec3(0.28,1.,0.19));

    vec3 fiberP=(localP-0.65*dot(localP,strand)*strand)*132.+0.86*cluster;
    float fiber=0.5;
    if(lod>0.) fiber=mix(fiber,noise3(fiberP),lod);
    vec3 grad=toWorld(cross(strand,vec3(0.32,0.1,1.))*(fiber-0.5)/uScale);
    vec3 normal=normalize(mix(macroN,N,0.60)+0.83*(grad-macroN*dot(grad,macroN)));
    float wrap=clamp((dot(normal,Lkey)+0.46)/1.46,0.,1.);
    float tip=0.5+smoothstep(22.,84.,uResolution.x)*(cluster-0.5)*0.78+(fiber-0.5)*0.84;
    float height=max(0.,worldP.y-support.y);
    float belly=(1.-smoothstep(0.0,0.116,height))*smoothstep(0.43,0.95,-normal.y);
    float sheen=pow(1.-clamp(dot(normal,V),0.,1.),3.)*(0.21+0.79*wrap);
    vec3 wool=mix(base,vec3(0.65,0.78,1.),0.039);
    wool*=mix(vec3(1.),vec3(1.04,0.96,0.84),smoothstep(0.,0.4,base.b-base.r));
    vec3 col=wool*(0.125+0.49*wrap+0.045*max(dot(normal,Lfill),0.))*(0.56+0.88*tip);
    col+=mix(base,vec3(0.64,0.76,1.),0.32)*(0.17*belly+0.47*sheen);
    col+=mix(wool,vec3(0.62,0.79,1.),0.36)*smoothstep(0.67,1.,tip)*0.062;
    return col*pow(ao,1.34)*pulse;
  }

  // --- 2: IRIDESCENT (pearlescent opal / lavender-cyan shimmer + micro-sparkle) ---
  if (matId == 2) {
    float swirl = fbm3(localP * 5.8 + vec3(uPhase * 0.18));
    vec3 irid = pow(paletteRainbow(NdotV * 0.85 + swirl * 0.52 + uPhase * 0.06), vec3(1.8));
    vec3 pearlBase = mix(mix(base, vec3(0.46, 0.34, 0.78), 0.58), irid, 0.48);

    float diff = clamp((dot(N, Lkey) + 0.34) / 1.34, 0.0, 1.0);
    vec3 H = normalize(Lkey + V);
    float spec1 = pow(max(dot(N, H), 0.0), 46.0) * 0.72;
    float spec2 = pow(max(dot(N, normalize(Lfill + V)), 0.0), 18.0) * 0.28;
    // Fine pearlescent mica sparkle flecks.
    float mica = pow(noise3(localP * 48.0 + V * 2.5), 10.0) * 2.4;

    vec3 col = pearlBase * (0.20 + diff * 0.92) * ao;
    col += mix(irid, vec3(1.0), 0.52) * (spec1 + spec2 + softRim * 0.55);
    col += vec3(1.0, 0.94, 1.0) * mica * (0.35 + diff);
    return col * pulse;
  }

  // --- 3: GLAZED (glossy body + wavy dripped rich cocoa/caramel wet icing cap!) ---
  if (matId == 3) {
    float dripLine = 0.05 + 0.095 * sin(localP.x * 11.0 + 0.6) + 0.048 * cos(localP.x * 19.0 - localP.z * 8.0);
    float glazeMask = smoothstep(dripLine - 0.020, dripLine + 0.020, localP.y);

    // Rich contrasting glossy chocolate-caramel icing over the vivid base body.
    vec3 icingColor = vec3(0.14, 0.055, 0.024);
    vec3 albedo = mix(base, icingColor, glazeMask);

    float diff = clamp((dot(N, Lkey) + 0.26) / 1.26, 0.0, 1.0);
    vec3 H = normalize(Lkey + V);
    vec3 H2 = normalize(Lfill + V);
    float wetSpec = 0.52* pow(max(dot(N, H), 0.0), mix(56.0, 140.0, glazeMask)) * mix(0.45, 1.45, glazeMask);
    float broadSpec = pow(max(dot(N, H2), 0.0), 26.0) * 0.24;
    float bounce = clamp(dot(N, Lbounce) * 0.5 + 0.5, 0.0, 1.0) * 0.12;

    vec3 col = albedo * (0.14 + diff * 0.96) * pow(ao, 1.22);
    col += mix(albedo, vec3(0.65, 0.78, 1.0), 0.38) * bounce * ao;
    col += vec3(1.0, 0.98, 0.95) * (wetSpec + broadSpec);
    col += mix(albedo, vec3(0.92, 0.96, 1.0), 0.68) * fresnel * 0.20;
    return col * pulse;
  }

  // --- 4: SPIKY (sculptural 3D conical spikes with crisp tip highlights) ---
  if (matId == 4) {
    vec3 v = voronoi3(localP * 6.4 + vec3(2.3));
    float tipMask = pow(clamp(1.0 - v.x * 1.38, 0.0, 1.0), 1.65);
    vec3 spikeAlbedo = mix(base * 0.42, mix(base * 1.35, vec3(0.70, 0.86, 1.0), 0.36), tipMask);

    float diff = clamp((dot(N, Lkey) + 0.28) / 1.28, 0.0, 1.0);
    vec3 H = normalize(Lkey + V);
    float spec = pow(max(dot(N, H), 0.0), 42.0) * (0.35 + 0.75 * tipMask);
    vec3 col = spikeAlbedo * (0.14 + diff * 1.02) * pow(ao, 1.45);
    col += vec3(0.95, 0.98, 1.0) * spec;
    col += mix(base, vec3(0.90, 0.96, 1.0), 0.72) * softRim * (0.35 + 0.55 * tipMask);
    return col * pulse;
  }

  // --- 5: CERAMIC (luminous glazed porcelain with cool softbox reflection) ---
  if (matId == 5) {
    vec3 porcelain = mix(base, vec3(0.72, 0.80, 0.94), 0.68);
    float diff = clamp((dot(N, Lkey) + 0.44) / 1.44, 0.0, 1.0);
    float fillDiff = max(dot(N, Lfill), 0.0) * 0.30;
    vec3 R = reflect(-V, N);
    float softbox = (1.-smoothstep(0.10,0.22,abs(R.x+0.49)))*(1.-smoothstep(0.18,0.48,abs(R.y-0.64)))*max(0.,R.z)*(matId==5?0.68:0.21);
    vec3 H = normalize(Lkey + V);
    float clearcoat = pow(max(dot(N, H), 0.0), 110.0) * 1.05;
    float bounce = clamp(dot(N, Lbounce) * 0.5 + 0.5, 0.0, 1.0) * 0.20;

    vec3 col = porcelain * (0.24 + diff * 0.84 + fillDiff) * (0.46 + 0.54 * ao);
    col += vec3(0.60, 0.74, 0.95) * bounce * 0.36;
    col += vec3(1.0) * (softbox + clearcoat);
    col += vec3(0.84, 0.92, 1.0) * fresnel * 0.52;
    return col * pulse;
  }

  // --- 6: KNITTED (chunky cable/ribbed knit yarn with directional wool fuzz) ---
  if (matId == 6) {
    float yarnCrest=stitchHeight(localP);
    float fuzz = noise3(localP * 54.0);
    vec3 yarnColor = mix(base * 0.38, mix(base * 1.28, vec3(0.65, 0.82, 1.0), 0.18), yarnCrest * 0.82 + fuzz * 0.18);
    float diff = clamp((dot(N, Lkey) + 0.36) / 1.36, 0.0, 1.0);
    float sheen = pow(1.0 - NdotV, 2.4) * (0.42 + 0.58 * yarnCrest);

    vec3 col = yarnColor * (0.16 + diff * 1.04) * pow(ao, 1.35);
    col += mix(base, vec3(0.85, 0.92, 1.0), 0.65) * sheen * 0.50;
    return col * pulse;
  }

  // --- 7: GLASS (translucent smoked/frosted studio glass with luminous rim & caustics) ---
  if (matId == 7) {
    vec3 R = reflect(-V, N);
    float envGrad = smoothstep(-0.4, 0.9, R.y);
    vec3 glassTint = mix(base * 0.26, base * 0.86, 0.48);
    vec3 H = normalize(Lkey + V);
    float sharpSpec = pow(max(dot(N, H), 0.0), 120.0) * 0.25;
    float softbox = (1.-smoothstep(0.10,0.22,abs(R.x+0.49)))*(1.-smoothstep(0.18,0.48,abs(R.y-0.64)))*max(0.,R.z)*(matId==5?0.68:0.21);
    float internalCaustic = pow(clamp(dot(-N, Lkey) * 0.5 + 0.5, 0.0, 1.0), 2.3) * (1.0 - NdotV * 0.45);

    vec3 col = mix(vec3(0.04, 0.06, 0.14), glassTint, 0.66) * (0.42 + 0.58 * envGrad);
    col += mix(base, vec3(0.65, 0.84, 1.0), 0.55) * internalCaustic * 0.72;
    col += vec3(0.92, 0.97, 1.0) * (sharpSpec + softbox);
    col += mix(base, vec3(0.92, 0.97, 1.0), 0.72) * pow(1.0 - NdotV, 2.2) * 0.36;

    outAlpha = clamp(0.54 + 0.46 * pow(1.0 - NdotV, 1.45) + sharpSpec * 0.32, 0.54, 1.0);
    return col * pulse;
  }

  // --- 8: CRYSTAL (faceted sapphire gem with sharp planar facets & prismatic flashes) ---
  if (matId == 8) {
    vec3 facetDir = voronoiFacetDir(localP * 6.5 + vec3(1.1));
    vec3 Nf = normalize(mix(N, normalize(N + facetDir * 0.62), 0.80));
    float NfV = max(dot(Nf, V), 0.0);
    vec3 R = reflect(-V, Nf);

    float diff = clamp((dot(Nf, Lkey) + 0.25) / 1.25, 0.0, 1.0);
    float facetLight = pow(max(dot(Nf, normalize(Lkey + V)), 0.0), 72.0) * 0.48;
    float facetLight2 = pow(max(dot(Nf, normalize(Lfill + V)), 0.0), 28.0) * 0.25;
    vec3 disp = pow(paletteRainbow(dot(R, Lkey) * 0.6 + NfV * 0.5), vec3(1.6));
    vec3 gemBody = mix(base * 0.48, mix(base * 1.35, vec3(0.66, 0.88, 1.0), 0.18), smoothstep(0.12, 0.88, diff));

    vec3 col = gemBody * (0.21 + 0.52 * diff) * (0.50 + 0.50 * ao);
    col += mix(disp, vec3(0.75, 0.92, 1.0), 0.55) * pow(1.0 - NfV, 2.1) * 0.36;
    col += vec3(1.0) * (facetLight + facetLight2);
    return col * pulse;
  }

  // --- 9: TERRAZZO (honed creamy stone with solid scattered angular Voronoi chips!) ---
  if (matId == 9) {
    vec3 v1 = voronoi3(localP * 11.5 + vec3(0.5));
    vec3 v2 = voronoi3(localP * 19.5 + vec3(4.2));
    vec3 stone = vec3(0.78, 0.81, 0.86);

    // Solid angular mineral chips scattered cleanly inside Voronoi cells (not hollow outlines!).
    float chip1 = step(0.68, v1.z) * (1.-smoothstep(0.28,0.36,v1.x));
    float chip2 = step(0.74, v2.z) * (1.-smoothstep(0.26,0.34,v2.x));
    vec3 chipColor1 = (v1.z > 0.84) ? base : mix(base * 0.28, vec3(0.08, 0.11, 0.18), 0.55);
    vec3 chipColor2 = mix(base, vec3(0.32, 0.45, 0.65), 0.30);

    vec3 albedo = mix(stone, chipColor1, chip1);
    albedo = mix(albedo, chipColor2, chip2 * 0.88);

    float diff = clamp((dot(N, Lkey) + 0.38) / 1.38, 0.0, 1.0);
    vec3 H = normalize(Lkey + V);
    float satinSpec = pow(max(dot(N, H), 0.0), 38.0) * 0.30;

    vec3 col = albedo * (0.26 + diff * 0.82) * (0.50 + 0.50 * ao);
    col += vec3(1.0) * satinSpec;
    col += vec3(0.86, 0.91, 0.98) * fresnel * 0.28;
    return col * pulse;
  }

  // --- 10: WIREFRAME (organic 3D Voronoi metallic web lattice over dark core!) ---
  if (matId == 10) {
    vec3 vFront = voronoi3(localP * 6.2 + vec3(0.7));
    float strut = 1.0 - smoothstep(0.032, 0.088, vFront.y);

    vec3 vBack = voronoi3((localP - V * 0.35) * 6.2 + vec3(0.7));
    float backStrut = (1.0 - smoothstep(0.025, 0.075, vBack.y)) * 0.32;

    float diff = clamp((dot(N, Lkey) + 0.30) / 1.30, 0.0, 1.0);
    vec3 H = normalize(Lkey + V);
    float metalSpec = pow(max(dot(N, H), 0.0), 72.0) * 1.15;

    vec3 coreCol = mix(vec3(0.02, 0.03, 0.07), base * 0.22, 0.42) * (0.5 + 0.5 * ao);
    coreCol += mix(base, vec3(0.65, 0.80, 1.0), 0.55) * backStrut;

    vec3 strutCol = mix(vec3(0.68, 0.78, 0.92), vec3(1.0), 0.45 + 0.45 * diff) + vec3(1.0) * metalSpec;
    vec3 col = mix(coreCol, strutCol*0.39, strut*(1.-socket(localP)));
    col += mix(base, vec3(0.82, 0.90, 1.0), 0.62) * fresnel * 0.50;
    outAlpha = clamp(mix(0.74, 1.0, max(strut, fresnel)), 0.74, 1.0);
    return col * pulse;
  }

  // --- 11: HOLOGRAPHIC (sleek dark obsidian core + luminous chromatic neon Fresnel rim!) ---
  vec3 darkCore = mix(vec3(0.022, 0.026, 0.052), base * 0.16, 0.28);
  vec3 R = reflect(-V, N);
  // Slow luxurious spectral sweep concentrated along the silhouette rim.
  float rimAngle = atan(N.y, N.x) / TAU;
  vec3 holoSpec = pow(paletteRainbow(rimAngle + NdotV * 0.42 + uPhase * 0.10), vec3(1.45));
  float diff = clamp((dot(N, Lkey) + 0.20) / 1.20, 0.0, 1.0);
  vec3 H = normalize(Lkey + V);
  float chromeSpec = pow(max(dot(N, H), 0.0), 110.0) * 0.36;
  float softbox = (1.-smoothstep(0.10,0.22,abs(R.x+0.49)))*(1.-smoothstep(0.18,0.48,abs(R.y-0.64)))*max(0.,R.z)*(matId==5?0.68:0.21);
  float neonRim = pow(1.0 - NdotV, 2.35);

  vec3 col = darkCore * (0.42 + 0.68 * diff) * ao;
  col += holoSpec * neonRim * (1.45 + uEnergy * 0.28);
  col += mix(holoSpec, vec3(1.0), 0.58) * (chromeSpec + softbox);
  return col * pulse;
}

// x = design, y = normalized cycle, z = compact size weight
uniform vec3 uScan;
float beam(float d,float w){
  float z=d/w;
  return exp(-z*z);
}
vec3 scanSurface(vec3 c,vec3 p,vec3 n,vec3 v,float px){
  float k=uScan.x, a=uScan.y, t=TAU*a, sm=uScan.z;
  if(k<0.)return c;
  float edge=1.-clamp(dot(n,v),0.,1.);
  float f=edge*edge;
  float w=max(px*0.96,0.009+0.009*sm);
  vec3 ice=vec3(.28,.87,1.),mint=vec3(.10,1.,.64),gold=vec3(1.,.45,.065),pink=vec3(1.,.12,.43);
  vec3 light=vec3(0.);
  float relief=clamp(dot(c,vec3(.23,.68,.09)),0.,1.);
  float grain=.68+.45*sqrt(relief)+.28*f;
  if(k<.5){
    // Oblique sheet with a softer, trailing lobe in object space.
    float d=dot(p,normalize(vec3(.26,1.,.32)))+1.29*(a-.5);
    float hot=beam(d,w*1.68);
    float veil=beam(d-.035,.086);
    float wake=beam(d-.094,.155);
    light=ice*(.44*veil+.135*wake+.9*edge*veil)+vec3(.77,1.,1.)*hot*.94;
    light+=vec3(.26,.68,1.)*beam(d-.075,w*.65)*.15;
  }else if(k<1.5){
    // Helical wavefront. Angle is periodic at the seam, including the reverse side.
    float r=length(p.xz);
    float phi=atan(p.x,p.z+.00001);
    float h=p.y*1.52+phi/TAU-a*2.;
    float d=(fract(h+.5)-.5)/1.52;
    float facing=.5+.5*cos(phi+t);
    float core=beam(d,w*1.66);
    float band=beam(d+.027,.066);
    float arc=beam(d+.073,.13);
    vec3 tint=mix(vec3(1.,.16,.04),vec3(1.,.69,.15),facing);
    light=(tint*(band*.7+arc*.21)+vec3(1.,.85,.46)*core*1.1)*(.69+.38*facing+.68*edge)*smoothstep(.008,.094,r);
    light+=gold*max(0.,-n.y)*(.058+.045*sin(t));
  }else if(k<2.5){
    // Thin vertical read head, followed by a short lived 3D lattice.
    float d=1.34*(a-.5)-dot(p,normalize(vec3(1.,-.085,.28)));
    float cell=mix(.058,.105,sm);
    vec3 g=abs(fract(p/cell+.5)-.5)*cell;
    vec3 lines=1.-smoothstep(vec3(.001),vec3(max(.0055,px*.92)),g);
    vec3 nn=abs(n);
    vec3 pairs=vec3(max(lines.y,lines.z),max(lines.x,lines.z),max(lines.x,lines.y));
    float grid=dot(pairs,nn*nn);
    float wake=smoothstep(0.,.044,d)*(1.-smoothstep(.055,.385,d));
    light=mint*(wake*(.037+grid*.54)+beam(d,.049)*.29)+vec3(.53,1.,.83)*beam(d,w)*1.45;
    light+=mint*beam(d-.036,w*.52)*.27;
  }else if(k<3.5){
    // Charge gathers near the core, then expands across curved skin.
    float phase=fract(a*2.);
    float r=length(vec3(p.xy+vec2(.018,.021),.72*(p.z-.42)));
    float wave=phase*phase*(3.-2.*phase);
    float pulse=beam(r-.79*wave,.071+sm*.024)*sin(PI*phase);
    float core=beam(r,.27)*(.5-.5*cos(2.*t+.83));
    float flare=(.5+.5*cos(2.*t+1.41));
    light=vec3(1.,.058,.28)*(.61*pulse+.20*core+.19*flare*f)
          +vec3(1.,.55,.31)*(.23*pulse+.17*core+.061*pow(flare,3.));
  }else if(k<4.5){
    // An orbiting area light grazes the near, then the far shoulder.
    vec2 dir=vec2(cos(t),sin(t));
    float side=dot(normalize(p.xy+vec2(.00001)),dir);
    float rim=pow(edge,1.35);
    float arc=pow(max(0.,side),4.);
    float other=pow(max(0.,-side),5.);
    float fold=beam(dot(p.xy,dir)-.23+.08*sin(2.*t)-.32*p.z,.108);
    vec3 tint=mix(vec3(.06,1.,.86),vec3(.71,.21,1.),.5+.5*dot(dir,normalize(p.yx+vec2(.0001))));
    light=(.18+rim*2.6)*(tint*arc+vec3(.95,.18,.58)*other*.6)+tint*(.25+.25*edge)*fold;
    light+=vec3(.53,1.,1.)*pow(arc,3.)*rim;
  }else if(k<5.5){
    // Alternating warm footlights follow the bouncing pose.
    float side=sin(2.*t);
    float beat=pow(abs(side),4.);
    float bounce=beam(p.y-.23*side*p.x+.25-.29*beat,.098+.04*sm);
    float key=max(0.,dot(n,normalize(vec3(side,-.59,.68))));
    vec3 tint=mix(vec3(1.,.12,.19),vec3(1.,.68,.03),.5+.5*side);
    light=tint*((.022+.13*beat)*key+.38*bounce*(.32+.68*beat));
    light+=vec3(1.,.74,.42)*beam(p.y-.23*side*p.x+.28-.29*beat,.025+.006*sm)*beat*.45;
  }else{
    // Slow satin sheen. No line or hard threshold.
    float breath=.5-.5*cos(t);
    float key=clamp(dot(n,normalize(vec3(-.4+.2*sin(t),.59,.77))),0.,1.);
    float silk=beam(p.y-.45*p.x-.32+.22*breath,.27);
    light=vec3(.73,.90,1.)*(.008+.135*breath)*(.49*key*key+.58*silk+.33*f+.23*sm);
    light+=c*.29*breath;
  }
  if(k<.5 || (k>1.5 && k<2.5)) light*=smoothstep(0.,.085,min(a,1.-a));
  float strength=clamp(max(max(light.r,light.g),light.b),0.,1.);
  float pearl=smoothstep(.48,.92,dot(uBaseColor,vec3(.25,.55,.2)));
  return c*(1.-pearl*.46*strength)+light*grain;
}

vec3 acesToneMap(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void shadeEye(inout vec3 col,inout float alpha,vec3 p,vec3 ray,vec3 V,float side,float px){
  vec4 seatPos=side<0.?leftSeat:rightSeat;
  if(seatPos.w<=0. || distance(p,seatPos.xyz)>0.21) return;
  vec3 n=side<0.?leftNormal:rightNormal;
  mat3 basis=eyeBasis(n,side);
  vec3 q=socketPoint(p,side);
  vec3 d=ray*basis;
  if(d.z>=-0.045) return;
  vec2 size=eyeSize(side);
  float glow=luminous();
  float carve=weight(0)+weight(3)+weight(5);
  float thread=weight(6);
  float zRadius=min(size.x,size.y)*mix(0.82,0.44,carve);
  q.z+=mix(0.007+0.008*carve,0.055,glow)*uFace.w;
  vec2 centerPlane=q.xy-d.xy*q.z/d.z;
  if(uStyle==EYE_MARKS){
    float stem=max(0.,size.y-size.x);
    q.y-=clamp(centerPlane.y,-stem,stem);
    size.y-=stem;
  }
  if(uStyle==EYE_SQUINT){
    float stem=max(0.,size.x-size.y);
    q.x-=clamp(centerPlane.x,-stem,stem);
    size.x-=stem;
  }
  vec3 radius=vec3(size,zRadius);
  vec3 o=q/radius, v=d/radius;
  float mid=-dot(o,v)/dot(v,v);
  vec3 closest=o+v*mid;
  float r=length(closest);
  float tEye=mid-sqrt(max(0.,1.-r*r)/dot(v,v));
  vec3 cap=o+tEye*v;
  float a=clamp(px/min(size.x,size.y)*0.68,0.025,0.82);
  if(uStyle==EYE_PIXEL){
    vec2 box=abs((o-v*o.z/v.z).xy);
    r=length(max(box-0.73,0.))+min(max(box.x,box.y)-0.73,0.)+0.27;
    tEye=(-o.z+0.48)/v.z;
    cap=vec3((o-v*o.z/v.z).xy*0.08,1.);
  }
  float depth=1.-smoothstep(-0.001,0.002+px*0.32,tEye);
  float inside=smoothstep(-0.002,0.004,tEye)*(1.-smoothstep(0.07,0.145,tEye));
  float visible=mix(depth,inside,glow)*seatPos.w;
  if(glow>0. && glow<1.) visible=max(visible,seatPos.w*4.*glow*(1.-glow)*(1.-smoothstep(0.06,0.115,abs(tEye))));
  float mask=(1.-smoothstep(1.-a,1.+a,r))*visible;
  if(uStyle==EYE_SLEEPY) mask*=1.-smoothstep(-0.15-a,-0.15+a,centerPlane.y/size.y);
  if(uStyle==EYE_TIRED && abs(q.z)<0.11){
    vec2 under=centerPlane/vec2(size.x,max(size.y,0.026*uFace.w));
    float arc=length((under-vec2(0.,0.05))*vec2(0.77,0.64))-1.;
    float shade=exp(-arc*arc*7.)*(1.-smoothstep(-1.26,-0.44,under.y));
    col*=1.-0.86*shade*seatPos.w;
  }
  float edge=length(q.xy/size);
  float contact=(1.-smoothstep(0.78,1.66,edge))*(1.-smoothstep(0.032,0.087,abs(q.z)));
  col*=1.-contact*seatPos.w*(0.47+0.12*carve-0.47*glow);
  vec3 eyeN=normalize(toWorld((basis*(cap/radius))/uScale));
  vec3 L=keyLight();
  float key=max(0.,dot(eyeN,L));
  float highlight=pow(max(0.,dot(eyeN,normalize(L+V))),16.);
  vec3 satin=vec3(0.009,0.011,0.017)*(0.65+0.64*key)+vec3(uStyle==EYE_PIXEL?0.008:0.037)*highlight;
  vec3 cut=mix(vec3(0.014,0.017,0.026),col,0.091)*(0.52+0.35*max(0.,dot(-eyeN,L)));
  vec3 yarn=vec3(0.016,0.013,0.018)*(0.9+0.36*sin(310.*q.y+98.*q.x)+0.4*key);
  vec3 ink=mix(mix(satin,cut,carve),yarn,thread);
  vec3 light=mix(vec3(0.45,0.77,1.),vec3(0.82,0.96,1.),0.52+0.26*key);
  col=mix(col,col*0.34+vec3(0.026,0.075,0.13),glow*visible*(1.-smoothstep(1.,2.,r)));
  col=mix(col,mix(ink,light,glow),mask);
  alpha=mix(alpha,1.,mask);
}

float segment2(vec2 p,vec2 a,vec2 b){
  vec2 ab=b-a;
  return length(p-a-ab*clamp(dot(p-a,ab)/dot(ab,ab),0.,1.));
}

float lensShape(vec2 p,vec2 extent){
  vec2 q=abs(p)-(extent-extent.y*0.78);
  return min(max(q.x,q.y),0.)+length(max(q,0.))-extent.y*0.78;
}

vec3 visorCenter(float side){
  vec3 center=side<0.?leftSeat.xyz:rightSeat.xyz;
  center.z+=0.073*uFace.w;
  return center;
}

vec3 lensLocal(vec3 p,float side){
  vec3 q=p-visorCenter(side);
  q.xz*=rot2(side*0.21);
  return q;
}

vec2 lensExtent(){
  return vec2(min(0.122*uFace.w,0.82*uFace.z),0.098*uFace.w);
}

float frame(vec3 p){
  float side=p.x<uFace.x?-1.:1.;
  vec3 q=lensLocal(p,side);
  vec2 ext=lensExtent();
  float wire=0.009*uFace.w+0.17/uResolution.x;
  float rim=length(vec2(lensShape(q.xy,ext),q.z))-wire;
  vec3 offset=vec3(ext.x*0.978,0.008,ext.x*0.208);
  float bridge=sdCapsule(p,visorCenter(-1.)+offset,visorCenter(1.)+offset*vec3(-1.,1.,1.),wire);
  vec3 hinge=visorCenter(side)+offset*vec3(side,1.,-1.);
  vec3 bend=(side<0.?leftBend:rightBend)+vec3(side*0.021,0.014,0.024);
  vec3 ear=(side<0.?leftEar:rightEar)+vec3(side*0.010,-0.017,0.);
  vec3 tip=ear-vec3(side*0.082,0.038,0.12);
  float arm=min(sdCapsule(p,hinge,bend,wire),sdCapsule(p,bend,ear,wire*0.86));
  arm=min(arm,sdCapsule(p,ear,tip,wire*0.86));
  return min(min(bridge,arm),rim);
}

// Thin extrusions in a rigid head-local frame. The stud crosses the surface at mountPoint.
float hardware(vec3 p,out float part){
  part=0.;
  if(uAccessory==1) return frame(p);
  vec3 q=p-mountPoint;
  vec3 stud=uAccessory==2 ? vec3(-0.049,0.014,0.062):vec3(0.,0.,0.052);
  float pin=sdCapsule(q,vec3(0.,0.,-0.046),stud,0.018);
  q.z-=0.064;
  float item=1.;
  if(uAccessory==2){
    vec2 c=q.xy-vec2(0.045,-0.016);
    item=length(vec2(abs(length(c)-0.103),q.z))-0.013;
    float handle=sdCapsule(q,vec3(0.111,-0.09,0.),vec3(0.206,-0.193,0.),0.022);
    if(handle<item) part=1.;
    item=min(item,handle);
  }else if(uAccessory==3){
    q.xy-=vec2(0.022,0.063);
    float bolt=min(segment2(q.xy,vec2(0.036,0.080),vec2(-0.052,0.012)),segment2(q.xy,vec2(-0.052,0.012),vec2(0.05,0.012)));
    bolt=min(bolt,segment2(q.xy,vec2(0.05,0.012),vec2(-0.032,-0.085)));
    item=length(vec2(bolt,q.z))-0.024;
    part=2.;
  }else if(uAccessory==4){
    q.xy*=rot2(0.53);
    vec3 shaft=q;
    shaft.z-=0.015;
    shaft.x-=0.36*q.y*q.y;
    item=sdCapsule(shaft,vec3(0.),vec3(0.,0.211,0.),0.009);
    q.y-=0.14;
    q.x-=0.36*(q.y+0.14)*(q.y+0.14);
    float plume=length(vec3(q.x*0.55,q.y*0.26,q.z))-0.031;
    plume=max(plume,(abs(q.x)+abs(q.y)*0.46-0.067)*0.6);
    float cut=abs(mod(q.y-0.72*abs(q.x)+0.01,0.048)-0.024);
    plume=max(plume,min(0.005-cut,abs(q.x)-0.023));
    if(plume<item) part=abs(q.x)<0.005?0.:3.;
    item=min(item,plume);
  }else{
    q.xy*=rot2(0.13);
    item=sdRoundBox(q,vec3(0.101,0.064,0.006),0.023);
    part=1.;
    vec2 glyph=q.xy+vec2(0.041,0.);
    glyph.y=abs(glyph.y);
    float cmd=min(segment2(glyph,vec2(-0.021,0.027),vec2(0.013,0.)),segment2(q.xy,vec2(0.012,-0.026),vec2(0.066,-0.026)));
    if(cmd<0.009 && q.z>0.027) part=4.;
  }
  if(pin<item) part=0.;
  return min(pin,item);
}

void wear(inout vec4 rgba,vec3 origin,vec3 dir,float bodyT,float px){
  vec3 center=uAccessory==1?mix(leftSeat.xyz,rightSeat.xyz,0.5):mountPoint;
  float reach=uAccessory==1?0.68:0.34;
  if(uAccessory==1 && min(leftSeat.w,rightSeat.w)<0.5) return;
  float t0=dot(center-origin,dir)/dot(dir,dir);
  if(distance(origin+t0*dir,center)>reach) return;
  float part;
  if(bodyT<3.){
    vec3 skin=origin+dir*bodyT;
    float gap=hardware(skin+vec3(-0.016,0.021,0.036),part);
    rgba.rgb*=1.-0.36*(1.-smoothstep(0.,0.047,gap));
  }
  float t=max(0.,t0-reach/length(dir));

  for(int i=0;i<42;i++){
    if(t>min(bodyT,t0+reach/length(dir))) break;
    float d=hardware(origin+t*dir,part);

    if(d<px*0.105){
      vec3 p=origin+t*dir;
      vec2 e=vec2(0.001,-0.001);
      float unused;
      vec3 n=e.xyy*hardware(p+e.xyy,unused)+e.yyx*hardware(p+e.yyx,unused)+
             e.yxy*hardware(p+e.yxy,unused)+e.xxx*hardware(p+e.xxx,unused);
      n=normalize(toWorld(n/uScale));
      vec3 paint=vec3(0.075,0.094,0.135);
      if(part==1.) paint=vec3(0.018,0.028,0.052);
      if(part==2.) paint=vec3(0.94,0.44,0.053);
      if(part==3.) paint=vec3(0.32,0.63,0.82);
      vec3 L=keyLight();
      vec3 col=paint*(0.36+0.75*max(0.,dot(n,L)))+vec3(0.27)*pow(max(0.,dot(n,normalize(L+vec3(0.,0.,1.)))),18.);
      if(part==4.) col=vec3(0.28,0.92,0.79);
      rgba=mix(rgba,vec4(col,1.),1.-smoothstep(px*0.035,px*0.34,d));
      bodyT=t;
      break;
    }
    t+=max(px*0.085,d*0.80)/length(dir);
  }
  if(uAccessory!=1 && uAccessory!=2) return;
  for(int i=0;i<2;i++){
    float side=i==0?-1.:1.;
    vec3 q=lensLocal(origin,side);
    vec3 v=lensLocal(origin+dir,side)-q;
    if(uAccessory==2){
      q=origin-mountPoint-vec3(0.045,-0.016,0.064);
      v=dir;
    }
    float lensT=-q.z/v.z;
    vec2 uv=q.xy+v.xy*lensT;
    float dist=uAccessory==1?lensShape(uv,lensExtent()):length(uv)-0.103;
    if(lensT<bodyT && lensT>0. && dist<0.){
      float reflection=smoothstep(0.045,0.095,uv.y-uv.x*0.25);
      float opacity=0.052+reflection*0.10;
      rgba=vec4(vec3(0.15,0.27,0.41)*opacity,opacity)+rgba*(1.-opacity);
      break;
    }
  }
}

void main() {
  // Centered aspect-corrected UV in [-1, 1].
  vec2 uv = (gl_FragCoord.xy - 0.5 * uResolution) / min(uResolution.x, uResolution.y) * 2.0;

  // Camera slightly elevated looking at the hovering character with space for ground shadow.
  float yShift = mix(0.0, -0.055, uShowShadow);
  vec3 ro = vec3(0.0, 0.11 + yShift, 1.58);
  vec3 target = vec3(0.0, yShift, 0.0);
  if(uShapeB==0 && uPress.z>0.) {
    vec2 orbit=ro.yz-target.yz;
    ro.yz=target.yz+orbit*rot2(-.49*uPress.z);
  }
  vec3 fwd = normalize(target - ro);
  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, fwd);
  float fov = mix(2.24, 2.04, uShowShadow);
  if(uScan.x>=0.){
    if(uAccessory==4) fov*=.815;
    else if(uAccessory==3) fov*=uShapeA==1?.855:.914;
    else if(uMaterialA==4 || uAccessory>1) fov*=uShapeA==1?.87:.92;
    else if(uShapeA==1) fov*=.93;
    if(uShowShadow<.5) fov*=.92;
  }
  if(uPress.y>0.){
    float margin = uAccessory>1 ? .30 : uAccessory==1 ? .22 : .045;
    if(uShapeB!=0 && uShapeB!=8 && uShapeB!=15) margin=max(margin,.135);
    bool spikes=uMaterialA==4 || uMaterialB==4;
    if(uShapeB==0 && (uAccessory==2 || uAccessory==4)) margin+=.125*uPress.z;
    if(uShapeB==6) margin=max(margin,.265);
    if(uShapeB==7 && uAccessory==1) margin=.275;
    bool angular=uShapeB==6 || uShapeB==16;
    if(angular && uAccessory>1) margin=.41;
    float zoom=uPress.y;
    if(spikes) zoom=angular ? zoom*(2.-zoom) : sqrt(zoom);
    fov*=1.-(spikes ? max(margin,.19) : margin)*zoom;
  }
  vec3 rd = normalize(fwd * fov + right * uv.x + up * uv.y);

  // Retain a common ground datum while bringing short silhouettes close to their support.
  vec4 shadowRgba = vec4(0.0);
  if (uShowShadow > 0.5 && rd.y < -0.001) {
    float floorY=mix(mix(support.y-0.112,-0.61,0.20),-0.60,uPress.y);
    float tFloor = (floorY - ro.y) / rd.y;
    if (tFloor > 0.0 && tFloor < 8.0) {
      vec3 fp = ro + rd * tFloor;
      float gap=max(0.,support.y+uBobY-floorY);
      vec2 off=fp.xz-vec2(uPress.x+support.x*0.52+uShadowOffsetX*0.32+0.014,support.z*0.32);
      vec2 sc=off/(vec2(0.277,0.151)*uShadowScale);
      float core=exp(-dot(sc,sc)*2.1)*0.69*exp(-gap*4.6);
      float spread=1.+gap*2.7;
      float penumbra=exp(-dot(sc,sc)/(spread*spread))*0.37/spread;
      float alpha=clamp((core+penumbra)*uShadowOpacity,0.,0.76);
      if(uScan.x>=0. || uPress.y>0.) alpha*=1.-smoothstep(.83,.998,max(abs(uv.x),abs(uv.y)));
      shadowRgba = vec4(vec3(0.0001) * alpha, alpha);
    }
  }

  // 2) Bounding-sphere early exit around the floating character (radius 0.82).
  vec3 center = vec3(uPress.x, uBobY, 0.0);
  vec3 oc = ro - center;
  float bSphere = dot(oc, rd);
  float radius = .82 + (uAccessory>1 ? .18*uPress.y : 0.);
  float cSphere = dot(oc, oc) - radius * radius;
  float disc = bSphere * bSphere - cSphere;

  if (disc < 0.0) {
    fragColor = shadowRgba*(1.-uDetail.y);
    return;
  }

  float sqrtDisc = sqrt(disc);
  float tMin = max(0.2, -bSphere - sqrtDisc);
  float tMax = -bSphere + sqrtDisc;

  // Conservative step scale for displaced materials so plush/spiky silhouettes never overshoot.
  bool spiky = (uMaterialA == 4 || (uMorphT > 0.001 && uMaterialB == 4));
  bool displaced = (uMaterialA == 1 || uMaterialA == 6 ||
                    (uMorphT > 0.001 && (uMaterialB == 1 || uMaterialB == 6)));
  float stepFactor = spiky ? 0.42 : (displaced ? 0.58 : 0.86);

  float t = tMin;
  float minDist=1e5;
  float nearestT=t;
  float px=1.62/uResolution.x;
  vec3 origin=toLocalSpace(ro);
  vec3 ray=toLocalSpace(ro+rd)-origin;
  bool hit = false;

  for (int i = 0; i < 72; i++) {
    vec3 p = ro + rd * t;
    float d = mapScene(p);
    if(d<minDist){nearestT=t;minDist=d;}
    if (d < 0.00045) {
      hit = true;
      break;
    }
    t += max(d * stepFactor, 0.0016);
    if (t > tMax) break;
  }

  if(!hit && minDist>px*0.62){
    if(uAccessory!=0) wear(shadowRgba,origin,ray,5.,px);
    if(shadowRgba.a>0.) shadowRgba.rgb=pow(acesToneMap(shadowRgba.rgb/shadowRgba.a*1.06),vec3(1./2.2))*shadowRgba.a;
    fragColor=shadowRgba*(1.-uDetail.y);
    return;
  }

  if(!hit) t=nearestT;
  vec3 worldP = ro + rd * t;
  vec3 localP = toLocalSpace(worldP);
  vec3 N = calcNormal(worldP);
  vec3 V = -rd;
  float ao = calcAO(worldP, N);

  float matAlpha = 1.0;
  vec3 color = shadeMaterial(worldP, localP, N, V, ao, uMaterialA, uShapeA, matAlpha);
  if (uMorphT > 0.001 && uMaterialA != uMaterialB) {
    float alphaB = 1.0;
    vec3 colB = shadeMaterial(worldP, localP, N, V, ao, uMaterialB, uShapeB, alphaB);
    color = mix(color, colB, uMorphT);
    matAlpha = mix(matAlpha, alphaB, uMorphT);
  }

  // A smooth sphere has no visible spin on its equator. Catch the light on the turning rim.
  if(uShapeB==0 && uPress.z>0.){
    float angle=atan(localP.y,localP.x);
    float ridge=pow(.5+.5*cos(6.*angle+3.*localP.z),4.);
    float edge=smoothstep(.32,.48,length(localP.xy));
    color*=1.+uPress.z*edge*(ridge*.78-.26+.27*sin(angle));
  }
  color=scanSurface(color,localP,N,V,px);
  if(hit && uStyle!=EYE_NONE){
    shadeEye(color,matAlpha,localP,ray,V,-1.,px);
    shadeEye(color,matAlpha,localP,ray,V,1.,px);
  }
  float coverage=hit ? 0.56+0.44*smoothstep(0.,sqrt(px)*1.6,max(0.,dot(N,V))) : 0.56*(1.-smoothstep(0.,px*0.62,minDist));
  float objAlpha=coverage*matAlpha;
  vec4 rgba=vec4(color*objAlpha,objAlpha)+shadowRgba*(1.-objAlpha);
  if(uAccessory!=0) wear(rgba,origin,ray,hit?t:5.,px);
  if(rgba.a>0.) rgba.rgb=pow(acesToneMap(rgba.rgb/rgba.a*1.06),vec3(1./2.2))*rgba.a;
  fragColor=rgba*(1.-uDetail.y);
}
`;
