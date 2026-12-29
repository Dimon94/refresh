import type {
  AvatarAccessory,
  AvatarColor,
  AvatarEyes,
  AvatarShape,
  BotAvatar as Avatar,
} from "@t3tools/contracts/bots";
import { useEffect, useId, useRef, type PointerEvent } from "react";

import { cn } from "../lib/utils";
import {
  createBotAvatarFrameState,
  getSharedBotAvatarClock,
  setBotAvatarHover,
  stepBotAvatarFrame,
  transitionBotAvatarState,
  type BotAvatarActivityState,
  type BotAvatarFrameState,
  type BotAvatarTransform,
} from "./botAvatarEngine";

const eyeInk = "#1f1a24";

const rigPalette = {
  shine: "#ffffff",
  darkStroke: "#18271e",
  lightStroke: "#f5f9f6",
  lensGlint: "rgba(255,255,255,0.55)",
  boltFill: "#ffe27a",
  visorFill: "rgba(16,28,22,0.34)",
  visorStroke: "#eef8f2",
  visorGlint: "rgba(255,255,255,0.6)",
  quillFill: "#fff3c4",
  codeFill: "#132119",
  codeStroke: "#d8f5e5",
  codeGlyph: "#7cf0b0",
  thinkDot: "#9ec5ff",
  waitBadge: "#f0b44c",
  unseenDot: "#52c48c",
  badgeRing: "#14161b",
} as const;

export const BOT_AVATAR_FILLS: Readonly<Record<AvatarColor, string>> = {
  orange: "#e58454",
  amber: "#e4ac54",
  blue: "#75a6e8",
  violet: "#ad91de",
  pink: "#d987aa",
  teal: "#66b8aa",
  green: "#5dc98d",
  brown: "#ac8b71",
  ink: "#8791a8",
  gray: "#a1a4ad",
};

export const BOT_AVATAR_SILHOUETTES: Readonly<Record<AvatarShape, string>> = {
  blob: "M4 13C4 6 9 3 13 4c5 0 8 4 8 9 0 5-4 8-9 8s-8-3-8-8Z",
  pill: "M9 5h6a7 7 0 1 1 0 14H9A7 7 0 0 1 9 5Z",
  drop: "M12 3c3 4 8 8 8 12a8 8 0 1 1-16 0c0-4 5-8 8-12Z",
  pebble: "M4 9c2-4 8-6 12-4s6 7 4 11-7 5-11 4-7-6-5-11Z",
  flower: "M8 6c1-5 7-5 8 0 5-2 8 3 4 6 4 4 0 9-4 6-1 5-7 5-8 0-4 3-8-2-4-6-4-3-1-8 4-6Z",
  cloud: "M5 10c0-4 5-6 8-3 3-2 7-1 7 3 4 2 2 8-2 8H6c-6 0-6-7-1-8Z",
  ghost: "M4 12a8 8 0 0 1 16 0v8l-4-2-4 2-4-2-4 2Z",
  cat: "M4 5l5 3h6l5-3v9c0 4-4 6-8 6s-8-2-8-6Z",
  hex: "M8 4h8l5 8-5 8H8l-5-8Z",
  circle: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Z",
  bean: "M4 13c0-5 3-9 8-9 5 0 8 3 8 6 0 4-4 3-5 7-2 6-11 4-11-4Z",
  tri: "M11 4a1 1 0 0 1 2 0l8 13a2 2 0 0 1-2 3H5a2 2 0 0 1-2-3Z",
  donut: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm0 5a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
  cube: "M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z",
  star: "M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.9Z",
  cushion: "M5 7c0-2 2-3 7-3s7 1 7 3c1 2 1 8 0 10 0 2-2 3-7 3s-7-1-7-3c-1-2-1-8 0-10Z",
  crescent: "M15 4a8 8 0 1 0 4 14.9A7 7 0 1 1 15 4Z",
  twin: "M8 5a5 5 0 0 1 4 2 5 5 0 1 1 4 12H8A5 5 0 1 1 8 5Z",
};

