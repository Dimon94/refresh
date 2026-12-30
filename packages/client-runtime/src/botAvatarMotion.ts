export const AVATAR_SHOWCASE_SHAPES = [
  "circle",
  "cube",
  "donut",
  "pill",
  "blob",
  "drop",
  "tri",
  "cushion",
  "star",
  "flower",
  "crescent",
  "twin",
  "refresh",
] as const;

export const AVATAR_LEGACY_EXTRA_SHAPES = [
  "pebble",
  "cloud",
  "ghost",
  "cat",
  "hex",
  "bean",
] as const;

export const AVATAR_3D_SHAPES = [...AVATAR_SHOWCASE_SHAPES, ...AVATAR_LEGACY_EXTRA_SHAPES] as const;

export type Avatar3DShape = (typeof AVATAR_3D_SHAPES)[number];

export const AVATAR_SHAPE_IDS: Readonly<Record<Avatar3DShape, number>> = {
  circle: 0,
  cube: 1,
  donut: 2,
  pill: 3,
  blob: 4,
  drop: 5,
  tri: 6,
  cushion: 7,
  star: 8,
  flower: 9,
  crescent: 10,
  twin: 11,
  pebble: 12,
  cloud: 13,
  ghost: 14,
  cat: 15,
  hex: 16,
  bean: 17,
  refresh: 18,
};

export const AVATAR_MATERIALS = [
  "clay",
  "plush",
  "iridescent",
  "glazed",
  "spiky",
  "ceramic",
  "knitted",
  "glass",
  "crystal",
  "terrazzo",
  "wireframe",
  "holographic",
] as const;

export type AvatarMaterial = (typeof AVATAR_MATERIALS)[number];

export const AVATAR_MATERIAL_IDS: Readonly<Record<AvatarMaterial, number>> = {
  clay: 0,
  plush: 1,
  iridescent: 2,
  glazed: 3,
  spiky: 4,
  ceramic: 5,
  knitted: 6,
  glass: 7,
  crystal: 8,
  terrazzo: 9,
  wireframe: 10,
  holographic: 11,
};

export interface AvatarMaterialToken {
  readonly id: number;
  readonly roughness: number;
  readonly sheen: number;
  readonly clearcoat: number;
  readonly transmission: number;
  readonly rimStrength: number;
  readonly shadowSoftness: number;
}

export const BOT_AVATAR_MATERIAL_TOKENS: Readonly<Record<AvatarMaterial, AvatarMaterialToken>> = {
  clay: {
    id: 0,
    roughness: 0.56,
    sheen: 0.28,
    clearcoat: 0.14,
    transmission: 0,
    rimStrength: 0.45,
    shadowSoftness: 1,
  },
  plush: {
    id: 1,
    roughness: 0.92,
    sheen: 0.95,
    clearcoat: 0,
    transmission: 0,
    rimStrength: 0.88,
    shadowSoftness: 1.12,
  },
  iridescent: {
    id: 2,
    roughness: 0.24,
    sheen: 0.65,
    clearcoat: 0.72,
    transmission: 0,
    rimStrength: 0.92,
    shadowSoftness: 0.96,
  },
  glazed: {
    id: 3,
    roughness: 0.14,
    sheen: 0.12,
    clearcoat: 0.96,
    transmission: 0,
    rimStrength: 0.62,
    shadowSoftness: 0.92,
  },
  spiky: {
    id: 4,
    roughness: 0.42,
    sheen: 0.22,
    clearcoat: 0.32,
    transmission: 0,
    rimStrength: 0.75,
    shadowSoftness: 1.04,
  },
  ceramic: {
    id: 5,
    roughness: 0.12,
    sheen: 0.18,
    clearcoat: 0.92,
    transmission: 0,
    rimStrength: 0.74,
    shadowSoftness: 0.9,
  },
  knitted: {
    id: 6,
    roughness: 0.88,
    sheen: 0.72,
    clearcoat: 0,
    transmission: 0,
    rimStrength: 0.68,
    shadowSoftness: 1.06,
  },
  glass: {
    id: 7,
    roughness: 0.1,
    sheen: 0.24,
    clearcoat: 0.88,
    transmission: 0.78,
    rimStrength: 0.95,
    shadowSoftness: 1.2,
  },
  crystal: {
    id: 8,
    roughness: 0.08,
    sheen: 0.35,
    clearcoat: 0.98,
    transmission: 0.52,
    rimStrength: 1,
    shadowSoftness: 0.94,
  },
  terrazzo: {
    id: 9,
    roughness: 0.44,
    sheen: 0.15,
    clearcoat: 0.38,
    transmission: 0,
    rimStrength: 0.48,
    shadowSoftness: 0.95,
  },
  wireframe: {
    id: 10,
    roughness: 0.22,
    sheen: 0.45,
    clearcoat: 0.6,
    transmission: 0.35,
    rimStrength: 0.85,
    shadowSoftness: 1.15,
  },
  holographic: {
    id: 11,
    roughness: 0.12,
    sheen: 0.88,
    clearcoat: 0.95,
    transmission: 0.12,
    rimStrength: 1,
    shadowSoftness: 0.95,
  },
};

export const AVATAR_PALETTE_KEYS = [
  "crimson",
  "amber",
  "olive",
  "emerald",
  "teal",
  "blue",
  "violet",
  "magenta",
  "pearl",
  "warm-stone",
  "brown",
  "obsidian",
] as const;

export type AvatarPaletteKey = (typeof AVATAR_PALETTE_KEYS)[number];

export type AvatarLegacyColorKey = "orange" | "pink" | "green" | "ink" | "gray";

export type AvatarColorName = AvatarPaletteKey | AvatarLegacyColorKey;

export const BOT_AVATAR_COLOR_PALETTE: Readonly<Record<AvatarColorName, string>> = {
  crimson: "#dc3d3d",
  amber: "#e28b2c",
  olive: "#96a638",
  emerald: "#38b36b",
  teal: "#2ca7a5",
  blue: "#3b78e7",
  violet: "#7d5de6",
  magenta: "#c64ec9",
  pearl: "#efece6",
  "warm-stone": "#a99f94",
  brown: "#7a5e4d",
  obsidian: "#3a373e",
  // Legacy contract color keys mapped harmoniously to the physical palette.
  orange: "#e28b2c",
  pink: "#c64ec9",
  green: "#38b36b",
  ink: "#4b5b7a",
  gray: "#8d929c",
};

const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/;

export function resolveAvatarColorHex(color: string, customColor?: string | undefined): string {
  if (customColor && HEX_COLOR_RE.test(customColor)) {
    return customColor.toLowerCase();
  }
  const palette = BOT_AVATAR_COLOR_PALETTE as Readonly<Record<string, string>>;
  return palette[color] ?? BOT_AVATAR_COLOR_PALETTE.blue;
}

export function hexToRgbTuple(hex: string): readonly [number, number, number] {
  const match = HEX_COLOR_RE.exec(hex);
  if (!match) return [0.231, 0.471, 0.906];
  const raw = match[1]!;
  const r = Number.parseInt(raw.slice(0, 2), 16) / 255;
  const g = Number.parseInt(raw.slice(2, 4), 16) / 255;
  const b = Number.parseInt(raw.slice(4, 6), 16) / 255;
  return [r, g, b];
}

export function isAvatar3DShape(value: string): value is Avatar3DShape {
  return Object.hasOwn(AVATAR_SHAPE_IDS, value);
}

export function isAvatarMaterial(value: string): value is AvatarMaterial {
  return Object.hasOwn(AVATAR_MATERIAL_IDS, value);
}

export const AVATAR_EYE_STYLES = [
  "marks",
  "dot",
  "oval",
  "pixel",
  "sleepy",
  "squint",
  "smile",
  "wink",
  "tired",
  "none",
] as const;

