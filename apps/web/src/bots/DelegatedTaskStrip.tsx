import { useAtomValue } from "@effect/atom-react";
import {
  DELEGATED_TASK_MOUNT_ID,
  type Bot,
  type DelegatedTaskAction,
} from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT } from "gt-react";
import { ArrowRightLeftIcon, PauseIcon, PlayIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { useServerConfigs } from "../state/entities";
import { useAtomCommand } from "../state/use-atom-command";
import { botEnvironment } from "./state";

export function DelegatedTaskStrip({
  environmentId,
  bot,
}: {
  environmentId: EnvironmentId;
  bot: Bot;
}) {
  const gt = useGT();
  const canEdit = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const serverConfig = useServerConfigs().get(environmentId);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [failed, setFailed] = useState(false);

  const explicitMounted =
    serverConfig?.settings.projectSettingsOverrides[bot.homeProjectId]?.plugins?.[
      DELEGATED_TASK_MOUNT_ID
    ];
  const mounted =
    explicitMounted !== undefined
      ? explicitMounted
      : serverConfig !== undefined
        ? true
        : (bot.mail?.mounted ?? true);
  const mail = {
    mounted,
    paused: bot.mail?.paused ?? false,
    tripped: bot.mail?.tripped ?? false,
    undeliveredReports: bot.mail?.undeliveredReports ?? 0,
    ...(bot.mail?.lastUndeliveredReason === undefined
      ? {}
      : { lastUndeliveredReason: bot.mail.lastUndeliveredReason }),
  };
  const disabled = !canEdit || busy;

  const send = async (action: DelegatedTaskAction) => {
    setBusy(true);
    setFailed(false);
    const result = await update({
      environmentId,
      input: { botId: bot.id, patch: { mail: action } },
    });
    setBusy(false);
    setFailed(result._tag === "Failure");
  };

  return (
    <div className="-mt-1 grid gap-1.5 border-b border-border/60 pb-3" data-delegated-task-strip>
      <div className="flex flex-wrap items-center gap-2">
        <ArrowRightLeftIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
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
              {mail.tripped ? gt`Stopped` : mail.paused ? gt`Paused` : gt`Active`}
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
                    {gt`Reset`}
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
            {gt`Off. This Bot can't hand tasks to other Bots.`}
          </span>
        )}
      </div>
      {mail.mounted && mail.tripped ? (
        <p className="text-xs text-destructive-foreground">
          {gt`Delegation is stopped for this Bot. Reset to let it delegate again.`}
        </p>
      ) : mail.mounted && mail.paused ? (
        <p className="text-xs text-muted-foreground">
          {gt`Paused. No new tasks go out, and reports from tasks already handed off wait until you resume.`}
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {gt`Couldn't save. Check the connection and try again.`}
        </p>
      ) : null}
      {mail.undeliveredReports > 0 ? (
        <p className="text-xs text-warning-foreground">
          {gt`${plural(
            { count: mail.undeliveredReports },
            {
              one: part`${{ count: mail.undeliveredReports }} Task Report couldn't reach its conversation.`,
              other: part`${{ count: mail.undeliveredReports }} Task Reports couldn't reach their conversations.`,
            },
          )}`}
          {mail.lastUndeliveredReason ? ` ${mail.lastUndeliveredReason}` : null}
        </p>
      ) : null}
    </div>
  );
}
