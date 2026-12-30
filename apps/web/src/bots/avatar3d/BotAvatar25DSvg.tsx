import { useId } from "react";

import {
  BOT_AVATAR_MATERIAL_TOKENS,
  DEFAULT_AVATAR_ACCESSORY,
  DEFAULT_AVATAR_EYES,
  expressionForActivityState,
  resolveAvatarColorHex,
  resolveAvatarFaceAnchor,
  type Avatar3DShape,
  type AvatarAccessoryStyle,
  type AvatarEyeExpression,
  type AvatarEyeStyle,
  type AvatarMaterial,
  type BotAvatarActivityState,
} from "../../../../../packages/client-runtime/src/botAvatarMotion";
import { cn } from "../../lib/utils";
import { resolveEyeContrastMode } from "./avatarFaceLayer";

const svgPalette = {
  white: "#ffffff",
  deepSlate: "#0f172a",
  darkNavy: "#1e1b4b",
  slate800: "#1e293b",
  slate500: "#64748b",
  slate100: "#f1f5f9",
  slate200: "#e2e8f0",
  terrazzoBase: "#ebedf2",
  lavender: "#e9d5ff",
  cyan: "#67e8f9",
  sky: "#38bdf8",
  violet: "#c084fc",
  pink: "#f472b6",
  bounce: "#e2eeff",
  plushRim: "#dceaff",
  shadow: "#020617",
  glazeIcing: "#4a2818",
  eyeDark: "#141524",
  eyeLight: "#f4f9ff",

  boltGold: "#ffda63",
  quillGold: "#ffeb9e",
  codeBg: "#12231c",
  codeBorder: "#d6f7e5",
  codeGlyph: "#7cf2b2",
  lensTint: "rgba(30, 52, 92, 0.28)",
  frameStroke: "#95a2b8",
  frameOuter: "rgba(15, 22, 38, 0.65)",
} as const;

const SHAPE_PATHS: Readonly<Record<Avatar3DShape, string>> = {
  circle: "M32 10a22 22 0 1 1 0 44 22 22 0 0 1 0-44Z",
  cube: "M22 12h20a10 10 0 0 1 10 10v20a10 10 0 0 1-10 10H22a10 10 0 0 1-10-10V22a10 10 0 0 1 10-10Z",
  donut: "M32 10a22 22 0 1 1 0 44 22 22 0 0 1 0-44Zm0 14a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z",
  pill: "M26 11h12a14 14 0 0 1 14 14v14a14 14 0 0 1-14 14H26a14 14 0 0 1-14-14V25a14 14 0 0 1 14-14Z",
  blob: "M12 31C12 16 22 10 33 11c11 1 19 9 19 21 0 12-9 21-21 21S12 44 12 31Z",
  drop: "M32 9c8 10 19 19 19 29a19 19 0 1 1-38 0c0-10 11-19 19-29Z",
  tri: "M28.5 13.5a4 4 0 0 1 7 0l16.5 29a4.5 4.5 0 0 1-3.9 6.7H15.9a4.5 4.5 0 0 1-3.9-6.7Z",
  cushion: "M32 10c4 0 7 2 12 7s7 8 7 15-2 10-7 15-8 7-12 7-7-2-12-7-7-8-7-15 2-10 7-15 8-7 12-7Z",
  star: "M32 10l6.4 12.6 13.9 2.1-10 9.8 2.4 13.8L32 41.8l-12.7 6.5 2.4-13.8-10-9.8 13.9-2.1Z",
  flower:
    "M24 18c2-10 14-10 16 0 10-4 16 6 8 13 8 8 0 18-8 12-2 10-14 10-16 0-8 6-16-4-8-12-8-7-2-17 8-13Z",
  crescent: "M14 40c0-15 8-26 18-26s18 11 18 26c-4-7-10-10-18-10s-14 3-18 10Z",
  refresh:
    "M32 14.77a19 19 0 1 0 0 34.46a19 19 0 1 0 0-34.46ZM24 22a10 10 0 1 0 0 20a19 19 0 0 1 0-20Zm16 0a10 10 0 1 1 0 20a19 19 0 0 0 0-20Z",
  twin: "M23 16a15 15 0 1 0 9 27 15 15 0 1 0 0-24 15 15 0 0 0-9-3Z",
  pebble: "M12 27c4-10 17-15 28-11s15 16 11 26-16 12-27 10-16-14-12-25Z",
  cloud: "M16 32c0-9 10-14 17-7 6-5 15-2 15 7 8 4 5 17-4 17H18c-13 0-13-15-2-17Z",
  ghost: "M14 32a18 18 0 0 1 36 0v18l-9-4.5L32 50l-9-4.5L14 50Z",
  cat: "M14 15l11 7h14l11-7v20c0 9-8 15-18 15s-18-6-18-15Z",
  hex: "M22 12h20l11 20-11 20H22L11 32Z",
  bean: "M14 32c0-12 7-20 18-20 11 0 18 6 18 14 0 9-9 7-12 16-4 12-24 8-24-10Z",
};