export type AvatarEyeStyle = (typeof AVATAR_EYE_STYLES)[number];

export const DEFAULT_AVATAR_EYES: AvatarEyeStyle = "dot";

export const AVATAR_ACCESSORIES = ["none", "visor", "loupe", "bolt", "quill", "code"] as const;

export type AvatarAccessoryStyle = (typeof AVATAR_ACCESSORIES)[number];

export const DEFAULT_AVATAR_ACCESSORY: AvatarAccessoryStyle = "none";

export type AvatarEyeExpression = "normal" | "thinking" | "working" | "waiting" | "happy" | "error";

export function isAvatarEyeStyle(value: string): value is AvatarEyeStyle {
  return (AVATAR_EYE_STYLES as readonly string[]).includes(value);
}

export function isAvatarAccessoryStyle(value: string): value is AvatarAccessoryStyle {
  return (AVATAR_ACCESSORIES as readonly string[]).includes(value);
}

export function expressionForActivityState(state: BotAvatarActivityState): AvatarEyeExpression {
  if (state === "thinking") return "thinking";
  if (state === "working") return "working";
  if (state === "waiting") return "waiting";
  if (state === "done" || state === "unseen") return "happy";
  if (state === "error") return "error";
  return "normal";
}

export interface AvatarFaceAnchor {
  readonly faceX: number;
  readonly faceY: number;
  readonly faceZ: number;
  readonly eyeSpacing: number;
  readonly eyeScale: number;
  readonly gazeRangeX: number;
  readonly gazeRangeY: number;
  readonly visorZOffset: number;
  readonly visorScale: number;
  readonly boltPos: readonly [number, number, number];
  readonly loupePos: readonly [number, number, number];
  readonly quillPos: readonly [number, number, number];
  readonly codePos: readonly [number, number, number];
  readonly svgEyeY: number;
  readonly svgEyeSpacing: number;
  readonly svgEyeScale: number;
}

const DEFAULT_BOLT_POS: readonly [number, number, number] = [0.0, 0.5, 0.16];
const DEFAULT_LOUPE_POS: readonly [number, number, number] = [0.33, -0.25, 0.34];
const DEFAULT_QUILL_POS: readonly [number, number, number] = [0.34, 0.29, 0.25];
const DEFAULT_CODE_POS: readonly [number, number, number] = [0.33, -0.26, 0.35];

