import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  botRunDetails,
  botRunSchedule,
  groupBotRuns,
  isEmptyBotConversationThread,
  resolveBotActiveThreadId,
} from "@t3tools/client-runtime/state/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { BotId, type Bot, type BotRun } from "@t3tools/contracts/bots";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isClearComposerCommand } from "@t3tools/shared/composerTrigger";
import { useNavigate } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, useGT, useLocale, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  HistoryIcon,
  PaletteIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  SendIcon,
  Settings2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, type FormEvent, type KeyboardEvent } from "react";

import ChatView from "../components/ChatView";
import { RelativeTime } from "../components/RelativeTime";
import { Button } from "../components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SidebarInset } from "../components/ui/sidebar";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { isElectron } from "../env";
import { cn, newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";
import { useQuietThreadShells } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { BotAvatar } from "./BotAvatar";

import {
  hasBotLiveStatusStripContent,
  isInteractiveBotViewedShell,
  resolveBotSelectedThreadOwnership,
  resolveBotWorkbenchHeaderActivityState,
  shouldHideBotWorkbenchComposer,
  summarizeBotLiveStatus,
} from "./BotWorkbench.logic";
import { botRunTriggerMessage, botsMessages, runStatusMessages } from "./messages";
import { botEnvironment, openBotDialog } from "./state";
import { BotWakeBreakerResetDialog } from "./BotWakeBreakerStrip";

const RUNS_LIMIT = 15;

export function BotWorkbench({
  environmentId,
  botId,
  selectedThreadId,
}: {
  environmentId: EnvironmentId;
  botId: BotId;
  selectedThreadId: ThreadId | null;
}) {
  const m = useMessages();
  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const allShells = useQuietThreadShells();
  const envShells = allShells.filter((shell) => shell.environmentId === environmentId);

  if (botsResult._tag === "Initial") {
    return (
      <SidebarInset className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-muted-foreground">{m(botsMessages.loading)}</p>
      </SidebarInset>
    );
  }
  if (botsResult._tag === "Failure") {
    return (
      <SidebarInset className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-destructive">{m(botsMessages.loadFailed)}</p>
      </SidebarInset>
    );
  }
  const bot = botsResult.value.find((candidate) => candidate.id === botId);
  if (!bot) {
    return (
      <SidebarInset className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-muted-foreground">{m(botsMessages.botNotFound)}</p>
      </SidebarInset>
    );
  }

  const activeThreadId = resolveBotActiveThreadId(bot, envShells);

  if (selectedThreadId !== null && selectedThreadId !== activeThreadId) {
    return (
      <BotSelectedThreadWorkbench
        bot={bot}
        environmentId={environmentId}
        activeThreadId={activeThreadId}
        selectedThreadId={selectedThreadId}
        envShells={envShells}
      />
    );
  }

  return (
    <BotWorkbenchShell
      bot={bot}
      environmentId={environmentId}
      activeThreadId={activeThreadId}
      viewedThreadId={activeThreadId}
      isViewingHistory={false}
      isViewedConversation={activeThreadId !== null}
      loadingOwnership={false}
      envShells={envShells}
    />
  );
}

function BotSelectedThreadWorkbench({
  bot,
  environmentId,
  activeThreadId,
  selectedThreadId,
  envShells,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  selectedThreadId: ThreadId;
  envShells: ReturnType<typeof useQuietThreadShells>;
}) {
  const linksResult = useAtomValue(
    botEnvironment.listThreads({ environmentId, input: { botId: bot.id } }),
  );
  const runsResult = useAtomValue(
    botEnvironment.runs({ environmentId, input: { botId: bot.id, page: { limit: RUNS_LIMIT } } }),
  );

  const links = AsyncResult.isSuccess(linksResult) ? linksResult.value : [];
  const runs = AsyncResult.isSuccess(runsResult) ? runsResult.value : [];
  const { owned, loadingOwnership, isConversation } = resolveBotSelectedThreadOwnership({
    bot,
    selectedThreadId,
    envShells,
    links,
    runs,
    linksLoading: linksResult._tag === "Initial",
    runsLoading: runsResult._tag === "Initial",
  });

  const resolvedThreadId = owned ? selectedThreadId : loadingOwnership ? null : activeThreadId;
  const isViewingHistory = owned && resolvedThreadId !== activeThreadId;

  return (
    <BotWorkbenchShell
      bot={bot}
      environmentId={environmentId}
      activeThreadId={activeThreadId}
      viewedThreadId={resolvedThreadId}
      isViewingHistory={isViewingHistory}
      isViewedConversation={isConversation}
      loadingOwnership={loadingOwnership}
      envShells={envShells}
    />
  );
}

function BotWorkbenchShell({
  bot,
  environmentId,
  activeThreadId,
  viewedThreadId,
  isViewingHistory,
  isViewedConversation,
  loadingOwnership,
  envShells,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  viewedThreadId: ThreadId | null;
  isViewingHistory: boolean;
  isViewedConversation: boolean;
  loadingOwnership: boolean;
  envShells: ReturnType<typeof useQuietThreadShells>;
}) {
  const m = useMessages();
  const runningRunsResult = useAtomValue(botEnvironment.runningRuns({ environmentId, input: {} }));
  const botRunningRuns = AsyncResult.getOrElse(runningRunsResult, () => []).filter(
    (run) => run.botId === bot.id && run.outcome.status === "running",
  );
  const shellById = new Map(envShells.map((shell) => [shell.id, shell] as const));
  const viewedShell = viewedThreadId === null ? undefined : shellById.get(viewedThreadId);
  const isInteractiveViewed = isInteractiveBotViewedShell(viewedShell);
  const viewedHasRequest = viewedShell !== undefined && resolveThreadRequest(viewedShell) !== null;
  const hideComposer = shouldHideBotWorkbenchComposer({ isViewingHistory, viewedShell });
  const showLiveStatusStrip = hasBotLiveStatusStripContent({
    bot,
    runningRuns: botRunningRuns,
  });

  return (
    <SidebarInset
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-bot-workbench={bot.id}
    >
      <BotWorkbenchHeader
        bot={bot}
        environmentId={environmentId}
        activeThreadId={activeThreadId}
        viewedThreadId={viewedThreadId}
        isViewingHistory={isViewingHistory}
        botRunningRuns={botRunningRuns}
        shellById={shellById}
      />
      {showLiveStatusStrip ? (
        <BotLiveStatusStrip
          bot={bot}
          environmentId={environmentId}
          viewedThreadId={viewedThreadId}
          botRunningRuns={botRunningRuns}
          shellById={shellById}
        />
      ) : null}
      {loadingOwnership ? (
        <div
          data-bot-ownership-loading
          role="status"
          className="flex min-h-0 flex-1 items-center justify-center px-6"
        >
          <p className="text-sm text-muted-foreground">{m(botsMessages.loading)}</p>
        </div>
      ) : viewedThreadId === null ? (
        <BotDraftStage
          bot={bot}
          environmentId={environmentId}
          onCustomizeAvatar={() =>
            openBotDialog("manage", { botId: bot.id, environmentId, tab: "appearance" })
          }
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ChatView
              environmentId={environmentId}
              threadId={viewedThreadId}
              routeKind="server"
              hideHeader
              hideComposer={hideComposer}
            />
          </div>
          {isViewingHistory && (
            <BotHistoryFooter
              bot={bot}
              environmentId={environmentId}
              viewedThreadId={viewedThreadId}
              isConversation={isViewedConversation}
              isInteractive={isInteractiveViewed}
              isWaitingRequest={viewedHasRequest}
            />
          )}
        </div>
      )}
    </SidebarInset>
  );
}

function BotWorkbenchHeader({
  bot,
  environmentId,
  activeThreadId,
  viewedThreadId,
  isViewingHistory,
  botRunningRuns,
  shellById,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  viewedThreadId: ThreadId | null;
  isViewingHistory: boolean;
  botRunningRuns: ReadonlyArray<BotRun>;
  shellById: ReadonlyMap<ThreadId, ReturnType<typeof useQuietThreadShells>[number]>;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [runningNow, setRunningNow] = useState(false);
  const clearCommand = useAtomCommand(botEnvironment.clearConversation);
  const runNowCommand = useAtomCommand(botEnvironment.runNow, { reportFailure: false });
  const canClear = useAtomValue(botEnvironment.clearConversation.permissionAtom(environmentId));
  const canRunNow = useAtomValue(botEnvironment.runNow.permissionAtom(environmentId));
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));

  const activeShell = activeThreadId ? shellById.get(activeThreadId) : undefined;
  const headerActivityState = resolveBotWorkbenchHeaderActivityState({
    activeShell,
    runningRuns: botRunningRuns,
    shellById,
  });
  const viewedShell = viewedThreadId ? shellById.get(viewedThreadId) : undefined;
  const historyTitle = viewedShell?.title ?? viewedThreadId ?? "";
  const canStartNewChat =
    activeThreadId !== null || bot.conversationThreadId !== null || isViewingHistory;

  const navigateToThread = (threadId?: ThreadId) => {
    void navigate({
      to: "/bots/$environmentId/$botId",
      params: { environmentId, botId: bot.id },
      search: threadId ? { threadId } : {},
    });
  };

  const handleNewChat = async () => {
    if (!canClear || clearing) return;
    setClearing(true);
    const result = await clearCommand({
      environmentId,
      input: { botId: bot.id, expectedThreadId: bot.conversationThreadId },
    });
    setClearing(false);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.clearConversationFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    appAtomRegistry.refresh(
      botEnvironment.listThreads({ environmentId, input: { botId: bot.id } }),
    );
    navigateToThread();
  };

  const handleRunNow = async () => {
    if (!canRunNow || runningNow || bot.status !== "enabled") return;
    setRunningNow(true);
    const result = await runNowCommand({
      environmentId,
      input: { botId: bot.id },
    });
    setRunningNow(false);
    if (!AsyncResult.isSuccess(result)) {
      const failure = Cause.findErrorOption(result.cause);
      const isBusy = Option.isSome(failure) && failure.value._tag === "BotBusyError";
      toastManager.add({
        type: isBusy ? "info" : "error",
        title: m(isBusy ? botsMessages.runBusy : botsMessages.runFailed),
        ...(isBusy ? {} : { description: thrownErrorMessage(squashAtomCommandFailure(result), m) }),
      });
      return;
    }
    toastManager.add({ type: "success", title: m(botsMessages.runStarted) });
  };

  return (
    <header
      data-bot-workbench-header
      className={cn(
        "[[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
        isElectron
          ? "drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1.5 border-b border-border bg-background px-3 sm:px-5"
          : "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1.5 border-b border-border bg-background px-4",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
      )}
    >
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <MenuTrigger
          render={
            <button
              type="button"
              data-bot-header-menu-trigger
              aria-label={`${bot.name} · ${m(botsMessages.botActions)}`}
              className="group inline-flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]"
            />
          }
        >
          <BotAvatar avatar={bot.avatar} activityState={headerActivityState} small />
          <span className="truncate">{bot.name}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100" />
        </MenuTrigger>
        <MenuPopup align="start" className="w-80 max-w-[calc(100vw-1rem)]">
          <MenuItem
            disabled={!canClear || clearing || !canStartNewChat}
            onClick={() => void handleNewChat()}
          >
            <PlusIcon />
            <span className="flex-1">{m(botsMessages.newChat)}</span>
            <span className="font-mono text-xs text-muted-foreground">/clear</span>
          </MenuItem>
          <MenuItem
            disabled={!canRunNow || runningNow || bot.status !== "enabled"}
            onClick={() => void handleRunNow()}
          >
            <PlayIcon />
            <span className="flex-1">{m(botsMessages.runNow)}</span>
          </MenuItem>
          <MenuItem
            disabled={!canUpdate}
            onClick={() => {
              setMenuOpen(false);
              openBotDialog("manage", { botId: bot.id, environmentId, tab: "appearance" });
            }}
          >
            <PaletteIcon />
            <span className="flex-1">{m(botsMessages.customizeAvatar)}</span>
            {!canUpdate ? (
              <span className="text-xs text-muted-foreground">
                {m(botsMessages.avatarReadOnlyShort)}
              </span>
            ) : null}
          </MenuItem>
          <MenuItem
            onClick={() =>
              openBotDialog("manage", { botId: bot.id, environmentId, tab: "settings" })
            }
          >
            <Settings2Icon />
            <span>{m(botsMessages.botSettings)}</span>
          </MenuItem>
          <MenuSeparator />
          {menuOpen ? (
            <BotWorkbenchMenuHistory
              bot={bot}
              running={botRunningRuns[0]}
              environmentId={environmentId}
              activeThreadId={activeThreadId}
              shellById={shellById}
              onSelectThread={navigateToThread}
            />
          ) : null}
        </MenuPopup>
      </Menu>

      {isViewingHistory && (
        <>
          <span aria-hidden className="text-muted-foreground/50">
            /
          </span>
          <span className="min-w-0 max-w-64 truncate text-sm text-muted-foreground">
            {historyTitle}
          </span>
        </>
      )}
    </header>
  );
}