const SPIKE_ANGLES = [0, 36, 72, 108, 144, 180, 216, 252, 288, 324] as const;

export interface BotAvatar25DSvgProps {
  readonly shape: Avatar3DShape;
  readonly material: AvatarMaterial;
  readonly color: string;
  readonly customColor?: string | undefined;
  readonly eyes?: AvatarEyeStyle | undefined;
  readonly accessory?: AvatarAccessoryStyle | undefined;
  readonly expression?: AvatarEyeExpression | undefined;
  readonly activityState?: BotAvatarActivityState | undefined;
  readonly pixelSize: number;
  readonly showShadow?: boolean | undefined;
  readonly bobY?: number | undefined;
  readonly gazeX?: number | undefined;
  readonly gazeY?: number | undefined;
  readonly blinkPhase?: number | undefined;
  readonly shadowScale?: number | undefined;
  readonly shadowOpacity?: number | undefined;
  readonly className?: string | undefined;
}

function SvgEyePair({
  eyeStyle,
  expression,
  cx,
  cy,
  spacing,
  scale,
  ink,

  blinkPhase,
}: {
  readonly eyeStyle: AvatarEyeStyle;
  readonly expression: AvatarEyeExpression;
  readonly cx: number;
  readonly cy: number;
  readonly spacing: number;
  readonly scale: number;
  readonly ink: string;

  readonly blinkPhase: number;
}) {
  if (eyeStyle === "none") return null;

  const width = scale * (eyeStyle === "marks" ? 1.5 : eyeStyle === "oval" ? 1.85 : 2.35);
  const height =
    scale *
    (eyeStyle === "sleepy" ? 0.95 : eyeStyle === "dot" || eyeStyle === "pixel" ? 2.35 : 3.1);
  const open =
    expression === "happy"
      ? 0.4
      : expression === "error"
        ? 0.62
        : expression === "working"
          ? 0.76
          : expression === "waiting"
            ? 1.2
            : 1;
  const h = Math.max(0.38, height * open * (1 - blinkPhase));
  return (
    <g
      data-bot-avatar-25d-eyes={eyeStyle}
      data-bot-avatar-25d-expression={expression}
      transform={`translate(${cx} ${cy})`}
    >
      {[-1, 1].map((side) => {
        const arc = eyeStyle === "smile" || (eyeStyle === "wink" && side === 1);
        const flat = eyeStyle === "squint";
        const ry = flat
          ? Math.max(0.35, h * 0.22)
          : eyeStyle === "wink" || eyeStyle === "tired"
            ? h * 0.73
            : h;
        return (
          <g
            key={side}
            transform={`translate(${side * spacing} 0) rotate(${side * (expression === "error" ? 16 : expression === "happy" ? -10 : eyeStyle === "sleepy" ? 12 : 0)})`}
          >
            {eyeStyle === "tired" ? (
              <path
                d={`M${-width * 1.2} ${h} q${width * 1.2} ${h * 0.9} ${width * 2.4} 0`}
                fill="none"
                stroke={svgPalette.shadow}
                strokeWidth={scale * 1.5}
                opacity="0.46"
              />
            ) : null}
            {arc ? (
              <path
                d={`M${-width} 0.5 q${width} ${-h} ${width * 2} 0`}
                fill="none"
                stroke={ink}
                strokeWidth={scale * 1.3}
                strokeLinecap="round"
              />
            ) : (
              <rect
                x={-width}
                y={-ry}
                width={2 * width}
                height={2 * ry}
                rx={eyeStyle === "pixel" ? 0.45 : Math.min(width, ry)}
                fill={ink}
              />
            )}
          </g>
        );
      })}
    </g>
  );
}

