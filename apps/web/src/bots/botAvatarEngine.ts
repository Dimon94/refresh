export type BotAvatarActivityState =
  | "idle"
  | "thinking"
  | "working"
  | "waiting"
  | "error"
  | "unseen";

export type BotAvatarExpression = "normal" | "happy" | "error";

export interface BotAvatarFrameState {
  readonly activityState: BotAvatarActivityState;
  readonly displayExpression: BotAvatarExpression;
  readonly pendingExpression: BotAvatarExpression | null;
  readonly blinkPhase: number;
  readonly blinkDirection: -1 | 0 | 1;
  readonly gazeX: number;
  readonly gazeY: number;
  readonly targetGazeX: number;
  readonly targetGazeY: number;
  readonly bobY: number;
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly elapsed: number;
  readonly errorShake: number;
  readonly hovered: boolean;
}

export interface BotAvatarTransform {
  readonly bodyTransform: string;
  readonly faceTransform: string;
  readonly expression: BotAvatarExpression;
  readonly thinkDot1Opacity: string;
  readonly thinkDot2Opacity: string;
  readonly waitOpacity: string;
  readonly unseenOpacity: string;
  readonly settled: boolean;
}

export function expressionForActivityState(state: BotAvatarActivityState): BotAvatarExpression {
  if (state === "unseen") return "happy";
  if (state === "error") return "error";
  return "normal";
}

export function createBotAvatarFrameState(
  activityState: BotAvatarActivityState,
  reducedMotion = false,
): BotAvatarFrameState {
  return {
    activityState,
    displayExpression: expressionForActivityState(activityState),
    pendingExpression: null,
    blinkPhase: 0,
    blinkDirection: 0,
    gazeX: 0,
    gazeY: 0,
    targetGazeX: 0,
    targetGazeY: 0,
    bobY: 0,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    elapsed: 0,
    errorShake: !reducedMotion && activityState === "error" ? 1 : 0,
    hovered: false,
  };
}

export function transitionBotAvatarState(
  current: BotAvatarFrameState,
  nextState: BotAvatarActivityState,
  reducedMotion: boolean,
): BotAvatarFrameState {
  if (current.activityState === nextState && !reducedMotion) return current;
  const nextExpression = expressionForActivityState(nextState);
  if (reducedMotion) {
    return {
      ...current,
      activityState: nextState,
      displayExpression: nextExpression,
      pendingExpression: null,
      blinkPhase: 0,
      blinkDirection: 0,
      gazeX: 0,
      gazeY: 0,
      targetGazeX: 0,
      targetGazeY: 0,
      bobY: 0,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      errorShake: 0,
    };
  }

  const expressionChanges = nextExpression !== current.displayExpression;
  return {
    ...current,
    activityState: nextState,
    pendingExpression: expressionChanges ? nextExpression : current.pendingExpression,
    blinkDirection: expressionChanges ? 1 : current.blinkDirection,
    blinkPhase: expressionChanges ? Math.max(current.blinkPhase, 0.06) : current.blinkPhase,
    errorShake: nextState === "error" ? 1 : current.errorShake,
  };
}

export function setBotAvatarHover(
  current: BotAvatarFrameState,
  hovered: boolean,
  normalizedX = 0,
  normalizedY = 0,
  reducedMotion = false,
): BotAvatarFrameState {
  if (reducedMotion) {
    return { ...current, hovered: false, targetGazeX: 0, targetGazeY: 0 };
  }
  const justEntered = hovered && !current.hovered;
  const clampedX = Math.max(-1, Math.min(1, normalizedX));
  const clampedY = Math.max(-1, Math.min(1, normalizedY));
  return {
    ...current,
    hovered,
    targetGazeX: hovered ? clampedX * 2.4 : 0,
    targetGazeY: hovered ? clampedY * 1.8 : 0,
    blinkDirection: justEntered ? 1 : current.blinkDirection,
    blinkPhase: justEntered ? Math.max(current.blinkPhase, 0.06) : current.blinkPhase,
  };
}

