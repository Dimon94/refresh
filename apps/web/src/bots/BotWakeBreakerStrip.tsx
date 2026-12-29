import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotId } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useLocale } from "gt-react";
import { RotateCcwIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useAtomCommand } from "../state/use-atom-command";
import { botEnvironment } from "./state";

export function BotWakeBreakerResetDialog({
  environmentId,
  botId,
  open,
  onOpenChange,
}: {
  environmentId: EnvironmentId;
  botId: BotId;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const canReset = useAtomValue(botEnvironment.resetWakeBreaker.permissionAtom(environmentId));
  const reset = useAtomCommand(botEnvironment.resetWakeBreaker, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) setFailed(false);
    onOpenChange(nextOpen);
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Reset the hourly breaker?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {gt`Background runs resume and the hourly count restarts from zero. If this Bot was looping, check its recent runs first.`}
          </AlertDialogDescription>
          {failed ? (
            <p role="alert" className="text-sm text-destructive">
              {gt`Could not reset the breaker.`}
            </p>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
          <Button
            disabled={!canReset || busy}
            onClick={async () => {
              setBusy(true);
              setFailed(false);
              const result = await reset({ environmentId, input: { botId } });
              setBusy(false);
              if (result._tag === "Failure") setFailed(true);
              else onOpenChange(false);
            }}
          >
            {gt`Reset and resume`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function BotWakeBreakerStrip({
  environmentId,
  bot,
}: {
  environmentId: EnvironmentId;
  bot: Bot;
}) {
  const gt = useGT();
  const locale = useLocale();
  const canReset = useAtomValue(botEnvironment.resetWakeBreaker.permissionAtom(environmentId));
  const [confirming, setConfirming] = useState(false);

  const breaker = bot.wakeBreaker;
  if (!breaker?.trippedAt) return null;
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(breaker.trippedAt),
  );

  return (
    <div className="grid gap-1.5 border-b border-border/60 pb-3" data-bot-wake-breaker-strip>
      <div className="flex flex-wrap items-center gap-2">
        <TriangleAlertIcon className="size-3.5 text-destructive-foreground" aria-hidden="true" />
        <span className="text-xs font-medium text-foreground">{gt`Background runs stopped`}</span>
        <Badge size="sm" variant="error">
          {gt`Limit of ${{ limit: breaker.maxRunsPerHour }} per hour reached`}
        </Badge>
        <Button
          className="ms-auto"
          size="xs"
          variant="outline"
          disabled={!canReset}
          onClick={() => setConfirming(true)}
        >
          <RotateCcwIcon />
          {gt`Reset breaker`}
        </Button>
      </div>
      <p className="text-xs text-destructive-foreground">
        {gt`Stopped ${{ time }}. Topics, webhooks and schedules wait until you reset it, and new delegated tasks to this Bot are refused. You can still message this Bot.`}
      </p>

      <BotWakeBreakerResetDialog
        environmentId={environmentId}
        botId={bot.id}
        open={confirming}
        onOpenChange={setConfirming}
      />
    </div>
  );
}
