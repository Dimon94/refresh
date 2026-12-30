import {
  resolveAvatarFaceAnchor,
  type Avatar3DShape,
  type AvatarFaceAnchor,
  type AvatarMaterial,
} from "../../../../../packages/client-runtime/src/botAvatarMotion";

import type { Avatar3DRenderParams } from "./Avatar3DRenderPool";

interface ProjectedPoint {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpTuple3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): readonly [number, number, number] {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

export function interpolateAnchor(
  shapeA: Avatar3DShape,
  shapeB: Avatar3DShape,
  morphT: number,
): AvatarFaceAnchor {
  const a = resolveAvatarFaceAnchor(shapeA);
  if (morphT <= 0.001 || shapeA === shapeB) return a;
  const b = resolveAvatarFaceAnchor(shapeB);
  return {
    faceX: lerp(a.faceX, b.faceX, morphT),
    faceY: lerp(a.faceY, b.faceY, morphT),
    faceZ: lerp(a.faceZ, b.faceZ, morphT),
    eyeSpacing: lerp(a.eyeSpacing, b.eyeSpacing, morphT),
    eyeScale: lerp(a.eyeScale, b.eyeScale, morphT),
    gazeRangeX: lerp(a.gazeRangeX, b.gazeRangeX, morphT),
    gazeRangeY: lerp(a.gazeRangeY, b.gazeRangeY, morphT),
    visorZOffset: lerp(a.visorZOffset, b.visorZOffset, morphT),
    visorScale: lerp(a.visorScale, b.visorScale, morphT),
    boltPos: lerpTuple3(a.boltPos, b.boltPos, morphT),
    loupePos: lerpTuple3(a.loupePos, b.loupePos, morphT),
    quillPos: lerpTuple3(a.quillPos, b.quillPos, morphT),
    codePos: lerpTuple3(a.codePos, b.codePos, morphT),
    svgEyeY: lerp(a.svgEyeY, b.svgEyeY, morphT),
    svgEyeSpacing: lerp(a.svgEyeSpacing, b.svgEyeSpacing, morphT),
    svgEyeScale: lerp(a.svgEyeScale, b.svgEyeScale, morphT),
  };
}

// Exact inverse of toLocalSpace() + camera projection in avatarSdfShader.ts.
export function projectLocalPointToCanvas(
  lx: number,
  ly: number,
  lz: number,
  params: Pick<
    Avatar3DRenderParams,
    "bobY" | "tiltX" | "tiltY" | "rollZ" | "scaleX" | "scaleY" | "spinY" | "showShadow"
  >,
  pixelSize: number,
): ProjectedPoint {
  const sx = Math.max(params.scaleX, 0.5);
  const sy = Math.max(params.scaleY, 0.5);

  let x = lx * sx;
  let y = ly * sy;
  let z = lz;

  // Pitch: inverse of p.yz *= rot2(-tiltX)
  const cx = Math.cos(params.tiltX);
  const sinX = Math.sin(params.tiltX);
  {
    const ny = y * cx - z * sinX;
    const nz = y * sinX + z * cx;
    y = ny;
    z = nz;
  }

  // Yaw: inverse of p.xz *= rot2(yaw)
  const yaw = params.tiltY + params.spinY;
  const cy = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  {
    const nx = x * cy + z * sinY;
    const nz = -x * sinY + z * cy;
    x = nx;
    z = nz;
  }

  // Roll: inverse of p.xy *= rot2(-rollZ)
  const cz = Math.cos(params.rollZ);
  const sinZ = Math.sin(params.rollZ);
  {
    const nx = x * cz - y * sinZ;
    const ny = x * sinZ + y * cz;
    x = nx;
    y = ny;
  }

  y += params.bobY;

  const yShift = params.showShadow ? -0.055 : 0;
  const roY = 0.11 + yShift;
  const roZ = 1.58;
  const fov = params.showShadow ? 2.04 : 2.24;

  const fwdLen = Math.hypot(-0.11, -1.58);
  const fwdY = -0.11 / fwdLen;
  const fwdZ = -1.58 / fwdLen;
  // right = (1, 0, 0), up = cross(right, fwd) = (0, -fwdZ, fwdY)
  const upY = -fwdZ;
  const upZ = fwdY;

  const relX = x;
  const relY = y - roY;
  const relZ = z - roZ;

  const depth = Math.max(0.25, relY * fwdY + relZ * fwdZ);
  const uvX = (relX * fov) / depth;
  const uvY = ((relY * upY + relZ * upZ) * fov) / depth;

  return {
    x: (0.5 + 0.5 * uvX) * pixelSize,
    y: (0.5 - 0.5 * uvY) * pixelSize,
    scale: (fov / depth) * (pixelSize * 0.5),
  };
}

export function resolveEyeContrastMode(
  material: AvatarMaterial,
  _colorHex: string,
  _faceY: number,
): "luminous" | "dark" {
  return material === "wireframe" ||
    material === "glass" ||
    material === "crystal" ||
    material === "holographic"
    ? "luminous"
    : "dark";
}

export function pointerGaze(
  shape: Avatar3DShape,
  showShadow: boolean,
  x: number,
  y: number,
  width: number,
  height: number,
  scale = 1,
  bobY = 0,
) {
  const a = resolveAvatarFaceAnchor(shape);
  const center = projectLocalPointToCanvas(
    a.faceX,
    a.faceY,
    a.faceZ,
    { bobY, tiltX: 0, tiltY: 0, rollZ: 0, scaleX: scale, scaleY: scale, spinY: 0, showShadow },
    1,
  );
  const dx = x - center.x * width;
  const dy = y - center.y * height;
  const distance = Math.hypot(dx, dy);
  const radius = Math.max(15, Math.min(width, height) * 0.32);
  const focus = 1 / (1 + (distance / Math.max(180, width * 3)) ** 2);
  const gain = Math.tanh(Math.max(0, distance - 1.5) / radius) / Math.max(distance, 0.001);
  return { x: dx * gain, y: dy * gain, focus };
}
