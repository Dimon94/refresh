import type { Avatar3DShape } from "./botAvatarMotion.ts";

const tau = 2 * Math.PI;
const { sin, cos } = Math;

function ease(t: number, start: number, end: number) {
  const u = Math.max(0, Math.min(1, (t - start) / (end - start)));
  return u * u * (3 - 2 * u);
}

function pulse(t: number, start: number, peak: number, end: number) {
  return ease(t, start, peak) - ease(t, peak, end);
}

type Rotation = readonly [number, number, number, number];

// Spin in the face plane before tipping its axis into the world.
function orient(pitch: number, yaw: number, spin: number): Rotation {
  const a = pitch / 2,
    b = yaw / 2,
    c = spin / 2;
  return [
    sin(a) * cos(b) * cos(c) + cos(a) * sin(b) * sin(c),
    cos(a) * sin(b) * cos(c) - sin(a) * cos(b) * sin(c),
    cos(a) * cos(b) * sin(c) - sin(a) * sin(b) * cos(c),
    cos(a) * cos(b) * cos(c) + sin(a) * sin(b) * sin(c),
  ];
}

const rest = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  depth: 1,
  rotation: orient(0, 0, 0),
  detail: 0,
  fade: 0,
  flex: 0,
  twist: 0,
  weight: 0,
};
export type AvatarPressPose = typeof rest;
interface Move {
  readonly name: string;
  readonly ms: number;
  readonly sample: (t: number) => Partial<AvatarPressPose>;
}
type Repertoire = readonly [Move, Move, Move, Move, Move, ...Move[]];

const circle: Repertoire = [
  {
    name: "flywheel",
    ms: 2020,
    sample(t) {
      const lift = ease(t, 0, 0.21) - ease(t, 0.77, 0.96);
      const flat = ease(t, 0.06, 0.22) - ease(t, 0.78, 0.93);
      const spin = ease(t, 0.22, 0.78);
      const land = pulse(t, 0.88, 0.95, 1);
      return {
        y: 0.181 * lift - 0.054 * land,
        rotation: orient(-Math.PI * 0.5 * flat, 0, -tau * 2 * spin),
        width: 1 + 0.08 * flat + 0.05 * land,
        height: 1 + 0.08 * flat - 0.12 * land,
        depth: 1 - 0.67 * flat,
        flex: flat,
      };
    },
  },
  {
    name: "superball",
    ms: 1140,
    sample(t) {
      const squash =
        pulse(t, 0, 0.1, 0.2) + pulse(t, 0.46, 0.54, 0.62) + 0.55 * pulse(t, 0.77, 0.83, 0.93);
      const arc = pulse(t, 0.1, 0.32, 0.54) + 0.54 * pulse(t, 0.54, 0.685, 0.83);
      const stretch = pulse(t, 0.11, 0.19, 0.32) + 0.7 * pulse(t, 0.37, 0.47, 0.54);
      return {
        y: 0.185 * arc - 0.13 * squash,
        width: 1 + 0.16 * squash - 0.21 * stretch - 0.13 * arc,
        height: 1 - 0.33 * squash + 0.14 * stretch - 0.14 * arc,
        depth: 1 + 0.09 * squash - 0.1 * arc,
        rotation: orient(0.55 * arc - 0.24 * squash, 0.32 * sin(t * tau) * arc, 0),
      };
    },
  },
  {
    name: "bank-shot",
    ms: 1210,
    sample(t) {
      const run = ease(t, 0, 0.2) - 2 * ease(t, 0.2, 0.65) + ease(t, 0.65, 1);
      const wall = pulse(t, 0.13, 0.2, 0.29) + pulse(t, 0.55, 0.65, 0.74);
      return {
        x: 0.225 * run,
        y: -0.09 * Math.abs(run) + 0.086 * pulse(t, 0.23, 0.4, 0.6),
        rotation: orient(-0.26 * wall, 1.28 * run, -1.7 * run),
        width: 1 - 0.25 * wall,
        height: 1 - 0.12 * run * run,
        depth: 1 - 0.24 * run * run,
      };
    },
  },
  {
    name: "somersault",
    ms: 1280,
    sample(t) {
      const tuck = pulse(t, 0.05, 0.44, 0.9);
      const dip = pulse(t, 0, 0.09, 0.21) + pulse(t, 0.74, 0.85, 1);
      return {
        rotation: orient(tau * ease(t, 0.095, 0.84), 0.46 * tuck, -0.24 * tuck),
        y: 0.198 * tuck - 0.08 * dip,
        width: 1 - 0.29 * tuck + 0.1 * dip,
        height: 1 - 0.29 * tuck - 0.22 * dip,
        depth: 1 - 0.29 * tuck,
      };
    },
  },
  {
    name: "bubble",
    ms: 1320,
    sample(t) {
      const inhale = pulse(t, 0, 0.38, 0.56);
      const ripple = pulse(t, 0.38, 0.56, 1) * cos((t - 0.56) * tau * 3.8);
      const size = 1 - 0.34 * inhale + 0.082 * ripple;
      return {
        y: 0.09 * inhale - 0.06 * ripple,
        width: size - 0.055 * ripple,
        height: size + 0.045 * ripple,
        depth: size + 0.12 * ripple,
        rotation: orient(-0.44 * inhale, 0.87 * inhale - 0.21 * ripple, 0.24 * inhale),
      };
    },
  },
];