function formatTransform(
  state: BotAvatarFrameState,
  isStatic: boolean,
  settled: boolean,
): BotAvatarTransform {
  const eyeScaleY = Math.max(0.08, 1 - state.blinkPhase * 0.92);
  const sphereScaleX = 1 - Math.abs(state.gazeX) * 0.035;
  const showThinking = state.activityState === "thinking";

  return {
    bodyTransform: `translate(0 ${state.bobY.toFixed(2)}) rotate(${state.rotation.toFixed(2)} 16 16) translate(16 16) scale(${state.scaleX.toFixed(3)} ${state.scaleY.toFixed(3)}) translate(-16 -16)`,
    faceTransform: `translate(${state.gazeX.toFixed(2)} ${state.gazeY.toFixed(2)}) translate(16 16) scale(${sphereScaleX.toFixed(3)} ${eyeScaleY.toFixed(3)}) translate(-16 -16)`,
    expression: state.displayExpression,
    thinkDot1Opacity: showThinking
      ? isStatic
        ? "0.90"
        : (0.45 + 0.55 * Math.sin(state.elapsed * 3)).toFixed(2)
      : "0",
    thinkDot2Opacity: showThinking
      ? isStatic
        ? "0.90"
        : (0.45 + 0.55 * Math.sin(state.elapsed * 3 - 0.9)).toFixed(2)
      : "0",
    waitOpacity: state.activityState === "waiting" ? "1" : "0",
    unseenOpacity: state.activityState === "unseen" ? "1" : "0",
    settled,
  };
}

