import { BOT_AVATAR_SILHOUETTES, BOT_AVATAR_EYES } from "@t3tools/client-runtime/bot-avatar-icon";
import { resolveAvatarColorHex } from "../../../../packages/client-runtime/src/botAvatarMotion";
import { BotAvatar3DCanvas } from "./avatar3d/BotAvatar3DCanvas";
import type { AvatarAccessory, BotAvatar as Avatar } from "@t3tools/contracts/bots";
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

export function BotAvatar(props: BotAvatarProps) {
  const { avatar, size, small, ...rest } = props;
  const pixels =
    typeof size === "number" ? size : size === "lg" ? 56 : size === "sm" || small ? 16 : 24;
  if (
    avatar.shape !== "refresh" &&
    !avatar.material &&
    !avatar.appearanceMode &&
    pixels < 40 &&
    !small
  ) {
    return <LegacyBotAvatar {...props} />;
  }
  return <BotAvatar3DCanvas {...avatar} {...rest} size={pixels} />;
}

function LegacyBotAvatar({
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

  const fill = resolveAvatarColorHex(avatar.color, avatar.customColor);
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
