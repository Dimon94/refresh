import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { RefreshCwIcon, ShuffleIcon, PaletteIcon } from "lucide-react";
import { AvatarRunningMotion, AvatarColor, type BotAvatar } from "@t3tools/contracts/bots";
import {
  AVATAR_SHOWCASE_SHAPES,
  AVATAR_LEGACY_EXTRA_SHAPES,
  AVATAR_PALETTE_KEYS,
  AVATAR_MATERIALS,
  AVATAR_ACCESSORIES,
  BOT_AVATAR_COLOR_PALETTE,
  resolveAvatarColorHex,
  resolveEffectiveAvatar,
  type AvatarPaletteKey,
} from "../../../../packages/client-runtime/src/botAvatarMotion";
import { DEFAULT_RUNNING_MOTION } from "../../../../packages/client-runtime/src/botRunningMotion";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { BotAvatar3DCanvas } from "./avatar3d/BotAvatar3DCanvas";
import { BotAvatarEyePicker } from "./avatar3d/BotAvatarEyePicker";
import type { BotAvatarCustomizerProps } from "./BotAvatarCustomizer";
import { botsMessages } from "./messages";

const runningMotions = {
  "orbital-scan": msg("Orbital scan"),
  helix: msg("Helix rise"),
  "holo-grid": msg("Holo grid"),
  charge: msg("Quantum charge"),
  gyro: msg("Orbit cruise"),
  beat: msg("Upbeat bounce"),
  breathe: msg("Soft breathing"),
  none: msg({ context: "Bot running animation" })`None`,
};
const shapes = {
  circle: msg("Sphere"),
  cube: msg("Cube"),
  donut: msg("Donut"),
  pill: msg("Capsule"),
  blob: msg("Blob"),
  drop: msg("Drop"),
  tri: msg("Triangle"),
  cushion: msg("Cushion"),
  star: msg("Star"),
  flower: msg("Flower"),
  crescent: msg("Crescent"),
  twin: msg("Twins"),
  refresh: msg("Refresh rings"),
  pebble: msg("Pebble"),
  cloud: msg("Cloud"),
  ghost: msg("Ghost"),
  cat: msg("Cat"),
  hex: msg("Hexagon"),
  bean: msg("Bean"),
};
const colors = {
  crimson: msg("Crimson"),
  amber: msg("Amber"),
  olive: msg("Olive"),
  emerald: msg("Emerald"),
  teal: msg("Teal"),
  blue: msg("Blue"),
  violet: msg("Violet"),
  magenta: msg("Magenta"),
  pearl: msg("Pearl"),
  "warm-stone": msg("Warm stone"),
  brown: msg("Brown"),
  obsidian: msg("Obsidian"),
};
const materials = {
  clay: msg("Clay"),
  plush: msg("Plush"),
  iridescent: msg("Iridescent"),
  glazed: msg("Glazed"),
  spiky: msg("Spiky"),
  ceramic: msg("Ceramic"),
  knitted: msg("Knitted"),
  glass: msg("Glass"),
  crystal: msg("Crystal"),
  terrazzo: msg("Terrazzo"),
  wireframe: msg("Wireframe"),
  holographic: msg("Holographic"),
};
const states = ["idle", "thinking", "working", "waiting", "done", "error"] as const;
const accessories = {
  none: botsMessages.none,
  visor: botsMessages.accessoryVisor,
  loupe: botsMessages.accessoryLoupe,
  bolt: botsMessages.accessoryBolt,
  quill: botsMessages.accessoryQuill,
  code: botsMessages.accessoryCode,
};
const tile =
  "grid min-w-0 cursor-pointer place-items-center overflow-hidden rounded-xl border border-foreground/10 bg-foreground/[0.035] py-0.5 shadow-xs hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-foreground aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-foreground disabled:cursor-default";
const segment =
  "min-w-0 flex-1 cursor-pointer truncate rounded-full px-1.5 py-1.5 text-xs text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm";
const grid = "grid grid-cols-6 gap-1.5";
function paletteKey(avatar: BotAvatar) {
  const hex = resolveAvatarColorHex(avatar.color, avatar.customColor).toLowerCase();
  return AVATAR_PALETTE_KEYS.find((key) => BOT_AVATAR_COLOR_PALETTE[key] === hex);
}
function withColor(avatar: BotAvatar, key: AvatarPaletteKey): BotAvatar {
  const { customColor: _custom, ...base } = avatar;
  const color = AvatarColor.literals.find((name) => name === key);
  return color ? { ...base, color } : { ...base, customColor: BOT_AVATAR_COLOR_PALETTE[key] };
}
function pick<T>(items: readonly T[]) {
  return items[Math.floor(Math.random() * items.length)]!;
}
export function avatarDescription(avatar: BotAvatar, m: ReturnType<typeof useMessages>) {
  const key = paletteKey(avatar);
  return [
    m(shapes[avatar.shape]),
    key ? m(colors[key]) : resolveAvatarColorHex(avatar.color, avatar.customColor),
    m(materials[avatar.material ?? "plush"]),
  ].join(" · ");
}

