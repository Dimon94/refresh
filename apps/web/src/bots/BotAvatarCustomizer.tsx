import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotAvatar as BotAvatarContract } from "@t3tools/contracts/bots";
import { BotAppearanceStudio, avatarDescription } from "./BotAppearanceStudio";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { useAtomCommand } from "../state/use-atom-command";
import { BotAvatar } from "./BotAvatar";
import { botsMessages } from "./messages";
import { botEnvironment } from "./state";

export interface BotAvatarCustomizerProps {
  value: BotAvatarContract;
  onChange: (next: BotAvatarContract) => void;
  disabled?: boolean;
}

export function BotAvatarCustomizer(props: BotAvatarCustomizerProps) {
  return <BotAppearanceStudio {...props} />;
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
  const editable = canUpdate && !bot.avatar.unknownShape;

  const saveAvatar = async (next: BotAvatarContract) => {
    if (!editable) return;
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
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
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
      {!editable ? (
        <p className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
          {m(canUpdate ? botsMessages.avatarUnknownShape : botsMessages.avatarReadOnly)}
        </p>
      ) : null}
      <BotAppearanceStudio
        seed={bot.id}
        value={displayedAvatar}
        disabled={!editable || saving}
        onChange={(next) => void saveAvatar(next)}
      />
      {editable ? (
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

  return (
    <div className="grid min-w-0">
      <div className="flex items-center justify-between gap-3 px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">{m(botsMessages.avatar)}</div>
            <p className="truncate text-xs text-muted-foreground">{avatarDescription(value, m)}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <BotAvatar avatar={value} />
          <Button
            type="button"
            size="xs"
            variant={expanded ? "secondary" : "outline"}
            disabled={disabled}
            onClick={() => setExpanded((current) => !current)}
          >
            {m(expanded ? botsMessages.avatarHide : botsMessages.avatarCustomize)}
          </Button>
        </div>
      </div>
      {expanded ? (
        <div className="border-t border-border/50 bg-muted/20 px-3 py-3 sm:px-4">
          <BotAvatarCustomizer value={value} onChange={onChange} disabled={disabled} />
        </div>
      ) : null}
    </div>
  );
}
