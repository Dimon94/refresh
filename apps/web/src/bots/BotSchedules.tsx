import { botRunReason } from "@t3tools/client-runtime/state/bots";
import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotId, BotSchedule, BotScheduleEdit } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cron from "effect/Cron";
import * as Result from "effect/Result";
import { useGT, useLocale, useMessages } from "gt-react";
import { CalendarClockIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";

import { SettingsGroup } from "../components/settings/SettingsGroup";
import { SettingsRow } from "../components/settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages, runStatusMessages } from "./messages";
import { botDialog, botEnvironment, openBotDialog } from "./state";

type ScheduleDraft = Pick<BotSchedule, "cron" | "prompt" | "enabled" | "skipIfRunning">;

/** Leaves out enabled, skipIfRunning, precheck and gate, which the server then keeps as stored. */
const unchanged = ({ id, cron, prompt }: BotSchedule): BotScheduleEdit => ({ id, cron, prompt });

export function BotSchedules({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const m = useMessages();
  const locale = useLocale();
  const dialog = useAtomValue(botDialog);
  const focus =
    dialog?.environmentId === environmentId && dialog.botId === bot.id
      ? dialog.scheduleId
      : undefined;
  const selected = bot.schedules.find((s) => s.id === focus);
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const [editing, setEditing] = useState<BotSchedule["id"] | "new" | null>(null);
  const [deleting, setDeleting] = useState<BotSchedule | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

  const save = async (schedules: readonly BotScheduleEdit[]) => {
    const result = await update({
      environmentId,
      input: { botId: bot.id, patch: { schedules } },
    });
    return result._tag !== "Failure";
  };

  return (
    <div className="grid gap-3">
      {bot.schedules.length > 0 ? (
        <SettingsGroup>
          {(selected ? [selected] : bot.schedules).map((schedule) =>
            editing === schedule.id ? (
              <ScheduleForm
                key={schedule.id}
                initial={schedule}
                offersSkipIfRunning={bot.wakeBreaker !== undefined}
                canUpdate={canUpdate}
                onCancel={() => setEditing(null)}
                onSave={async (draft) => {
                  const saved = await save(
                    bot.schedules.map((entry) =>
                      entry.id === schedule.id ? { id: entry.id, ...draft } : unchanged(entry),
                    ),
                  );
                  if (saved) setEditing(null);
                  return saved;
                }}
              />
            ) : (
              <ScheduleRow
                key={schedule.id}
                botId={bot.id}
                botEnabled={bot.status === "enabled"}
                environmentId={environmentId}
                formatter={formatter}
                schedule={schedule}
                canUpdate={canUpdate}
                onEdit={() => setEditing(schedule.id)}
                onDelete={() => {
                  setDeleteFailed(false);
                  setDeleting(schedule);
                }}
              />
            ),
          )}
        </SettingsGroup>
      ) : editing !== "new" ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CalendarClockIcon />
            </EmptyMedia>
            <EmptyTitle>{m(botsMessages.none)}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : null}

      {selected ? null : editing === "new" ? (
        <SettingsGroup>
          <ScheduleForm
            initial={{ cron: "", prompt: "", enabled: true }}
            offersSkipIfRunning={bot.wakeBreaker !== undefined}
            canUpdate={canUpdate}
            onCancel={() => setEditing(null)}
            onSave={async (draft) => {
              const saved = await save([...bot.schedules.map(unchanged), draft]);
              if (saved) setEditing(null);
              return saved;
            }}
          />
        </SettingsGroup>
      ) : (
        <div>
          <Button
            size="sm"
            variant="outline"
            disabled={!canUpdate}
            onClick={() => setEditing("new")}
          >
            <PlusIcon />
            {m(botsMessages.addSchedule)}
          </Button>
        </div>
      )}

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{m(botsMessages.deleteSchedule)}</AlertDialogTitle>
            <AlertDialogDescription>{deleting?.prompt}</AlertDialogDescription>
            {deleteFailed ? (
              <p role="alert" className="text-sm text-destructive">
                {m(botsMessages.scheduleSaveFailed)}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {m(botsMessages.cancel)}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canUpdate || deletePending}
              onClick={async () => {
                setDeletePending(true);
                setDeleteFailed(false);
                const saved = await save(
                  bot.schedules.filter(({ id }) => id !== deleting?.id).map(unchanged),
                );
                setDeletePending(false);
                if (saved) setDeleting(null);
                else setDeleteFailed(true);
              }}
            >
              {m(botsMessages.deleteSchedule)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function ScheduleForm({
  initial,
  offersSkipIfRunning,
  canUpdate,
  onCancel,
  onSave,
}: {
  initial: ScheduleDraft;
  /** False on servers that ignore the setting. */
  offersSkipIfRunning: boolean;
  canUpdate: boolean;
  onCancel: () => void;
  onSave: (draft: ScheduleDraft) => Promise<boolean>;
}) {
  const m = useMessages();
  const id = useId();
  const [cron, setCron] = useState(initial.cron);
  const [prompt, setPrompt] = useState(initial.prompt);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [skipIfRunning, setSkipIfRunning] = useState(initial.skipIfRunning ?? true);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const validCron = Result.isSuccess(Cron.parse(cron.trim()));
  const showCronError = cron.trim() !== "" && !validCron;
  const disabled = !canUpdate || pending;

  return (
    <form
      className="grid gap-3 p-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || !validCron || !prompt.trim()) return;
        setPending(true);
        setFailed(false);
        const saved = await onSave({
          cron: cron.trim(),
          prompt: prompt.trim(),
          enabled,
          ...(offersSkipIfRunning ? { skipIfRunning } : {}),
        });
        setPending(false);
        setFailed(!saved);
      }}
    >
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-cron`}>{m(botsMessages.scheduleCron)}</Label>
        <Input
          id={`${id}-cron`}
          value={cron}
          placeholder="0 9 * * *"
          autoComplete="off"
          spellCheck={false}
          required
          disabled={disabled}
          aria-invalid={showCronError}
          aria-describedby={`${id}-cron-hint`}
          onChange={(event) => setCron(event.target.value)}
        />
        <p
          id={`${id}-cron-hint`}
          role={showCronError ? "alert" : undefined}
          className={showCronError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
        >
          {m(showCronError ? botsMessages.scheduleCronInvalid : botsMessages.scheduleCronHint)}
        </p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-prompt`}>{m(botsMessages.schedulePrompt)}</Label>
        <Textarea
          id={`${id}-prompt`}
          value={prompt}
          required
          disabled={disabled}
          onChange={(event) => setPrompt(event.target.value)}
        />
      </div>
      {offersSkipIfRunning ? (
        <div className="flex items-center gap-2">
          <Switch
            id={`${id}-skip`}
            checked={skipIfRunning}
            disabled={disabled}
            onCheckedChange={setSkipIfRunning}
          />
          <Label htmlFor={`${id}-skip`}>{m(botsMessages.scheduleSkipIfRunning)}</Label>
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <Switch
          id={`${id}-enabled`}
          checked={enabled}
          disabled={disabled}
          onCheckedChange={setEnabled}
        />
        <Label htmlFor={`${id}-enabled`}>{m(botsMessages.enabled)}</Label>
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {m(botsMessages.scheduleSaveFailed)}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
          {m(botsMessages.cancel)}
        </Button>
        <Button type="submit" size="sm" disabled={disabled || !validCron || !prompt.trim()}>
          {m(botsMessages.save)}
        </Button>
      </div>
    </form>
  );
}

function ScheduleRow({
  botId,
  botEnabled,
  environmentId,
  formatter,
  schedule,
  canUpdate,
  onEdit,
  onDelete,
}: {
  botId: BotId;
  botEnabled: boolean;
  environmentId: EnvironmentId;
  formatter: Intl.DateTimeFormat;
  schedule: BotSchedule;
  canUpdate: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const m = useMessages();
  const promptId = useId();
  const gt = useGT();
  const last = schedule.lastResult;
  const canToggle = useAtomValue(botEnvironment.setScheduleEnabled.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setScheduleEnabled, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const toggle = async (enabled: boolean) => {
    setPending(true);
    setFailed(false);
    const result = await setEnabled({
      environmentId,
      input: { botId, scheduleId: schedule.id, enabled },
    });
    setPending(false);
    setFailed(result._tag === "Failure");
  };

  return (
    <SettingsRow
      title={
        <span id={promptId} className="wrap-break-word">
          {schedule.prompt}
        </span>
      }
      description={
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" size="sm">
            <span className="font-mono">{schedule.cron}</span>
          </Badge>
          {botEnabled && schedule.enabled && schedule.nextDueAt ? (
            <span>
              {m(botsMessages.nextDue)} ·{" "}
              <time dateTime={schedule.nextDueAt}>
                {formatter.format(new Date(schedule.nextDueAt))}
              </time>
            </span>
          ) : null}
        </span>
      }
      status={
        <div className="grid gap-1">
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>{m(botsMessages.scheduleLastResult)}:</span>
            {schedule.lastResult == null ? (
              <span>{m(botsMessages.none)}</span>
            ) : (
              <Badge
                variant={
                  schedule.lastResult.status === "succeeded"
                    ? "success"
                    : schedule.lastResult.status === "running"
                      ? "info"
                      : schedule.lastResult.status === "errored" ||
                          schedule.lastResult.status === "timed_out"
                        ? "error"
                        : "secondary"
                }
                size="sm"
              >
                {schedule.lastResult.status === "skipped"
                  ? m(botsMessages.scheduleSkippedBusy)
                  : m(runStatusMessages[schedule.lastResult.status])}
              </Badge>
            )}
            {schedule.lastResult &&
            "runId" in schedule.lastResult &&
            "reason" in schedule.lastResult ? (
              <span className="wrap-anywhere">{botRunReason(schedule.lastResult.reason, m)}</span>
            ) : null}
          </span>
          <span className="flex flex-wrap items-center gap-1.5">
            {last && <time dateTime={last.dueAt}>{formatter.format(new Date(last.dueAt))}</time>}
            {last && "runId" in last && (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  openBotDialog("manage", {
                    botId,
                    environmentId,
                    tab: "runs",
                    runId: last.runId,
                    scheduleId: schedule.id,
                  })
                }
              >
                {m(botsMessages.runDetails)}
              </Button>
            )}
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                openBotDialog("manage", {
                  botId,
                  environmentId,
                  tab: "runs",
                  scheduleId: schedule.id,
                })
              }
            >{gt`Run history`}</Button>
          </span>
          {failed ? (
            <p role="alert" className="text-xs text-destructive">
              {m(botsMessages.scheduleSaveFailed)}
            </p>
          ) : null}
        </div>
      }
      control={
        <div className="flex items-center gap-1.5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(botsMessages.editSchedule)}
            aria-describedby={promptId}
            disabled={!canUpdate}
            onClick={onEdit}
          >
            <PencilIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(botsMessages.deleteSchedule)}
            aria-describedby={promptId}
            disabled={!canUpdate}
            onClick={onDelete}
          >
            <Trash2Icon />
          </Button>
          <Switch
            aria-labelledby={promptId}
            checked={schedule.enabled}
            disabled={!canToggle || pending}
            onCheckedChange={(enabled) => void toggle(enabled)}
          />
        </div>
      }
    />
  );
}