function BotLiveStatusStrip({
  bot,
  environmentId,
  viewedThreadId,
  botRunningRuns,
  shellById,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  viewedThreadId: ThreadId | null;
  botRunningRuns: ReadonlyArray<BotRun>;
  shellById: ReadonlyMap<ThreadId, ReturnType<typeof useQuietThreadShells>[number]>;
}) {
  const m = useMessages();
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const canResetBreaker = useAtomValue(
    botEnvironment.resetWakeBreaker.permissionAtom(environmentId),
  );
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const updateBot = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const [stoppingThreadId, setStoppingThreadId] = useState<ThreadId | null>(null);
  const [resettingMail, setResettingMail] = useState(false);
  const [runsPopoverOpen, setRunsPopoverOpen] = useState(false);
  const [alertsPopoverOpen, setAlertsPopoverOpen] = useState(false);
  const [breakerDialogOpen, setBreakerDialogOpen] = useState(false);

  const summary = summarizeBotLiveStatus({ bot, runningRuns: botRunningRuns });
  const breaker = bot.wakeBreaker;
  const hasWakeBreaker = breaker?.trippedAt != null;
  const mailTripped = bot.mail?.tripped === true;
  const undeliveredReports = bot.mail?.undeliveredReports ?? 0;
  const hasMailAlert = mailTripped || undeliveredReports > 0;
  const hasAlerts = summary.alerts.length > 0;

  const breakerStoppedTime = breaker?.trippedAt
    ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
        new Date(breaker.trippedAt),
      )
    : null;
  const breakerDetail =
    breakerStoppedTime !== null
      ? gt`Stopped ${{ time: breakerStoppedTime }}. Topics, webhooks and schedules wait until you reset it, and new delegated tasks to this Bot are refused. You can still message this Bot.`
      : null;

  const triggerLabel = (run: BotRun) => m(botRunTriggerMessage(run.trigger));

  const navigateToRun = (run: BotRun) => {
    const threadId = run.threadState === "opened" ? run.threadId : null;
    if (!threadId) {
      openBotDialog("manage", { botId: bot.id, environmentId, tab: "runs", runId: run.id });
      return;
    }
    void navigate({
      to: "/bots/$environmentId/$botId",
      params: { environmentId, botId: bot.id },
      search: { threadId },
    });
  };

  const openBotSettings = () => {
    setAlertsPopoverOpen(false);
    openBotDialog("manage", { botId: bot.id, environmentId, tab: "settings" });
  };

  const handleStopRun = async (threadId: ThreadId) => {
    if (!canOperateThread || stoppingThreadId === threadId) return;
    setStoppingThreadId(threadId);
    const result = await interruptTurn({ environmentId, input: { threadId } });
    setStoppingThreadId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.stopRunFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const handleResetMail = async () => {
    if (!canUpdate || resettingMail) return;
    setResettingMail(true);
    const result = await updateBot({
      environmentId,
      input: { botId: bot.id, patch: { mail: { action: "reset" } } },
    });
    setResettingMail(false);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.resetDelegatedTasksFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    setAlertsPopoverOpen(false);
  };

  const undeliveredCompactLabel = gt`${plural(
    { count: undeliveredReports },
    {
      one: part`${{ count: undeliveredReports }} report undelivered`,
      other: part`${{ count: undeliveredReports }} reports undelivered`,
    },
  )}`;

  const undeliveredFullLabel = gt`${plural(
    { count: undeliveredReports },
    {
      one: part`${{ count: undeliveredReports }} Task Report couldn't reach its conversation.`,
      other: part`${{ count: undeliveredReports }} Task Reports couldn't reach their conversations.`,
    },
  )}`;

  const compactAlertLabel =
    summary.primaryAlert === "wake_breaker"
      ? m(botsMessages.liveStatusRunsPaused)
      : summary.primaryAlert === "mail_tripped"
        ? m(botsMessages.liveStatusDelegationPaused)
        : summary.primaryAlert === "undelivered_reports"
          ? undeliveredCompactLabel
          : null;

  const alertsPopoverBody = (
    <div className="grid divide-y divide-border/50 text-xs" data-bot-live-alerts-popover>
      {hasWakeBreaker && breaker ? (
        <div className="grid gap-1.5 py-2 first:pt-0.5 last:pb-0.5" data-bot-wake-breaker-detail>
          <div className="flex items-start gap-1.5">
            <TriangleAlertIcon
              className="mt-0.5 size-3.5 shrink-0 text-warning"
              aria-hidden="true"
            />
            <span className="font-medium text-foreground">{gt`Background runs stopped`}</span>
            <span className="ms-auto shrink-0 text-2xs text-muted-foreground tabular-nums">
              {gt`${{ limit: breaker.maxRunsPerHour }}/hr`}
            </span>
          </div>
          {breakerDetail ? (
            <p className="leading-relaxed text-muted-foreground">{breakerDetail}</p>
          ) : null}
          <div className="-ms-1.5 flex items-center gap-1 pt-0.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={!canResetBreaker}
              onClick={() => {
                setAlertsPopoverOpen(false);
                setBreakerDialogOpen(true);
              }}
            >
              <RotateCcwIcon />
              {gt`Reset breaker`}
            </Button>
          </div>
        </div>
      ) : null}
      {hasMailAlert ? (
        <div className="grid gap-1.5 py-2 first:pt-0.5 last:pb-0.5" data-bot-mail-status-strip>
          {mailTripped ? (
            <div className="flex items-start gap-1.5">
              <TriangleAlertIcon
                className="mt-0.5 size-3.5 shrink-0 text-warning"
                aria-hidden="true"
              />
              <span className="font-medium text-foreground">
                {m(botsMessages.delegatedTasksPaused)}
              </span>
            </div>
          ) : null}
          {undeliveredReports > 0 ? (
            <div className="grid gap-1">
              <div className="flex items-start gap-1.5">
                <TriangleAlertIcon
                  className="mt-0.5 size-3.5 shrink-0 text-warning"
                  aria-hidden="true"
                />
                <span className="font-medium text-foreground">{undeliveredFullLabel}</span>
              </div>
              {bot.mail?.lastUndeliveredReason ? (
                <p className="leading-relaxed text-muted-foreground">
                  {bot.mail.lastUndeliveredReason}
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="-ms-1.5 flex items-center gap-1 pt-0.5">
            {mailTripped ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={!canUpdate || resettingMail}
                onClick={() => void handleResetMail()}
              >
                <RotateCcwIcon />
                {m(botsMessages.resetDelegatedTasks)}
              </Button>
            ) : null}
            <Button type="button" size="xs" variant="ghost-muted" onClick={openBotSettings}>
              <Settings2Icon />
              {m(botsMessages.botSettings)}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );

  const primaryRun = summary.primaryRun;
  const primaryThreadId =
    primaryRun && primaryRun.threadState === "opened" ? primaryRun.threadId : null;
  const primaryShell = primaryThreadId !== null ? shellById.get(primaryThreadId) : undefined;
  const primaryTitle =
    primaryShell?.title?.trim() ||
    (primaryRun &&
      (botRunSchedule(primaryRun, bot.schedules)?.prompt.trim() || triggerLabel(primaryRun))) ||
    m(botsMessages.backgroundRuns);
  const primaryIsToolActive = primaryShell?.activityPhase === "tool";

  const alertOnlyTooltip =
    summary.primaryAlert === "wake_breaker"
      ? breakerDetail
      : summary.primaryAlert === "undelivered_reports"
        ? (bot.mail?.lastUndeliveredReason ?? null)
        : null;

  const alertOnlyText =
    summary.primaryAlert === "wake_breaker" && breaker
      ? gt`Background runs stopped · ${{ limit: breaker.maxRunsPerHour }}/hr`
      : summary.primaryAlert === "mail_tripped"
        ? m(botsMessages.delegatedTasksPaused)
        : undeliveredFullLabel;

  return (
    <section
      data-bot-live-status-strip
      aria-label={m(botsMessages.liveStatusAriaLabel)}
      className={cn(
        "flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-background text-xs",
        isElectron ? "px-3 sm:px-5" : "px-4",
      )}
    >
      {primaryRun ? (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-1.5 ps-1.5">
            <span
              aria-hidden="true"
              className={cn(
                "me-0.5 size-1.5 shrink-0 rounded-full ring-2",
                primaryIsToolActive ? "bg-success ring-success/20" : "bg-info ring-info/20",
              )}
            />
            <span
              dir="auto"
              data-bot-live-run={primaryRun.id}
              className="min-w-0 truncate text-foreground/90"
            >
              {primaryTitle}
            </span>
            {summary.extraRunCount > 0 ? (
              <Popover open={runsPopoverOpen} onOpenChange={setRunsPopoverOpen}>
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      data-bot-live-runs-trigger
                      aria-label={gt`${{ count: botRunningRuns.length }} active background runs`}
                      className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded px-1.5 text-2xs font-medium text-muted-foreground tabular-nums transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  <span>+{summary.extraRunCount}</span>
                  <ChevronDownIcon className="size-3 opacity-60" aria-hidden="true" />
                </PopoverTrigger>
                <PopoverPopup align="start" width="md" padding="compact">
                  <div className="grid gap-1" data-bot-live-runs-popover>
                    <div className="flex items-center justify-between px-1 pb-1 text-2xs font-medium text-muted-foreground">
                      <span>{m(botsMessages.backgroundRuns)}</span>
                      <span className="tabular-nums">{botRunningRuns.length}</span>
                    </div>
                    <div className="divide-y divide-border/50">
                      {botRunningRuns.map((run) => {
                        const runThreadId = run.threadState === "opened" ? run.threadId : null;
                        const runShell =
                          runThreadId !== null ? shellById.get(runThreadId) : undefined;
                        const taskTitle =
                          runShell?.title?.trim() ||
                          botRunSchedule(run, bot.schedules)?.prompt.trim() ||
                          triggerLabel(run);
                        const isToolActive = runShell?.activityPhase === "tool";
                        return (
                          <div
                            key={run.id}
                            data-bot-live-run-item={run.id}
                            className="flex items-center gap-2 px-1 py-2 first:pt-1 last:pb-1"
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                "size-1.5 shrink-0 rounded-full ring-2",
                                isToolActive
                                  ? "bg-success ring-success/20"
                                  : "bg-info ring-info/20",
                              )}
                            />
                            <div className="min-w-0 flex-1">
                              <p dir="auto" className="truncate text-xs text-foreground">
                                {taskTitle}
                              </p>
                              <p className="flex items-center gap-1 text-2xs text-muted-foreground tabular-nums">
                                <span className="truncate">{triggerLabel(run)}</span>
                                <span aria-hidden="true" className="opacity-45">
                                  ·
                                </span>
                                <time dateTime={run.startedAt} className="shrink-0">
                                  <RelativeTime timestamp={run.startedAt} />
                                </time>
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-0.5">
                              {runThreadId === null || runThreadId !== viewedThreadId ? (
                                <Button
                                  type="button"
                                  size="micro"
                                  variant="ghost-muted"
                                  onClick={() => {
                                    setRunsPopoverOpen(false);
                                    navigateToRun(run);
                                  }}
                                >
                                  {m(botsMessages.viewRun)}
                                </Button>
                              ) : null}
                              {runThreadId !== null ? (
                                <Button
                                  type="button"
                                  size="micro"
                                  variant="ghost-destructive"
                                  disabled={!canOperateThread || stoppingThreadId === runThreadId}
                                  onClick={() => void handleStopRun(runThreadId)}
                                >
                                  {m(
                                    stoppingThreadId === runThreadId
                                      ? botsMessages.stoppingRun
                                      : botsMessages.stopRun,
                                  )}
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </PopoverPopup>
              </Popover>
            ) : null}
            {!hasAlerts ? (
              <span className="hidden shrink-0 items-center gap-1.5 text-2xs text-muted-foreground/75 tabular-nums md:inline-flex">
                <span aria-hidden="true" className="opacity-45">
                  ·
                </span>
                <span>{triggerLabel(primaryRun)}</span>
                <span aria-hidden="true" className="opacity-45">
                  ·
                </span>
                <time dateTime={primaryRun.startedAt}>
                  <RelativeTime timestamp={primaryRun.startedAt} />
                </time>
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {hasAlerts && compactAlertLabel ? (
              <Popover open={alertsPopoverOpen} onOpenChange={setAlertsPopoverOpen}>
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      data-bot-live-alerts-trigger
                      className="inline-flex h-6 max-w-56 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  <TriangleAlertIcon className="size-3 shrink-0 text-warning" aria-hidden="true" />
                  <span className="truncate">{compactAlertLabel}</span>
                  {summary.extraAlertCount > 0 ? (
                    <span className="shrink-0 text-2xs text-muted-foreground/80 tabular-nums">
                      +{summary.extraAlertCount}
                    </span>
                  ) : null}
                  <ChevronDownIcon className="size-3 shrink-0 opacity-60" aria-hidden="true" />
                </PopoverTrigger>
                <PopoverPopup align="end" width="md" padding="compact">
                  {alertsPopoverBody}
                </PopoverPopup>
              </Popover>
            ) : null}
            {hasAlerts && primaryThreadId !== null ? (
              <span aria-hidden="true" className="mx-0.5 h-3 w-px shrink-0 bg-border/70" />
            ) : null}
            {primaryThreadId === null || primaryThreadId !== viewedThreadId ? (
              <Button
                type="button"
                size="micro"
                variant="ghost-muted"
                onClick={() => navigateToRun(primaryRun)}
              >
                {m(botsMessages.viewRun)}
              </Button>
            ) : null}
            {primaryThreadId !== null ? (
              <Button
                type="button"
                size="micro"
                variant="ghost-destructive"
                disabled={!canOperateThread || stoppingThreadId === primaryThreadId}
                onClick={() => void handleStopRun(primaryThreadId)}
              >
                {m(
                  stoppingThreadId === primaryThreadId
                    ? botsMessages.stoppingRun
                    : botsMessages.stopRun,
                )}
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2 ps-1.5">
            <TriangleAlertIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {alertOnlyTooltip ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      tabIndex={0}
                      className="min-w-0 truncate text-muted-foreground outline-none focus-visible:text-foreground"
                    />
                  }
                >
                  {alertOnlyText}
                </TooltipTrigger>
                <TooltipPopup side="bottom" align="start" className="max-w-xs">
                  {alertOnlyTooltip}
                </TooltipPopup>
              </Tooltip>
            ) : (
              <span className="min-w-0 truncate text-muted-foreground">{alertOnlyText}</span>
            )}
            {summary.extraAlertCount > 0 ? (
              <Popover open={alertsPopoverOpen} onOpenChange={setAlertsPopoverOpen}>
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      data-bot-live-alerts-trigger
                      aria-label={gt`+${{ count: summary.extraAlertCount }} more status alerts`}
                      className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded px-1.5 text-2xs font-medium text-muted-foreground tabular-nums transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  <span>+{summary.extraAlertCount}</span>
                  <ChevronDownIcon className="size-3 opacity-60" aria-hidden="true" />
                </PopoverTrigger>
                <PopoverPopup align="start" width="md" padding="compact">
                  {alertsPopoverBody}
                </PopoverPopup>
              </Popover>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {hasWakeBreaker ? (
              <Button
                type="button"
                size="micro"
                variant="ghost-muted"
                disabled={!canResetBreaker}
                onClick={() => setBreakerDialogOpen(true)}
              >
                {m(botsMessages.resetDelegatedTasks)}
              </Button>
            ) : mailTripped ? (
              <Button
                type="button"
                size="micro"
                variant="ghost-muted"
                disabled={!canUpdate || resettingMail}
                onClick={() => void handleResetMail()}
              >
                {m(botsMessages.resetDelegatedTasks)}
              </Button>
            ) : null}
            <Button type="button" size="micro" variant="ghost-muted" onClick={openBotSettings}>
              {m(botsMessages.settings)}
            </Button>
          </div>
        </>
      )}

      {hasWakeBreaker ? (
        <BotWakeBreakerResetDialog
          environmentId={environmentId}
          botId={bot.id}
          open={breakerDialogOpen}
          onOpenChange={setBreakerDialogOpen}
        />
      ) : null}
    </section>
  );
}

function BotWorkbenchMenuHistory({
  bot,
  running,
  environmentId,
  activeThreadId,
  shellById,
  onSelectThread,
}: {
  bot: Bot;
  running: BotRun | undefined;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  shellById: ReadonlyMap<ThreadId, ReturnType<typeof useQuietThreadShells>[number]>;
  onSelectThread: (threadId?: ThreadId) => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const linksResult = useAtomValue(
    botEnvironment.listThreads({ environmentId, input: { botId: bot.id } }),
  );
  const conversationLinks = (AsyncResult.isSuccess(linksResult) ? linksResult.value : []).filter(
    (link) => {
      if (link.relation !== "conversation") return false;
      const shell = shellById.get(link.threadId);
      if (!shell) return false;
      if (shell.deletedAt !== null) return false;
      return !isEmptyBotConversationThread(shell);
    },
  );
  const timeFormatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <>
      <BotRunMenu bot={bot} environmentId={environmentId} running={running} />
      {conversationLinks.length > 0 && (
        <MenuGroup className="max-h-40 overflow-y-auto">
          <MenuGroupLabel>{m(botsMessages.historySection)}</MenuGroupLabel>
          {conversationLinks.map((link) => {
            const shell = shellById.get(link.threadId);
            const isCurrent = link.threadId === activeThreadId;
            return (
              <MenuItem
                key={link.threadId}
                onClick={() => onSelectThread(isCurrent ? undefined : link.threadId)}
              >
                <span className="min-w-0 flex-1 truncate">{shell?.title ?? link.threadId}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {isCurrent
                    ? m(botsMessages.currentBadge)
                    : timeFormatter.format(new Date(link.at))}
                </span>
              </MenuItem>
            );
          })}
        </MenuGroup>
      )}
    </>
  );
}

function BotRunMenu({
  bot,
  environmentId,
  running,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  running: BotRun | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const locale = useLocale();
  const botId = bot.id;
  const recent = useAtomValue(
    botEnvironment.runs({ environmentId, input: { botId, page: { limit: 51 } } }),
  );
  const pending = useAtomValue(
    botEnvironment.runs({
      environmentId,
      input: { botId, page: { limit: 51, filter: "pending" } },
    }),
  );
  const latest = useAtomValue(
    botEnvironment.runs({ environmentId, input: { botId, page: { limit: 1, filter: "result" } } }),
  );
  const rows = AsyncResult.getOrElse(recent, () => []);
  const failures = AsyncResult.getOrElse(pending, () => []);
  const result = AsyncResult.getOrElse(latest, () => [])[0];
  const checks = groupBotRuns(rows).find(
    (group) => group[0]?.outcome.status === "skipped_precheck",
  );
  const formatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const failed = [recent, pending, latest].some(AsyncResult.isFailure);
  const item = (run: BotRun, group?: readonly BotRun[], filter?: "pending" | "precheck") => {
    const count = group?.length ?? 1;
    const schedule = botRunSchedule(run, bot.schedules);
    const status =
      filter === "pending"
        ? m(botsMessages.homeTabTriage)
        : m(runStatusMessages[run.outcome.status]);
    const detail =
      botRunDetails(run, m) ||
      (filter === "pending" ? m(runStatusMessages[run.outcome.status]) : null);
    const label = schedule?.prompt.trim() || m(botRunTriggerMessage(run.trigger));
    const first = filter === "precheck" ? (group?.at(-1) ?? run) : run;
    return (
      <MenuItem
        onClick={() =>
          openBotDialog("manage", {
            botId,
            environmentId,
            tab: "runs",
            ...(count === 1
              ? { runId: run.id }
              : {
                  runFilter: filter,
                  scheduleId: filter === "precheck" ? schedule?.id : undefined,
                }),
          })
        }
      >
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex flex-wrap items-center justify-between gap-1">
            <span
              className={cn("truncate font-medium", filter === "pending" && "text-destructive")}
            >
              {status}
              {count > 1 && (
                <span className="ms-1 tabular-nums">
                  ×{count.toLocaleString(locale)}
                  {count === 51 ? "+" : ""}
                </span>
              )}
            </span>
            <time dateTime={run.startedAt} className="shrink-0 text-2xs text-muted-foreground">
              {formatter.formatRange(new Date(first.startedAt), new Date(run.startedAt))}
            </time>
          </span>
          <span
            dir="auto"
            className="line-clamp-2 text-xs whitespace-normal text-muted-foreground wrap-anywhere"
          >
            {label}
            {detail ? <> · {detail}</> : null}
          </span>
        </span>
      </MenuItem>
    );
  };
  return (
    <MenuGroup>
      <MenuGroupLabel>{m(botsMessages.backgroundRuns)}</MenuGroupLabel>
      {failures[0] && item(failures[0], failures, "pending")}
      {running && item(running)}
      {result && item(result)}
      {checks?.[0] && item(checks[0], checks, "precheck")}
      {failed ? (
        <MenuItem
          onClick={() => {
            for (const page of [
              { limit: 51 },
              { limit: 51, filter: "pending" as const },
              { limit: 1, filter: "result" as const },
            ])
              appAtomRegistry.refresh(
                botEnvironment.runs({ environmentId, input: { botId, page } }),
              );
          }}
        >
          {m(botsMessages.loadRunsFailed)} · {m(botsMessages.avatarRetry)}
        </MenuItem>
      ) : (
        !rows.length &&
        !running && (
          <p className="px-2 py-1 text-xs text-muted-foreground">
            {m(recent._tag === "Initial" ? botsMessages.loading : botsMessages.noRuns)}
          </p>
        )
      )}
      <MenuItem onClick={() => openBotDialog("manage", { botId, environmentId, tab: "runs" })}>
        <HistoryIcon />
        {gt`Run history`}
      </MenuItem>
    </MenuGroup>
  );
}

function BotDraftStage({
  bot,
  environmentId,
  onCustomizeAvatar,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  onCustomizeAvatar: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [transitioning, setTransitioning] = useState(false);
  const openConversation = useAtomCommand(botEnvironment.openConversation);
  const clearCommand = useAtomCommand(botEnvironment.clearConversation);
  const canOpen = useAtomValue(botEnvironment.openConversation.permissionAtom(environmentId));
  const canClear = useAtomValue(botEnvironment.clearConversation.permissionAtom(environmentId));
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));

  const starters = [
    m(botsMessages.starterSummarize),
    m(botsMessages.starterAttention),
    m(botsMessages.starterPlan),
  ];

  const busy = sending || transitioning;

  const sendMessage = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || busy || !canOpen) return;
    if (isClearComposerCommand(trimmed)) {
      if (bot.conversationThreadId !== null && canClear) {
        setSending(true);
        const cleared = await clearCommand({
          environmentId,
          input: { botId: bot.id, expectedThreadId: bot.conversationThreadId },
        });
        setSending(false);
        if (!AsyncResult.isSuccess(cleared)) {
          toastManager.add({
            type: "error",
            title: m(botsMessages.clearConversationFailed),
            description: thrownErrorMessage(squashAtomCommandFailure(cleared), m),
          });
          return;
        }
        appAtomRegistry.refresh(
          botEnvironment.listThreads({ environmentId, input: { botId: bot.id } }),
        );
      }
      setText("");
      return;
    }
    setSending(true);
    const opened = await openConversation({
      environmentId,
      input: {
        botId: bot.id,
        initialMessage: { messageId: newMessageId(), text: trimmed },
      },
    });
    if (!AsyncResult.isSuccess(opened)) {
      setSending(false);
      toastManager.add({
        type: "error",
        title: m(botsMessages.actionFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(opened), m),
      });
      return;
    }
    setSending(false);
    setTransitioning(true);
    appAtomRegistry.refresh(
      botEnvironment.listThreads({ environmentId, input: { botId: bot.id } }),
    );
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void sendMessage(text);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void sendMessage(text);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-bot-draft-stage={bot.id}>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
        <button
          type="button"
          disabled={!canUpdate}
          aria-label={m(botsMessages.customizeAvatar)}
          data-bot-draft-avatar-trigger
          onClick={onCustomizeAvatar}
          className="cursor-pointer rounded-2xl p-2 transition-colors hover:bg-muted/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent"
        >
          <BotAvatar avatar={bot.avatar} size={88} interactive />
        </button>
        <div className="space-y-1">
          <h1 className="text-lg font-semibold text-foreground">{bot.name}</h1>
          <p className="max-w-md text-sm text-muted-foreground">{m(botsMessages.draftSubtitle)}</p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          {starters.map((prompt) => (
            <button
              key={prompt}
              type="button"
              disabled={busy || !canOpen}
              onClick={() => void sendMessage(prompt)}
              className="cursor-pointer rounded-full border border-border bg-muted/40 px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
            >
              {prompt}
            </button>
          ))}
        </div>
      </div>
      <form onSubmit={handleSubmit} className="mx-auto w-full max-w-3xl px-4 pb-5 pt-2">
        <div className="rounded-xl border border-input bg-background shadow-xs/5 transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40 dark:bg-input/32">
          <Textarea
            unstyled
            rows={2}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={busy || !canOpen}
            placeholder={gt`Message ${{ name: bot.name }}…`}
            aria-label={gt`Message ${{ name: bot.name }}`}
          />
          <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-1.5">
            <span className="text-2xs text-muted-foreground">
              {transitioning
                ? m(botsMessages.startingConversation)
                : sending
                  ? m(botsMessages.sendingMessage)
                  : m(botsMessages.draftComposerHint)}
            </span>
            <Button type="submit" size="xs" disabled={!text.trim() || busy || !canOpen}>
              <SendIcon />
              {m(
                transitioning
                  ? botsMessages.startingConversation
                  : sending
                    ? botsMessages.sendingMessage
                    : botsMessages.send,
              )}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

function BotHistoryFooter({
  bot,
  environmentId,
  viewedThreadId,
  isConversation,
  isInteractive,
  isWaitingRequest,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  viewedThreadId: ThreadId;
  isConversation: boolean;
  isInteractive: boolean;
  isWaitingRequest: boolean;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const [restoring, setRestoring] = useState(false);
  const unsettle = useOrchestrationCommand(
    threadEnvironment.unsettle,
    undefined,
    threadTriagePermitted,
  );

  const returnToCurrent = () => {
    void navigate({
      to: "/bots/$environmentId/$botId",
      params: { environmentId, botId: bot.id },
      search: {},
    });
  };

  const handleContinue = async () => {
    if (restoring || !threadTriagePermitted(environmentId)) return;
    setRestoring(true);
    const result = await unsettle({
      environmentId,
      input: { threadId: viewedThreadId, reason: "user" },
    });
    setRestoring(false);
    if (AsyncResult.isSuccess(result)) {
      toastManager.add({ type: "success", title: m(botsMessages.botRestored) });
      returnToCurrent();
    }
  };

  const footerLabel = isConversation
    ? botsMessages.viewingHistory
    : isWaitingRequest
      ? botsMessages.viewingWaitingBackgroundRun
      : isInteractive
        ? botsMessages.viewingActiveBackgroundRun
        : botsMessages.viewingBackgroundRun;

  return (
    <div
      data-bot-history-footer
      className="flex items-center justify-between gap-3 border-t border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground"
    >
      <span>{m(footerLabel)}</span>
      <div className="flex items-center gap-2">
        {isConversation && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={restoring || !threadTriagePermitted(environmentId)}
            onClick={() => void handleContinue()}
          >
            {m(botsMessages.continueConversation)}
          </Button>
        )}
        <Button type="button" size="xs" variant="ghost" onClick={returnToCurrent}>
          {m(botsMessages.backToCurrent)}
        </Button>
      </div>
    </div>
  );
}
