import type { AvatarRunningMotion } from "@t3tools/contracts/bots";
import type { BotAvatarActivityState, BotAvatarMotionOutput } from "./botAvatarMotion.ts";

export const DEFAULT_RUNNING_MOTION = "orbital-scan";
type Preset = Exclude<AvatarRunningMotion, "none">;

export function activeRunningMotion(
  state: BotAvatarActivityState,
  backgroundRunning: boolean,
  motion: AvatarRunningMotion = DEFAULT_RUNNING_MOTION,
) {
  return state === "working" || (state === "thinking" && backgroundRunning) ? motion : null;
}

const phases = {
  "orbital-scan": [0, 0.345, 0.913],
  helix: [1, 0.397, 0.806],
  "holo-grid": [2, 0.711, 0.91],
  charge: [3, 0.22, 0.49],
  gyro: [4, 0.1, 0.68],
  beat: [5, 0.128, 0.51],
  breathe: [6, 0.49, 0.87],
} as const;

function pose(preset: Preset, t: number) {
  const s = Math.sin(t);
  const c = Math.cos(t);
  const fast = Math.sin(2 * t);
  switch (preset) {
    case "orbital-scan":
      return {
        x: -0.81 * Math.cos(t + 0.74),
        y: -0.66 * Math.sin(t + 0.27),
        yaw: -0.18 * Math.cos(t + 0.35),
        roll: 0.092 * Math.sin(t - 0.53),
        bob: -0.058 * Math.cos(t - 0.4),
        stretch: 0,
      };
    case "helix":
      return {
        x: 0.79 * Math.sin(t + 0.45),
        y: 0.47 * Math.cos(t + 0.3),
        yaw: 0.225 * s,
        roll: -0.088 * c,
        bob: -0.058 * Math.cos(t + 0.22) + 0.013 * fast,
        stretch: 0,
      };
    case "holo-grid":
      return {
        x: -0.88 * Math.tanh(1.75 * Math.sin(t + 0.17)),
        y: 0.2 * fast,
        yaw: -0.15 * s,
        roll: 0.035 * s,
        bob: 0.036 * Math.sin(t - 0.22),
        stretch: 0,
      };
    case "charge":
      return {
        x: 0.26 * s,
        y: 0.5 * Math.cos(2 * t + 0.38),
        yaw: 0.065 * s,
        roll: 0.025 * s,
        bob: -0.058 * Math.cos(2 * t),
        stretch: -0.028 * Math.cos(2 * t),
      };
    case "gyro":
      return {
        x: 0.82 * Math.cos(t + 0.42),
        y: 0.68 * Math.sin(t + 0.42),
        yaw: 0.38 * c,
        roll: 0.215 * Math.sin(t - 0.3),
        bob: -0.043 * c,
        stretch: 0,
      };
    case "beat": {
      const sway = Math.tanh(1.8 * fast);
      const beat = fast ** 4;
      return {
        x: 0.65 * sway,
        y: 0.33 - 0.62 * beat,
        yaw: 0.2 * sway,
        roll: 0.22 * Math.sin(2 * t - 0.3),
        bob: -0.045 + 0.099 * beat,
        stretch: 0.108 * (beat - 0.67),
      };
    }
    case "breathe":
      return {
        x: 0.22 * Math.sin(t + 0.4),
        y: 0.11 * c,
        yaw: 0.057 * s,
        roll: 0.026 * Math.sin(t - 0.8),
        bob: -0.038 * c,
        stretch: -0.014 * c,
      };
  }
}

// Start each loop at its static preview pose. The compositor wraps at one whole turn.
export function runningMotionFrame(preset: Preset, progress: number, base: BotAvatarMotionOutput) {
  const [kind, start, blink] = phases[preset];
  const phase = ((progress % 1) + start) % 1;
  const t = 2 * Math.PI * phase;
  const { x, y, yaw, roll, bob, stretch } = pose(preset, t);
  const blinkPhase = Math.max(base.blinkPhase, Math.exp(-(((phase - blink) / 0.019) ** 2)));
  const scale = preset === "gyro" || preset === "beat" ? 0.955 : 1;
  const bobY = base.bobY + bob + 0.032;
  const tiltY = base.tiltY + yaw;
  const rollZ = base.rollZ + roll;
  const gazeX = Math.max(-1, Math.min(1, base.gazeX + x));
  return {
    ...base,
    scan: { kind, phase },
    energy: 1,
    phase: 1.2 + 0.6 * Math.sin(t),
    gazeX,
    gazeY: Math.max(-1, Math.min(1, base.gazeY + y)),
    tiltX: base.tiltX + 0.038 + y * 0.18,
    tiltY,
    rollZ,
    bobY,
    blinkPhase,
    eyeScaleX: 1 - Math.abs(gazeX) * 0.14,
    eyeScaleY: 0.78 * (1 - 0.94 * blinkPhase),
    scaleX: base.scaleX * scale * (1 - stretch * 0.58),
    scaleY: base.scaleY * scale * (1 + stretch),
    lightX: base.lightX + x * 0.54,
    lightY: base.lightY - y * 0.43,
    shadowScale: 1 + bobY * 1.15,
    shadowOpacity: 0.68 * (1 - bobY * 2.2),
    shadowOffsetX: tiltY * 0.14 + rollZ * 0.08,
  };
}
