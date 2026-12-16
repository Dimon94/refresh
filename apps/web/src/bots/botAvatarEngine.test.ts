import { describe, expect, it } from "vite-plus/test";

import {
  createBotAvatarClock,
  createBotAvatarFrameState,
  setBotAvatarHover,
  stepBotAvatarFrame,
  transitionBotAvatarState,
} from "./botAvatarEngine";

describe("botAvatarEngine", () => {
  it("executes a blink-masked expression swap within 80-120ms close apex", () => {
    let state = createBotAvatarFrameState("idle", false);
    state = transitionBotAvatarState(state, "unseen", false);
    expect(state.displayExpression).toBe("normal");
    expect(state.pendingExpression).toBe("happy");
    expect(state.blinkDirection).toBe(1);

    // Step 48ms: eyelids closing, expression has not swapped yet.
    let res = stepBotAvatarFrame(state, 0.048, false);
    state = res.state;
    expect(state.displayExpression).toBe("normal");
    expect(state.blinkPhase).toBeGreaterThan(0.5);
    expect(state.blinkPhase).toBeLessThan(1);

    // Step another 48ms (~96ms total): reaches closed apex (1.0), swaps to happy, starts reopening.
    res = stepBotAvatarFrame(state, 0.048, false);
    state = res.state;
    expect(state.displayExpression).toBe("happy");
    expect(state.pendingExpression).toBeNull();
    expect(state.blinkDirection).toBe(-1);

    // Step another 110ms: eyelids reopen completely and settle.
    res = stepBotAvatarFrame(state, 0.05, false);
    res = stepBotAvatarFrame(res.state, 0.05, false);
    res = stepBotAvatarFrame(res.state, 0.05, false);
    expect(res.state.blinkPhase).toBe(0);
    expect(res.state.blinkDirection).toBe(0);
    expect(res.transform.settled).toBe(true);
  });

  it("applies Pseudo-3D spherical foreshortening on horizontal gaze", () => {
    let state = createBotAvatarFrameState("idle", false);
    state = setBotAvatarHover(state, true, 1, 0, false);
    let transform = stepBotAvatarFrame(state, 0.05, false).transform;
    for (let i = 0; i < 8; i++) {
      const stepped = stepBotAvatarFrame(state, 0.05, false);
      state = stepped.state;
      transform = stepped.transform;
    }
    expect(state.gazeX).toBeGreaterThan(2);
    const scaleMatch = /scale\(([0-9.]+) ([0-9.]+)\)/.exec(transform.faceTransform);
    expect(scaleMatch).not.toBeNull();
    expect(Number(scaleMatch![1])).toBeLessThan(0.95);
  });

  it("settles to 0 active rAF within 500ms after returning to idle (zero_idle_repaint)", () => {
    let nextId = 1;
    const pending = new Map<number, (ts: number) => void>();
    const clock = createBotAvatarClock({
      requestFrame: (cb) => {
        const id = nextId++;
        pending.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        pending.delete(id);
      },
    });

    let state = createBotAvatarFrameState("working", false);
    const unsubscribe = clock.subscribe((dt) => {
      const stepped = stepBotAvatarFrame(state, dt, false);
      state = stepped.state;
      return !stepped.transform.settled;
    });

    clock.wake();
    expect(clock.activeRafCount()).toBe(1);

    let now = 0;
    const flushFrame = (dtMs: number) => {
      now += dtMs;
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, cb] of entries) cb(now);
    };

    // Run a few working frames so bob/rotation/gaze are non-zero.
    for (let i = 0; i < 10; i++) flushFrame(16);
    expect(clock.activeRafCount()).toBe(1);

    // Transition to idle and advance up to 500ms.
    state = transitionBotAvatarState(state, "idle", false);
    let elapsedMs = 0;
    while (clock.activeRafCount() > 0 && elapsedMs < 500) {
      flushFrame(16);
      elapsedMs += 16;
    }

    expect(clock.activeRafCount()).toBe(0);
    expect(elapsedMs).toBeLessThanOrEqual(500);
    unsubscribe();
  });

  it("renders static semantic expression with 0 rAF under prefers-reduced-motion", () => {
    let state = createBotAvatarFrameState("idle", true);
    state = transitionBotAvatarState(state, "thinking", true);
    const thinking = stepBotAvatarFrame(state, 0.016, true);
    expect(thinking.transform.settled).toBe(true);
    expect(thinking.transform.thinkDot1Opacity).toBe("0.90");
    expect(thinking.state.bobY).toBe(0);

    state = transitionBotAvatarState(thinking.state, "unseen", true);
    const unseen = stepBotAvatarFrame(state, 0.016, true);
    expect(unseen.transform.expression).toBe("happy");
    expect(unseen.transform.unseenOpacity).toBe("1");
    expect(unseen.transform.settled).toBe(true);
  });
});