function SvgAccessoryLayer({
  accessory,
  cx,
  cy,
  spacing,
  scale,
}: {
  readonly accessory: AvatarAccessoryStyle;
  readonly cx: number;
  readonly cy: number;
  readonly spacing: number;
  readonly scale: number;
}) {
  if (accessory === "none") return null;

  if (accessory === "visor") {
    const lensW = Math.max(spacing * 1.32, 8.2 * scale);
    const lensH = Math.max(5.6 * scale, lensW * 0.72);
    const halfGap = Math.max(1.1 * scale, spacing - lensW * 0.5);
    const rx = Math.min(lensW, lensH) * 0.4;
    return (
      <g
        data-bot-avatar-25d-accessory="visor"
        transform={`translate(${cx.toFixed(2)} ${cy.toFixed(2)})`}
      >
        <rect
          x={-halfGap - lensW + 0.8}
          y={-lensH * 0.42 + 1.2}
          width={lensW}
          height={lensH}
          rx={rx}
          fill={svgPalette.shadow}
          opacity="0.22"
        />
        <rect
          x={halfGap + 0.8}
          y={-lensH * 0.42 + 1.2}
          width={lensW}
          height={lensH}
          rx={rx}
          fill={svgPalette.shadow}
          opacity="0.22"
        />
        {[-halfGap - lensW, halfGap].map((lx) => (
          <g key={lx}>
            <rect
              x={lx}
              y={-lensH * 0.5}
              width={lensW}
              height={lensH}
              rx={rx}
              fill={svgPalette.lensTint}
              stroke={svgPalette.frameOuter}
              strokeWidth="1.25"
            />
            <rect
              x={lx}
              y={-lensH * 0.5}
              width={lensW}
              height={lensH}
              rx={rx}
              fill="none"
              stroke={svgPalette.frameStroke}
              strokeWidth="0.55"
            />
            <path
              d={`M ${(lx + lensW * 0.24).toFixed(2)} ${(-lensH * 0.34).toFixed(2)} L ${(lx + lensW * 0.1).toFixed(2)} ${(lensH * 0.3).toFixed(2)}`}
              stroke={svgPalette.white}
              strokeOpacity="0.12"
              strokeWidth="1.15"
              strokeLinecap="round"
            />
          </g>
        ))}
        <path
          d={`M ${(-halfGap).toFixed(2)} ${(-lensH * 0.06).toFixed(2)} Q 0 ${(-lensH * 0.24).toFixed(2)} ${halfGap.toFixed(2)} ${(-lensH * 0.06).toFixed(2)}`}
          fill="none"
          stroke={svgPalette.frameStroke}
          strokeWidth="1.25"
          strokeLinecap="round"
        />
      </g>
    );
  }

  if (accessory === "loupe") {
    return (
      <g data-bot-avatar-25d-accessory="loupe" transform="translate(47 45)">
        <path
          d="M3.8 3.8 L8.5 8.5"
          stroke={svgPalette.frameStroke}
          strokeWidth="2.8"
          strokeLinecap="round"
        />
        <circle
          cx="0"
          cy="0"
          r="5.6"
          fill={svgPalette.deepSlate}
          fillOpacity="0.72"
          stroke={svgPalette.frameStroke}
          strokeWidth="1.8"
        />
        <circle cx="-1.5" cy="-1.5" r="1.4" fill={svgPalette.white} opacity="0.72" />
      </g>
    );
  }

  if (accessory === "bolt") {
    return (
      <g data-bot-avatar-25d-accessory="bolt" transform="translate(32 6)">
        <path
          d="M1.4 -4.5 L-4.2 1.2 H0.2 L-1.6 6.2 L4.4 -0.4 H0.4 Z"
          fill={svgPalette.boltGold}
          stroke={svgPalette.deepSlate}
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </g>
    );
  }

  if (accessory === "quill") {
    return (
      <g data-bot-avatar-25d-accessory="quill" transform="translate(48 16) rotate(24)">
        <path
          d="M0 -7 C4.5 -4.5 4 1.5 0 4.5 C-4 1.5 -4.5 -4.5 0 -7 Z"
          fill={svgPalette.quillGold}
          stroke={svgPalette.deepSlate}
          strokeWidth="1.15"
          strokeLinejoin="round"
        />
        <path
          d="M0 -4.8 L0 7.2"
          stroke={svgPalette.deepSlate}
          strokeWidth="1.1"
          strokeLinecap="round"
        />
      </g>
    );
  }

  return (
    <g data-bot-avatar-25d-accessory="code" transform="translate(46 46)">
      <rect
        x="-7.5"
        y="-5.8"
        width="15"
        height="11.6"
        rx="3"
        fill={svgPalette.codeBg}
        stroke={svgPalette.codeBorder}
        strokeWidth="1.4"
      />
      <path
        d="M-3.5 -2 L-0.6 0 L-3.5 2 M1.2 2 H4.2"
        fill="none"
        stroke={svgPalette.codeGlyph}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  );
}

