import { useEffect, useRef, useSyncExternalStore, type PointerEvent } from "react";

import {
  DEFAULT_AVATAR_ACCESSORY,
  DEFAULT_AVATAR_EYES,
  createBotAvatarMotionClock,
  createBotAvatarMotionState,
  expressionForActivityState,
  isAvatarAccessoryStyle,
  isAvatarEyeStyle,
  resolveEffectiveAvatar,
  setBotAvatarDragTilt,
  setBotAvatarExplicitGaze,
  setBotAvatarPointerGaze,
  stepBotAvatarMotion,
  transitionBotAvatarMotion,
  triggerBotAvatarBlink,
  triggerBotAvatarBounce,
  triggerBotAvatarIdlePulse,
  type Avatar3DShape,
  type AvatarAccessoryStyle,
  type AvatarAppearanceMode,
  type AvatarEyeStyle,
  type AvatarMaterial,
  type BotAvatarActivityState,
  type BotAvatarMotionOutput,
  type BotAvatarMotionState,
  type AvatarClockHandle,
} from "../../../../../packages/client-runtime/src/botAvatarMotion";
import type { AvatarRunningMotion } from "@t3tools/contracts/bots";
import {
  activeRunningMotion,
  runningMotionFrame,
} from "../../../../../packages/client-runtime/src/botRunningMotion";
import { createAvatarRunningLoop } from "./avatarRunningLoop";
import { useStableCallback } from "../../hooks/useStableCallback";
import { subscribeAvatarPointer } from "./avatarPointer";
import type { AvatarPressPose } from "../../../../../packages/client-runtime/src/botAvatarPress";
import { bindAvatarPress } from "./avatarPress";
import { pointerGaze } from "./avatarFaceLayer";
import { cn } from "../../lib/utils";
import { getSharedAvatar3DRenderPool, type Avatar3DRenderPool } from "./Avatar3DRenderPool";
import { BotAvatar25DSvg } from "./BotAvatar25DSvg";

export type BotAvatar3DSize = "sm" | "md" | "lg" | "hero" | "stage" | number;

const SIZE_PIXELS: Readonly<Record<Exclude<BotAvatar3DSize, number>, number>> = {
  sm: 20,
  md: 28,
  hero: 48,
  lg: 56,
  stage: 148,
};

export function resolveAvatar3DPixelSize(size: BotAvatar3DSize | undefined): number {
  if (typeof size === "number") return Math.max(16, Math.round(size));
  return SIZE_PIXELS[size ?? "md"];
}

const INERT_ANCESTOR_SELECTOR = '[inert], [aria-hidden="true"]';

function isAvatarInert(element: Element | null): boolean {
  return element !== null && element.closest(INERT_ANCESTOR_SELECTOR) !== null;
}