export const AVATAR_FACE_ANCHORS: Readonly<Record<Avatar3DShape, AvatarFaceAnchor>> = {
  circle: {
    faceX: 0,
    faceY: 0.03,
    faceZ: 0.49,
    eyeSpacing: 0.142,
    eyeScale: 1,
    gazeRangeX: 0.062,
    gazeRangeY: 0.046,
    visorZOffset: 0.08,
    visorScale: 0.96,
    boltPos: DEFAULT_BOLT_POS,
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: DEFAULT_QUILL_POS,
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 32,
    svgEyeSpacing: 8.2,
    svgEyeScale: 1,
  },
  cube: {
    faceX: 0,
    faceY: 0.03,
    faceZ: 0.44,
    eyeSpacing: 0.132,
    eyeScale: 0.94,
    gazeRangeX: 0.056,
    gazeRangeY: 0.042,
    visorZOffset: 0.08,
    visorScale: 0.92,
    boltPos: [0.02, 0.5, 0.14],
    loupePos: [0.33, -0.24, 0.34],
    quillPos: [0.34, 0.29, 0.24],
    codePos: [0.33, -0.26, 0.34],
    svgEyeY: 32,
    svgEyeSpacing: 7.8,
    svgEyeScale: 0.96,
  },
  // Torus hole occupies y in [-0.13, +0.13]; eyes sit centered in the plump upper ring band.
  donut: {
    faceX: -0.012,
    faceY: 0.298,
    faceZ: 0.182,
    eyeSpacing: 0.112,
    eyeScale: 0.74,
    gazeRangeX: 0.038,
    gazeRangeY: 0.022,
    visorZOffset: 0.068,
    visorScale: 0.74,
    boltPos: [0.0, 0.53, 0.08],
    loupePos: [0.34, -0.25, 0.28],
    quillPos: [0.35, 0.32, 0.18],
    codePos: [0.34, -0.26, 0.28],
    svgEyeY: 17,
    svgEyeSpacing: 5.8,
    svgEyeScale: 0.72,
  },
  pill: {
    faceX: 0,
    faceY: 0.03,
    faceZ: 0.27,
    eyeSpacing: 0.105,
    eyeScale: 0.86,
    gazeRangeX: 0.055,
    gazeRangeY: 0.055,
    visorZOffset: 0.08,
    visorScale: 0.86,
    boltPos: [0.08, 0.52, 0.12],
    loupePos: [0.32, -0.26, 0.28],
    quillPos: [0.32, 0.32, 0.2],
    codePos: [0.32, -0.28, 0.28],
    svgEyeY: 32,
    svgEyeSpacing: 6.8,
    svgEyeScale: 0.86,
  },
  blob: {
    faceX: 0,
    faceY: 0.03,
    faceZ: 0.38,
    eyeSpacing: 0.142,
    eyeScale: 0.98,
    gazeRangeX: 0.08,
    gazeRangeY: 0.06,
    visorZOffset: 0.085,
    visorScale: 0.98,
    boltPos: DEFAULT_BOLT_POS,
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: DEFAULT_QUILL_POS,
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 32,
    svgEyeSpacing: 8,
    svgEyeScale: 0.98,
  },
  drop: {
    faceX: 0,
    faceY: -0.09,
    faceZ: 0.36,
    eyeSpacing: 0.125,
    eyeScale: 0.92,
    gazeRangeX: 0.068,
    gazeRangeY: 0.052,
    visorZOffset: 0.085,
    visorScale: 0.92,
    boltPos: [0.0, 0.54, 0.1],
    loupePos: [0.34, -0.26, 0.32],
    quillPos: [0.3, 0.28, 0.2],
    codePos: [0.34, -0.28, 0.32],
    svgEyeY: 37,
    svgEyeSpacing: 7.4,
    svgEyeScale: 0.92,
  },
  tri: {
    faceX: 0,
    faceY: -0.08,
    faceZ: 0.28,
    eyeSpacing: 0.115,
    eyeScale: 0.88,
    gazeRangeX: 0.058,
    gazeRangeY: 0.045,
    visorZOffset: 0.08,
    visorScale: 0.88,
    boltPos: [0.0, 0.53, 0.1],
    loupePos: [0.35, -0.27, 0.28],
    quillPos: [0.31, 0.26, 0.2],
    codePos: [0.35, -0.29, 0.28],
    svgEyeY: 37,
    svgEyeSpacing: 6.8,
    svgEyeScale: 0.88,
  },
  cushion: {
    faceX: 0,
    faceY: 0.02,
    faceZ: 0.33,
    eyeSpacing: 0.13,
    eyeScale: 0.94,
    gazeRangeX: 0.072,
    gazeRangeY: 0.056,
    visorZOffset: 0.085,
    visorScale: 0.94,
    boltPos: DEFAULT_BOLT_POS,
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: DEFAULT_QUILL_POS,
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 32,
    svgEyeSpacing: 7.6,
    svgEyeScale: 0.94,
  },
  star: {
    faceX: 0,
    faceY: 0.01,
    faceZ: 0.28,
    eyeSpacing: 0.112,
    eyeScale: 0.86,
    gazeRangeX: 0.055,
    gazeRangeY: 0.045,
    visorZOffset: 0.08,
    visorScale: 0.86,
    boltPos: [0.0, 0.56, 0.1],
    loupePos: [0.35, -0.26, 0.28],
    quillPos: [0.36, 0.3, 0.2],
    codePos: [0.35, -0.28, 0.28],
    svgEyeY: 31,
    svgEyeSpacing: 6.8,
    svgEyeScale: 0.86,
  },
  flower: {
    faceX: 0,
    faceY: 0.01,
    faceZ: 0.24,
    eyeSpacing: 0.125,
    eyeScale: 0.88,
    gazeRangeX: 0.06,
    gazeRangeY: 0.048,
    visorZOffset: 0.08,
    visorScale: 0.9,
    boltPos: [0.0, 0.56, 0.1],
    loupePos: [0.36, -0.26, 0.28],
    quillPos: [0.36, 0.31, 0.2],
    codePos: [0.36, -0.28, 0.28],
    svgEyeY: 32,
    svgEyeSpacing: 7.2,
    svgEyeScale: 0.88,
  },
  // Arch is solid at the top and hollow underneath; place eyes along the plump top arch.
  crescent: {
    faceX: 0,
    faceY: 0.22,
    faceZ: 0.25,
    eyeSpacing: 0.118,
    eyeScale: 0.8,
    gazeRangeX: 0.05,
    gazeRangeY: 0.032,
    visorZOffset: 0.075,
    visorScale: 0.88,
    boltPos: [0.0, 0.53, 0.12],
    loupePos: [0.37, -0.2, 0.26],
    quillPos: [0.38, 0.3, 0.2],
    codePos: [0.37, -0.22, 0.26],
    svgEyeY: 22,
    svgEyeSpacing: 6.2,
    svgEyeScale: 0.78,
  },
  // Two fused spheres at x = +/-0.21; each eye centers naturally on its sphere front.
  twin: {
    faceX: 0,
    faceY: 0.01,
    faceZ: 0.32,
    eyeSpacing: 0.2,
    eyeScale: 0.92,
    gazeRangeX: 0.06,
    gazeRangeY: 0.052,
    visorZOffset: 0.085,
    visorScale: 1.16,
    boltPos: [0.0, 0.44, 0.14],
    loupePos: [0.4, -0.24, 0.3],
    quillPos: [0.41, 0.28, 0.22],
    codePos: [0.4, -0.26, 0.3],
    svgEyeY: 31,
    svgEyeSpacing: 10.6,
    svgEyeScale: 0.9,
  },
  refresh: {
    faceX: 0,
    faceY: 0.045,
    faceZ: 0.12,
    eyeSpacing: 0.091,
    eyeScale: 0.78,
    gazeRangeX: 0.025,
    gazeRangeY: 0.033,
    visorZOffset: 0.075,
    visorScale: 0.85,
    boltPos: [0, 0.32, 0.06],
    loupePos: [0.39, -0.19, 0.1],
    quillPos: [0.39, 0.19, 0.1],
    codePos: [0.39, -0.19, 0.1],
    svgEyeY: 30,
    svgEyeSpacing: 4.55,
    svgEyeScale: 0.78,
  },
  pebble: {
    faceX: 0,
    faceY: 0.02,
    faceZ: 0.35,
    eyeSpacing: 0.14,
    eyeScale: 0.94,
    gazeRangeX: 0.075,
    gazeRangeY: 0.05,
    visorZOffset: 0.085,
    visorScale: 0.96,
    boltPos: [0.0, 0.48, 0.14],
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: DEFAULT_QUILL_POS,
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 32,
    svgEyeSpacing: 8,
    svgEyeScale: 0.94,
  },
  cloud: {
    faceX: 0,
    faceY: 0.01,
    faceZ: 0.28,
    eyeSpacing: 0.13,
    eyeScale: 0.88,
    gazeRangeX: 0.065,
    gazeRangeY: 0.045,
    visorZOffset: 0.08,
    visorScale: 0.92,
    boltPos: [0.0, 0.48, 0.12],
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: [0.36, 0.28, 0.22],
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 35,
    svgEyeSpacing: 7.6,
    svgEyeScale: 0.88,
  },
  ghost: {
    faceX: 0,
    faceY: 0.06,
    faceZ: 0.35,
    eyeSpacing: 0.125,
    eyeScale: 0.95,
    gazeRangeX: 0.065,
    gazeRangeY: 0.052,
    visorZOffset: 0.085,
    visorScale: 0.92,
    boltPos: [0.0, 0.54, 0.12],
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: DEFAULT_QUILL_POS,
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 29,
    svgEyeSpacing: 7.4,
    svgEyeScale: 0.94,
  },
  cat: {
    faceX: 0,
    faceY: -0.03,
    faceZ: 0.36,
    eyeSpacing: 0.135,
    eyeScale: 0.94,
    gazeRangeX: 0.07,
    gazeRangeY: 0.05,
    visorZOffset: 0.085,
    visorScale: 0.96,
    boltPos: [0.0, 0.5, 0.12],
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: [0.38, 0.34, 0.2],
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 35,
    svgEyeSpacing: 7.8,
    svgEyeScale: 0.94,
  },
  hex: {
    faceX: 0,
    faceY: 0.01,
    faceZ: 0.29,
    eyeSpacing: 0.13,
    eyeScale: 0.94,
    gazeRangeX: 0.07,
    gazeRangeY: 0.052,
    visorZOffset: 0.08,
    visorScale: 0.94,
    boltPos: DEFAULT_BOLT_POS,
    loupePos: DEFAULT_LOUPE_POS,
    quillPos: DEFAULT_QUILL_POS,
    codePos: DEFAULT_CODE_POS,
    svgEyeY: 32,
    svgEyeSpacing: 7.6,
    svgEyeScale: 0.94,
  },
  bean: {
    faceX: 0,
    faceY: 0.03,
    faceZ: 0.26,
    eyeSpacing: 0.105,
    eyeScale: 0.84,
    gazeRangeX: 0.055,
    gazeRangeY: 0.05,
    visorZOffset: 0.08,
    visorScale: 0.86,
    boltPos: [0.04, 0.52, 0.12],
    loupePos: [0.32, -0.26, 0.28],
    quillPos: [0.32, 0.32, 0.2],
    codePos: [0.32, -0.28, 0.28],
    svgEyeY: 31,
    svgEyeSpacing: 6.6,
    svgEyeScale: 0.86,
  },
};

export function resolveAvatarFaceAnchor(shape: Avatar3DShape): AvatarFaceAnchor {
  return AVATAR_FACE_ANCHORS[shape];
}

export type BotAvatarActivityState =
  | "idle"
  | "thinking"
  | "working"
  | "waiting"
  | "done"
  | "error"
  | "unseen";

export type AvatarAppearanceMode = "fixed" | "auto";

export interface BotAvatarAppearance {
  readonly shape: Avatar3DShape;
  readonly material: AvatarMaterial;
  readonly colorHex: string;
}

export interface BotAvatarAutoContext {
  readonly activityState: BotAvatarActivityState;
  readonly seed?: string | undefined;
  readonly timeBucket?: number | undefined;
}

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const AUTO_STATE_SHAPE_POOL: Readonly<Record<BotAvatarActivityState, readonly Avatar3DShape[]>> = {
  idle: ["donut", "circle", "cushion", "pebble"],
  thinking: ["crescent", "star", "cloud", "drop"],
  working: ["cube", "donut", "twin", "pill"],
  waiting: ["flower", "drop", "cushion", "blob"],
  done: ["star", "flower", "donut", "circle"],
  unseen: ["star", "flower", "donut", "circle"],
  error: ["tri", "cube", "hex", "pebble"],
};

const AUTO_STATE_MATERIAL_POOL: Readonly<
  Record<BotAvatarActivityState, readonly AvatarMaterial[]>
