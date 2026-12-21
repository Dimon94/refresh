import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotId, BotSchedule, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react";
import {
  ActivityIcon,
  BotIcon,
  CalendarClockIcon,
  EllipsisIcon,
  FolderIcon,
  HistoryIcon,
  LayoutTemplateIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  Settings2Icon,
  UnplugIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { RecoveryState } from "../components/RecoveryState";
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
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Separator } from "../components/ui/separator";
import { Switch } from "../components/ui/switch";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
import { BotActivityView } from "./BotActivityView";
import { BotAvatar } from "./BotAvatar";
import { BotHome } from "./BotHome";
import { BotMailStrip } from "./BotMailStrip";
import { BotModelSummary } from "./BotModelField";
import { BotRunList } from "./BotRunList";
import { BotSettingsForm } from "./BotSettingsForm";
import { NewBotForm } from "./NewBotForm";
import { botsMessages, runStatusMessages } from "./messages";
import {
  botDialog,
  botEnvironment,
  closeBotDialog,
  openBotDialog,
  useOpenBotConversation,
  type BotDialogTab,
} from "./state";

export { openBotDialog } from "./state";

const emptyBots: readonly Bot[] = [];

const tabs = [
  ["runs", botsMessages.runs, HistoryIcon],
  ["schedule", botsMessages.schedule, CalendarClockIcon],
  ["home", botsMessages.home, FolderIcon],
  ["settings", botsMessages.settings, Settings2Icon],
] as const;

