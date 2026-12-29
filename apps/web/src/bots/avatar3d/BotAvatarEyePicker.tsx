import { useId } from "react";
import {
  AVATAR_EYE_STYLES,
  type AvatarEyeStyle,
} from "../../../../../packages/client-runtime/src/botAvatarMotion";
import {
  resolveAvatar3DPixelSize,
  BotAvatar3DCanvas,
  type BotAvatar3DCanvasProps,
} from "./BotAvatar3DCanvas";

export interface BotAvatarEyePickerProps {
  readonly label: string;
  readonly labels: Readonly<Record<AvatarEyeStyle, string>>;
  readonly value: AvatarEyeStyle;
  readonly onChange: (value: AvatarEyeStyle) => void;
  readonly preview: Pick<
    BotAvatar3DCanvasProps,
    "shape" | "color" | "customColor" | "material" | "size" | "pool" | "force25D"
  >;
}

export function BotAvatarEyePicker({
  label,
  labels,
  value,
  onChange,
  preview,
}: BotAvatarEyePickerProps) {
  const name = useId();
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 text-sm font-medium">{label}</legend>
      <div
        className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,var(--eye-size)),1fr))] gap-2"
        style={
          {
            "--eye-size": `${resolveAvatar3DPixelSize(preview.size ?? 72) + 8}px`,
          } as React.CSSProperties
        }
      >
        {AVATAR_EYE_STYLES.map((style) => (
          <label
            key={style}
            className="relative flex cursor-pointer flex-col items-center rounded-xl border border-border pb-2 text-xs has-checked:border-primary has-checked:bg-accent has-focus-visible:ring-inset has-focus-visible:ring-2 has-focus-visible:ring-ring"
          >
            <input
              type="radio"
              name={name}
              value={style}
              checked={value === style}
              onChange={() => onChange(style)}
              className="sr-only"
            />
            <BotAvatar3DCanvas
              {...preview}
              size={preview.size ?? 72}
              eyes={style}
              showShadow={false}
              reducedMotion
            />
            {value === style ? (
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                className="absolute end-2 top-2 size-3.5 text-primary"
              >
                <path
                  d="m3 8 3 3 7-7"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeWidth="1.8"
                  fill="none"
                />
              </svg>
            ) : null}
            <bdi>{labels[style]}</bdi>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