> = {
  idle: ["plush", "clay", "ceramic", "knitted"],
  thinking: ["glass", "iridescent", "crystal", "ceramic"],
  working: ["plush", "holographic", "glazed", "spiky"],
  waiting: ["ceramic", "iridescent", "glazed", "plush"],
  done: ["crystal", "iridescent", "glazed", "plush"],
  unseen: ["crystal", "iridescent", "glazed", "plush"],
  error: ["spiky", "wireframe", "clay", "terrazzo"],
};

export function resolveEffectiveAvatar(
  base: {
    readonly shape: string;
    readonly material?: string | undefined;
    readonly color: string;
    readonly customColor?: string | undefined;
    readonly appearanceMode?: AvatarAppearanceMode | undefined;
  },
  context: BotAvatarAutoContext,
): BotAvatarAppearance {
  const baseShape: Avatar3DShape = isAvatar3DShape(base.shape) ? base.shape : "donut";
  const baseMaterial: AvatarMaterial =
    base.material && isAvatarMaterial(base.material) ? base.material : "plush";
  const colorHex = resolveAvatarColorHex(base.color, base.customColor);

  if (base.appearanceMode !== "auto") {
    return { shape: baseShape, material: baseMaterial, colorHex };
  }

  if (context.activityState === "idle") {
    return { shape: baseShape, material: baseMaterial, colorHex };
  }

  const h = hashSeed(
    `${context.seed ?? "bot"}:${context.activityState}:${context.timeBucket ?? 0}`,
  );
  const shapes = AUTO_STATE_SHAPE_POOL[context.activityState];
  const materials = AUTO_STATE_MATERIAL_POOL[context.activityState];
  return {
    shape: shapes[h % shapes.length] ?? baseShape,
    material: materials[(h >>> 4) % materials.length] ?? baseMaterial,
    colorHex,
  };
}

export interface SpringChannel {
  readonly value: number;
  readonly velocity: number;
}

const ZERO_SPRING: SpringChannel = { value: 0, velocity: 0 };
const ONE_SPRING: SpringChannel = { value: 1, velocity: 0 };

export function stepSpring(
  channel: SpringChannel,
  target: number,
  stiffness: number,
  damping: number,
  dtSeconds: number,
): SpringChannel {
  if (dtSeconds <= 0) return channel;
  // Sub-step if dt is near the clamp ceiling to guarantee unconditional numerical stability.
  const substeps = dtSeconds > 0.02 ? 2 : 1;
  const h = dtSeconds / substeps;
  let value = channel.value;
  let velocity = channel.velocity;
  for (let i = 0; i < substeps; i++) {
    const accel = (target - value) * stiffness - velocity * damping;
    velocity += accel * h;
    value += velocity * h;
  }
  return { value, velocity };
}

