import { createAvatarPressPlayer, pressMoves } from "./botAvatarPress.ts";
import { botAvatarIconSvg } from "./botAvatarIcon.ts";
import { AvatarRunningMotion, AvatarShape, RefreshBotsRequest } from "@t3tools/contracts/bots";
import { activeRunningMotion, runningMotionFrame } from "./botRunningMotion.ts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AVATAR_3D_SHAPES,
  AVATAR_ACCESSORIES,
  AVATAR_EYE_STYLES,
  AVATAR_FACE_ANCHORS,
  AVATAR_LEGACY_EXTRA_SHAPES,
  AVATAR_MATERIALS,
  AVATAR_PALETTE_KEYS,
  AVATAR_SHOWCASE_SHAPES,
  AVATAR_SHAPE_IDS,
  BOT_AVATAR_COLOR_PALETTE,
  BOT_AVATAR_MATERIAL_TOKENS,
  DEFAULT_AVATAR_ACCESSORY,
  DEFAULT_AVATAR_EYES,
  MAX_GAZE_TILT_RAD,
  MORPH_DURATION_SECONDS,
  createBotAvatarMotionClock,
  createBotAvatarMotionState,
  expressionForActivityState,
  hexToRgbTuple,
  isAvatar3DShape,
  isAvatarAccessoryStyle,
  isAvatarEyeStyle,
  isAvatarMaterial,
  resolveAvatarColorHex,
  resolveAvatarFaceAnchor,
  resolveEffectiveAvatar,
  setBotAvatarDragTilt,
  setBotAvatarExplicitGaze,
  setBotAvatarPointerGaze,
  stepBotAvatarMotion,
  stepSpring,
  transitionBotAvatarMotion,
  triggerBotAvatarBlink,
  triggerBotAvatarBounce,
  triggerBotAvatarIdlePulse,
} from "./botAvatarMotion.ts";

const isBotRequest = Schema.is(RefreshBotsRequest);