export function stepBotAvatarFrame(
  current: BotAvatarFrameState,
  dtSeconds: number,
  reducedMotion: boolean,
): { readonly state: BotAvatarFrameState; readonly transform: BotAvatarTransform } {
  if (reducedMotion) {
    const restState: BotAvatarFrameState = {
      ...current,
      displayExpression: expressionForActivityState(current.activityState),
      pendingExpression: null,
      blinkPhase: 0,
      blinkDirection: 0,
      gazeX: 0,
      gazeY: 0,
      bobY: 0,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      errorShake: 0,
    };
    return { state: restState, transform: formatTransform(restState, true, true) };
  }

  const dt = Math.max(0, Math.min(0.05, dtSeconds));
  const elapsed = current.elapsed + dt;

  // ~90ms close + ~90ms reopen (within 80-120ms blink-masked expression swap window).
  let blinkPhase = current.blinkPhase;
  let blinkDirection = current.blinkDirection;
  let displayExpression = current.displayExpression;
  let pendingExpression = current.pendingExpression;
  if (blinkDirection !== 0) {
    blinkPhase += blinkDirection * dt * 11;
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

  let targetY = 0;
  let targetRotation = 0;
  let targetScaleX = 1;
  let targetScaleY = 1;
  let targetGazeX = current.targetGazeX;
  let targetGazeY = current.targetGazeY;
  let errorShake = current.errorShake;
  let activeMotion = false;

  if (current.activityState === "thinking") {
    activeMotion = true;
    targetY = Math.sin(elapsed * 2.6) * 1.4 - 0.6;
    targetRotation = Math.sin(elapsed * 1.8) * 3.5;
    targetGazeX = Math.sin(elapsed * 1.4) * 1.8;
    targetGazeY = -1.5 + Math.cos(elapsed * 1.4) * 0.4;
    targetScaleX = 1 - Math.sin(elapsed * 2.6) * 0.03;
    targetScaleY = 1 + Math.sin(elapsed * 2.6) * 0.03;
  } else if (current.activityState === "working") {
    activeMotion = true;
    const beat = Math.abs(Math.sin(elapsed * 5.2));
    targetY = -beat * 1.8;
    targetRotation = Math.sin(elapsed * 5.2) * 5;
    targetGazeX = Math.sin(elapsed * 3.8) * 2.0;
    targetGazeY = 0.6;
    targetScaleX = 1 + (1 - beat) * 0.06;
    targetScaleY = 1 - (1 - beat) * 0.06;
  } else if (current.activityState === "waiting") {
    activeMotion = true;
    const hop = Math.max(0, Math.sin(elapsed * 3.8));
    targetY = -hop * 2.3;
    targetScaleX = 1 - hop * 0.04;
    targetScaleY = 1 + hop * 0.05;
    targetGazeY = -0.5;
  } else if (current.activityState === "error" && errorShake > 0.02) {
    activeMotion = true;
    errorShake = Math.max(0, errorShake - dt * 2.8);
    targetRotation = Math.sin(elapsed * 36) * 9 * errorShake;
  } else {
    errorShake = 0;
    targetY = current.hovered ? -1.2 : 0;
  }

  const k = dt === 0 ? 0 : Math.min(1, dt * 16);
  let bobY = current.bobY + (targetY - current.bobY) * k;
  let rotation = current.rotation + (targetRotation - current.rotation) * k;
  let scaleX = current.scaleX + (targetScaleX - current.scaleX) * k;
  let scaleY = current.scaleY + (targetScaleY - current.scaleY) * k;
  let gazeX = current.gazeX + (targetGazeX - current.gazeX) * k;
  let gazeY = current.gazeY + (targetGazeY - current.gazeY) * k;

  const settled =
    !activeMotion &&
    blinkDirection === 0 &&
    Math.abs(bobY - targetY) < 0.03 &&
    Math.abs(rotation - targetRotation) < 0.05 &&
    Math.abs(scaleX - targetScaleX) < 0.004 &&
    Math.abs(scaleY - targetScaleY) < 0.004 &&
    Math.abs(gazeX - targetGazeX) < 0.03 &&
    Math.abs(gazeY - targetGazeY) < 0.03;

  if (settled) {
    bobY = targetY;
    rotation = targetRotation;
    scaleX = targetScaleX;
    scaleY = targetScaleY;
    gazeX = targetGazeX;
    gazeY = targetGazeY;
  }

  const nextState: BotAvatarFrameState = {
    ...current,
    displayExpression,
    pendingExpression,
    blinkPhase,
    blinkDirection,
    gazeX,
    gazeY,
    bobY,
    rotation,
    scaleX,
    scaleY,
    elapsed,
    errorShake,
  };

  return { state: nextState, transform: formatTransform(nextState, false, settled) };
}

export interface BotAvatarClockScheduler {
  readonly requestFrame: (callback: (timestamp: number) => void) => number;
  readonly cancelFrame: (id: number) => void;
}

export interface BotAvatarClock {
  readonly subscribe: (tick: (dtSeconds: number) => boolean) => () => void;
  readonly wake: () => void;
  readonly activeRafCount: () => number;
}

export function createBotAvatarClock(scheduler: BotAvatarClockScheduler): BotAvatarClock {
  const subscribers = new Set<(dtSeconds: number) => boolean>();
  let rafId: number | null = null;
  let lastTimestamp: number | null = null;

  const loop = (timestamp: number) => {
    rafId = null;
    const dtSeconds =
      lastTimestamp === null
        ? 1 / 60
        : Math.min(0.05, Math.max(0, (timestamp - lastTimestamp) / 1000));
    lastTimestamp = timestamp;

    let anyActive = false;
    for (const tick of subscribers) {
      if (tick(dtSeconds)) anyActive = true;
    }

    if (anyActive && subscribers.size > 0) {
      rafId = scheduler.requestFrame(loop);
    } else {
      lastTimestamp = null;
    }
  };

  const wake = () => {
    if (rafId !== null || subscribers.size === 0) return;
    lastTimestamp = null;
    rafId = scheduler.requestFrame(loop);
  };

  const subscribe = (tick: (dtSeconds: number) => boolean) => {
    subscribers.add(tick);
    return () => {
      subscribers.delete(tick);
      if (subscribers.size === 0 && rafId !== null) {
        scheduler.cancelFrame(rafId);
        rafId = null;
        lastTimestamp = null;
      }
    };
  };

  return {
    subscribe,
    wake,
    activeRafCount: () => (rafId === null ? 0 : 1),
  };
}

const defaultClock = createBotAvatarClock({
  requestFrame: (callback) => globalThis.requestAnimationFrame(callback),
  cancelFrame: (id) => globalThis.cancelAnimationFrame(id),
});

export function getSharedBotAvatarClock(): BotAvatarClock {
  return defaultClock;
}

export function getActiveBotAvatarRafCount(): number {
  return defaultClock.activeRafCount();
}