export function BotManagementDialog() {
  const m = useMessages();
  const state = useAtomValue(botDialog);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const environmentId = state?.environmentId ?? primaryEnvironmentId;
  const view = state?.view;
  const title =
    view === "activity"
      ? botsMessages.activity
      : view === "conversation"
        ? botsMessages.conversation
        : view === "new"
          ? botsMessages.newBot
          : botsMessages.name;
  const popupClassName =
    view === "manage" || view === "conversation"
      ? "sm:max-w-4xl"
      : view === "activity"
        ? "sm:max-w-3xl"
        : view === "new"
          ? "sm:max-w-2xl"
          : undefined;
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) closeBotDialog();
      }}
    >
      <DialogPopup className={popupClassName}>
        <DialogHeader>
          <DialogTitle>{m(title)}</DialogTitle>
          {view === "activity" ? (
            <DialogDescription>{m(botsMessages.activityDescription)}</DialogDescription>
          ) : null}
        </DialogHeader>
        {!environmentId && state ? (
          <DialogPanel>
            <RecoveryState
              size="compact"
              tone="neutral"
              icon={<UnplugIcon />}
              title={m(botsMessages.disconnectedTitle)}
              description={m(botsMessages.disconnectedDescription)}
              primaryAction={
                <Button
                  size="sm"
                  render={<Link to="/settings/connections" onClick={closeBotDialog} />}
                >
                  {m(botsMessages.openConnections)}
                </Button>
              }
              secondaryAction={
                <Button size="sm" variant="outline" onClick={closeBotDialog}>
                  {m(botsMessages.close)}
                </Button>
              }
            />
          </DialogPanel>
        ) : null}
        {environmentId && state && (state.view === "manage" || state.view === "conversation") ? (
          <DialogPanel className="min-h-0">
            <ManageBots
              key={`${state.botId}:${state.tab}:${environmentId}`}
              environmentId={environmentId}
              initialBotId={state.botId}
              initialTab={state.tab}
            />
          </DialogPanel>
        ) : null}
        {environmentId && state?.view === "new" ? (
          <NewBotForm
            key={state.templateId}
            environmentId={environmentId}
            initialTemplateId={state.templateId}
            onCancel={closeBotDialog}
            onCreate={(bot) => openBotDialog("manage", { botId: bot.id, tab: "settings" })}
          />
        ) : null}
        {environmentId && view === "activity" ? (
          <DialogPanel>
            <BotActivityView key={environmentId} environmentId={environmentId} />
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function ManageBots({
  environmentId,
  initialBotId,
  initialTab,
}: {
  environmentId: EnvironmentId;
  initialBotId: BotId | undefined;
  initialTab: BotDialogTab | undefined;
}) {
  const m = useMessages();
  const query = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const bots = AsyncResult.getOrElse(query, () => emptyBots);
  const [botId, setBotId] = useState(initialBotId);
  const selected = bots.find((bot) => bot.id === botId) ?? bots[0];
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  return (
    <div className="grid min-h-0 min-w-0 gap-5 sm:grid-cols-[12.5rem_minmax(0,1fr)]">
      <aside
        className="flex min-w-0 flex-col items-stretch gap-1 sm:border-e sm:border-border/60 sm:pe-3"
        aria-label={m(botsMessages.name)}
      >
        <div className="grid gap-0.5">
          {bots.map((bot) => (
            <Button
              key={bot.id}
              size="sm"
              variant={bot.id === selected?.id ? "secondary" : "ghost"}
              className="w-full justify-start"
              onClick={() => setBotId(bot.id)}
            >
              <BotAvatar avatar={bot.avatar} small />
              <span className="min-w-0 flex-1 truncate text-start">{bot.name}</span>
              <span
                aria-hidden="true"
                className={`size-1.5 shrink-0 rounded-full ${
                  bot.status === "enabled" ? "bg-success" : "bg-muted-foreground/40"
                }`}
              />
            </Button>
          ))}
        </div>
        <Separator className="my-2" />
        <div className="grid gap-0.5">
          <Button
            size="sm"
            variant="ghost"
            className="w-full justify-start"
            disabled={!canCreate}
            onClick={() => openBotDialog("new", { environmentId })}
          >
            <PlusIcon />
            {m(botsMessages.newBot)}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="w-full justify-start"
            onClick={() => openBotDialog("activity", { environmentId })}
          >
            <ActivityIcon />
            {m(botsMessages.activity)}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="w-full justify-start"
            render={<Link to="/settings/bots" onClick={closeBotDialog} />}
          >
            <LayoutTemplateIcon />
            {m(botsMessages.templates)}
          </Button>
        </div>
      </aside>
      {selected ? (
        <BotDetails
          key={selected.id}
          bot={selected}
          environmentId={environmentId}
          initialTab={initialTab}
        />
      ) : query._tag === "Failure" ? (
        <RecoveryState
          size="compact"
          tone="destructive"
          title={m(botsMessages.loadFailed)}
          description={m(botsMessages.loadFailedDescription)}
          primaryAction={
            <Button
              size="sm"
              onClick={() =>
                appAtomRegistry.refresh(botEnvironment.list({ environmentId, input: {} }))
              }
            >
              <RefreshCwIcon />
              {m(botsMessages.retry)}
            </Button>
          }
        />
      ) : (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>
              {m(query._tag === "Initial" ? botsMessages.loading : botsMessages.empty)}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  );
}

function BotDetails({
  bot,
  environmentId,
  initialTab,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  initialTab: BotDialogTab | undefined;
}) {
  const m = useMessages();
  const locale = useLocale();
  const canToggle = useAtomValue(botEnvironment.setEnabled.permissionAtom(environmentId));
  const canRemove = useAtomValue(botEnvironment.remove.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const canRun = useAtomValue(botEnvironment.runNow.permissionAtom(environmentId));
  const runNow = useAtomCommand(botEnvironment.runNow, { reportFailure: false });
  const [tab, setTab] = useState<BotDialogTab>(initialTab ?? "runs");
  const [runPending, setRunPending] = useState(false);
  const [runError, setRunError] = useState<"busy" | "failed" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const conversation = useOpenBotConversation(environmentId);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<"enabled" | "failed" | null>(null);
  const enabled = bot.status === "enabled";
  const statusLabelId = useId();
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    const result = await setEnabled({ environmentId, input: { botId: bot.id, enabled: next } });
    setBusy(false);
    if (result._tag === "Failure") setError("failed");
  };

  return (
    <section className="grid min-w-0 content-start gap-4">
      <header className="flex flex-wrap items-center gap-3 border-b border-border/60 pb-3.5">
        <BotAvatar avatar={bot.avatar} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-base font-semibold text-foreground">{bot.name}</h3>
            <Badge id={statusLabelId} variant={enabled ? "success" : "secondary"} size="sm">
              {m(enabled ? botsMessages.enabled : botsMessages.disabled)}
            </Badge>
          </div>
          <div className="truncate text-xs text-muted-foreground">
            <BotModelSummary bot={bot} environmentId={environmentId} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={!conversation.canOpen || opening}
            onClick={async () => {
              setOpening(true);
              await conversation.open(bot.id, closeBotDialog);
              setOpening(false);
            }}
          >
            <MessageSquareIcon />
            {m(botsMessages.openConversationButton)}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!canRun || runPending}
            onClick={async () => {
              setRunPending(true);
              setRunError(null);
              const result = await runNow({ environmentId, input: { botId: bot.id } });
              setRunPending(false);
              setTab("runs");
              if (result._tag === "Failure") {
                const failure = Cause.findErrorOption(result.cause);
                setRunError(
                  Option.isSome(failure) && failure.value._tag === "BotBusyError"
                    ? "busy"
                    : "failed",
                );
              }
            }}
          >
            <PlayIcon />
            {m(botsMessages.runNow)}
          </Button>
          <Switch
            aria-labelledby={statusLabelId}
            checked={enabled}
            disabled={!canToggle || busy}
            onCheckedChange={(next) => void toggle(next)}
          />
          <Menu>
            <MenuTrigger
              render={
                <Button variant="ghost" size="icon-xs" aria-label={m(botsMessages.botActions)} />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                variant="destructive"
                disabled={!canRemove || busy}
                onClick={() => {
                  setError(enabled ? "enabled" : null);
                  if (!enabled) setConfirm(true);
                }}
              >
                {m(botsMessages.deleteBot)}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </header>

      <BotMailStrip environmentId={environmentId} bot={bot} />

      <div data-bot-management-tabs>
        <ToggleGroup
          aria-label={m(botsMessages.manageBot)}
          value={[tab]}
          onValueChange={(next) => {
            const selected = next[0] as BotDialogTab | undefined;
            if (selected) setTab(selected);
          }}
        >
          {tabs.map(([id, label, Icon]) => (
            <Toggle key={id} value={id} data-bot-tab={id}>
              <Icon className="size-3.5" aria-hidden="true" />
              {m(label)}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>

      {runError ? (
        <p role="alert" className="text-sm text-destructive">
          {m(runError === "busy" ? botsMessages.runBusy : botsMessages.runFailed)}
        </p>
      ) : null}

      {tab === "runs" ? (
        <BotRunList bot={bot} environmentId={environmentId} />
      ) : tab === "schedule" ? (
        bot.schedules.length > 0 ? (
          <SettingsGroup>
            {bot.schedules.map((schedule) => (
              <ScheduleRow
                key={schedule.id}
                botId={bot.id}
                botEnabled={enabled}
                environmentId={environmentId}
                formatter={formatter}
                schedule={schedule}
              />
            ))}
          </SettingsGroup>
        ) : (
          <Empty size="compact">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CalendarClockIcon />
              </EmptyMedia>
              <EmptyTitle>{m(botsMessages.none)}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )
      ) : tab === "home" ? (
        <BotHome bot={bot} environmentId={environmentId} />
      ) : (
        <BotSettingsForm bot={bot} environmentId={environmentId} onNavigate={closeBotDialog} />
      )}

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {m(error === "enabled" ? botsMessages.disableBeforeDelete : botsMessages.saveFailed)}
        </p>
      ) : null}

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {m(botsMessages.deleteBot)} · {bot.name}
            </AlertDialogTitle>
            <AlertDialogDescription>{m(botsMessages.deleteConfirmation)}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {m(botsMessages.cancel)}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canRemove || busy}
              onClick={async () => {
                setBusy(true);
                const result = await remove({ environmentId, input: { botId: bot.id } });
                setBusy(false);
                setConfirm(false);
                if (result._tag === "Failure") {
                  setError("failed");
                }
              }}
            >
              {m(botsMessages.deleteBot)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}

function ScheduleRow({
  botId,
  botEnabled,
  environmentId,
  formatter,
  schedule,
}: {
  botId: BotId;
  botEnabled: boolean;
  environmentId: EnvironmentId;
  formatter: Intl.DateTimeFormat;
  schedule: BotSchedule;
}) {
  const m = useMessages();
  const promptId = useId();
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
              <span className="wrap-anywhere">{schedule.lastResult.reason}</span>
            ) : null}
          </span>
          {failed ? (
            <p role="alert" className="text-xs text-destructive">
              {m(botsMessages.scheduleSaveFailed)}
            </p>
          ) : null}
        </div>
      }
      control={
        <Switch
          aria-labelledby={promptId}
          checked={schedule.enabled}
          disabled={!canToggle || pending}
          onCheckedChange={(enabled) => void toggle(enabled)}
        />
      }
    />
  );
}