describe("botAvatarMotion", () => {
  it("gives each shape a distinct repertoire and shares rounds across entry points", () => {
    const sidebar = createAvatarPressPlayer(() => 0, "test-rounds");
    const header = createAvatarPressPlayer(() => 0.999, "test-rounds");
    const names = new Set<string>();
    const tracks = new Set<string>();
    for (const shape of AVATAR_3D_SHAPES) {
      const moves = pressMoves[shape];
      expect(moves.length).toBeGreaterThanOrEqual(5);
      for (const move of moves) {
        names.add(move.name);
        tracks.add(JSON.stringify([0.2, 0.37, 0.58, 0.8].map(move.sample)));
      }
      let previous;
      for (let round = 0; round < 3; round++) {
        const order = new Set();
        for (let i = 0; i < moves.length; i++) {
          const next = (round % 2 === 0 ? sidebar : header).start(shape);
          expect(next).not.toBe(previous);
          order.add(next.name);
          previous = next;
        }
        expect(order).toEqual(new Set(moves.map((m) => m.name)));
      }
    }
    const total = Object.values(pressMoves).reduce((n, moves) => n + moves.length, 0);
    expect(names.size).toBe(total);
    expect(tracks.size).toBe(total);
  });

  it("interrupts the displayed pose without a queue and releases the clock at rest", () => {
    for (const shape of AVATAR_3D_SHAPES) {
      const player = createAvatarPressPlayer(() => 0);
      for (const move of pressMoves[shape]) {
        const before = player.step(0);
        expect(player.start(shape)).toBe(move);
        if (before) expect(player.step(0)).toEqual(before);
        const pose = player.step(move.ms * 0.43)!;
        expect(Math.hypot(...pose.rotation)).toBeCloseTo(1, 8);
        expect(player.active()).toBe(true);
      }
      const last = player.start(shape);
      expect(player.step(last.ms - 1)?.weight).toBeLessThan(0.001);
      expect(player.step(1)).toBeUndefined();
      expect(player.active()).toBe(false);
    }
  });
  it("turns the horizontal wheel clockwise about world up, accelerating then slowing", () => {
    const wheel = pressMoves.circle.find((move) => move.name === "flywheel")!;
    const angles = Array.from({ length: 101 }, (_, i) => {
      const [x, y, z, w] = wheel.sample(0.22 + (0.56 * i) / 100).rotation!;
      expect(2 * (y * z - x * w)).toBeCloseTo(1, 8);
      return Math.atan2(2 * (x * z - y * w), 1 - 2 * (y * y + z * z));
    });
    const speed = angles
      .slice(1)
      .map((a, i) => Math.atan2(Math.sin(a - angles[i]!), Math.cos(a - angles[i]!)));
    expect(Math.min(...speed)).toBeGreaterThan(0);
    expect(speed.reduce((sum, n) => sum + n, 0)).toBeCloseTo(Math.PI * 4);
    expect(speed[49]).toBeGreaterThan(speed[10]!);
    expect(speed[50]).toBeGreaterThan(speed[90]!);
  });

  it("keeps the shared mobile and Nitro mention icon stable across animation preferences", () => {
    const avatar = { shape: "donut", color: "violet", eyes: "oval", accessory: "visor" } as const;
    const legacy = botAvatarIconSvg(avatar);
    for (const runningMotion of AvatarRunningMotion.literals) {
      expect(botAvatarIconSvg({ ...avatar, runningMotion })).toEqual(legacy);
    }
  });
  it("loops seven distinct presets only for actual work and keeps an explicit opt-out", () => {
    expect(activeRunningMotion("working", false)).toBe("orbital-scan");
    expect(activeRunningMotion("thinking", true, "charge")).toBe("charge");
    expect(activeRunningMotion("thinking", false)).toBeNull();
    for (const state of ["idle", "waiting", "done", "error", "unseen"] as const) {
      expect(activeRunningMotion(state, true)).toBeNull();
    }
    const base = stepBotAvatarMotion(
      createBotAvatarMotionState({ shape: "cube", material: "plush", activityState: "working" }),
      0,
      false,
      true,
    ).output;
    expect(base.settled).toBe(true);
    const kinds = new Set<number>();
    for (const preset of AvatarRunningMotion.literals) {
      expect(activeRunningMotion("working", false, preset)).toBe(preset);
      expect(activeRunningMotion("thinking", true, preset)).toBe(preset);
      if (preset === "none") continue;
      const first = runningMotionFrame(preset, 0, base);
      expect(runningMotionFrame(preset, 1, base)).toEqual(first);
      expect(runningMotionFrame(preset, 0.18, base).bobY).not.toBe(first.bobY);
      kinds.add(first.scan.kind);
    }
    expect(kinds.size).toBe(7);
  });
  it("keeps the shape picker, shader and Bot creation contract in sync", () => {
    expect(AVATAR_SHOWCASE_SHAPES).toHaveLength(13);
    expect(AVATAR_LEGACY_EXTRA_SHAPES).toHaveLength(6);
    expect(AVATAR_3D_SHAPES).toHaveLength(19);
    expect(new Set(AVATAR_3D_SHAPES)).toEqual(new Set(AvatarShape.literals));
    expect([...AVATAR_3D_SHAPES].sort((a, b) => AVATAR_SHAPE_IDS[a] - AVATAR_SHAPE_IDS[b])).toEqual(
      "circle cube donut pill blob drop tri cushion star flower crescent twin pebble cloud ghost cat hex bean refresh".split(
        " ",
      ),
    );
    expect(AVATAR_SHAPE_IDS.refresh).toBe(18);
    const avatar = { shape: "refresh", color: "blue", eyes: "dot" } as const;
    expect(
      isBotRequest({
        action: "create",
        input: { avatar, from: { kind: "manual", prompt: "Hello" } },
      }),
    ).toBe(true);
    const icon = botAvatarIconSvg(avatar);
    expect(icon).toContain('fill-rule="evenodd"');
    expect(icon.match(/<path d="([^"]+)"/)?.[1]?.match(/M/gi)).toHaveLength(3);
    expect(icon).not.toContain("undefined");
    expect(AVATAR_MATERIALS).toHaveLength(12);
    expect(AVATAR_PALETTE_KEYS).toHaveLength(12);

    for (const mat of AVATAR_MATERIALS) {
      expect(BOT_AVATAR_MATERIAL_TOKENS[mat]).toBeDefined();
      expect(isAvatarMaterial(mat)).toBe(true);
    }
    expect(isAvatar3DShape("donut")).toBe(true);
    expect(isAvatar3DShape("unknown")).toBe(false);
    expect(isAvatarMaterial("unknown")).toBe(false);

    expect(resolveAvatarColorHex("blue")).toBe(BOT_AVATAR_COLOR_PALETTE.blue);
    expect(resolveAvatarColorHex("blue", "#12AB34")).toBe("#12ab34");
    expect(resolveAvatarColorHex("unknown-color")).toBe("#3b78e7");
    const [r, g, b] = hexToRgbTuple("#ff8000");
    expect(r).toBeCloseTo(1, 3);
    expect(g).toBeCloseTo(128 / 255, 3);
    expect(b).toBeCloseTo(0, 3);
  });

  it("interpolates state transitions continuously via 2nd-order springs without hard cuts", () => {
    let state = createBotAvatarMotionState({
      activityState: "working",
      shape: "donut",
      material: "plush",
    });

    for (let i = 0; i < 20; i++) {
      state = stepBotAvatarMotion(state, 1 / 60).state;
    }
    const beforeBob = state.bobY.value;
    const beforeTiltY = state.tiltY.value;

    state = transitionBotAvatarMotion(state, { activityState: "idle" });
    const firstFrame = stepBotAvatarMotion(state, 1 / 60);

    expect(Math.abs(firstFrame.output.bobY - beforeBob)).toBeLessThan(0.03);
    expect(Math.abs(firstFrame.output.tiltY - beforeTiltY)).toBeLessThan(0.08);
    expect(firstFrame.output.settled).toBe(false);
  });

  it("couples ground shadow scale and opacity inversely with bobY", () => {
    let state = createBotAvatarMotionState({
      activityState: "done",
      shape: "donut",
      material: "plush",
    });

    let highestBob = -Infinity;
    let highShadowScale = 1;
    let highShadowOpacity = 1;
    let lowestBob = Infinity;
    let lowShadowScale = 1;
    let lowShadowOpacity = 1;

    for (let i = 0; i < 40; i++) {
      const stepped = stepBotAvatarMotion(state, 1 / 60);
      state = stepped.state;
      if (stepped.output.bobY > highestBob) {
        highestBob = stepped.output.bobY;
        highShadowScale = stepped.output.shadowScale;
        highShadowOpacity = stepped.output.shadowOpacity;
      }
      if (stepped.output.bobY < lowestBob) {
        lowestBob = stepped.output.bobY;
        lowShadowScale = stepped.output.shadowScale;
        lowShadowOpacity = stepped.output.shadowOpacity;
      }
    }

    expect(highestBob).toBeGreaterThan(0.03);
    expect(lowestBob).toBeLessThan(0);
    expect(highShadowScale).toBeGreaterThan(lowShadowScale);
    expect(highShadowOpacity).toBeLessThan(lowShadowOpacity);
  });

  it("tracks hover cursor gaze within +/-16 deg and applies 180ms squash-stretch bounce on click", () => {
    let state = createBotAvatarMotionState({
      activityState: "idle",
      shape: "donut",
      material: "plush",
    });

    state = setBotAvatarPointerGaze(state, true, 1.5, -1.5);
    let output = stepBotAvatarMotion(state, 1 / 60).output;
    for (let i = 0; i < 35; i++) {
      const stepped = stepBotAvatarMotion(state, 1 / 60);
      state = stepped.state;
      output = stepped.output;
    }

    expect(output.tiltY).toBeGreaterThan(0.2);
    expect(output.tiltY).toBeLessThanOrEqual(MAX_GAZE_TILT_RAD + 0.04);
    expect(output.tiltX).toBeLessThan(-0.2);
    expect(output.lightX).toBeGreaterThan(0.25);

    state = triggerBotAvatarBounce(state);
    const kicked = stepBotAvatarMotion(state, 1 / 60);
    expect(kicked.output.scaleX).not.toBe(1);
    expect(kicked.output.scaleY).not.toBe(1);
    expect(kicked.output.settled).toBe(false);

    state = setBotAvatarDragTilt(state, true, 1, -0.5);
    const dragged = stepBotAvatarMotion(state, 1 / 30);
    expect(dragged.output.desiredFps).toBe(60);
  });

  it("completes 600ms auto-mode SDF morph and resets morphT to 0", () => {
    const resolvedIdle = resolveEffectiveAvatar(
      { shape: "donut", material: "plush", color: "blue", appearanceMode: "auto" },
      { activityState: "idle", seed: "bot-yami" },
    );
    const resolvedThinking = resolveEffectiveAvatar(
      { shape: "donut", material: "plush", color: "blue", appearanceMode: "auto" },
      { activityState: "thinking", seed: "bot-yami" },
    );
    expect(resolvedIdle.shape).toBe("donut");
    expect(resolvedThinking.shape).not.toBe("donut");

    let state = createBotAvatarMotionState({
      activityState: "idle",
      shape: resolvedIdle.shape,
      material: resolvedIdle.material,
    });
    state = transitionBotAvatarMotion(state, {
      activityState: "idle",
      shape: resolvedThinking.shape,
      material: resolvedThinking.material,
    });

    const halfSteps = Math.round(MORPH_DURATION_SECONDS / 2 / (1 / 30));
    let mid = stepBotAvatarMotion(state, 1 / 30);
    for (let i = 1; i < halfSteps; i++) {
      mid = stepBotAvatarMotion(mid.state, 1 / 30);
    }
    expect(mid.output.morphT).toBeGreaterThan(0.4);
    expect(mid.output.morphT).toBeLessThan(0.6);
    expect(mid.output.fromShape).toBe("donut");
    expect(mid.output.shape).toBe(resolvedThinking.shape);

    const returning = transitionBotAvatarMotion(mid.state, {
      shape: resolvedIdle.shape,
      material: resolvedIdle.material,
    });
    expect(stepBotAvatarMotion(returning, 0).output.morphT).toBeCloseTo(1 - mid.output.morphT);
    state = mid.state;
    let settledMorphT = mid.output.morphT;
    for (let i = 0; i < 45; i++) {
      const stepped = stepBotAvatarMotion(state, 1 / 30);
      state = stepped.state;
      settledMorphT = stepped.output.morphT;
    }
    expect(settledMorphT).toBe(0);
    expect(state.fromShape).toBe(resolvedThinking.shape);
    expect(state.morphActive).toBe(false);

    state = transitionBotAvatarMotion(state, {
      shape: "donut",
      appearanceMode: "fixed",
    });
    for (let i = 0; i < 10; i++) state = stepBotAvatarMotion(state, 1 / 60).state;
    expect(state.morphActive).toBe(true);
    state = stepBotAvatarMotion(state, 1 / 60).state;
    expect(state.morphActive).toBe(false);
    expect(state.bounceTimer).toBe(0);
    expect(state.fromShape).toBe("donut");
  });

  it("settles idle, done, error, and idle micro-pulse strictly to 0 rAF (zero_idle_repaint)", () => {
    let nextId = 1;
    const pending = new Map<number, (ts: number) => void>();
    const clock = createBotAvatarMotionClock({
      requestFrame: (cb) => {
        const id = nextId++;
        pending.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        pending.delete(id);
      },
    });

    let state = createBotAvatarMotionState({
      activityState: "working",
      shape: "donut",
      material: "plush",
    });

    const unsubscribe = clock.subscribe((dt) => {
      const stepped = stepBotAvatarMotion(state, dt);
      state = stepped.state;
      return { active: !stepped.output.settled, desiredFps: stepped.output.desiredFps };
    });

    unsubscribe.wake();
    expect(clock.activeRafCount()).toBe(1);

    let now = 0;
    const flush = (dtMs: number) => {
      now += dtMs;
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, cb] of entries) cb(now);
    };

    for (let i = 0; i < 12; i++) flush(16);
    expect(clock.activeRafCount()).toBe(1);

    // Return to idle -> must settle to 0 rAF within 600ms.
    state = transitionBotAvatarMotion(state, { activityState: "idle" });
    let elapsedMs = 0;
    while (clock.activeRafCount() > 0 && elapsedMs < 600) {
      flush(16);
      elapsedMs += 16;
    }
    expect(clock.activeRafCount()).toBe(0);
    expect(elapsedMs).toBeLessThanOrEqual(600);

    // Trigger sparse ~240ms idle micro-pulse -> wakes and settles cleanly back to 0 rAF.
    state = triggerBotAvatarIdlePulse(state, 1);
    unsubscribe.wake();
    expect(clock.activeRafCount()).toBe(1);
    let pulseMs = 0;
    while (clock.activeRafCount() > 0 && pulseMs < 800) {
      flush(16);
      pulseMs += 16;
    }
    expect(clock.activeRafCount()).toBe(0);

    expect(pulseMs).toBeLessThanOrEqual(280);

    // Error state shivers briefly then settles to 0 rAF.
    state = transitionBotAvatarMotion(state, { activityState: "error" });
    unsubscribe.wake();
    let errorMs = 0;
    while (clock.activeRafCount() > 0 && errorMs < 1000) {
      flush(16);
      errorMs += 16;
    }
    expect(clock.activeRafCount()).toBe(0);

    // Done state hops cleanly then settles to 0 rAF.
    state = transitionBotAvatarMotion(state, { activityState: "done" });
    unsubscribe.wake();
    let doneMs = 0;
    while (clock.activeRafCount() > 0 && doneMs < 1100) {
      flush(16);
      doneMs += 16;
    }
    expect(clock.activeRafCount()).toBe(0);

    unsubscribe.dispose();
  });

  it.each([60, 120, 144])("parks individual subscribers and budgets 30/60 fps at %i Hz", (hz) => {
    const pending = new Map<number, (timestamp: number) => void>();
    let id = 0;
    const clock = createBotAvatarMotionClock({
      requestFrame: (cb) => {
        pending.set(++id, cb);
        return id;
      },
      cancelFrame: (key) => pending.delete(key),
    });
    let frame = 0;
    function advance(count: number) {
      for (let i = 0; i < count; i++) {
        frame++;
        const callbacks = [...pending.values()];
        pending.clear();
        for (const cb of callbacks) cb((frame * 1000) / hz);
      }
    }
    const counts = Array<number>(20).fill(0);
    const idle = counts.map((_, i) =>
      clock.subscribe(() => {
        counts[i] = (counts[i] ?? 0) + 1;
        return { active: false, desiredFps: 0 };
      }),
    );
    let state = createBotAvatarMotionState({
      activityState: "working",
      shape: "donut",
      material: "plush",
    });
    let work = 0;
    const working = clock.subscribe((dt) => {
      work++;
      const result = stepBotAvatarMotion(state, dt);
      state = result.state;
      return { active: !result.output.settled, desiredFps: result.output.desiredFps };
    });
    let fast = 0;
    const tracking = clock.subscribe(() => {
      fast++;
      return { active: true, desiredFps: 60 };
    });
    working.wake(30);
    tracking.wake();
    advance(hz);
    expect(counts).toEqual(Array(20).fill(0));
    expect(work).toBe(30);
    expect(fast).toBe(60);
    tracking.park();
    idle[5]!.wake();
    advance(1);
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(counts[5]).toBe(1);
    tracking.dispose();
    tracking.wake();
    advance(hz * 2);
    expect(pending.size).toBe(0);
    working.dispose();
    for (const stop of idle) stop.dispose();
  });

  it("keeps strictly 0 rAF and static pose under prefers-reduced-motion", () => {
    let state = createBotAvatarMotionState({
      activityState: "idle",
      shape: "donut",
      material: "plush",
      reducedMotion: true,
    });
    state = transitionBotAvatarMotion(
      state,
      { activityState: "working", shape: "star", material: "crystal" },
      true,
    );
    state = setBotAvatarPointerGaze(state, true, 1, 1, true);
    state = triggerBotAvatarBounce(state, true);
    const stepped = stepBotAvatarMotion(state, 1 / 60, true);

    expect(stepped.output.settled).toBe(true);
    expect(stepped.output.desiredFps).toBe(0);
    expect(stepped.output.bobY).toBe(0);
    expect(stepped.output.tiltX).toBe(0);
    expect(stepped.output.tiltY).toBe(0);
    expect(stepped.output.morphT).toBe(0);
    expect(stepped.output.shape).toBe("star");
    expect(stepped.output.material).toBe("crystal");
  });

  it("guarantees spring stability even at max clamped dt", () => {
    let ch = { value: 0, velocity: 0 };
    for (let i = 0; i < 40; i++) {
      ch = stepSpring(ch, 1, 260, 26, 0.05);
    }
    expect(Number.isFinite(ch.value)).toBe(true);
    expect(ch.value).toBeCloseTo(1, 3);
  });

  it("exposes all 9 eye styles + none, 5 accessories + none, and safe shape-aware face anchors", () => {
    expect(AVATAR_EYE_STYLES).toEqual([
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
    ]);
    expect(AVATAR_ACCESSORIES).toEqual(["none", "visor", "loupe", "bolt", "quill", "code"]);
    expect(DEFAULT_AVATAR_EYES).toBe("dot");
    expect(DEFAULT_AVATAR_ACCESSORY).toBe("none");

    for (const eye of AVATAR_EYE_STYLES) expect(isAvatarEyeStyle(eye)).toBe(true);
    expect(isAvatarEyeStyle("invalid")).toBe(false);
    for (const acc of AVATAR_ACCESSORIES) expect(isAvatarAccessoryStyle(acc)).toBe(true);
    expect(isAvatarAccessoryStyle("invalid")).toBe(false);

    for (const shape of AVATAR_3D_SHAPES) {
      const anchor = resolveAvatarFaceAnchor(shape);
      expect(anchor).toBe(AVATAR_FACE_ANCHORS[shape]);
      expect(anchor.eyeSpacing).toBeGreaterThan(0.08);
      expect(anchor.visorZOffset).toBeGreaterThan(0.05);
    }

    // Donut eyes sit safely on the upper ring arc (well above the y in [-0.13, +0.13] center hole).
    const donutAnchor = resolveAvatarFaceAnchor("donut");
    expect(donutAnchor.faceY - donutAnchor.gazeRangeY).toBeGreaterThan(0.24);
    expect(donutAnchor.svgEyeY).toBeLessThan(22);

    // Crescent eyes sit on the solid upper arch, never inside the hollow underside.
    const crescentAnchor = resolveAvatarFaceAnchor("crescent");
    expect(crescentAnchor.faceY - crescentAnchor.gazeRangeY).toBeGreaterThan(0.15);

    // Twin places one eye on the front of each fused sphere.
    const twinAnchor = resolveAvatarFaceAnchor("twin");
    expect(twinAnchor.eyeSpacing).toBeGreaterThanOrEqual(0.18);

    const rings = resolveAvatarFaceAnchor("refresh");
    expect(
      Math.hypot(
        (rings.eyeSpacing + rings.gazeRangeX) / 0.177,
        (rings.faceY + rings.gazeRangeY) / 0.247,
      ),
    ).toBeLessThan(1);
    expect(rings.svgEyeSpacing).toBeLessThan(8);
  });

  it("implements two-layer Pixar tracking where eyes lead head tilt and applies spherical foreshortening", () => {
    let state = createBotAvatarMotionState({
      activityState: "idle",
      shape: "circle",
      material: "plush",
    });

    state = setBotAvatarPointerGaze(state, true, 1, -0.5);
    let output = stepBotAvatarMotion(state, 1 / 60).output;
    for (let i = 0; i < 4; i++) {
      const stepped = stepBotAvatarMotion(state, 1 / 60);
      state = stepped.state;
      output = stepped.output;
    }

    expect(output.blinkPhase).toBe(0);
    const gazeProgress = output.gazeX / 1;
    const headProgress = output.tiltY / MAX_GAZE_TILT_RAD;
    expect(gazeProgress).toBeGreaterThan(headProgress);
    expect(output.gazeX).toBeGreaterThan(0.4);
    expect(output.gazeY).toBeLessThan(-0.15);
    expect(output.eyeScaleX).toBeLessThan(0.96);

    state = setBotAvatarPointerGaze(state, true, 1, -0.5, false, 0);
    for (let i = 0; i < 60; i++) {
      const next = stepBotAvatarMotion(state, 1 / 60);
      state = next.state;
      output = next.output;
    }
    expect(output.desiredFps).toBe(0);
    expect(output.gazeX).toBeGreaterThan(0);
    expect(output.gazeX).toBeLessThan(gazeProgress);
    expect(output.tiltY / MAX_GAZE_TILT_RAD).toBeLessThan(output.gazeX);

    state = setBotAvatarPointerGaze(state, false);
    for (let i = 0; i < 60; i++) {
      const next = stepBotAvatarMotion(state, 1 / 60);
      state = next.state;
      output = next.output;
    }
    expect(output).toMatchObject({ gazeX: 0, gazeY: 0, tiltX: 0, tiltY: 0, desiredFps: 0 });

    // Explicit gaze pose settles directly on initial mount and tracks smoothly when updated.
    const posed = createBotAvatarMotionState({
      activityState: "idle",
      shape: "donut",
      material: "plush",
      initialGaze: { x: -0.9, y: 0.2 },
    });
    const posedOut = stepBotAvatarMotion(posed, 0).output;
    expect(posedOut.gazeX).toBeCloseTo(-0.9, 3);
    expect(posedOut.tiltY).toBeLessThan(-0.15);
    expect(posedOut.settled).toBe(true);

    const shifted = setBotAvatarExplicitGaze(posed, { x: 0.85, y: -0.7 });
    const shiftedOut = stepBotAvatarMotion(shifted, 1 / 60).output;
    expect(shiftedOut.settled).toBe(false);
  });

  it("drives fast-close slow-open blinks, blink-masked expression swaps, and all 6 state expressions", () => {
    expect(expressionForActivityState("idle")).toBe("normal");
    expect(expressionForActivityState("thinking")).toBe("thinking");
    expect(expressionForActivityState("working")).toBe("working");
    expect(expressionForActivityState("waiting")).toBe("waiting");
    expect(expressionForActivityState("done")).toBe("happy");
    expect(expressionForActivityState("unseen")).toBe("happy");
    expect(expressionForActivityState("error")).toBe("error");

    let state = createBotAvatarMotionState({
      activityState: "idle",
      shape: "circle",
      material: "plush",
    });

    // Standalone blink closes in ~65ms and reopens cleanly to 0.
    state = triggerBotAvatarBlink(state);
    let peakBlink = 0;
    let closeMs = 0;
    for (let i = 0; i < 16; i++) {
      const stepped = stepBotAvatarMotion(state, 0.016);
      state = stepped.state;
      if (stepped.output.blinkPhase > peakBlink) {
        peakBlink = stepped.output.blinkPhase;
        closeMs = (i + 1) * 16;
      }
    }
    expect(peakBlink).toBe(1);
    expect(closeMs).toBeGreaterThanOrEqual(55);
    expect(closeMs).toBeLessThanOrEqual(75);
    expect(state.blinkPhase).toBe(0);

    // State transition masks the expression swap behind the blink peak.
    state = transitionBotAvatarMotion(state, { activityState: "done" });
    expect(state.displayExpression).toBe("normal");
    expect(state.pendingExpression).toBe("happy");

    for (let i = 0; i < 10; i++) {
      state = stepBotAvatarMotion(state, 0.016).state;
    }
    expect(state.displayExpression).toBe("happy");
    expect(state.pendingExpression).toBeNull();

    // Thinking gazes up-right; working narrows slightly; waiting widens eagerly.
    let thinking = createBotAvatarMotionState({
      activityState: "thinking",
      shape: "circle",
      material: "plush",
    });
    for (let i = 0; i < 20; i++) thinking = stepBotAvatarMotion(thinking, 1 / 60).state;
    const thinkOut = stepBotAvatarMotion(thinking, 1 / 60).output;
    expect(thinkOut.expression).toBe("thinking");
    expect(thinkOut.gazeX).toBeGreaterThan(0.35);
    expect(thinkOut.gazeY).toBeLessThan(-0.35);

    const workingOut = stepBotAvatarMotion(
      createBotAvatarMotionState({ activityState: "working", shape: "circle", material: "plush" }),
      0,
    ).output;
    const waitingOut = stepBotAvatarMotion(
      createBotAvatarMotionState({ activityState: "waiting", shape: "circle", material: "plush" }),
      0,
    ).output;
    expect(workingOut.eyeScaleY).toBeLessThan(0.85);
    expect(waitingOut.eyeScaleY).toBeGreaterThan(1.08);
  });
});