function readReducedMotionPreference(ownerWindow: Window | null): boolean {
  const win = ownerWindow ?? (typeof window !== "undefined" ? window : null);
  if (!win || typeof win.matchMedia !== "function") return false;
  return win.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const sharedMotionClock = createBotAvatarMotionClock({
  requestFrame: (cb) => globalThis.requestAnimationFrame(cb),
  cancelFrame: (id) => globalThis.cancelAnimationFrame(id),
});

export function getActiveAvatar3DRafCount(): number {
  return sharedMotionClock.activeRafCount();
}

// The pooled renderer owns facial expression, lighting and perspective. Move its
// finished pixels as a unit so even a long run can dance with the clock parked.
const BODY_GESTURES = {
  working: {
    duration: 1240,
    poses: [
      "translateY(4%) scale(1.06, .88)",
      "translate(-10%, -5%) rotate(-17deg) scale(.94, 1.04)",
      "translate(-6%, 3%) rotate(-8deg) scale(1.04, .92)",
      "translate(10%, -7%) rotate(16deg) scale(.93, 1.05)",
      "translate(6%, 3%) rotate(8deg) scale(1.06, .91)",
      "translate(-6%, -4%) rotate(-10deg)",
      "translateY(2%) scale(1.03, .96)",
      "rotate(5deg)",
    ],
  },
  thinking: { duration: 1440, poses: ["translate(-4%, -6%) rotate(-15deg)", "rotate(-8deg)"] },
  waiting: {
    duration: 540,
    poses: ["translateY(5%) scale(1.04, .88)", "translateY(2%) rotate(3deg) scale(1.02, .96)"],
  },
  done: {
    duration: 620,
    poses: [
      "translateY(3%) scale(1.06, .9)",
      "translateY(-10%) rotate(7deg)",
      "translateY(3%) scale(1.08, .9)",
      "translateY(-2%) scale(.98, 1.02)",
    ],
  },
  error: {
    duration: 510,
    poses: [
      "translateX(-6%) rotate(-9deg) scale(.9)",
      "translateX(5%) rotate(8deg) scale(.9)",
      "translateX(-3%) rotate(-5deg) scale(.91)",
      "translateY(5%) scale(.95, .87)",
    ],
  },
  idle: { duration: 420, poses: ["translateY(2%) scale(1.03, .96)", "none"] },
} as const;

function gestureFor(state: BotAvatarActivityState) {
  return BODY_GESTURES[state === "unseen" ? "done" : state];
}

export interface BotAvatar3DCanvasProps {
  readonly shape: Avatar3DShape | string;
  readonly material?: AvatarMaterial | string;
  readonly color: string;
  readonly customColor?: string;
  readonly eyes?: AvatarEyeStyle | string;
  readonly accessory?: AvatarAccessoryStyle | string;
  readonly gaze?: { readonly x: number; readonly y: number };
  readonly appearanceMode?: AvatarAppearanceMode;
  readonly seed?: string;
  readonly activityState?: BotAvatarActivityState;
  readonly size?: BotAvatar3DSize;
  readonly runningMotion?: AvatarRunningMotion;
  readonly backgroundRunning?: boolean;
  readonly motion?: "active" | "once";
  readonly showShadow?: boolean;
  readonly interactive?: boolean;
  readonly interactionLabel?: string;
  readonly reducedMotion?: boolean;
  readonly force25D?: boolean;
  readonly pool?: Avatar3DRenderPool;
  readonly onClick?: () => void;
  readonly className?: string;
}

export function BotAvatar3DCanvas({
  shape,
  material = "plush",
  color,
  customColor,
  eyes = DEFAULT_AVATAR_EYES,
  accessory = DEFAULT_AVATAR_ACCESSORY,
  gaze,
  appearanceMode = "fixed",
  seed,
  activityState: status = "idle",
  size = "md",
  motion,
  runningMotion,
  backgroundRunning = false,
  showShadow,
  interactive = false,
  interactionLabel,
  reducedMotion,
  force25D = false,
  pool,
  onClick,
  className,
}: BotAvatar3DCanvasProps) {
  const activePool = pool ?? getSharedAvatar3DRenderPool();
  const tier = useSyncExternalStore(
    activePool.subscribeTier,
    force25D ? activePool.getServerTier : activePool.getTier,
    activePool.getServerTier,
  );

  const useWebGL = !force25D && tier === "webgl2";
  const running = activeRunningMotion(status, backgroundRunning, runningMotion);
  // A turn alternates between thinking and tools. Keep one pose and sheet across those updates.
  const activityState = useWebGL && running !== null ? "working" : status;
  const pixelSize = resolveAvatar3DPixelSize(size);
  const resolvedShowShadow = showShadow ?? pixelSize >= 40;
  const resolvedEyes: AvatarEyeStyle = isAvatarEyeStyle(eyes) ? eyes : DEFAULT_AVATAR_EYES;
  const resolvedAccessory: AvatarAccessoryStyle = isAvatarAccessoryStyle(accessory)
    ? accessory
    : DEFAULT_AVATAR_ACCESSORY;
  const resolvedExpression = expressionForActivityState(activityState);
  const gazeXProp = gaze?.x;
  const gazeYProp = gaze?.y;
  const effective = resolveEffectiveAvatar(
    { shape, material, color, customColor, appearanceMode },
    { activityState, seed },
  );

  const responds = interactionLabel !== undefined;
  const Container = responds ? "button" : "div";
  const containerRef = useRef<HTMLElement | null>(null);
  const setContainer = (node: HTMLElement | null) => {
    containerRef.current = node;
  };
  const bodyRef = useRef<HTMLSpanElement | null>(null);
  const pressRef = useRef<ReturnType<typeof bindAvatarPress> | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const clockRef = useRef<AvatarClockHandle | null>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const motionRef = useRef<BotAvatarMotionState | null>(null);
  const reducedMotionRef = useRef<boolean>(reducedMotion ?? false);
  const isVisibleRef = useRef<boolean>(true);
  const dragOriginRef = useRef<{ readonly x: number; readonly y: number } | null>(null);

  const resetGaze = useStableCallback(() => {
    pointerRef.current = null;
    dragOriginRef.current = null;
    const state = motionRef.current;
    if (!state || (!state.hovered && !state.dragging)) return;
    motionRef.current = setBotAvatarPointerGaze(setBotAvatarDragTilt(state, false), false);
    if (isVisibleRef.current && !reducedMotionRef.current && !isAvatarInert(containerRef.current))
      clockRef.current?.wake();
  });

  const currentShape = useStableCallback(() => effective.shape);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the captured pointer across live activity changes
  useEffect(() => {
    const button = containerRef.current;
    const body = bodyRef.current;
    if ((!responds && !interactive) || !button || !body) return;
    const press = bindAvatarPress(button, body, {
      interactive,
      shape: currentShape,
      seed,
      webgl: () => !!clockRef.current,
      visible: () => isVisibleRef.current && !button.ownerDocument.hidden && !isAvatarInert(button),
      reduced: () => reducedMotionRef.current,
      resetGaze,
      tilt: (lean) => {
        if (!motionRef.current || !clockRef.current) return;
        motionRef.current = setBotAvatarDragTilt(motionRef.current, true, lean * 0.38, 0.42);
        clockRef.current.wake();
      },
      blink: () => {
        if (!motionRef.current || !clockRef.current) return;
        motionRef.current = triggerBotAvatarBlink(setBotAvatarDragTilt(motionRef.current, false));
        clockRef.current.wake();
      },
    });
    pressRef.current = press;
    const unsubscribe =
      responds &&
      subscribeAvatarPointer(button.ownerDocument, (point) => {
        if (!point) {
          press.cancel();
          return;
        }
        if (
          !clockRef.current ||
          reducedMotionRef.current ||
          !isVisibleRef.current ||
          isAvatarInert(button)
        )
          return;
        pointerRef.current = point;
        clockRef.current.wake();
      });
    return () => {
      if (unsubscribe) unsubscribe();
      press.dispose();
      pressRef.current = null;
    };
  }, [responds, interactive, currentShape, seed, resetGaze]);

  const preset = running === "none" ? null : running;
  const dancing = !useWebGL && preset !== null;
  const backgroundStep = dancing && activityState === "thinking";
  const gesture = motion && (running === null || dancing) ? gestureFor(activityState) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives offscreen WebGL2 canvas draws via shared rAF clock, IntersectionObserver, and visibilitychange
  useEffect(() => {
    if (!useWebGL && !gesture && !responds && !interactive) return;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    const body = bodyRef.current;
    if (!body || !container) return;

    const ownerDoc = container.ownerDocument;
    const ownerWin = ownerDoc.defaultView;
    const resolveReduced = () => reducedMotion ?? readReducedMotionPreference(ownerWin);
    reducedMotionRef.current = resolveReduced();

    const renderPixels = () =>
      Math.round(pixelSize * Math.min(2, Math.max(1, ownerWin?.devicePixelRatio ?? 1)));

    const explicitGaze =
      gazeXProp !== undefined && gazeYProp !== undefined ? { x: gazeXProp, y: gazeYProp } : null;

    const prev = motionRef.current;
    const nextState =
      prev === null
        ? createBotAvatarMotionState({
            activityState,
            shape: effective.shape,
            material: effective.material,
            reducedMotion: reducedMotionRef.current,
            seed,
            initialGaze: explicitGaze ?? undefined,
          })
        : transitionBotAvatarMotion(
            prev,
            {
              activityState,
              appearanceMode,
              shape: effective.shape,
              material: effective.material,
            },
            reducedMotionRef.current,
          );
    motionRef.current = setBotAvatarExplicitGaze(nextState, explicitGaze, reducedMotionRef.current);

    // Leave headroom for the raised bolt when the face turns up. The bitmap cache
    // shares its framing with unscaled, non-interactive icons.
    const frameBolt =
      (responds || !!preset) &&
      (resolvedAccessory === "bolt" || (preset && resolvedAccessory === "quill"));
    const bodyScale = frameBolt ? 0.9 : 1;
    const bodyOffset = frameBolt ? -0.055 : 0;

    const drawOutput = (base: BotAvatarMotionOutput, progress = 0, pose?: AvatarPressPose) => {
      const frame = preset ? runningMotionFrame(preset, progress, base) : null;
      const output = frame ?? base;
      if (!canvas) return;
      const weight = pose?.weight ?? 0;
      const follow = 1 - weight;
      const canUseStaticCache =
        !pose &&
        !frameBolt &&
        output.settled &&
        output.morphT === 0 &&
        output.tiltX === 0 &&
        output.tiltY === 0 &&
        output.spinY === 0 &&
        output.rollZ === 0 &&
        output.bobY === 0 &&
        output.gazeX === 0 &&
        output.gazeY === 0 &&
        output.blinkPhase === 0;

      activePool.renderToCanvas(
        canvas,
        renderPixels(),
        {
          ...(frame
            ? { scan: { ...frame.scan, compact: pixelSize <= 48 ? 1 : pixelSize <= 96 ? 0.35 : 0 } }
            : {}),
          shapeA: output.fromShape,
          shapeB: output.shape,
          materialA: output.fromMaterial,
          materialB: output.material,
          morphT: output.morphT,
          colorHex: effective.colorHex,
          eyes: resolvedEyes,
          accessory: resolvedAccessory,
          expression: output.expression,
          gazeX: output.gazeX,
          gazeY: output.gazeY,
          blinkPhase: output.blinkPhase,
          eyeScaleX: output.eyeScaleX,
          eyeScaleY: output.eyeScaleY,
          ...(pose ? { press: pose } : {}),
          bobY: output.bobY * follow + bodyOffset + (pose?.y ?? 0),
          tiltX: output.tiltX * follow,
          tiltY: output.tiltY * follow,
          rollZ: output.rollZ * follow,
          scaleX: (1 + (output.scaleX - 1) * follow) * bodyScale * (pose?.width ?? 1),
          scaleY: (1 + (output.scaleY - 1) * follow) * bodyScale * (pose?.height ?? 1),
          spinY: output.spinY * follow,
          lightX: output.lightX,
          lightY: output.lightY,
          energy: output.energy,
          phase: output.phase,
          shadowScale: output.shadowScale,
          shadowOpacity: output.shadowOpacity,
          shadowOffsetX: output.shadowOffsetX,
          showShadow: resolvedShowShadow,
        },
        canUseStaticCache ? { activityState } : undefined,
      );
    };

    let loop: ReturnType<typeof createAvatarRunningLoop> = null;
    const neutral = stepBotAvatarMotion(nextState, 0, true).output;
    const draw = (output: BotAvatarMotionOutput, dt = 0) => {
      const pose = pressRef.current?.step(dt * 1000);
      if (!loop) {
        drawOutput(output, 0, pose);
        return false;
      }
      const live = !!pose || !output.settled || !!motionRef.current?.dragging;
      const warming = loop.draw(live, (progress) => drawOutput(neutral, progress));
      if (live) drawOutput(output, loop.progress(), pose);
      return warming;
    };

    const visible = () => isVisibleRef.current && !ownerDoc.hidden;
    let timer: number | undefined;
    let animation: Animation | undefined;
    function playGesture(from?: string) {
      if (!gesture || !body || reducedMotionRef.current || !visible() || pressRef.current?.active())
        return;
      animation?.cancel();
      const poses = backgroundStep
        ? [...BODY_GESTURES.working.poses.slice(0, -1), body.style.transform]
        : gesture.poses;
      const peak = backgroundStep ? "brightness(1.24)" : "brightness(1.3)";
      const frames = [from ?? body.style.transform, ...poses].map((transform, index) => ({
        transform,
        easing: "cubic-bezier(.35, 0, .2, 1)",
        ...(dancing ? { filter: index === 4 ? peak : "brightness(1)" } : {}),
      }));
      animation = body.animate(frames, backgroundStep ? 1540 : gesture.duration);
    }
    function scheduleGesture() {
      if (!ownerWin || timer !== undefined || !visible() || reducedMotionRef.current) return;
      const dance = motion === "active" && dancing;
      const idle = interactive && pixelSize >= 44 && activityState === "idle" && motion !== "once";
      if (!dance && !idle) return;
      timer = ownerWin.setTimeout(
        () => {
          timer = undefined;
          const state = motionRef.current;
          if (!state || !visible() || reducedMotionRef.current) return;
          if (
            !isAvatarInert(container) &&
            !pressRef.current?.active() &&
            !state.dragging &&
            (responds || !state.hovered) &&
            !state.morphActive &&
            state.bounceTimer === 0
          ) {
            if (dance) playGesture();
            else {
              motionRef.current = triggerBotAvatarIdlePulse(state, Math.random() > 0.5 ? 1 : -1);
              clock.wake(60);
              return;
            }
          }
          scheduleGesture();
        },
        dance ? 7200 : 8000 + Math.random() * 6000,
      );
    }
    let nextBlink = 0;
    const clock = sharedMotionClock.subscribe((dt) => {
      if (!visible() || !motionRef.current) return { active: false, desiredFps: 0 };
      const pointer = pointerRef.current;
      if (pointer) {
        pointerRef.current = null;
        const rect = container.getBoundingClientRect();
        const drag = dragOriginRef.current;
        if (drag) {
          motionRef.current = setBotAvatarDragTilt(
            motionRef.current,
            true,
            (pointer.x - drag.x) / Math.max(40, rect.width * 0.65),
            (pointer.y - drag.y) / Math.max(40, rect.height * 0.65),
          );
        } else {
          const pos = pointerGaze(
            effective.shape,
            resolvedShowShadow,
            pointer.x - rect.left,
            pointer.y - rect.top,
            rect.width,
            rect.height,
            bodyScale,
            bodyOffset,
          );
          const state = motionRef.current;
          if (
            responds &&
            activityState === "idle" &&
            !pressRef.current?.active() &&
            Math.hypot(pos.x, pos.y) < 0.32 &&
            (!state.hovered || Math.hypot(state.pointerX, state.pointerY) >= 0.32) &&
            performance.now() >= nextBlink
          ) {
            motionRef.current = triggerBotAvatarBlink(state);
            nextBlink = performance.now() + 3500;
          }
          motionRef.current = setBotAvatarPointerGaze(
            motionRef.current,
            true,
            pos.x,
            pos.y,
            false,
            pos.focus,
          );
        }
      }
      const stepped = stepBotAvatarMotion(
        motionRef.current,
        dt,
        reducedMotionRef.current,
        running !== null,
      );
      motionRef.current = stepped.state;
      const warming = draw(stepped.output, dt);
      if (pressRef.current?.playing()) return { active: true, desiredFps: 60 };
      if (warming) return { active: true, desiredFps: 30 };
      if (stepped.output.settled) scheduleGesture();
      return { active: !stepped.output.settled, desiredFps: stepped.output.desiredFps };
    });
    clockRef.current = useWebGL ? clock : null;
    let enter = activityState !== "idle" || (prev !== null && prev.activityState !== "idle");
    const refresh = () => {
      loop?.dispose();
      loop = null;
      animation?.cancel();
      ownerWin?.clearTimeout(timer);
      timer = undefined;
      if (!visible() || reducedMotionRef.current || !useWebGL || prev?.shape !== effective.shape)
        pressRef.current?.reset();
      if (!visible() || reducedMotionRef.current) pressRef.current?.cancel();
      if (!visible() || !motionRef.current) {
        clock.park();
        return;
      }
      if (enter) playGesture(prev ? gestureFor(prev.activityState).poses.at(-1) : "none");
      enter = false;
      if (!useWebGL) {
        clock.park();
        return;
      }
      if (canvas && preset && motion === "active" && !reducedMotionRef.current) {
        loop = createAvatarRunningLoop(canvas, renderPixels());
      }
      const result = stepBotAvatarMotion(
        motionRef.current,
        0,
        reducedMotionRef.current,
        running !== null,
      );
      motionRef.current = result.state;
      const warming = draw(result.output);
      if (pressRef.current?.playing()) clock.wake();
      else if (warming) clock.wake(30);
      else if (result.output.desiredFps) clock.wake(result.output.desiredFps);
      else {
        clock.park();
        scheduleGesture();
      }
    };
    refresh();
    const observer = !ownerWin?.IntersectionObserver
      ? null
      : new ownerWin.IntersectionObserver((entries) => {
          const entry = entries.at(-1);
          if (!entry || entry.isIntersecting === isVisibleRef.current) return;
          isVisibleRef.current = entry.isIntersecting;
          refresh();
        });
    observer?.observe(container);
    ownerDoc.addEventListener("visibilitychange", refresh);
    let resolution: MediaQueryList | undefined;
    function observeResolution() {
      resolution = ownerWin?.matchMedia?.(`(resolution: ${ownerWin.devicePixelRatio}dppx)`);
      resolution?.addEventListener("change", handleResolution, { once: true });
    }
    function handleResolution() {
      observeResolution();
      refresh();
    }
    observeResolution();
    let mediaQuery: MediaQueryList | null = null;
    const handleMediaChange = () => {
      reducedMotionRef.current = resolveReduced();
      pointerRef.current = null;
      dragOriginRef.current = null;
      refresh();
    };
    if (reducedMotion === undefined && ownerWin && typeof ownerWin.matchMedia === "function") {
      mediaQuery = ownerWin.matchMedia("(prefers-reduced-motion: reduce)");
      mediaQuery.addEventListener("change", handleMediaChange);
    }

    return () => {
      ownerWin?.clearTimeout(timer);
      animation?.cancel();
      loop?.dispose();
      clock.dispose();
      clockRef.current = null;
      resolution?.removeEventListener("change", handleResolution);
      observer?.disconnect();
      ownerDoc.removeEventListener("visibilitychange", refresh);
      mediaQuery?.removeEventListener("change", handleMediaChange);
    };
  }, [
    useWebGL,
    running,
    preset,
    motion,
    backgroundStep,
    dancing,
    gesture,
    interactive,
    responds,
    activePool,
    appearanceMode,
    activityState,
    effective.shape,
    effective.material,
    effective.colorHex,
    resolvedEyes,
    resolvedAccessory,
    seed,
    gazeXProp,
    gazeYProp,
    pixelSize,
    resolvedShowShadow,
    reducedMotion,
  ]);

  const handlePointerMove = (event: PointerEvent<HTMLElement>) => {
    if (
      !event.isPrimary ||
      !motionRef.current ||
      reducedMotionRef.current ||
      !isVisibleRef.current ||
      isAvatarInert(event.currentTarget)
    )
      return;
    pointerRef.current = { x: event.clientX, y: event.clientY };
    clockRef.current?.wake();
  };

  const handlePointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!interactive || !motionRef.current || reducedMotionRef.current) return;
    dragOriginRef.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    motionRef.current = triggerBotAvatarBounce(motionRef.current, false);
    clockRef.current?.wake();
  };

  const handlePointerUp = (event: PointerEvent<HTMLElement>) => {
    if (!interactive || !motionRef.current) return;
    if (dragOriginRef.current) {
      dragOriginRef.current = null;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      motionRef.current = setBotAvatarDragTilt(
        motionRef.current,
        false,
        0,
        0,
        reducedMotionRef.current,
      );
      if (!reducedMotionRef.current) {
        clockRef.current?.wake();
      }
    }
  };

  return (
    <Container
      ref={setContainer}
      type={responds ? "button" : undefined}
      aria-label={interactionLabel}
      data-bot-avatar-3d
      data-bot-avatar-tier={useWebGL ? "webgl2" : "2.5d"}
      data-bot-avatar-shape={effective.shape}
      data-bot-avatar-material={effective.material}
      data-bot-avatar-state={activityState}
      data-bot-avatar-running-motion={running ?? undefined}
      data-bot-avatar-eyes={resolvedEyes}
      data-bot-avatar-accessory={resolvedAccessory}
      data-bot-avatar-expression={resolvedExpression}
      style={{ width: pixelSize, height: pixelSize }}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center select-none",
        responds &&
          "touch-manipulation cursor-pointer rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground [-webkit-app-region:no-drag] [-webkit-touch-callout:none]",
        interactive && "touch-none cursor-grab active:cursor-grabbing",
        className,
      )}
      onPointerEnter={interactive ? handlePointerMove : undefined}
      onPointerMove={interactive ? handlePointerMove : undefined}
      onPointerDown={interactive ? handlePointerDown : undefined}
      onPointerUp={interactive ? handlePointerUp : undefined}
      onPointerCancel={interactive || responds ? resetGaze : undefined}
      onLostPointerCapture={interactive ? resetGaze : undefined}
      onPointerLeave={interactive ? resetGaze : undefined}
      onClick={onClick}
    >
      <span
        ref={bodyRef}
        className="pointer-events-none relative size-full"
        style={{ transform: gesture?.poses.at(-1) }}
      >
        {useWebGL ? (
          <span className="relative block size-full overflow-hidden">
            <canvas
              ref={canvasRef}
              aria-hidden="true"
              style={{ width: "100%", height: "100%" }}
              className="block size-full"
            />
          </span>
        ) : (
          <BotAvatar25DSvg
            shape={effective.shape}
            material={effective.material}
            color={color}
            customColor={customColor}
            eyes={resolvedEyes}
            accessory={resolvedAccessory}
            expression={resolvedExpression}
            activityState={activityState}
            gazeX={gazeXProp ?? 0}
            gazeY={gazeYProp ?? 0}
            pixelSize={pixelSize}
            showShadow={resolvedShowShadow}
          />
        )}
      </span>
    </Container>
  );
}