export const BOT_AVATAR_EYES: Readonly<Record<AvatarEyes, string>> = {
  marks: "M9 11v3m6-3v3",
  dot: "M9 13h.1m6 0h.1",
  oval: "M9 11.5v2m6-2v2",
  pixel: "M9 12v2m6-2v2",
  sleepy: "M8 13l2 1m4 0 2-1",
  squint: "M8 13h2.2m3.6 0H16",
  smile: "M7.8 13.5q1.4-2 2.8 0m2.8 0q1.4-2 2.8 0",
  wink: "M9 12.2v1.6m4.4-.3q1.4-1.8 2.8 0",
  tired: "M8.5 12.5h1m5 0h1M8 14.8q1 .8 2 0m4 0q1 .8 2 0",
  none: "",
};

export function resolveBotAvatarFill(avatar: Pick<Avatar, "color" | "customColor">): string {
  return avatar.customColor ?? BOT_AVATAR_FILLS[avatar.color];
}

export type BotAvatarSize = "sm" | "md" | "lg" | number;

function sizeClassName(size: BotAvatarSize | undefined, small: boolean): string {
  if (typeof size === "number") return "shrink-0";
  const resolved = size ?? (small ? "sm" : "md");
  if (resolved === "sm") return "size-4 shrink-0";
  if (resolved === "lg") return "size-14 shrink-0";
  return "size-6 shrink-0";
}