const cat: Repertoire = [
  {
    name: "pounce",
    ms: 1150,
    sample(t) {
      const crouch = pulse(t, 0, 0.23, 0.38),
        spring = pulse(t, 0.23, 0.46, 0.67),
        landing = pulse(t, 0.54, 0.68, 0.92);
      return {
        x: -0.124 * crouch + 0.122 * spring,
        y: -0.126 * crouch + 0.192 * spring - 0.114 * landing,
        rotation: orient(
          0.49 * crouch - 0.45 * spring + 0.4 * landing,
          0.65 * crouch - 0.31 * landing,
          -0.14 * spring,
        ),
        width: 1 - 0.18 * spring + 0.14 * landing,
        height: 1 - 0.34 * crouch - 0.18 * spring - 0.26 * landing,
        depth: 1 - 0.23 * crouch + 0.16 * spring,
        flex: 0.9 * crouch + 0.62 * landing,
        twist: 0.9 * crouch + 0.62 * landing,
      };
    },
  },
  {
    name: "radar-ears",
    ms: 1370,
    sample(t) {
      const left = pulse(t, 0, 0.14, 0.43),
        right = pulse(t, 0.32, 0.49, 0.75);
      const perk = pulse(t, 0.67, 0.8, 1);
      return {
        rotation: orient(-0.27 * perk, 0.73 * (right - left), 0.22 * (left - right)),
        y: 0.05 * perk,
        flex: 1.24 * left - 0.38 * perk,
        twist: 1.24 * right - 0.38 * perk,
      };
    },
  },
  {
    name: "shake-dry",
    ms: 1000,
    sample(t) {
      const a = t * tau * 3.15,
        shake = pulse(t, 0, 0.21, 1);
      return {
        rotation: orient(0.24 * shake, 1.04 * sin(a) * shake, 0.28 * cos(a) * shake),
        flex: (0.48 + 0.68 * cos(a)) * shake,
        twist: (0.48 - 0.68 * cos(a)) * shake,
        width: 1 - 0.08 * shake,
      };
    },
  },
  {
    name: "cheek-rub",
    ms: 1450,
    sample(t) {
      const nest = ease(t, 0, 0.29) - ease(t, 0.74, 1);
      const rub = nest * sin((t - 0.23) * tau * 2.7);
      return {
        x: -0.155 * nest,
        y: -0.073 * nest + 0.083 * rub,
        rotation: orient(0.31 * rub, 0.92 * nest, 0.68 * nest - 0.14 * rub),
        width: 1 - 0.16 * nest,
        depth: 1 - 0.09 * nest,
        flex: 1.17 * nest,
        twist: 0.21 * rub,
      };
    },
  },
  {
    name: "righting-reflex",
    ms: 1480,
    sample(t) {
      const curl = pulse(t, 0, 0.37, 0.86),
        land = pulse(t, 0.71, 0.82, 1);
      return {
        rotation: orient(-0.58 * curl, 1.54 * pulse(t, 0.12, 0.51, 0.8), tau * ease(t, 0.1, 0.79)),
        y: 0.155 * curl - 0.11 * land,
        width: 1 - 0.14 * curl + 0.12 * land,
        height: 1 - 0.22 * curl - 0.24 * land,
        flex: 0.96 * curl,
        twist: 0.72 * curl + 0.53 * land,
      };
    },
  },
];

