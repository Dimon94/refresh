import { useAtomValue } from "@effect/atom-react";
import {
  AvatarAccessory,
  AvatarColor,
  AvatarEyes,
  AvatarShape,
  type Bot,
  type BotAvatar as BotAvatarContract,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { useAtomCommand } from "../state/use-atom-command";
import {
  BotAvatar,
  BOT_AVATAR_EYES,
  BOT_AVATAR_FILLS,
  BOT_AVATAR_SILHOUETTES,
  resolveBotAvatarFill,
} from "./BotAvatar";
import { botsMessages } from "./messages";
import { botEnvironment } from "./state";

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

const accessoryLabelMessages: Readonly<
  Record<AvatarAccessory, (typeof botsMessages)[keyof typeof botsMessages]>
> = {
  loupe: botsMessages.accessoryLoupe,
  bolt: botsMessages.accessoryBolt,
  visor: botsMessages.accessoryVisor,
  quill: botsMessages.accessoryQuill,
  code: botsMessages.accessoryCode,
};

export interface BotAvatarCustomizerProps {
  value: BotAvatarContract;
  onChange: (next: BotAvatarContract) => void;
  disabled?: boolean;
}

export function BotAvatarCustomizer({
  value,
  onChange,
  disabled = false,
}: BotAvatarCustomizerProps) {
  const m = useMessages();
  const fill = resolveBotAvatarFill(value);
  const isCustomColor = Boolean(value.customColor && HEX_COLOR_PATTERN.test(value.customColor));
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const displayedHex = hexDraft ?? fill;

  const selectPresetColor = (color: AvatarColor) => {
    setHexDraft(null);
    const { customColor: _removed, ...rest } = value;
    onChange({ ...rest, color });
  };

  const selectCustomColor = (hex: string) => {
    const normalized = hex.trim().toLowerCase();
    if (!HEX_COLOR_PATTERN.test(normalized)) return;
    setHexDraft(null);
    onChange({ ...value, customColor: normalized });
  };

  const selectAccessory = (accessory: AvatarAccessory | undefined) => {
    if (accessory === undefined) {
      const { accessory: _removed, ...rest } = value;
      onChange(rest);
      return;
    }
    onChange({ ...value, accessory });
  };

  return (
    <div className="grid gap-3" data-bot-avatar-customizer>
      <div className="grid gap-1.5">
        <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span>{m(botsMessages.avatarColor)}</span>
          <span className="font-mono text-2xs">
            {isCustomColor ? value.customColor : value.color}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {AvatarColor.literals.map((color) => {
            const active = !isCustomColor && value.color === color;
            return (
              <button
                key={color}
                type="button"
                disabled={disabled}
                aria-label={color}
                aria-pressed={active}
                data-avatar-color={color}
                onClick={() => selectPresetColor(color)}
                style={{ backgroundColor: BOT_AVATAR_FILLS[color] }}
                className={cn(
                  "size-5 cursor-pointer rounded-full border-2 border-transparent motion-safe:transition-transform motion-safe:hover:scale-110 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
                  active && "border-foreground",
                )}
              />
            );
          })}
        </div>
        <div className="flex items-center gap-2 pt-0.5">
          <label
            className={cn(
              "relative size-5 shrink-0 cursor-pointer overflow-hidden rounded-full border-2 border-border",
              isCustomColor && "border-foreground",
              disabled && "cursor-not-allowed opacity-40",
            )}
            style={{ backgroundColor: fill }}
          >
            <input
              type="color"
              aria-label={m(botsMessages.avatarCustomColor)}
              data-avatar-custom-color-picker
              value={fill}
              disabled={disabled}
              onChange={(event) => selectCustomColor(event.target.value)}
              className="absolute -inset-1 size-8 cursor-pointer border-0 bg-transparent p-0"
            />
          </label>
          <input
            type="text"
            aria-label={m(botsMessages.avatarCustomColor)}
            data-avatar-custom-color-input
            value={displayedHex}
            maxLength={7}
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => {
              const nextText = event.target.value;
              setHexDraft(nextText);
              if (HEX_COLOR_PATTERN.test(nextText.trim())) {
                selectCustomColor(nextText);
              }
            }}
            onBlur={() => setHexDraft(null)}
            className="h-6.5 w-22 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
          />
          <span className="text-xs text-muted-foreground">{m(botsMessages.avatarCustomColor)}</span>
        </div>
      </div>

      <div className="grid gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          {m(botsMessages.avatarShape)}
        </span>
        <div className="grid grid-cols-6 gap-1">
          {AvatarShape.literals.map((shape) => {
            const active = value.shape === shape;
            return (
              <button
                key={shape}
                type="button"
                disabled={disabled}
                aria-label={shape}
                aria-pressed={active}
                data-avatar-shape={shape}
                onClick={() => onChange({ ...value, shape })}
                className={cn(
                  "flex h-8 cursor-pointer items-center justify-center rounded-md border border-border bg-muted/40 transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
                  active && "border-foreground bg-accent",
                )}
              >
                <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24">
                  <path d={BOT_AVATAR_SILHOUETTES[shape]} fill={fill} />
                </svg>
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          {m(botsMessages.avatarEyes)}
        </span>
        <div className="grid grid-cols-5 gap-1">
          {AvatarEyes.literals.map((eyes) => {
            const active = value.eyes === eyes;
            return (
              <button
                key={eyes}
                type="button"
                disabled={disabled}
                aria-label={eyes}
                aria-pressed={active}
                data-avatar-eyes={eyes}
                onClick={() => onChange({ ...value, eyes })}
                className={cn(
                  "flex h-8 cursor-pointer items-center justify-center rounded-md border border-border bg-muted/40 text-foreground transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
                  active && "border-foreground bg-accent",
                )}
              >
                <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24">
                  <path
                    d={BOT_AVATAR_EYES[eyes]}
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeWidth="2"
                  />
                </svg>
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          {m(botsMessages.avatarAccessory)}
        </span>
        <div className="flex flex-wrap gap-1">
          <button
            type="button"
            disabled={disabled}
            aria-pressed={value.accessory === undefined}
            data-avatar-accessory="none"
            onClick={() => selectAccessory(undefined)}
            className={cn(
              "cursor-pointer rounded-md border border-border bg-muted/40 px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
              value.accessory === undefined && "border-foreground bg-accent",
            )}
          >
            {m(botsMessages.none)}
          </button>
          {AvatarAccessory.literals.map((accessory) => {
            const active = value.accessory === accessory;
            return (
              <button
                key={accessory}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                data-avatar-accessory={accessory}
                onClick={() => selectAccessory(accessory)}
                className={cn(
                  "cursor-pointer rounded-md border border-border bg-muted/40 px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
                  active && "border-foreground bg-accent",
                )}
              >
                {m(accessoryLabelMessages[accessory])}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function LiveBotAvatarCustomizer({
  bot,
  environmentId,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const [optimistic, setOptimistic] = useState<BotAvatarContract | null>(null);
  const [saving, setSaving] = useState(false);
  const [failedAvatar, setFailedAvatar] = useState<BotAvatarContract | null>(null);

  const displayedAvatar = optimistic ?? bot.avatar;

  const saveAvatar = async (next: BotAvatarContract) => {
    if (!canUpdate) return;
    setOptimistic(next);
    setSaving(true);
    setFailedAvatar(null);
    const result = await update({
      environmentId,
      input: { botId: bot.id, patch: { avatar: next } },
    });
    setSaving(false);
    setOptimistic(null);
    if (!AsyncResult.isSuccess(result)) {
      setFailedAvatar(next);
    }
  };

  return (
    <div className="grid gap-3" data-live-bot-avatar-customizer={bot.id}>
      {failedAvatar ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive-foreground"
        >
          <span>{m(botsMessages.avatarSaveFailed)}</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={saving}
            onClick={() => void saveAvatar(failedAvatar)}
          >
            {m(botsMessages.avatarRetry)}
          </Button>
        </div>
      ) : null}
      {!canUpdate ? (
        <p className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
          {m(botsMessages.avatarReadOnly)}
        </p>
      ) : null}
      <BotAvatarCustomizer
        value={displayedAvatar}
        disabled={!canUpdate || saving}
        onChange={(next) => void saveAvatar(next)}
      />
      {canUpdate ? (
        <p className="text-xs text-muted-foreground">
          {m(saving ? botsMessages.avatarSaving : botsMessages.avatarAutoSaveHint)}
        </p>
      ) : null}
    </div>
  );
}

export function BotAvatarField({ value, onChange, disabled = false }: BotAvatarCustomizerProps) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();

  return (
    <div className="grid min-w-0">
      <div className="flex items-center justify-between gap-3 px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">{m(botsMessages.avatar)}</div>
            <p className="truncate text-xs text-muted-foreground">
              {value.shape} · {value.customColor ?? value.color}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <BotAvatar avatar={value} />
          <Button
            type="button"
            size="xs"
            variant={expanded ? "secondary" : "outline"}
            aria-expanded={expanded}
            aria-controls={panelId}
            disabled={disabled}
            onClick={() => setExpanded((current) => !current)}
          >
            {m(expanded ? botsMessages.avatarHide : botsMessages.avatarCustomize)}
          </Button>
        </div>
      </div>
      {expanded ? (
        <div id={panelId} className="border-t border-border/50 bg-muted/20 px-3 py-3 sm:px-4">
          <BotAvatarCustomizer value={value} onChange={onChange} disabled={disabled} />
        </div>
      ) : null}
    </div>
  );
}
