import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotMailAction } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_MAIL_DEFAULT_MAX_ROUNDS } from "@t3tools/contracts/bots";
import { useGT } from "gt-react";
import { MailIcon, PauseIcon, PlayIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { useAtomCommand } from "../state/use-atom-command";
import { botEnvironment } from "./state";

const ROUND_OPTIONS = [1, 3, 5, 10, 15, 20];

export function BotMailStrip({ environmentId, bot }: { environmentId: EnvironmentId; bot: Bot }) {
  const gt = useGT();
  const canEdit = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);

  const mail = bot.mail ?? {
    mounted: false,
    maxRounds: BOT_MAIL_DEFAULT_MAX_ROUNDS,
    usedRounds: 0,
    paused: false,
    tripped: false,
  };
  const disabled = !canEdit || busy;
  const exhausted = mail.usedRounds >= mail.maxRounds;
  const roundOptions = ROUND_OPTIONS.includes(mail.maxRounds)
    ? ROUND_OPTIONS
    : [...ROUND_OPTIONS, mail.maxRounds].sort((a, b) => a - b);

  const send = async (action: BotMailAction) => {
    setBusy(true);
    await update({ environmentId, input: { botId: bot.id, patch: { mail: action } } });
    setBusy(false);
  };

  return (
    <div className="-mt-1 grid gap-1.5 border-b border-border/60 pb-3" data-bot-mail-strip>
      <div className="flex flex-wrap items-center gap-2">
        <MailIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
        <span className="text-xs font-medium text-foreground">{gt`BotMail`}</span>
        <Switch
          aria-label={gt`BotMail`}
          checked={mail.mounted}
          disabled={disabled}
          onCheckedChange={(mounted) => void send({ action: "setMounted", mounted })}
        />
        {mail.mounted ? (
          <>
            <span className="text-xs text-muted-foreground tabular-nums">{mail.usedRounds} /</span>
            <Select
              value={String(mail.maxRounds)}
              disabled={disabled}
              onValueChange={(value) => {
                if (value === null) return;
                void send({ action: "setMaxRounds", maxRounds: Number(value) });
              }}
            >
              <SelectTrigger
                size="xs"
                className="w-auto min-w-0 shrink-0"
                aria-label={gt`Round limit`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {roundOptions.map((rounds) => (
                  <SelectItem key={rounds} value={String(rounds)}>
                    {rounds}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <span className="text-xs text-muted-foreground">{gt`rounds`}</span>
            <Badge
              size="sm"
              variant={
                mail.tripped
                  ? "error"
                  : mail.paused
                    ? "secondary"
                    : exhausted
                      ? "warning"
                      : "success"
              }
            >
              {mail.tripped
                ? gt`Stopped after a timeout`
                : mail.paused
                  ? gt`Paused`
                  : exhausted
                    ? gt`Round limit reached`
                    : gt`Active`}
            </Badge>
            <div className="ms-auto flex items-center gap-1">
              {armed ? (
                <>
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={disabled}
                    onClick={() => {
                      setArmed(false);
                      void send({ action: "reset" });
                    }}
                  >
                    {mail.usedRounds > 0
                      ? gt`Clear ${{ count: mail.usedRounds }} rounds`
                      : gt`Reset lock`}
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Cancel`}
                    disabled={disabled}
                    onClick={() => setArmed(false)}
                  >
                    <XIcon />
                  </Button>
                </>
              ) : (
                <>
                  {!mail.tripped ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => void send({ action: mail.paused ? "resume" : "pause" })}
                    >
                      {mail.paused ? <PlayIcon /> : <PauseIcon />}
                      {mail.paused ? gt`Resume` : gt`Pause`}
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={disabled || (mail.usedRounds === 0 && !mail.tripped)}
                    onClick={() => setArmed(true)}
                  >
                    <RotateCcwIcon />
                    {gt`Reset`}
                  </Button>
                </>
              )}
            </div>
          </>
        ) : (
          <span className="text-xs text-muted-foreground">
            {gt`Off. This Bot can't message other Bots.`}
          </span>
        )}
      </div>
      {mail.mounted && (mail.tripped || exhausted || mail.paused) ? (
        <p
          className={
            mail.tripped
              ? "text-xs text-destructive-foreground"
              : mail.paused
                ? "text-xs text-muted-foreground"
                : "text-xs text-warning-foreground"
          }
        >
          {mail.tripped
            ? gt`This Bot stopped relaying after a timeout. Reset it to let it message other Bots again.`
            : mail.paused
              ? gt`Relay paused. The Bot stays silent until you resume it.`
              : gt`This Bot used up its message rounds. Raise the limit or reset the count.`}
        </p>
      ) : null}
    </div>
  );
}