export function BotAvatar25DSvg({
  shape,
  material,
  color,
  customColor,
  eyes = DEFAULT_AVATAR_EYES,
  accessory = DEFAULT_AVATAR_ACCESSORY,
  expression,
  activityState = "idle",
  pixelSize,
  showShadow = true,
  bobY = 0,
  gazeX = 0,
  gazeY = 0,
  blinkPhase = 0,
  shadowScale = 1,
  shadowOpacity = 1,
  className,
}: BotAvatar25DSvgProps) {
  const uid = useId();
  const baseHex = resolveAvatarColorHex(color, customColor);
  const tokens = BOT_AVATAR_MATERIAL_TOKENS[material];
  const anchor = resolveAvatarFaceAnchor(shape);
  const resolvedExpression = expression ?? expressionForActivityState(activityState);
  const contrastMode = resolveEyeContrastMode(material, baseHex, anchor.faceY);
  const eyeInk = contrastMode === "luminous" ? svgPalette.eyeLight : svgPalette.eyeDark;
  const path = SHAPE_PATHS[shape];
  const fillRule = shape === "donut" || shape === "refresh" ? "evenodd" : "nonzero";
  const bodyShiftY = -bobY * 26;

  const eyeShiftX = gazeX * (shape === "refresh" ? 1.2 : shape === "donut" ? 2.4 : 4.2);
  const eyeShiftY = gazeY * (shape === "refresh" || shape === "donut" ? 1.5 : 3.2);
  const faceX = 32 + eyeShiftX;
  const faceY = anchor.svgEyeY + eyeShiftY;
  const visorX = 32;
  const visorY = anchor.svgEyeY;

  const isLightBody = material === "ceramic" || material === "terrazzo";
  const isDarkBody = material === "holographic" || material === "wireframe" || material === "glass";
  const bodyFill =
    material === "terrazzo"
      ? svgPalette.terrazzoBase
      : material === "ceramic"
        ? `url(#${uid}-ceramic)`
        : material === "holographic"
          ? `url(#${uid}-holo)`
          : material === "iridescent"
            ? `url(#${uid}-irid)`
            : `url(#${uid}-body)`;

  const fillOpacity = material === "glass" ? 0.72 : material === "wireframe" ? 0.84 : 1;

  return (
    <svg
      aria-hidden="true"
      data-bot-avatar-3d-fallback="2.5d"
      data-bot-avatar-shape={shape}
      data-bot-avatar-material={material}
      data-bot-avatar-state={activityState}
      data-bot-avatar-eyes={eyes}
      data-bot-avatar-accessory={accessory}
      data-bot-avatar-expression={resolvedExpression}
      className={cn("block shrink-0 overflow-visible", className)}
      width={pixelSize}
      height={pixelSize}
      viewBox="0 0 64 72"
    >
      <defs>
        <radialGradient id={`${uid}-body`} cx="34%" cy="26%" r="72%">
          <stop
            offset="0%"
            stopColor={svgPalette.white}
            stopOpacity={material === "plush" ? "0.42" : "0.52"}
          />
          <stop offset="36%" stopColor={baseHex} stopOpacity="1" />
          <stop
            offset="100%"
            stopColor={svgPalette.deepSlate}
            stopOpacity={isDarkBody ? "0.86" : "0.45"}
          />
        </radialGradient>

        <radialGradient id={`${uid}-ceramic`} cx="35%" cy="24%" r="74%">
          <stop offset="0%" stopColor={svgPalette.white} stopOpacity="0.96" />
          <stop offset="48%" stopColor={baseHex} stopOpacity="0.46" />
          <stop offset="100%" stopColor={baseHex} stopOpacity="0.88" />
        </radialGradient>

        <linearGradient id={`${uid}-irid`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={svgPalette.lavender} />
          <stop offset="45%" stopColor={baseHex} />
          <stop offset="100%" stopColor={svgPalette.cyan} />
        </linearGradient>

        <linearGradient id={`${uid}-holo`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={svgPalette.darkNavy} />
          <stop offset="50%" stopColor={svgPalette.deepSlate} />
          <stop offset="100%" stopColor={svgPalette.slate800} />
        </linearGradient>

        <linearGradient id={`${uid}-holo-rim`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={svgPalette.sky} />
          <stop offset="50%" stopColor={svgPalette.violet} />
          <stop offset="100%" stopColor={svgPalette.pink} />
        </linearGradient>

        <radialGradient id={`${uid}-bounce`} cx="50%" cy="94%" r="55%">
          <stop offset="0%" stopColor={svgPalette.bounce} stopOpacity="0.58" />
          <stop offset="100%" stopColor={svgPalette.bounce} stopOpacity="0" />
        </radialGradient>

        <radialGradient id={`${uid}-shadow`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={svgPalette.shadow} stopOpacity="0.62" />
          <stop offset="60%" stopColor={svgPalette.shadow} stopOpacity="0.24" />
          <stop offset="100%" stopColor={svgPalette.shadow} stopOpacity="0" />
        </radialGradient>

        <clipPath id={`${uid}-clip`}>
          <path d={path} clipRule={fillRule} />
        </clipPath>
      </defs>

      {showShadow ? (
        <ellipse
          cx="32"
          cy="64.5"
          rx={18 * shadowScale}
          ry={4.2 * shadowScale}
          fill={`url(#${uid}-shadow)`}
          opacity={Math.min(1, Math.max(0.25, shadowOpacity * tokens.shadowSoftness * 0.9))}
        />
      ) : null}

      <g transform={`translate(0 ${bodyShiftY.toFixed(2)})`}>
        {material === "spiky" ? (
          <g>
            {SPIKE_ANGLES.map((deg) => (
              <polygon
                key={deg}
                points="32,5 35.5,14 28.5,14"
                fill={baseHex}
                opacity="0.92"
                transform={`rotate(${deg} 32 32)`}
              />
            ))}
          </g>
        ) : null}

        <path
          d={path}
          fill={bodyFill}
          fillRule={fillRule}
          fillOpacity={fillOpacity}
          stroke={
            material === "holographic"
              ? `url(#${uid}-holo-rim)`
              : material === "plush"
                ? svgPalette.plushRim
                : material === "wireframe"
                  ? svgPalette.slate200
                  : svgPalette.white
          }
          strokeOpacity={
            material === "holographic"
              ? 0.92
              : material === "plush"
                ? 0.65
                : material === "glass" || material === "crystal"
                  ? 0.72
                  : 0.24
          }
          strokeWidth={
            material === "plush"
              ? 2.2
              : material === "holographic"
                ? 2.4
                : material === "wireframe"
                  ? 1.5
                  : 1.1
          }
          strokeDasharray={material === "plush" ? "1.6 1.4" : undefined}
          strokeLinecap="round"
        />

        <g clipPath={`url(#${uid}-clip)`}>
          <rect x="0" y="0" width="64" height="64" fill={`url(#${uid}-bounce)`} />

          {material === "glazed" ? (
            <path
              d="M8 8h48v22c-5 5-10-4-16 2-5 5-11-3-16 2-5 4-11-2-16 0Z"
              fill={svgPalette.glazeIcing}
              opacity="0.92"
            />
          ) : null}

          {material === "knitted" ? (
            <g stroke={svgPalette.white} strokeOpacity="0.24" strokeWidth="1.2" fill="none">
              <path d="M10 18h44M10 25h44M10 32h44M10 39h44M10 46h44" strokeDasharray="3 2" />
            </g>
          ) : null}

          {material === "terrazzo" ? (
            <g>
              <polygon points="20,18 25,16 24,22" fill={baseHex} />
              <polygon points="39,20 45,22 41,26" fill={svgPalette.slate800} />
              <polygon points="24,38 30,41 26,45" fill={baseHex} />
              <polygon points="41,38 46,35 45,42" fill={baseHex} opacity="0.7" />
              <polygon points="31,14 35,15 33,19" fill={svgPalette.slate500} />
            </g>
          ) : null}

          {material === "wireframe" ? (
            <g stroke={svgPalette.slate100} strokeOpacity="0.82" strokeWidth="1.15" fill="none">
              <path d="M12 22L28 16L44 20L52 34L38 48L20 46Z" />
              <path d="M28 16L32 32L44 20M32 32L38 48M32 32L20 46M12 22L32 32" />
            </g>
          ) : null}

          {material === "crystal" ? (
            <g fill={svgPalette.white} fillOpacity="0.28">
              <polygon points="32,10 44,24 32,30 20,24" />
              <polygon points="20,24 32,30 24,46 14,34" fillOpacity="0.16" />
              <polygon points="44,24 52,34 40,46 32,30" fillOpacity="0.22" />
            </g>
          ) : null}

          {tokens.clearcoat > 0.2 ? (
            <ellipse
              cx="24"
              cy="20"
              rx={isLightBody ? 9 : 7}
              ry={isLightBody ? 4.5 : 3.2}
              transform="rotate(-24 24 20)"
              fill={svgPalette.white}
              opacity={Math.min(0.85, 0.25 + tokens.clearcoat * 0.55)}
            />
          ) : null}
        </g>

        <SvgEyePair
          eyeStyle={eyes}
          expression={resolvedExpression}
          cx={faceX}
          cy={faceY}
          spacing={anchor.svgEyeSpacing}
          scale={anchor.svgEyeScale}
          ink={eyeInk}

          blinkPhase={blinkPhase}
        />

        <SvgAccessoryLayer
          accessory={accessory}
          cx={visorX}
          cy={visorY}
          spacing={anchor.svgEyeSpacing}
          scale={anchor.svgEyeScale}
        />
      </g>
    </svg>
  );
}