function readReducedMotionPreference(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function AccessoryLayer({ accessory }: { accessory: AvatarAccessory | undefined }) {
  switch (accessory) {
    case "loupe":
      return (
        <g data-bot-accessory-layer="loupe" transform="translate(22 21)">
          <circle
            cx="0"
            cy="0"
            r="4"
            fill={rigPalette.darkStroke}
            stroke={rigPalette.lightStroke}
            strokeWidth="1.6"
          />
          <circle cx="-1" cy="-1" r="1" fill={rigPalette.lensGlint} />
          <path
            d="M2.9 2.9 L5.8 5.8"
            stroke={rigPalette.lightStroke}
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </g>
      );
    case "bolt":
      return (
        <g data-bot-accessory-layer="bolt" transform="translate(16 2.2)">
          <path
            d="M1.4 -1 L-2.4 4 H0.7 L-1.1 7.8 L3.8 2.4 H0.7 Z"
            fill={rigPalette.boltFill}
            stroke={rigPalette.darkStroke}
            strokeWidth="0.9"
            strokeLinejoin="round"
          />
        </g>
      );
    case "visor":
      return (
        <g data-bot-accessory-layer="visor">
          <rect
            x="8.5"
            y="12.5"
            width="15"
            height="6"
            rx="3"
            fill={rigPalette.visorFill}
            stroke={rigPalette.visorStroke}
            strokeWidth="1.1"
          />
          <path
            d="M11 14 H14.5"
            stroke={rigPalette.visorGlint}
            strokeWidth="1"
            strokeLinecap="round"
          />
        </g>
      );
    case "quill":
      return (
        <g data-bot-accessory-layer="quill" transform="translate(23 6)">
          <path
            d="M-2.4 -2.4 h5.6 v8 l-2.8 -2 l-2.8 2 Z"
            fill={rigPalette.quillFill}
            stroke={rigPalette.darkStroke}
            strokeWidth="1"
            strokeLinejoin="round"
          />
        </g>
      );
    case "code":
      return (
        <g data-bot-accessory-layer="code" transform="translate(22 22)">
          <rect
            x="-4.8"
            y="-3.8"
            width="9.6"
            height="7.6"
            rx="2"
            fill={rigPalette.codeFill}
            stroke={rigPalette.codeStroke}
            strokeWidth="1.2"
          />
          <path
            d="M-2.2 -1.3 L-0.4 0 L-2.2 1.3 M0.8 1.3 H2.8"
            stroke={rigPalette.codeGlyph}
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </g>
      );
    default:
      return null;
  }
}

export interface BotAvatarProps {
  avatar: Avatar;
  activityState?: BotAvatarActivityState;
  size?: BotAvatarSize;
  small?: boolean;
  interactive?: boolean;
  reducedMotion?: boolean;
  className?: string;
}

export function BotAvatar({
  avatar,
  activityState = "idle",
  size,
  small = false,
  interactive = false,
  reducedMotion,
  className,
}: BotAvatarProps) {
  const gradientId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const bodyRef = useRef<SVGGElement | null>(null);
  const faceRef = useRef<SVGGElement | null>(null);
  const normalEyesRef = useRef<SVGGElement | null>(null);
  const happyEyesRef = useRef<SVGGElement | null>(null);
  const errorEyesRef = useRef<SVGGElement | null>(null);
  const think1Ref = useRef<SVGCircleElement | null>(null);
  const think2Ref = useRef<SVGCircleElement | null>(null);
  const waitRef = useRef<SVGGElement | null>(null);
  const unseenRef = useRef<SVGCircleElement | null>(null);

  const reducedMotionRef = useRef(reducedMotion ?? readReducedMotionPreference());
  const frameRef = useRef<BotAvatarFrameState | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes SVG DOM refs to the shared rAF BotAvatarClock and OS prefers-reduced-motion media query
  useEffect(() => {
    const applyTransform = (transform: BotAvatarTransform) => {
      bodyRef.current?.setAttribute("transform", transform.bodyTransform);
      faceRef.current?.setAttribute("transform", transform.faceTransform);
      if (normalEyesRef.current) {
        normalEyesRef.current.style.display = transform.expression === "normal" ? "" : "none";
      }
      if (happyEyesRef.current) {
        happyEyesRef.current.style.display = transform.expression === "happy" ? "" : "none";
      }
      if (errorEyesRef.current) {
        errorEyesRef.current.style.display = transform.expression === "error" ? "" : "none";
      }
      think1Ref.current?.setAttribute("opacity", transform.thinkDot1Opacity);
      think2Ref.current?.setAttribute("opacity", transform.thinkDot2Opacity);
      waitRef.current?.setAttribute("opacity", transform.waitOpacity);
      unseenRef.current?.setAttribute("opacity", transform.unseenOpacity);
    };

    const clock = getSharedBotAvatarClock();
    const resolveReduced = () => reducedMotion ?? readReducedMotionPreference();
    reducedMotionRef.current = resolveReduced();

    const current = frameRef.current;
    frameRef.current =
      current === null
        ? createBotAvatarFrameState(activityState, reducedMotionRef.current)
        : transitionBotAvatarState(current, activityState, reducedMotionRef.current);

    const initial = stepBotAvatarFrame(frameRef.current, 0, reducedMotionRef.current);
    frameRef.current = initial.state;
    applyTransform(initial.transform);

    const unsubscribeClock = clock.subscribe((dtSeconds) => {
      if (!frameRef.current) return false;
      const stepped = stepBotAvatarFrame(frameRef.current, dtSeconds, reducedMotionRef.current);
      frameRef.current = stepped.state;
      applyTransform(stepped.transform);
      return !stepped.transform.settled;
    });

    if (!initial.transform.settled && !reducedMotionRef.current) {
      clock.wake();
    }

    let mediaQuery: MediaQueryList | null = null;
    const handleMediaChange = () => {
      reducedMotionRef.current = resolveReduced();
      if (!frameRef.current) return;
      const next = stepBotAvatarFrame(frameRef.current, 0, reducedMotionRef.current);
      frameRef.current = next.state;
      applyTransform(next.transform);
      if (!next.transform.settled && !reducedMotionRef.current) {
        clock.wake();
      }
    };
    if (
      reducedMotion === undefined &&
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function"
    ) {
      mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
      mediaQuery.addEventListener("change", handleMediaChange);
    }

    return () => {
      unsubscribeClock();
      mediaQuery?.removeEventListener("change", handleMediaChange);
    };
  }, [activityState, reducedMotion]);

  const handlePointerEnter = () => {
    if (!interactive || !frameRef.current || reducedMotionRef.current) return;
    frameRef.current = setBotAvatarHover(frameRef.current, true, 0, 0, false);
    getSharedBotAvatarClock().wake();
  };

  const handlePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (!interactive || !frameRef.current || reducedMotionRef.current || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const normalizedX = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    const normalizedY = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    frameRef.current = setBotAvatarHover(frameRef.current, true, normalizedX, normalizedY, false);
    getSharedBotAvatarClock().wake();
  };

  const handlePointerLeave = () => {
    if (!interactive || !frameRef.current || reducedMotionRef.current) return;
    frameRef.current = setBotAvatarHover(frameRef.current, false, 0, 0, false);
    getSharedBotAvatarClock().wake();
  };

  const fill = resolveBotAvatarFill(avatar);
  const silhouette = BOT_AVATAR_SILHOUETTES[avatar.shape];
  const initialExpr =
    activityState === "unseen" ? "happy" : activityState === "error" ? "error" : "normal";

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      data-bot-avatar
      data-bot-avatar-state={activityState}
      data-bot-avatar-accessory={avatar.accessory ?? "none"}
      className={cn("overflow-visible", sizeClassName(size, small), className)}
      width={typeof size === "number" ? size : undefined}
      height={typeof size === "number" ? size : undefined}
      viewBox="0 0 32 32"
      onPointerEnter={interactive ? handlePointerEnter : undefined}
      onPointerMove={interactive ? handlePointerMove : undefined}
      onPointerLeave={interactive ? handlePointerLeave : undefined}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={rigPalette.shine} stopOpacity="0.6" />
          <stop offset="60%" stopColor={rigPalette.shine} stopOpacity="0" />
        </linearGradient>
      </defs>
      <g ref={bodyRef} data-bot-avatar-body>
        <g transform="translate(4 4)">
          <path d={silhouette} fill={fill} />
          <path d={silhouette} fill={`url(#${gradientId})`} opacity="0.24" />
        </g>
        <g ref={faceRef} data-bot-avatar-face>
          <g
            ref={normalEyesRef}
            data-bot-avatar-eyes="normal"
            transform="translate(4 4)"
            style={initialExpr === "normal" ? undefined : { display: "none" }}
          >
            <path
              d={BOT_AVATAR_EYES[avatar.eyes]}
              fill="none"
              stroke={eyeInk}
              strokeLinecap="round"
              strokeWidth="1.9"
            />
          </g>
          <g
            ref={happyEyesRef}
            data-bot-avatar-eyes="happy"
            style={initialExpr === "happy" ? undefined : { display: "none" }}
          >
            <path
              d="M11 16.5 Q12.8 14.1 14.6 16.5"
              fill="none"
              stroke={eyeInk}
              strokeWidth="1.8"
              strokeLinecap="round"
            />
            <path
              d="M17.4 16.5 Q19.2 14.1 21 16.5"
              fill="none"
              stroke={eyeInk}
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </g>
          <g
            ref={errorEyesRef}
            data-bot-avatar-eyes="error"
            style={initialExpr === "error" ? undefined : { display: "none" }}
          >
            <path
              d="M11.3 14.4 L14.1 17.2 M14.1 14.4 L11.3 17.2 M17.9 14.4 L20.7 17.2 M20.7 14.4 L17.9 17.2"
              stroke={eyeInk}
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </g>
        </g>
        <AccessoryLayer accessory={avatar.accessory} />
      </g>
      <g data-bot-avatar-fx className="pointer-events-none">
        <circle
          ref={think1Ref}
          cx="25.5"
          cy="6"
          r="1.4"
          fill={rigPalette.thinkDot}
          opacity={activityState === "thinking" ? "0.90" : "0"}
        />
        <circle
          ref={think2Ref}
          cx="28.5"
          cy="3"
          r="2"
          fill={rigPalette.thinkDot}
          opacity={activityState === "thinking" ? "0.90" : "0"}
        />
        <g ref={waitRef} opacity={activityState === "waiting" ? "1" : "0"}>
          <circle cx="26.5" cy="5.5" r="4.5" fill={rigPalette.waitBadge} />
          <path
            d="M26.5 3.2V5.8"
            stroke={rigPalette.darkStroke}
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <circle cx="26.5" cy="7.4" r="0.7" fill={rigPalette.darkStroke} />
        </g>
        <circle
          ref={unseenRef}
          cx="26.5"
          cy="5.5"
          r="3.5"
          fill={rigPalette.unseenDot}
          stroke={rigPalette.badgeRing}
          strokeWidth="1.4"
          opacity={activityState === "unseen" ? "1" : "0"}
        />
      </g>
    </svg>
  );
}