const star: Repertoire = [
  {
    name: "boomerang",
    ms: 1510,
    sample(t) {
      const arc = ease(t, 0, 0.95),
        a = arc * tau,
        far = sin(arc * Math.PI) ** 2;
      const size = 1 - 0.44 * far;
      return {
        x: -0.183 * sin(a),
        y: 0.19 * far - 0.063 * sin(a),
        width: size,
        height: size,
        depth: size,
        rotation: orient(-1.1 * far, 0.8 * sin(a), -2 * a),
      };
    },
  },
  {
    name: "nova",
    ms: 1120,
    sample(t) {
      const charge = pulse(t, 0, 0.35, 0.51),
        flash = pulse(t, 0.35, 0.51, 1);
      const size = 1 - 0.31 * charge + 0.09 * flash;
      return {
        y: -0.08 * charge + 0.036 * flash,
        width: size,
        height: size,
        depth: 1 + 0.16 * charge,
        rotation: orient(0.47 * charge - 0.26 * flash, 0, 0.52 * charge - 0.19 * flash),
        flex: -0.11 * charge + 0.042 * flash,
      };
    },
  },
  {
    name: "five-beat",
    ms: 1680,
    sample(t) {
      const steps = [0, 1, 2, 3, 4].reduce((n, i) => n + ease(t, i * 0.18, 0.125 + i * 0.18), 0);
      const hit = sin(Math.PI * steps) ** 2;
      return {
        y: 0.078 * hit - 0.05 * pulse(t, 0.84, 0.91, 1),
        rotation: orient(0.36 * hit, 0.44 * sin((steps * tau) / 5), (steps * tau) / 5),
        width: 1 - 0.065 * hit,
        height: 1 - 0.065 * hit,
      };
    },
  },
  {
    name: "parasol",
    ms: 1410,
    sample(t) {
      const fold = ease(t, 0, 0.33) - ease(t, 0.57, 0.82);
      const peek = pulse(t, 0.1, 0.47, 0.94);
      return {
        rotation: orient(0.21 * peek, 1.34 * peek, -0.37 * fold),
        twist: 0.25 * fold - 0.08 * pulse(t, 0.72, 0.83, 1),
        flex: -0.08 * fold,
        y: 0.078 * peek,
      };
    },
  },
  {
    name: "shooting-star",
    ms: 1240,
    sample(t) {
      const back = pulse(t, 0, 0.32, 0.53),
        dash = pulse(t, 0.32, 0.56, 0.89),
        recoil = pulse(t, 0.59, 0.78, 1);
      return {
        x: -0.226 * back + 0.165 * dash,
        y: -0.15 * back + 0.124 * dash - 0.04 * recoil,
        rotation: orient(
          -0.39 * dash,
          1.28 * back - 0.56 * recoil,
          -0.87 * (back + dash) + 0.23 * recoil,
        ),
        width: 1 - 0.35 * back - 0.18 * dash,
        height: 1 - 0.28 * back - 0.1 * dash,
        depth: 1 - 0.37 * back,
        flex: 0.045 * dash,
        twist: -0.19 * dash,
      };
    },
  },
];

function move(
  name: string,
  ms: number,
  pose: (t: number, peak: number, phase: number) => Partial<AvatarPressPose>,
): Move {
  return { name, ms, sample: (t) => pose(t, sin(Math.PI * t) ** 2, tau * ease(t, 0, 1)) };
}
function size(scale: number) {
  return { width: scale, height: scale, depth: scale };
}
function steps(t: number, count: number) {
  let n = t * count;
  return Math.floor(n) + ease(n % 1, 0, 0.74);
}