export function BotAppearanceStudio({
  value,
  onChange,
  disabled,
  seed,
}: BotAvatarCustomizerProps & { seed?: string }) {
  const gt = useGT();
  const m = useMessages();
  const [activityState, setActivity] = useState<(typeof states)[number]>("idle");
  const [hex, setHex] = useState<string | null>(null);
  const [take, setTake] = useState(0);
  const labels = {
    idle: gt`Idle`,
    thinking: gt`Thinking`,
    working: gt`Working`,
    waiting: gt`Waiting`,
    done: gt`Done`,
    error: gt`Error`,
  };
  const eyeLabels = {
    marks: gt`Marks`,
    dot: gt`Dots`,
    oval: gt`Oval`,
    pixel: gt`Pixel`,
    sleepy: gt`Sleepy`,
    squint: gt`Squint`,
    smile: gt`Smile`,
    wink: gt`Wink`,
    tired: gt`Dark circles`,
    none: gt`Faceless`,
  };
  const mode = value.appearanceMode ?? "fixed";
  const material = value.material ?? "plush";
  const colorKey = paletteKey(value);
  const fill = resolveAvatarColorHex(value.color, value.customColor);
  const preview = { ...value, appearanceMode: "fixed" as const };
  const effective = resolveEffectiveAvatar(value, { activityState, seed: seed ?? "bot" });
  const shapeTile = (shape: BotAvatar["shape"]) => {
    const label = m(shapes[shape]);
    return (
      <button
        key={shape}
        type="button"
        className={tile}
        aria-label={label}
        aria-pressed={value.shape === shape}
        data-avatar-shape={shape}
        onClick={() => onChange({ ...value, shape })}
      >
        <BotAvatar3DCanvas
          {...preview}
          shape={shape}
          size={46}
          eyes="none"
          accessory="none"
          showShadow={false}
          reducedMotion
        />
      </button>
    );
  };
  return (
    <div data-bot-avatar-customizer className="mx-auto grid w-full min-w-0 max-w-md gap-3">
      <div className="relative isolate grid place-items-center overflow-hidden rounded-3xl border border-white/15 bg-black pt-2 text-white shadow-md inset-shadow-sm inset-shadow-white/15">
        <div
          aria-hidden
          className="absolute inset-0 -z-10"
          style={{
            background: `radial-gradient(ellipse at 68% -45%, ${fill}50,transparent 65%),radial-gradient(ellipse at 50% 104%,#ffffff15,transparent 50%),linear-gradient(#1b1b1c,#19191a)`,
          }}
        />
        <div className="pointer-events-none absolute start-3 top-3 z-10 flex max-w-[75%] items-center gap-1.5 rounded-full border border-white/10 bg-black/25 px-2.5 py-1 text-2xs">
          <PaletteIcon className="size-3 shrink-0" />
          <span className="truncate">{avatarDescription({ ...value, ...effective }, m)}</span>
        </div>
        <div className="absolute end-3 top-3 z-10">
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={gt`Randomize appearance`}
            disabled={disabled}
            onClick={() => {
              setHex(null);
              onChange(
                withColor(
                  {
                    ...value,
                    shape: pick(AVATAR_SHOWCASE_SHAPES),
                    material: pick(AVATAR_MATERIALS),
                  },
                  pick(AVATAR_PALETTE_KEYS),
                ),
              );
            }}
          >
            <RefreshCwIcon />
          </Button>
        </div>
        <BotAvatar3DCanvas
          key={take}
          {...value}
          seed={seed ?? "bot"}
          size={166}
          motion={activityState === "working" ? "active" : "once"}
          interactive
          activityState={activityState}
        />
        <div className="mx-3 -mt-2 mb-2 flex w-[94%] rounded-full bg-black/25 p-0.5">
          {states.map((state) => (
            <button
              type="button"
              key={state}
              className="min-w-0 flex-1 cursor-pointer truncate rounded-full px-1 py-1 text-2xs text-white/65 hover:text-white aria-pressed:bg-white/15 aria-pressed:text-white"
              aria-pressed={state === activityState}
              onClick={() => {
                if (state === activityState) setTake((n) => n + 1);
                setActivity(state);
              }}
            >
              {labels[state]}
            </button>
          ))}
        </div>
      </div>
      <fieldset disabled={disabled} className="grid min-w-0 gap-2 disabled:opacity-70">
        <div className="flex rounded-full bg-foreground/5 p-1">
          <button
            type="button"
            className={segment}
            aria-pressed={mode === "auto"}
            onClick={() => onChange({ ...value, appearanceMode: "auto" })}
          >
            <ShuffleIcon className="me-1 inline size-3" />
            {gt`Auto morph`}
          </button>
          <button
            type="button"
            className={segment}
            aria-pressed={mode === "fixed"}
            onClick={() => onChange({ ...value, appearanceMode: "fixed" })}
          >
            <PaletteIcon className="me-1 inline size-3" />
            {gt`Fixed appearance`}
          </button>
        </div>
        <fieldset className="grid min-w-0 grid-cols-4 gap-1.5">
          <legend className="mb-1 text-xs font-medium">{gt`Running animation`}</legend>
          {AvatarRunningMotion.literals.map((item) => (
            <button
              key={item}
              type="button"
              className={tile}
              data-avatar-running-motion={item}
              aria-pressed={(value.runningMotion ?? DEFAULT_RUNNING_MOTION) === item}
              onClick={() => {
                setActivity("working");
                if (item !== (value.runningMotion ?? DEFAULT_RUNNING_MOTION)) {
                  onChange({ ...value, runningMotion: item });
                }
              }}
            >
              <BotAvatar3DCanvas
                {...preview}
                size={46}
                activityState="working"
                runningMotion={item}
                showShadow={false}
                reducedMotion
              />
              <span className="px-1 pb-1 text-center text-2xs leading-tight">
                {m(runningMotions[item])}
              </span>
            </button>
          ))}
        </fieldset>
        <div className="grid gap-1">
          <div className="flex items-center justify-between text-xs font-medium">
            {m(botsMessages.avatarShape)}
            <span className="text-muted-foreground">{m(shapes[value.shape])}</span>
          </div>
          <div className={grid}>{AVATAR_SHOWCASE_SHAPES.map(shapeTile)}</div>
          <details
            open={AVATAR_LEGACY_EXTRA_SHAPES.some((shape) => shape === value.shape) || undefined}
          >
            <summary className="cursor-pointer text-xs text-muted-foreground">{gt`Classic shapes`}</summary>
            <div className="mt-1 grid grid-cols-6 gap-1.5">
              {AVATAR_LEGACY_EXTRA_SHAPES.map(shapeTile)}
            </div>
          </details>
        </div>
        <div className="grid gap-1">
          <div className="flex items-center justify-between text-xs font-medium">
            {m(botsMessages.avatarColor)}
            <div className="flex items-center gap-2 text-muted-foreground">
              {colorKey ? m(colors[colorKey]) : null}
              <Input
                className="w-24"
                aria-label={m(botsMessages.avatarCustomColor)}
                data-avatar-custom-color-input
                value={hex ?? fill}
                maxLength={7}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  const draft = event.target.value;
                  setHex(draft);
                  if (/^#[0-9a-f]{6}$/i.test(draft))
                    onChange({ ...value, customColor: draft.toLowerCase() });
                }}
                onBlur={() => setHex(null)}
              />
            </div>
          </div>
          <div className="flex justify-between px-1">
            {AVATAR_PALETTE_KEYS.map((key) => (
              <button
                type="button"
                key={key}
                data-avatar-color={key}
                aria-label={m(colors[key])}
                aria-pressed={key === colorKey}
                onClick={() => {
                  setHex(null);
                  onChange(withColor(value, key));
                }}
                className="aspect-square w-[6.4%] max-w-6 cursor-pointer rounded-full shadow-md inset-shadow-sm inset-shadow-white/15 hover:ring-1 hover:ring-inset aria-pressed:ring-2 aria-pressed:ring-inset"
                style={{
                  background: `radial-gradient(ellipse at 45% -15%,white,transparent 64%),${BOT_AVATAR_COLOR_PALETTE[key]}`,
                }}
              />
            ))}
          </div>
        </div>
        <div className="flex justify-between text-xs font-medium">
          {gt`Material`}
          <span className="text-muted-foreground">{m(materials[material])}</span>
        </div>
        <div className={grid}>
          {AVATAR_MATERIALS.map((item) => (
            <button
              type="button"
              key={item}
              data-avatar-material={item}
              className={tile}
              aria-pressed={material === item}
              aria-label={m(materials[item])}
              onClick={() => onChange({ ...value, material: item })}
            >
              <BotAvatar3DCanvas
                {...preview}
                material={item}
                size={46}
                eyes="none"
                accessory="none"
                showShadow={false}
                reducedMotion
              />
            </button>
          ))}
        </div>
        <BotAvatarEyePicker
          label={m(botsMessages.avatarEyes)}
          labels={eyeLabels}
          value={value.eyes}
          preview={{
            shape: value.shape,
            material,
            color: value.color,
            ...(value.customColor ? { customColor: value.customColor } : {}),
            size: 54,
          }}
          onChange={(eyes) => onChange({ ...value, eyes })}
        />
        <div className="text-sm font-medium">{m(botsMessages.avatarAccessory)}</div>
        <div className={grid}>
          {AVATAR_ACCESSORIES.map((item) => (
            <button
              type="button"
              key={item}
              className={tile}
              aria-label={m(accessories[item])}
              aria-pressed={(value.accessory ?? "none") === item}
              onClick={() => {
                const { accessory: _old, ...base } = value;
                onChange(item === "none" ? base : { ...base, accessory: item });
              }}
            >
              <BotAvatar3DCanvas
                {...preview}
                accessory={item}
                size={46}
                showShadow={false}
                reducedMotion
              />
            </button>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
