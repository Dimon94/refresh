import { useAtomValue } from "@effect/atom-react";
import type { Bot, DelegatedTaskAction, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MailIcon, PauseIcon, PlayIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { useAtomCommand } from "../state/use-atom-command";
import { botEnvironment } from "./state";

export function BotMailStrip({ environmentId, bot }: { environmentId: EnvironmentId; bot: Bot }) {
  const gt = useGT();
  const canEdit = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);

  const mail = bot.mail ?? {
    mounted: false,
    paused: false,
    tripped: false,
    undeliveredReports: 0,
  };
  const disabled = !canEdit || busy;

  const send = async (action: DelegatedTaskAction) => {
    setBusy(true);
    await update({ environmentId, input: { botId: bot.id, patch: { mail: action } } });
    setBusy(false);
  };

  return (
    <div className="-mt-1 grid gap-1.5 border-b border-border/60 pb-3" data-bot-mail-strip>
      <div className="flex flex-wrap items-center gap-2">
        <MailIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
        <span className="text-xs font-medium text-foreground">{gt`Delegated Tasks`}</span>
        <Switch
          aria-label={gt`Delegated Tasks`}
          checked={mail.mounted}
          disabled={disabled}
          onCheckedChange={(mounted) => void send({ action: "setMounted", mounted })}
        />
        {mail.mounted ? (
          <>
            <Badge
              size="sm"
              variant={mail.tripped ? "error" : mail.paused ? "secondary" : "success"}
            >
              {mail.tripped ? gt`Stopped after a timeout` : mail.paused ? gt`Paused` : gt`Active`}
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
                    {gt`Reset lock`}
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
                    disabled={disabled || !mail.tripped}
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
      {mail.mounted && (mail.tripped || mail.paused) ? (
        <p
          className={
            mail.tripped ? "text-xs text-destructive-foreground" : "text-xs text-muted-foreground"
          }
        >
          {mail.tripped
            ? gt`This Bot stopped relaying after a timeout. Reset it to let it message other Bots again.`
            : gt`Relay paused. The Bot stays silent until you resume it.`}
        </p>
      ) : null}
    </div>
  );
}