const cube: Repertoire = [
  move("edge-walk", 1280, (t, p) => {
    const turn = ease(t, 0, 0.44) - ease(t, 0.55, 1);
    return {
      x: 0.148 * turn,
      y: 0.104 * sin(Math.PI * turn) - 0.061 * turn,
      rotation: orient(0.22 * p, 0.31 * p, (-tau / 4) * turn),
      ...size(1 - 0.15 * turn),
    };
  }),
  move("corner-top", 1510, (_, p, a) => ({
    rotation: orient(-0.78 * p, a, 0.68 * p),
    y: 0.092 * p,
    ...size(1 - 0.18 * p),
  })),
  move("layer-shift", 1370, (t, p) => {
    const upper = pulse(t, 0, 0.33, 0.84),
      lower = pulse(t, 0.26, 0.65, 1);
    return {
      flex: 1.48 * (upper - lower),
      rotation: orient(-0.4 * p, lower * 1.42, 0),
      y: 0.048 * p,
      ...size(1 - 0.13 * p),
    };
  }),
  move("puff-faces", 1220, (_, p, a) => ({
    twist: p,
    width: 1 + 0.15 * p * cos(a),
    height: 1 - 0.14 * p * cos(a),
    depth: 1 + 0.14 * p * sin(a),
    rotation: orient(0.4 * sin(a), 0.43 * p, 0),
  })),
  move("peek-lid", 1390, (t, p) => ({
    detail: ease(t, 0, 0.29) - ease(t, 0.69, 0.93),
    rotation: orient(0.59 * p, -0.55 * p, 0.12 * sin(tau * t)),
    y: -0.102 * p,
    ...size(1 - 0.13 * p),
  })),
];
const donut: Repertoire = [
  move("rim-roll", 1360, (_, p, a) => ({
    x: 0.146 * sin(a),
    y: -0.09 * p,
    rotation: orient(0.23 * p, 0.73 * sin(a), -a),
    ...size(1 - 0.11 * p),
  })),
  move("lasso", 1530, (_, p, a) => ({
    x: 0.16 * sin(a),
    y: 0.143 * p,
    rotation: orient(-1.22 * p, a, 0.41 * sin(a)),
    ...size(1 - 0.34 * p),
  })),
  move("figure-eight", 1340, (_, p, a) => ({
    twist: 1.22 * p,
    rotation: orient(0.31 * p, 0.51 * sin(a), 0.48 * p),
    width: 1 + 0.11 * p,
    height: 1 - 0.12 * p,
  })),
  move("inflate-tube", 1140, (t, p) => ({
    flex: 0.92 * p - 0.32 * pulse(t, 0.65, 0.83, 1),
    rotation: orient(-0.59 * p, 0.63 * p, 0),
    depth: 1 + 0.18 * p,
  })),
  move("coin-wobble", 1660, (t, p, a) => {
    const flat = ease(t, 0, 0.29) - ease(t, 0.78, 1);
    return {
      rotation: orient(-1.32 * flat + 0.25 * p * cos(3 * a), 0.72 * sin(3 * a) * p, a),
      y: -0.135 * flat,
    };
  }),
];
const pill: Repertoire = [
  move("rocker", 1420, (t, p) => {
    const swing = pulse(t, 0, 0.2, 1) * cos((t - 0.2) * tau * 2);
    return {
      x: -0.17 * swing,
      y: -0.09 * swing * swing,
      rotation: orient(0.36 * p, 0, 1.03 * swing),
    };
  }),
  move("end-over-end", 1520, (_, p, a) => ({
    x: -0.12 * sin(a),
    y: 0.13 * Math.abs(sin(a)) - 0.067 * p,
    rotation: orient(0.45 * sin(a), 0.41 * p, a),
  })),
  move("piston", 1160, (t) => {
    const pull = pulse(t, 0, 0.32, 0.52) - 0.66 * pulse(t, 0.32, 0.55, 0.96);
    return { flex: -pull, width: 1 + 0.19 * pull, rotation: orient(-0.53 * pull, 0.33 * pull, 0) };
  }),
  move("toggle", 1220, (t, p) => ({
    rotation: orient(
      0.64 * sin(tau * t) * p,
      0.57 * p,
      1.86 * (ease(t, 0, 0.29) - ease(t, 0.68, 1)) + 0.34 * sin(tau * t),
    ),
    twist: p,
  })),
  move("pen-spin", 1470, (_, p, a) => ({
    x: 0.12 * sin(a),
    y: 0.065 * (1 - cos(a)),
    rotation: orient(0.84 * sin(a), 0.32 * p, -2 * a),
    ...size(1 - 0.12 * p),
  })),
];
const blob: Repertoire = [
  move("knead", 1420, (_, p, a) => ({
    flex: 0.88 * sin(2 * a) * p,
    twist: 0.72 * p,
    rotation: orient(0.21 * p, 0.52 * sin(a), 0),
  })),
  move("jelly", 1330, (t) => {
    const shake = pulse(t, 0, 0.24, 1) * sin(3 * tau * t);
    return {
      y: 0.086 * shake,
      flex: shake,
      rotation: orient(0.72 * shake, 0, -0.32 * shake),
      height: 1 + 0.23 * shake,
      width: 1 - 0.17 * shake,
    };
  }),
  move("tendril", 1400, (_, p, a) => ({
    detail: p,
    x: -0.1 * p,
    rotation: orient(0.21 * sin(a), -0.48 * p, 0.18 * sin(2 * a)),
  })),
  move("fission", 1540, (_, p) => ({
    twist: -p,
    rotation: orient(-0.43 * p, 0.39 * p, -0.21 * p),
    width: 1 + 0.11 * p,
    height: 1 - 0.16 * p,
  })),
  move("unstick", 1220, (t) => {
    const tug = pulse(t, 0, 0.44, 0.57),
      pop = pulse(t, 0.43, 0.6, 0.93);
    return {
      detail: -tug,
      y: 0.172 * pop,
      height: 1 + 0.21 * tug - 0.24 * pop,
      width: 1 - 0.24 * tug,
      rotation: orient(0.57 * pop, 0, 0.16 * tug),
    };
  }),
];
const drop: Repertoire = [
  move("drip", 1440, (t) => {
    const stretch = pulse(t, 0, 0.41, 0.62),
      land = pulse(t, 0.46, 0.63, 0.97);
    return {
      height: 1 + 0.23 * stretch - 0.34 * land,
      width: 1 - 0.19 * stretch + 0.23 * land,
      y: -0.066 * stretch - 0.143 * land,
      rotation: orient(0.38 * land, -0.26 * stretch, 0),
    };
  }),
  move("ripple", 1330, (t, p) => ({
    flex: -pulse(t, 0, 0.35, 0.84),
    height: 1 - 0.49 * p,
    width: 1 + 0.34 * p,
    y: -0.17 * p,
    rotation: orient(-0.38 * p, 0.29 * p, 0),
    twist: 0.47 * p * sin(3 * tau * t),
  })),
  move("reverse-flow", 1520, (_, p) => ({
    rotation: orient(0.35 * p, 0.51 * p, Math.PI * p),
    flex: p,
    width: 1 - 0.12 * p,
  })),
  move("slide", 1320, (t, p, a) => ({
    x: 0.18 * sin(a),
    y: 0.08 * sin(a) - 0.073 * p,
    twist: sin(a),
    rotation: orient(0.49 * p, 0.62 * sin(a), -0.67 * sin(a)),
    width: 1 - 0.16 * p,
  })),
  move("satellite", 1470, (t, p, a) => ({
    detail: p,
    twist: 0.55 * sin(a),
    y: -0.122 * p,
    rotation: orient(-0.38 * p, 0.38 * sin(a), 0.35 * sin(a)),
    ...size(1 - 0.13 * p),
  })),
];
const tri: Repertoire = [
  move("three-feet", 1550, (t) => {
    const step = steps(t, 3);
    return {
      y: 0.12 * sin(Math.PI * step) ** 2,
      x: 0.117 * sin(t * tau),
      rotation: orient(0.4 * sin(Math.PI * step), 0.24 * sin(t * tau), (-step * tau) / 3),
    };
  }),
  move("pyramid", 1400, (_, p, a) => ({
    flex: p,
    rotation: orient(-0.46 * p, 1.2 * p, 0.13 * sin(a)),
    depth: 1 + 0.21 * p,
  })),
  move("paper-plane", 1520, (_, p, a) => ({
    twist: p,
    rotation: orient(-1.01 * p, -0.5 * sin(a), -0.91 * p),
    x: 0.122 * sin(a),
    y: 0.114 * p,
    ...size(1 - 0.17 * p),
  })),
  move("balance", 1520, (t, p, a) => ({
    rotation: orient(
      0.29 * p,
      0.57 * sin(a),
      Math.PI * (ease(t, 0, 0.31) - ease(t, 0.72, 1)) + 0.31 * p * sin(3 * a),
    ),
    y: -0.05 * p,
  })),
  move("arrow", 1070, (t) => {
    const pull = pulse(t, 0, 0.36, 0.51),
      jump = pulse(t, 0.37, 0.56, 1);
    return {
      flex: -pull,
      y: -0.12 * pull + 0.165 * jump,
      height: 1 - 0.21 * pull + 0.053 * jump,
      rotation: orient(-0.47 * jump, 0.31 * pull, 0),
    };
  }),
];
const cushion: Repertoire = [
  move("sink", 1260, (t, p) => ({
    flex: p,
    height: 1 - 0.29 * p,
    y: -0.143 * p,
    rotation: orient(-0.72 * p, 0.28 * p, 0),
  })),
  move("fluff-corner", 1460, (_, p, a) => ({
    rotation: orient(0.45 * p, 0.52 * sin(a), -0.85 * p),
    y: 0.092 * p,
    twist: p * sin(2 * a),
    detail: p,
    ...size(1 - 0.12 * p),
  })),
  move("roll-blanket", 1370, (_, p) => ({
    detail: -p,
    rotation: orient(-0.28 * p, 0.97 * p, 0),
    width: 1 - 0.36 * p,
  })),
  move("pat", 1180, (_, p, a) => ({
    width: 1 - 0.39 * p,
    depth: 1 + 0.47 * p,
    flex: -p,
    rotation: orient(0.32 * sin(a), -0.56 * p, 0),
  })),
  move("wring", 1580, (_, p, a) => ({
    twist: sin(a),
    rotation: orient(-0.64 * p, 0.56 * sin(a), 0.42 * p),
    ...size(1 - 0.14 * p),
  })),
];
const flower: Repertoire = [
  move("bloom", 1690, (t, p) => ({
    flex: p,
    detail: sin(tau * t),
    rotation: orient(-0.49 * p, 0.44 * sin(t * tau), 0.29 * p),
  })),
  move("bud", 1480, (_, p) => ({
    twist: p,
    rotation: orient(-0.14 * p, 1.18 * p, 0.31 * p),
    y: 0.08 * p,
  })),
  move("breeze", 1410, (_, p, a) => ({
    flex: -p,
    detail: sin(a),
    rotation: orient(0.61 * p, 0.21 * p, -0.36 * sin(a)),
    x: 0.062 * sin(a),
  })),
  move("pluck", 1240, (t, p) => ({
    detail: -1.6 * p,
    twist: -p,
    y: -0.09 * p,
    rotation: orient(-0.43 * p, -0.36 * p, 0.29 * sin(t * tau)),
  })),
  move("sunflower", 1470, (_, p, a) => ({
    rotation: orient(-0.98 * p, 0.95 * sin(a), -0.15 * p),
    flex: -0.58 * p,
    detail: 0.66 * p,
    y: 0.091 * p,
  })),
];
const crescent: Repertoire = [
  move("cradle", 1560, (t, p) => {
    const rock = sin(2 * tau * t) * pulse(t, 0, 0.21, 1);
    return { rotation: orient(0.36 * p, 0, 0.92 * rock), x: -0.126 * rock, y: 0.081 * rock * rock };
  }),
  move("bow", 1170, (t) => {
    const draw = pulse(t, 0, 0.39, 0.56) - 0.52 * pulse(t, 0.39, 0.57, 0.92);
    return { flex: draw, rotation: orient(-0.63 * draw, 0.32 * draw, 0), y: -0.09 * draw };
  }),
  move("eclipse", 1620, (_, p, a) => ({
    twist: p,
    rotation: orient(0.25 * p, a, 0.28 * sin(a)),
    y: 0.076 * p,
  })),
  move("hook", 1430, (_, p, a) => ({
    x: 0.136 * sin(a),
    y: -0.124 * p,
    rotation: orient(0.44 * sin(a), 0.72 * p, 1.69 * p + 0.48 * sin(a)),
    ...size(1 - 0.25 * p),
  })),
  move("breaker", 1440, (_, p, a) => ({
    rotation: orient(a, 0.62 * p, 0.32 * sin(a)),
    detail: sin(a),
    ...size(1 - 0.12 * p),
  })),
];
const twin: Repertoire = [
  move("binary", 1610, (_, p, a) => ({
    rotation: orient(-0.44 * p, a, 0.51 * sin(a)),
    flex: 0.55 * p,
    y: 0.067 * p,
    ...size(1 - 0.14 * p),
  })),
  move("bump", 1130, (t) => {
    const hit =
      pulse(t, 0, 0.28, 0.45) - pulse(t, 0.28, 0.46, 0.6) + 0.35 * pulse(t, 0.46, 0.61, 0.94);
    return { flex: hit, height: 1 - 0.17 * hit, rotation: orient(0.38 * hit, 0, 0.16 * hit) };
  }),
  move("exchange", 1560, (_, p, a) => ({
    twist: sin(a),
    rotation: orient(-0.19 * p, 0.53 * sin(a), -0.44 * sin(a)),
    ...size(1 - 0.14 * p),
  })),
  move("tether", 1330, (_, p) => ({
    flex: p,
    detail: p,
    rotation: orient(0.34 * p, 0.37 * p, -0.45 * p),
    ...size(1 - 0.12 * p),
  })),
  move("leapfrog", 1360, (t, p) => {
    const first = pulse(t, 0, 0.23, 0.54),
      second = pulse(t, 0.35, 0.57, 0.91);
    return {
      detail: first - second,
      y: 0.082 * (first + second),
      rotation: orient(-0.37 * p, 0.46 * p, 0.28 * (second - first)),
    };
  }),
];
const pebble: Repertoire = [
  move("skip", 1460, (t, p) => {
    const hop = Math.abs(sin(3 * Math.PI * t)) * (1 - 0.65 * t);
    return {
      x: 0.145 * sin(t * tau),
      y: 0.198 * hop - 0.13 * p,
      rotation: orient(-0.94 * hop, 0.76 * p, -0.24 * p),
      ...size(1 - 0.15 * p),
    };
  }),
  move("standing-stone", 1510, (t, p, a) => ({
    rotation: orient(
      0.27 * p,
      0.36 * p,
      1.74 * (ease(t, 0, 0.31) - ease(t, 0.77, 1)) + 0.18 * sin(3 * a) * p,
    ),
    y: 0.086 * p,
  })),
  move("palm-roll", 1320, (_, p, a) => ({
    rotation: orient(-a, 0.73 * p, -0.32 * p),
    twist: sin(a),
  })),
  move("sink-stone", 1380, (t, p) => ({
    y: -0.198 * p,
    rotation: orient(0.84 * p, -0.35 * p, -0.83 * pulse(t, 0, 0.28, 0.91)),
    ...size(1 - 0.26 * p),
  })),
  move("eccentric", 1660, (_, p, a) => ({
    x: 0.105 * sin(2 * a),
    y: -0.113 * p,
    rotation: orient(-1.17 * p, 0, 2 * a),
    flex: p,
    ...size(1 - 0.12 * p),
  })),
];
const cloud: Repertoire = [
  move("cumulus", 1510, (t, p) => ({
    flex: pulse(t, 0, 0.24, 0.65),
    twist: pulse(t, 0.18, 0.47, 0.81),
    detail: pulse(t, 0.39, 0.69, 1),
    rotation: orient(-0.31 * p, 0.4 * sin(tau * t), 0),
  })),
  move("windswept", 1290, (_, p) => ({
    flex: -p,
    width: 1 + 0.19 * p,
    height: 1 - 0.36 * p,
    x: 0.085 * p,
    rotation: orient(0.32 * p, 0.49 * p, -0.18 * p),
  })),
  move("mist", 1510, (_, p, a) => ({
    twist: -p,
    fade: 0.71 * p,
    y: 0.12 * p,
    rotation: orient(0.21 * p, 0.87 * sin(a), -0.27 * p),
  })),
  move("rain-load", 1260, (t) => {
    const rain = pulse(t, 0, 0.47, 0.8);
    return {
      detail: -rain,
      y: -0.13 * rain + 0.107 * pulse(t, 0.6, 0.79, 1),
      rotation: orient(-0.72 * rain, 0, 0),
      height: 1 + 0.22 * rain,
      width: 1 - 0.23 * rain,
    };
  }),
  move("convection", 1580, (_, p, a) => ({
    rotation: orient(a, 0.54 * p, 0),
    twist: p,
    detail: sin(a),
    y: 0.124 * p,
  })),
];
const ghost: Repertoire = [
  move("phase", 1360, (t, p, a) => ({
    x: 0.263 * sin(a),
    rotation: orient(0.16 * p, 1.53 * sin(a), -0.32 * sin(a)),
    fade: Math.min(1, 1.4 * p),
    ...size(1 - 0.29 * p),
  })),
  move("burrow", 1360, (t, p) => ({
    y: -0.32 * p,
    height: 1 - 0.58 * p,
    flex: p,
    rotation: orient(0.48 * p, 0.34 * sin(t * tau), 0),
  })),
  move("cloak", 1270, (_, p) => ({
    twist: p,
    rotation: orient(-0.53 * p, 1.12 * p, 0.26 * p),
    y: 0.11 * p,
    height: 1 - 0.21 * p,
  })),
  move("wisp", 1520, (_, p, a) => ({
    detail: sin(2 * a),
    height: 1 + 0.15 * p,
    width: 1 - 0.33 * p,
    rotation: orient(0.3 * p, 0.74 * sin(a), 0.24 * sin(a)),
  })),
  move("boo", 1090, (t) => {
    const shrink = pulse(t, 0, 0.34, 0.51),
      boo = pulse(t, 0.34, 0.51, 1);
    return {
      fade: 0.74 * shrink,
      flex: -boo,
      rotation: orient(-0.54 * shrink + 0.31 * boo, 0, 0.19 * shrink),
      ...size(1 - 0.53 * shrink + 0.1 * boo),
    };
  }),
];
const hex: Repertoire = [
  move("ratchet", 1670, (t) => {
    const lock = steps(t, 6);
    return {
      rotation: orient(
        -0.24 * sin(Math.PI * lock) ** 2,
        0.21 * sin(lock * Math.PI),
        (lock * tau) / 6,
      ),
      depth: 1 + 0.24 * sin(Math.PI * lock) ** 2,
    };
  }),
  move("thread", 1570, (_, p) => ({
    rotation: orient(-0.42 * p, 0.19 * p, -1.37 * tau * p),
    ...size(1 - 0.46 * p),
  })),
  move("honeycomb", 1290, (_, p) => ({
    flex: p,
    rotation: orient(-0.62 * p, 0.73 * p, 0),
    depth: 1 + 0.28 * p,
  })),
  move("prism", 1460, (t, p, a) => ({
    rotation: orient(0.26 * sin(a), 1.59 * (ease(t, 0, 0.3) - ease(t, 0.71, 1)), 1.52 * sin(a)),
    y: 0.069 * p,
  })),
  move("opposites", 1510, (_, p, a) => ({
    twist: p * cos(a),
    detail: p * sin(a),
    rotation: orient(0.43 * p, -0.48 * p, 0.33 * p),
  })),
];
const bean: Repertoire = [
  move("curl", 1370, (_, p) => ({
    flex: p,
    rotation: orient(0.37 * p, -0.71 * p, 0.38 * p),
    height: 1 - 0.17 * p,
  })),
  move("sprout", 1570, (_, p, a) => ({
    detail: p,
    rotation: orient(-0.33 * p, 0.57 * sin(a), -0.47 * p),
    x: -0.09 * p,
  })),
  move("spring-bean", 1180, (t) => {
    const coil = pulse(t, 0, 0.32, 0.47),
      jump = pulse(t, 0.32, 0.55, 0.87);
    return {
      flex: coil - jump,
      height: 1 - 0.32 * coil - 0.13 * jump,
      y: -0.146 * coil + 0.191 * jump,
      x: 0.13 * jump,
      rotation: orient(0.46 * jump, 0, -0.77 * jump),
    };
  }),
  move("belly-flip", 1340, (_, p, a) => ({
    rotation: orient(0.32 * sin(a), a, -0.49 * p),
    twist: p,
  })),
  move("wiggle", 1550, (_, p, a) => ({
    twist: sin(2 * a),
    flex: 0.52 * cos(2 * a) * p,
    rotation: orient(0.37 * p, 0.46 * sin(a), -0.34 * sin(2 * a)),
    x: 0.081 * sin(a),
  })),
];
const refresh: Repertoire = [
  move("mesh", 1490, (_, p, a) => ({
    detail: tau * p,
    rotation: orient(-0.39 * p, 0.32 * sin(a), -0.21 * p),
    twist: 0.31 * p,
  })),
  move("thread-ring", 1620, (_, p, a) => ({
    flex: -p,
    twist: p,
    rotation: orient(0.29 * p, 0.65 * sin(a), 0.32 * p),
  })),
  move("orrery", 1810, (_, p, a) => ({
    twist: -p,
    detail: tau * p,
    rotation: orient(0.67 * p, -0.58 * p, -0.27 * sin(a)),
  })),
  move("relink", 1480, (_, p, a) => ({
    flex: p,
    rotation: orient(0.23 * p, 0.36 * sin(a), 0.51 * p),
    ...size(1 - 0.2 * p),
  })),
  move("relay", 1320, (t, p) => ({
    detail: -pulse(t, 0, 0.26, 0.65) + pulse(t, 0.32, 0.64, 1),
    rotation: orient(-0.37 * p, 0.58 * sin(t * tau), 0),
  })),
];