function springSettled(
  channel: SpringChannel,
  target: number,
  posEps: number,
  velEps: number,
): boolean {
  return Math.abs(channel.value - target) < posEps && Math.abs(channel.velocity) < velEps;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

// ±16° cursor gaze ceiling in radians.
export const MAX_GAZE_TILT_RAD = (16 * Math.PI) / 180;
// ±28° interactive drag rotation ceiling in radians.
const MAX_DRAG_TILT_RAD = (28 * Math.PI) / 180;
export const MORPH_DURATION_SECONDS = 0.6;
const BOUNCE_IMPULSE_SECONDS = 0.18;
const IDLE_PULSE_SECONDS = 0.24;
const DONE_HOP_SECONDS = 0.52;
const ERROR_SHIVER_SECONDS = 0.36;

export interface BotAvatarMotionState {
  readonly activityState: BotAvatarActivityState;
  readonly displayExpression: AvatarEyeExpression;
  readonly pendingExpression: AvatarEyeExpression | null;
  readonly blinkPhase: number;
  readonly blinkDirection: -1 | 0 | 1;
  readonly shape: Avatar3DShape;
  readonly fromShape: Avatar3DShape;
  readonly material: AvatarMaterial;
  readonly fromMaterial: AvatarMaterial;
  readonly morphDuration: number;
  readonly morphElapsed: number;
  readonly morphActive: boolean;
  readonly elapsed: number;
  readonly gestureSeed: number;
  readonly hovered: boolean;
  readonly dragging: boolean;
  readonly pointerX: number;
  readonly pointerY: number;
  readonly pointerFocus: number;
  readonly explicitGazeX: number | null;
  readonly explicitGazeY: number | null;
  readonly dragTiltX: number;
  readonly dragTiltY: number;
  readonly bounceTimer: number;
  readonly idlePulseTimer: number;
  readonly idlePulseDir: -1 | 1;
  readonly doneHopTimer: number;
  readonly errorShiverTimer: number;
  readonly bobY: SpringChannel;
  readonly tiltX: SpringChannel;
  readonly tiltY: SpringChannel;
  readonly rollZ: SpringChannel;
  readonly scaleX: SpringChannel;
  readonly scaleY: SpringChannel;
  readonly spinY: SpringChannel;
  readonly lightX: SpringChannel;
  readonly lightY: SpringChannel;
  readonly gazeX: SpringChannel;
  readonly gazeY: SpringChannel;
  readonly energy: SpringChannel;
}

export interface BotAvatarMotionOutput {
  readonly shape: Avatar3DShape;
  readonly fromShape: Avatar3DShape;
  readonly material: AvatarMaterial;
  readonly fromMaterial: AvatarMaterial;
  readonly morphT: number;
  readonly bobY: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly rollZ: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly spinY: number;
  readonly lightX: number;
  readonly lightY: number;
  readonly gazeX: number;
  readonly gazeY: number;
  readonly blinkPhase: number;
  readonly eyeScaleX: number;
  readonly eyeScaleY: number;
  readonly expression: AvatarEyeExpression;
  readonly energy: number;
  readonly phase: number;
  readonly shadowScale: number;
  readonly shadowOpacity: number;
  readonly shadowOffsetX: number;
  readonly settled: boolean;
  readonly desiredFps: 0 | 30 | 60;
}

export function createBotAvatarMotionState(options: {
  readonly activityState: BotAvatarActivityState;
  readonly shape: Avatar3DShape;
  readonly material: AvatarMaterial;
  readonly reducedMotion?: boolean;
  readonly seed?: string | undefined;
  readonly initialGaze?: { readonly x: number; readonly y: number } | undefined;
}): BotAvatarMotionState {
  const reduced = options.reducedMotion === true;
  const isError = !reduced && options.activityState === "error";
  const isDone =
    !reduced && (options.activityState === "done" || options.activityState === "unseen");
  const initialEnergy =
    options.activityState === "working"
      ? 1
      : options.activityState === "thinking"
        ? 0.65
        : options.activityState === "waiting"
          ? 0.45
          : 0;
  const expression = expressionForActivityState(options.activityState);
  const hasInitialGaze = options.initialGaze !== undefined;
  const gx = hasInitialGaze ? clamp(options.initialGaze!.x, -1, 1) : 0;
  const gy = hasInitialGaze ? clamp(options.initialGaze!.y, -1, 1) : 0;
  const initialTiltY = hasInitialGaze ? gx * MAX_GAZE_TILT_RAD * 0.85 : 0;
  const initialTiltX = hasInitialGaze ? gy * MAX_GAZE_TILT_RAD * 0.85 : 0;
  const initialLightX = hasInitialGaze ? gx * 0.35 : 0;
  const initialLightY = hasInitialGaze ? -gy * 0.28 : 0;

  return {
    activityState: options.activityState,
    displayExpression: expression,
    pendingExpression: null,
    blinkPhase: 0,
    blinkDirection: 0,
    shape: options.shape,
    fromShape: options.shape,
    material: options.material,
    fromMaterial: options.material,
    morphDuration: MORPH_DURATION_SECONDS,
    morphElapsed: 0,
    morphActive: false,
    elapsed: 0,
    gestureSeed: options.seed ? hashSeed(options.seed) : 0,
    hovered: false,
    dragging: false,
    pointerX: 0,
    pointerY: 0,
    pointerFocus: 0,
    explicitGazeX: hasInitialGaze ? gx : null,
    explicitGazeY: hasInitialGaze ? gy : null,
    dragTiltX: 0,
    dragTiltY: 0,
    bounceTimer: 0,
    idlePulseTimer: 0,
    idlePulseDir: 1,
    doneHopTimer: isDone ? DONE_HOP_SECONDS : 0,
    errorShiverTimer: isError ? ERROR_SHIVER_SECONDS : 0,
    bobY: ZERO_SPRING,
    tiltX: { value: initialTiltX, velocity: 0 },
    tiltY: { value: initialTiltY, velocity: 0 },
    rollZ: ZERO_SPRING,
    scaleX: ONE_SPRING,
    scaleY: ONE_SPRING,
    spinY: ZERO_SPRING,
    lightX: { value: initialLightX, velocity: 0 },
    lightY: { value: initialLightY, velocity: 0 },
    gazeX: { value: gx, velocity: 0 },
    gazeY: { value: gy, velocity: 0 },
    energy: { value: reduced ? initialEnergy : 0, velocity: 0 },
  };
}

export function transitionBotAvatarMotion(
  current: BotAvatarMotionState,
  next: {
    readonly activityState?: BotAvatarActivityState;
    readonly appearanceMode?: AvatarAppearanceMode;
    readonly shape?: Avatar3DShape;
    readonly material?: AvatarMaterial;
  },
  reducedMotion = false,
): BotAvatarMotionState {
  const nextActivity = next.activityState ?? current.activityState;
  const nextShape = next.shape ?? current.shape;
  const nextMaterial = next.material ?? current.material;

  const activityChanged = nextActivity !== current.activityState;
  const shapeChanged = nextShape !== current.shape;
  const materialChanged = nextMaterial !== current.material;

  if (!activityChanged && !shapeChanged && !materialChanged) {
    return current;
  }

  const nextExpression = expressionForActivityState(nextActivity);

  if (reducedMotion) {
    const gx = current.explicitGazeX ?? 0;
    const gy = current.explicitGazeY ?? 0;
    return {
      ...current,
      activityState: nextActivity,
      displayExpression: nextExpression,
      pendingExpression: null,
      blinkPhase: 0,
      blinkDirection: 0,
      shape: nextShape,
      fromShape: nextShape,
      material: nextMaterial,
      fromMaterial: nextMaterial,
      morphElapsed: 0,
      morphActive: false,
      bounceTimer: 0,
      idlePulseTimer: 0,
      doneHopTimer: 0,
      errorShiverTimer: 0,
      bobY: ZERO_SPRING,
      tiltX: { value: gy * MAX_GAZE_TILT_RAD * 0.85, velocity: 0 },
      tiltY: { value: gx * MAX_GAZE_TILT_RAD * 0.85, velocity: 0 },
      rollZ: ZERO_SPRING,
      scaleX: ONE_SPRING,
      scaleY: ONE_SPRING,
      spinY: ZERO_SPRING,
      lightX: { value: gx * 0.35, velocity: 0 },
      lightY: { value: -gy * 0.28, velocity: 0 },
      gazeX: { value: gx, velocity: 0 },
      gazeY: { value: gy, velocity: 0 },
      energy: {
        value:
          nextActivity === "working"
            ? 1
            : nextActivity === "thinking"
              ? 0.65
              : nextActivity === "waiting"
                ? 0.45
                : 0,
        velocity: 0,
      },
    };
  }

  const triggerDone = activityChanged && (nextActivity === "done" || nextActivity === "unseen");
  const triggerError = activityChanged && nextActivity === "error";
  const triggerMorph = shapeChanged || materialChanged;
  const expressionChanged = nextExpression !== current.displayExpression;
  const reversing =
    triggerMorph &&
    current.morphActive &&
    nextShape === current.fromShape &&
    nextMaterial === current.fromMaterial;

  return {
    ...(activityChanged ? resumeBotAvatarGesture(current) : current),
    activityState: nextActivity,
    pendingExpression: activityChanged
      ? expressionChanged
        ? nextExpression
        : null
      : current.pendingExpression,
    blinkDirection: expressionChanged ? 1 : current.blinkDirection,
    blinkPhase: expressionChanged ? Math.max(current.blinkPhase, 0.06) : current.blinkPhase,
    fromShape: triggerMorph ? current.shape : current.fromShape,
    shape: nextShape,
    fromMaterial: triggerMorph ? current.material : current.fromMaterial,
    material: nextMaterial,
    morphDuration:
      triggerMorph && !reversing
        ? next.appearanceMode === "fixed"
          ? BOUNCE_IMPULSE_SECONDS
          : MORPH_DURATION_SECONDS
        : current.morphDuration,
    morphElapsed: reversing
      ? current.morphDuration - current.morphElapsed
      : triggerMorph
        ? 0
        : current.morphElapsed,
    morphActive: triggerMorph ? true : current.morphActive,
    // Tactile 180ms squash-and-stretch impulse on shape or material swap.
    bounceTimer: triggerMorph ? BOUNCE_IMPULSE_SECONDS : current.bounceTimer,
    doneHopTimer: triggerDone ? DONE_HOP_SECONDS : activityChanged ? 0 : current.doneHopTimer,
    errorShiverTimer: triggerError
      ? ERROR_SHIVER_SECONDS
      : activityChanged
        ? 0
        : current.errorShiverTimer,
    idlePulseTimer: activityChanged ? 0 : current.idlePulseTimer,
  };
}

export function setBotAvatarPointerGaze(
  current: BotAvatarMotionState,
  hovered: boolean,
  normalizedX = 0,
  normalizedY = 0,
  reducedMotion = false,
  focus = 1,
): BotAvatarMotionState {
  const tracking = hovered && !reducedMotion;
  return {
    ...current,
    hovered: tracking,
    pointerX: tracking ? clamp(normalizedX, -1, 1) : 0,
    pointerY: tracking ? clamp(normalizedY, -1, 1) : 0,
    pointerFocus: tracking ? clamp(focus, 0, 1) : 0,
  };
}

export function setBotAvatarExplicitGaze(
  current: BotAvatarMotionState,
  gaze: { readonly x: number; readonly y: number } | null,
  reducedMotion = false,
): BotAvatarMotionState {
  const gx = gaze ? clamp(gaze.x, -1, 1) : null;
  const gy = gaze ? clamp(gaze.y, -1, 1) : null;
  if (current.explicitGazeX === gx && current.explicitGazeY === gy) {
    return current;
  }
  if (reducedMotion) {
    const rx = gx ?? 0;
    const ry = gy ?? 0;
    return {
      ...current,
      explicitGazeX: gx,
      explicitGazeY: gy,
      gazeX: { value: rx, velocity: 0 },
      gazeY: { value: ry, velocity: 0 },
      tiltX: { value: ry * MAX_GAZE_TILT_RAD * 0.85, velocity: 0 },
      tiltY: { value: rx * MAX_GAZE_TILT_RAD * 0.85, velocity: 0 },
      lightX: { value: rx * 0.35, velocity: 0 },
      lightY: { value: -ry * 0.28, velocity: 0 },
    };
  }
  return {
    ...current,
    explicitGazeX: gx,
    explicitGazeY: gy,
  };
}

export function triggerBotAvatarBlink(
  current: BotAvatarMotionState,
  reducedMotion = false,
): BotAvatarMotionState {
  if (reducedMotion) return current;
  return {
    ...current,
    blinkDirection: 1,
    blinkPhase: Math.max(current.blinkPhase, 0.06),
  };
}

export function setBotAvatarDragTilt(
  current: BotAvatarMotionState,
  dragging: boolean,
  deltaX = 0,
  deltaY = 0,
  reducedMotion = false,
): BotAvatarMotionState {
  if (reducedMotion) {
    return { ...current, dragging: false, dragTiltX: 0, dragTiltY: 0 };
  }
  return {
    ...current,
    dragging,
    dragTiltX: dragging
      ? clamp(deltaY * MAX_DRAG_TILT_RAD, -MAX_DRAG_TILT_RAD, MAX_DRAG_TILT_RAD)
      : 0,
    dragTiltY: dragging
      ? clamp(deltaX * MAX_DRAG_TILT_RAD, -MAX_DRAG_TILT_RAD, MAX_DRAG_TILT_RAD)
      : 0,
  };
}

export function triggerBotAvatarBounce(
  current: BotAvatarMotionState,
  reducedMotion = false,
): BotAvatarMotionState {
  if (reducedMotion) return current;
  return {
    ...current,
    bounceTimer: BOUNCE_IMPULSE_SECONDS,
    // Add a crisp initial velocity kick for immediate tactile responsiveness.
    scaleX: { value: current.scaleX.value, velocity: current.scaleX.velocity + 2.4 },
    scaleY: { value: current.scaleY.value, velocity: current.scaleY.velocity - 2.6 },
    spinY: { value: current.spinY.value, velocity: current.spinY.velocity + 4.8 },
  };
}

export function triggerBotAvatarIdlePulse(
  current: BotAvatarMotionState,
  direction: -1 | 1 = 1,
  reducedMotion = false,
): BotAvatarMotionState {
  if (reducedMotion || current.activityState !== "idle") return current;
  return {
    ...current,
    idlePulseTimer: IDLE_PULSE_SECONDS,
    idlePulseDir: direction,
    blinkDirection: 1,
    blinkPhase: Math.max(current.blinkPhase, 0.06),
  };
}

function resumeBotAvatarGesture(current: BotAvatarMotionState): BotAvatarMotionState {
  return {
    ...current,
    elapsed: 0,
    gestureSeed: (Math.imul(current.gestureSeed, 1664525) + 1013904223) >>> 0,
  };
}

function baseEyeOpennessForExpression(expression: AvatarEyeExpression): number {
  if (expression === "working") return 0.78;
  if (expression === "waiting") return 1.14;
  if (expression === "thinking") return 0.94;
  return 1;
}

function buildOutput(
  state: BotAvatarMotionState,
  morphT: number,
  settled: boolean,
  desiredFps: 0 | 30 | 60,
): BotAvatarMotionOutput {
  // Inverse ground shadow coupling: higher float -> wider & softer shadow; lower dip -> tighter & darker.
  const bob = state.bobY.value;
  const shadowScale = clamp(1 + bob * 1.15, 0.78, 1.24);
  const shadowOpacity = clamp(1 - bob * 2.2, 0.48, 1.12);
  const shadowOffsetX = clamp(state.tiltY.value * 0.14 + state.rollZ.value * 0.08, -0.08, 0.08);
  const gazeX = clamp(state.gazeX.value, -1.15, 1.15);
  const gazeY = clamp(state.gazeY.value, -1.15, 1.15);
  const eyeScaleX = clamp(1 - Math.abs(gazeX) * 0.14, 0.82, 1);
  const openness = baseEyeOpennessForExpression(state.displayExpression);
  const eyeScaleY = Math.max(0.06, openness * (1 - state.blinkPhase * 0.94));

  return {
    shape: state.shape,
    fromShape: state.fromShape,
    material: state.material,
    fromMaterial: state.fromMaterial,
    morphT,
    bobY: bob,
    tiltX: clamp(state.tiltX.value, -MAX_DRAG_TILT_RAD, MAX_DRAG_TILT_RAD),
    tiltY: state.tiltY.value,
    rollZ: state.rollZ.value,
    scaleX: state.scaleX.value,
    scaleY: state.scaleY.value,
    spinY:
      clamp(state.tiltY.value + state.spinY.value, -MAX_DRAG_TILT_RAD, MAX_DRAG_TILT_RAD) -
      state.tiltY.value,
    lightX: state.lightX.value,
    lightY: state.lightY.value,
    gazeX,
    gazeY,
    blinkPhase: state.blinkPhase,
    eyeScaleX,
    eyeScaleY,
    expression: state.displayExpression,
    energy: state.energy.value,
    phase: settled ? 0 : state.elapsed,
    shadowScale,
    shadowOpacity,
    shadowOffsetX,
    settled,
    desiredFps,
  };
}

export function stepBotAvatarMotion(
  current: BotAvatarMotionState,
  dtSeconds: number,
  reducedMotion = false,
  runningPose = false,
): { readonly state: BotAvatarMotionState; readonly output: BotAvatarMotionOutput } {
  if (reducedMotion) {
    const restEnergy = runningPose
      ? 0
      : current.activityState === "working"
        ? 1
        : current.activityState === "thinking"
          ? 0.65
          : current.activityState === "waiting"
            ? 0.45
            : 0;
    const gx = current.explicitGazeX ?? 0;
    const gy = current.explicitGazeY ?? 0;
    const restState: BotAvatarMotionState = {
      ...current,
      displayExpression: expressionForActivityState(current.activityState),
      pendingExpression: null,
      blinkPhase: 0,
      blinkDirection: 0,
      fromShape: current.shape,
      fromMaterial: current.material,
      morphElapsed: 0,
      morphActive: false,
      bounceTimer: 0,
      idlePulseTimer: 0,
      doneHopTimer: 0,
      errorShiverTimer: 0,
      hovered: false,
      dragging: false,
      pointerX: 0,
      pointerY: 0,
      pointerFocus: 0,
      dragTiltX: 0,
      dragTiltY: 0,
      bobY: ZERO_SPRING,
      tiltX: { value: gy * MAX_GAZE_TILT_RAD * 0.85, velocity: 0 },
      tiltY: { value: gx * MAX_GAZE_TILT_RAD * 0.85, velocity: 0 },
      rollZ: ZERO_SPRING,
      scaleX: ONE_SPRING,
      scaleY: ONE_SPRING,
      spinY: ZERO_SPRING,
      lightX: { value: gx * 0.35, velocity: 0 },
      lightY: { value: -gy * 0.28, velocity: 0 },
      gazeX: { value: gx, velocity: 0 },
      gazeY: { value: gy, velocity: 0 },
      energy: { value: restEnergy, velocity: 0 },
    };
    return { state: restState, output: buildOutput(restState, 0, true, 0) };
  }

  const dt = clamp(dtSeconds, 0, 0.05);
  const elapsed = current.elapsed + dt;

  let blinkPhase = current.blinkPhase;
  let blinkDirection = current.blinkDirection;
  let displayExpression = current.displayExpression;
  let pendingExpression = current.pendingExpression;
  if (blinkDirection !== 0) {
    blinkPhase += (blinkDirection * dt) / (blinkDirection === 1 ? 0.065 : 0.115);
    if (blinkPhase >= 1) {
      blinkPhase = 1;
      blinkDirection = -1;
      if (pendingExpression !== null) {
        displayExpression = pendingExpression;
        pendingExpression = null;
      }
    } else if (blinkPhase <= 0) {
      blinkPhase = 0;
      blinkDirection = 0;
    }
  }

  // Advance bounded timers.
  const bounceTimer = Math.max(0, current.bounceTimer - dt);
  const idlePulseTimer = Math.max(0, current.idlePulseTimer - dt);
  const doneHopTimer = Math.max(0, current.doneHopTimer - dt);
  const errorShiverTimer = Math.max(0, current.errorShiverTimer - dt);

  let morphElapsed = current.morphElapsed;
  let morphActive = current.morphActive;
  let fromShape = current.fromShape;
  let fromMaterial = current.fromMaterial;
  let morphT = 0;

  if (morphActive) {
    morphElapsed += dt;
    if (morphElapsed >= current.morphDuration) {
      morphActive = false;
      morphElapsed = 0;
      fromShape = current.shape;
      fromMaterial = current.material;
      morphT = 0;
    } else {
      morphT = easeInOutCubic(morphElapsed / current.morphDuration);
    }
  }

  // Compute organic composite targets for the active emotional state.
  let targetBobY = 0;
  let targetTiltX = 0;
  let targetTiltY = 0;
  let targetRollZ = 0;
  let targetScaleX = 1;
  let targetScaleY = 1;
  let targetSpinY = 0;
  let targetLightX = 0;
  let targetLightY = 0;
  let targetGazeX = 0;
  let targetGazeY = 0;
  let targetEnergy = 0;
  const side = current.gestureSeed % 2 === 0 ? 1 : -1;
  const time = elapsed / (1 + ((current.gestureSeed >>> 1) % 17) * 0.012);
  const glance = easeInOutCubic((time - 0.31) / 0.07) - easeInOutCubic((time - 0.65) / 0.08);
  const nod = easeInOutCubic(time / 0.18) - easeInOutCubic((time - 0.42) / 0.32);
  const gesture = runningPose ? null : current.activityState;
  const scanning = gesture === "working" || gesture === "thinking" || gesture === "waiting";

  if (gesture === "thinking") {
    const inhale = easeInOutCubic(time / 0.61) - easeInOutCubic((time - 0.66) / 0.72);
    targetBobY = 0.012 + inhale * 0.039;
    targetScaleY += inhale * 0.027;
    targetScaleX -= inhale * 0.012;
    targetTiltX = -0.14;
    targetTiltY = 0.105 + glance * 0.045;
    targetRollZ = 0.085 + inhale * 0.06;
    targetGazeX = 0.61 + side * 0.21 * glance;
    targetGazeY = -0.58 - 0.12 * glance;
    targetEnergy = 0.65;
  } else if (gesture === "working") {
    const scan = easeInOutCubic((time - 0.2) / 0.11) - easeInOutCubic((time - 0.78) / 0.07);
    const accent = Math.exp(-(((time - 0.26) / 0.13) ** 2));
    const echo = Math.exp(-(((time - 0.64) / 0.095) ** 2));
    const beat = accent + 0.52 * echo;
    targetBobY = -beat * 0.036 + nod * 0.008;
    targetScaleY -= beat * 0.066;
    targetScaleX += beat * 0.044;
    targetTiltX = 0.095 + beat * (side > 0 ? 0.15 : 0.08);
    targetTiltY = (scan - 0.5) * 0.5;
    targetLightX = 0.85 * scan;
    targetLightY = 0.38 * accent;
    targetGazeX = side * (-0.28 + 0.62 * scan + 0.1 * glance);
    targetGazeY = 0.18 + 0.11 * nod;
    targetEnergy = 1;
  } else if (gesture === "waiting") {
    targetBobY = 0.01 + 0.05 * nod;
    targetTiltX = 0.14 + nod * 0.08;
    targetRollZ = -side * 0.05;
    targetGazeX = side * 0.13 * glance;
    targetGazeY = -0.08 - nod * 0.09;
    targetScaleY = 1 + nod * 0.025;
    targetEnergy = 0.45;
  } else if (doneHopTimer > 0) {
    // Crisp celebratory hop -> soft cushioned squash landing.
    const u = 1 - doneHopTimer / DONE_HOP_SECONDS;
    if (u < 0.18) {
      const a = u / 0.18;
      targetBobY = -0.028 * Math.sin(a * Math.PI);
      targetScaleX = 1 + 0.09 * Math.sin(a * Math.PI);
      targetScaleY = 1 - 0.09 * Math.sin(a * Math.PI);
    } else if (u < 0.72) {
      const a = (u - 0.18) / 0.54;
      const arc = Math.sin(a * Math.PI);
      targetBobY = arc * 0.095;
      targetScaleX = 1 - arc * 0.055;
      targetScaleY = 1 + arc * 0.068;
      targetSpinY = arc * 0.42;
      targetRollZ = Math.sin(a * Math.PI * 2) * 0.06;
    } else {
      const a = (u - 0.72) / 0.28;
      const land = Math.sin(a * Math.PI);
      targetBobY = -0.018 * land;
      targetScaleX = 1 + 0.07 * land;
      targetScaleY = 1 - 0.065 * land;
    }
    targetGazeY = -0.08;
    targetEnergy = 0.5 * (1 - u);
  } else if (errorShiverTimer > 0) {
    // Brief damped micro-tremor, settling into a calm bowed pose.
    const decay = errorShiverTimer / ERROR_SHIVER_SECONDS;
    targetTiltY = Math.sin(elapsed * 48) * 0.22 * decay;
    targetRollZ = Math.cos(elapsed * 42) * 0.11 * decay;
    targetTiltX = 0.09 * decay;
    targetBobY = -0.012 * decay;
    targetGazeY = 0.12;
    targetEnergy = 0.35 * decay;
  } else if (current.activityState === "error") {
    // Quiet slightly bowed stillness after tremor subsides.
    targetTiltX = 0.06;
    targetBobY = -0.008;
    targetGazeY = 0.1;
  } else if (idlePulseTimer > 0) {
    // Sparse ~240ms gentle breath + head tilt + glance, returning immediately to 0 rAF.
    const u = 1 - idlePulseTimer / IDLE_PULSE_SECONDS;
    const bell = Math.sin(u * Math.PI) ** 2;
    targetBobY = bell * 0.024;
    targetRollZ = bell * 0.085 * current.idlePulseDir;
    targetTiltY = bell * 0.09 * current.idlePulseDir;
    targetGazeX = bell * 0.38 * current.idlePulseDir;
    targetScaleX = 1 - bell * 0.02;
    targetScaleY = 1 + bell * 0.024;
  }

  // Superimpose interactive hover gaze, controlled gaze pose, & drag rotation.
  if (current.hovered) {
    const focus = current.pointerFocus;
    const idle = current.activityState === "idle";
    const attention = idle ? 1 : 0.22 + 0.48 * focus;
    const reach = 0.36 + 0.64 * focus;
    const turn = easeInOutCubic(Math.hypot(current.pointerX, current.pointerY) / 0.42);
    const follow = MAX_GAZE_TILT_RAD * turn * (0.25 + 0.75 * focus) * attention;
    targetTiltY += current.pointerX * follow;
    targetTiltX += current.pointerY * follow;
    targetGazeX += (current.pointerX * reach - targetGazeX) * attention;
    targetGazeY += (current.pointerY * reach - targetGazeY) * attention;
    targetLightX += current.pointerX * reach * 0.42;
    targetLightY -= current.pointerY * reach * 0.36;
    if (idle) {
      const close = focus * (1 - turn);
      targetBobY += focus * 0.016;
      targetScaleX += close * 0.025;
      targetScaleY += close * 0.035;
      targetLightY += close * 0.18;
    }
  } else if (current.explicitGazeX !== null && current.explicitGazeY !== null) {
    targetGazeX = current.explicitGazeX;
    targetGazeY = current.explicitGazeY;
    targetTiltY += current.explicitGazeX * MAX_GAZE_TILT_RAD * 0.85;
    targetTiltX += current.explicitGazeY * MAX_GAZE_TILT_RAD * 0.85;
    targetLightX += current.explicitGazeX * 0.35;
    targetLightY -= current.explicitGazeY * 0.28;
  }

  if (current.dragging) {
    targetTiltX += current.dragTiltX;
    targetTiltY += current.dragTiltY;
    targetLightX += clamp(current.dragTiltY * 0.65, -0.45, 0.45);
    targetLightY -= clamp(current.dragTiltX * 0.65, -0.45, 0.45);
  }

  // Superimpose 180ms elastic squash-and-stretch click/switch impulse.
  if (bounceTimer > 0) {
    const u = 1 - bounceTimer / BOUNCE_IMPULSE_SECONDS;
    const squash = Math.sin(u * Math.PI);
    const wave = Math.sin(u * Math.PI * 2);
    targetScaleX += wave * 0.11;
    targetScaleY -= wave * 0.11;
    targetBobY += squash * 0.032;
    targetSpinY += squash * 0.28;
  }

  // Two-layer Pixar tracking: eyes dart first (stiffer spring), head/body follows smoothly behind.
  const gazeX = stepSpring(current.gazeX, targetGazeX, 760, 46, dt);
  const gazeY = stepSpring(current.gazeY, targetGazeY, 760, 46, dt);
  const bobY = stepSpring(current.bobY, targetBobY, 260, 26, dt);
  const tiltX = stepSpring(current.tiltX, targetTiltX, 175, 23, dt);
  const tiltY = stepSpring(current.tiltY, targetTiltY, 175, 23, dt);
  const rollZ = stepSpring(current.rollZ, targetRollZ, 260, 25, dt);
  const scaleX = stepSpring(current.scaleX, targetScaleX, 340, 25, dt);
  const scaleY = stepSpring(current.scaleY, targetScaleY, 340, 25, dt);
  const spinY = stepSpring(current.spinY, targetSpinY, 250, 24, dt);
  const lightX = stepSpring(current.lightX, targetLightX, 220, 24, dt);
  const lightY = stepSpring(current.lightY, targetLightY, 220, 24, dt);
  const energy = stepSpring(current.energy, targetEnergy, 180, 24, dt);

  const hasTimedImpulse =
    morphActive ||
    blinkDirection !== 0 ||
    bounceTimer > 0 ||
    idlePulseTimer > 0 ||
    doneHopTimer > 0 ||
    errorShiverTimer > 0;

  const allSpringsSettled =
    springSettled(bobY, targetBobY, 0.0012, 0.008) &&
    springSettled(tiltX, targetTiltX, 0.003, 0.015) &&
    springSettled(tiltY, targetTiltY, 0.003, 0.015) &&
    springSettled(rollZ, targetRollZ, 0.003, 0.015) &&
    springSettled(scaleX, targetScaleX, 0.003, 0.015) &&
    springSettled(scaleY, targetScaleY, 0.003, 0.015) &&
    springSettled(spinY, targetSpinY, 0.003, 0.015) &&
    springSettled(lightX, targetLightX, 0.004, 0.02) &&
    springSettled(lightY, targetLightY, 0.004, 0.02) &&
    springSettled(gazeX, targetGazeX, 0.004, 0.02) &&
    springSettled(gazeY, targetGazeY, 0.004, 0.02) &&
    springSettled(energy, targetEnergy, 0.01, 0.04);

  const isolatedPulse =
    current.idlePulseTimer > 0 &&
    !morphActive &&
    bounceTimer === 0 &&
    !current.hovered &&
    !current.dragging &&
    current.explicitGazeX === null;
  const settled =
    !(scanning && time < (current.activityState === "thinking" ? 1.4 : 1.08)) &&
    !hasTimedImpulse &&
    (allSpringsSettled || (isolatedPulse && idlePulseTimer === 0));

  const snappedState: BotAvatarMotionState = {
    ...current,
    displayExpression,
    pendingExpression,
    blinkPhase,
    blinkDirection,
    fromShape,
    fromMaterial,
    morphElapsed,
    morphActive,
    elapsed,
    bounceTimer,
    idlePulseTimer,
    doneHopTimer,
    errorShiverTimer,
    bobY: settled || isolatedPulse ? { value: targetBobY, velocity: 0 } : bobY,
    tiltX: settled ? { value: targetTiltX, velocity: 0 } : tiltX,
    tiltY: settled || isolatedPulse ? { value: targetTiltY, velocity: 0 } : tiltY,
    rollZ: settled || isolatedPulse ? { value: targetRollZ, velocity: 0 } : rollZ,
    scaleX: settled || isolatedPulse ? { value: targetScaleX, velocity: 0 } : scaleX,
    scaleY: settled || isolatedPulse ? { value: targetScaleY, velocity: 0 } : scaleY,
    spinY: settled ? { value: targetSpinY, velocity: 0 } : spinY,
    lightX: settled ? { value: targetLightX, velocity: 0 } : lightX,
    lightY: settled ? { value: targetLightY, velocity: 0 } : lightY,
    gazeX: settled || isolatedPulse ? { value: targetGazeX, velocity: 0 } : gazeX,
    gazeY: settled ? { value: targetGazeY, velocity: 0 } : gazeY,
    energy: settled ? { value: targetEnergy, velocity: 0 } : energy,
  };

  const highFps =
    (current.dragging && !allSpringsSettled) ||
    (current.hovered &&
      (!springSettled(gazeX, targetGazeX, 0.004, 0.02) ||
        !springSettled(gazeY, targetGazeY, 0.004, 0.02))) ||
    hasTimedImpulse ||
    !scanning;
  const desiredFps: 0 | 30 | 60 = settled ? 0 : highFps ? 60 : 30;

  return {
    state: snappedState,
    output: buildOutput(snappedState, morphT, settled, desiredFps),
  };
}

export interface BotAvatarMotionClockScheduler {
  readonly requestFrame: (callback: (timestamp: number) => void) => number;
  readonly cancelFrame: (id: number) => void;
}

export interface BotAvatarMotionClockSubscriberResult {
  readonly active: boolean;
  readonly desiredFps: 0 | 30 | 60;
}

export interface AvatarClockHandle {
  readonly wake: (fps?: 30 | 60) => void;
  readonly park: () => void;
  readonly dispose: () => void;
}

export interface BotAvatarMotionClock {
  readonly subscribe: (
    tick: (dtSeconds: number) => BotAvatarMotionClockSubscriberResult,
  ) => AvatarClockHandle;
  readonly activeRafCount: () => number;
}

export function createBotAvatarMotionClock(
  scheduler: BotAvatarMotionClockScheduler,
): BotAvatarMotionClock {
  const active = new Set<(timestamp: number) => void>();
  let rafId: number | null = null;

  function schedule() {
    if (active.size > 0 && rafId === null) rafId = scheduler.requestFrame(loop);
  }
  function loop(timestamp: number) {
    rafId = null;
    for (const run of active) run(timestamp);
    schedule();
  }

  const subscribe: BotAvatarMotionClock["subscribe"] = (tick) => {
    let disposed = false;
    let last: number | null = null;
    let due = 0;
    function park() {
      active.delete(run);
      last = null;
      if (!active.size && rafId !== null) {
        scheduler.cancelFrame(rafId);
        rafId = null;
      }
    }
    function run(timestamp: number) {
      if (last !== null && timestamp + 0.001 < due) return;
      const dt = last === null ? 1 / 60 : clamp((timestamp - last) / 1000, 0, 0.05);
      // Preserve fractional display-frame slack without replaying missed frames after suspension.
      if (last === null || timestamp - due >= 1000 / 60) due = timestamp;
      last = timestamp;
      const result = tick(dt);
      if (!result.active || !result.desiredFps) park();
      else due += 1000 / result.desiredFps;
    }
    return {
      wake(fps = 60) {
        if (disposed) return;
        if (last !== null) due = Math.min(due, last + 1000 / fps);
        active.add(run);
        schedule();
      },
      park,
      dispose() {
        disposed = true;
        park();
      },
    };
  };
  return { subscribe, activeRafCount: () => (rafId === null ? 0 : 1) };
}
