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

// Explicitly grandfather only the remaining pre-preview shapes.
type PendingShape =
  | "cube"
  | "donut"
  | "pill"
  | "blob"
  | "drop"
  | "tri"
  | "cushion"
  | "flower"
  | "crescent"
  | "twin"
  | "pebble"
  | "cloud"
  | "ghost"
  | "hex"
  | "bean";
export const pressMoves: Readonly<Partial<Record<Avatar3DShape, Repertoire>>> = {
  circle,
  cat,
  star,
} satisfies Record<Exclude<Avatar3DShape, PendingShape>, Repertoire>;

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
      if (!moves) return;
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