export const pressMoves = {
  circle,
  cat,
  star,
  cube,
  donut,
  pill,
  blob,
  drop,
  tri,
  cushion,
  flower,
  crescent,
  twin,
  pebble,
  cloud,
  ghost,
  hex,
  bean,
  refresh,
} satisfies Record<Avatar3DShape, Repertoire>;
function blend(from: AvatarPressPose, to: AvatarPressPose, t: number): AvatarPressPose {
  const a = from.rotation,
    b = to.rotation;
  // Each move starts at identity. Fix the hemisphere once so crossing 180° cannot flip the blend.
  const sign = a[3] < 0 ? -1 : 1;
  const mix = (x: number, y: number) => x + (y - x) * t;
  const q = a.map((n, i) => mix(n, sign * b[i]!));
  const len = Math.hypot(...q);
  return {
    rotation: [q[0]! / len, q[1]! / len, q[2]! / len, q[3]! / len],
    x: mix(from.x, to.x),
    y: mix(from.y, to.y),
    width: mix(from.width, to.width),
    height: mix(from.height, to.height),
    depth: mix(from.depth, to.depth),
    detail: mix(from.detail, to.detail),
    fade: mix(from.fade, to.fade),
    flex: mix(from.flex, to.flex),
    twist: mix(from.twist, to.twist),
    weight: mix(from.weight, to.weight),
  };
}

type Deck = { remaining: Move[]; last: Move | undefined };
type Decks = Map<Avatar3DShape, Deck>;

// Sidebar, header and editor can mount the same bot independently. Only share its draw history.
const histories = new Map<string, Decks>();
function history(seed?: string) {
  if (!seed) return new Map<Avatar3DShape, Deck>();
  const decks = histories.get(seed) ?? new Map<Avatar3DShape, Deck>();
  histories.delete(seed);
  histories.set(seed, decks);
  if (histories.size > 256) histories.delete(histories.keys().next().value!);
  return decks;
}

export function createAvatarPressPlayer(random = Math.random, seed?: string) {
  const decks = history(seed);
  let playing: { move: Move; elapsed: number; from: AvatarPressPose | undefined } | undefined;
  let pose: AvatarPressPose | undefined;
  function reset() {
    pose = undefined;
    playing = undefined;
  }
  return {
    reset,
    active: () => !!playing,
    start(shape: Avatar3DShape) {
      const moves = pressMoves[shape];

      const deck = decks.get(shape) ?? { remaining: new Array<Move>(), last: undefined };
      decks.set(shape, deck);
      if (!deck.remaining.length) deck.remaining.push(...moves);
      const choices = deck.remaining.filter((move) => move !== deck.last);
      const next = choices[Math.floor(random() * choices.length)]!;
      deck.remaining.splice(deck.remaining.indexOf(next), 1);
      deck.last = next;
      playing = { move: next, elapsed: 0, from: pose };
      return next;
    },
    step(ms: number) {
      if (!playing) return;
      playing.elapsed += ms;
      const { move, elapsed, from } = playing;
      if (elapsed === 0 && from) return from;
      const t = elapsed / move.ms;
      if (t >= 1) {
        reset();
        return;
      }
      const next = { ...rest, ...move.sample(t), weight: ease(t, 0, 0.11) - ease(t, 0.88, 1) };
      pose = from && elapsed < 155 ? blend(from, next, ease(elapsed, 0, 155)) : next;
      return pose;
    },
  };
}
