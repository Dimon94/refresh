import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  isEmptyBotConversationThread,
  resolveBotActiveThreadId,
} from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  BotId,
  EnvironmentId,
  ThreadId,
  isBotConversationThread,
  type Bot,
  type BotRun,
} from "@t3tools/contracts";
import { isClearComposerCommand } from "@t3tools/shared/composerTrigger";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  PaletteIcon,
  PlusIcon,
  Settings2Icon,
} from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import ChatView from "../components/ChatView";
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
import { Popover, PopoverPopup } from "../components/ui/popover";
import { SidebarInset } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import { isElectron } from "../env";
import { cn, newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";
import { useQuietThreadShells } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { BotAvatar } from "./BotAvatar";
import { LiveBotAvatarCustomizer } from "./BotAvatarCustomizer";
import type { BotAvatarActivityState } from "./botAvatarEngine";
import { botsMessages, runStatusMessages } from "./messages";
import { botEnvironment, openBotDialog } from "./state";

const RUNS_LIMIT = 15;

function isConversationOwnedByBot(botId: BotId, threadId: ThreadId): boolean {
  const prefix = `bot-conversation:${botId}:`;
  return (
    isBotConversationThread(threadId) &&
    threadId.startsWith(prefix) &&
    /^\d+$/.test(threadId.slice(prefix.length))
  );
}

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
  const matchesConversationLink =
    isConversationOwnedByBot(bot.id, selectedThreadId) ||
    links.some((link) => link.threadId === selectedThreadId && link.relation === "conversation");
  const matchesRun = runs.some(
    (run) => run.threadState === "opened" && run.threadId === selectedThreadId,
  );
  const owned = matchesConversationLink || matchesRun;
  const loadingOwnership =
    !owned && (linksResult._tag === "Initial" || runsResult._tag === "Initial");

  const resolvedThreadId = owned ? selectedThreadId : loadingOwnership ? null : activeThreadId;
  const isViewingHistory = owned && resolvedThreadId !== activeThreadId;

  return (
    <BotWorkbenchShell
      bot={bot}
      environmentId={environmentId}
      activeThreadId={activeThreadId}
      viewedThreadId={resolvedThreadId}
      isViewingHistory={isViewingHistory}
      isViewedConversation={matchesConversationLink}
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
  envShells,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  viewedThreadId: ThreadId | null;
  isViewingHistory: boolean;
  isViewedConversation: boolean;
  envShells: ReturnType<typeof useQuietThreadShells>;
}) {
  const [avatarPopoverOpen, setAvatarPopoverOpen] = useState(false);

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
        envShells={envShells}
        avatarPopoverOpen={avatarPopoverOpen}
        onAvatarPopoverOpenChange={setAvatarPopoverOpen}
      />
      {viewedThreadId === null ? (
        <BotDraftStage
          bot={bot}
          environmentId={environmentId}
          onCustomizeAvatar={() => setAvatarPopoverOpen(true)}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ChatView
              environmentId={environmentId}
              threadId={viewedThreadId}
              routeKind="server"
              hideHeader
              hideComposer={isViewingHistory}
            />
          </div>
          {isViewingHistory && (
            <BotHistoryFooter
              bot={bot}
              environmentId={environmentId}
              viewedThreadId={viewedThreadId}
              isConversation={isViewedConversation}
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
  envShells,
  avatarPopoverOpen,
  onAvatarPopoverOpenChange,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  viewedThreadId: ThreadId | null;
  isViewingHistory: boolean;
  envShells: ReturnType<typeof useQuietThreadShells>;
  avatarPopoverOpen: boolean;
  onAvatarPopoverOpenChange: (open: boolean) => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const clearCommand = useAtomCommand(botEnvironment.clearConversation);
  const canClear = useAtomValue(botEnvironment.clearConversation.permissionAtom(environmentId));
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const runningRunsResult = useAtomValue(botEnvironment.runningRuns({ environmentId, input: {} }));
  const activeBackgroundRuns = AsyncResult.isSuccess(runningRunsResult)
    ? runningRunsResult.value.filter(
        (run) =>
          run.botId === bot.id &&
          run.threadState === "opened" &&
          run.threadId !== null &&
          run.threadId !== activeThreadId,
      )
    : [];

  const shellById = new Map(envShells.map((shell) => [shell.id, shell] as const));
  const activeShell = activeThreadId ? shellById.get(activeThreadId) : undefined;
  const headerActivityState: BotAvatarActivityState =
    activeShell && isThreadWorking(activeShell)
      ? activeShell.activityPhase === "tool"
        ? "working"
        : "thinking"
      : "idle";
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
              ref={triggerRef}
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
        <MenuPopup align="start" className="w-72">
          <MenuItem
            disabled={!canClear || clearing || !canStartNewChat}
            onClick={() => void handleNewChat()}
          >
            <PlusIcon />
            <span className="flex-1">{m(botsMessages.newChat)}</span>
            <span className="font-mono text-xs text-muted-foreground">/clear</span>
          </MenuItem>
          <MenuItem
            disabled={!canUpdate}
            onClick={() => {
              setMenuOpen(false);
              onAvatarPopoverOpenChange(true);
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
              botId={bot.id}
              environmentId={environmentId}
              activeThreadId={activeThreadId}
              shellById={shellById}
              onSelectThread={navigateToThread}
            />
          ) : null}
        </MenuPopup>
      </Menu>

      <Popover open={avatarPopoverOpen} onOpenChange={onAvatarPopoverOpenChange}>
        <PopoverPopup anchor={triggerRef} align="start" width="md" padding="compact">
          <div className="grid gap-3" data-bot-avatar-popover={bot.id}>
            <div className="flex items-center gap-2.5">
              <BotAvatar avatar={bot.avatar} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">
                  {m(botsMessages.customizeAvatar)}
                </p>
                <p className="truncate text-xs text-muted-foreground">{bot.name}</p>
              </div>
            </div>
            <LiveBotAvatarCustomizer bot={bot} environmentId={environmentId} />
          </div>
        </PopoverPopup>
      </Popover>

      {isViewingHistory ? (
        <>
          <span aria-hidden className="text-muted-foreground/50">
            /
          </span>
          <span className="min-w-0 max-w-64 truncate text-sm text-muted-foreground">
            {historyTitle}
          </span>
        </>
      ) : activeBackgroundRuns.length > 0 ? (
        <div className="ml-auto flex min-w-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          {activeBackgroundRuns.map((run) => {
            const runThreadId = run.threadId!;
            const runTitle = shellById.get(runThreadId)?.title ?? m(botsMessages.backgroundRuns);
            return (
              <button
                key={run.id}
                type="button"
                data-bot-active-run={run.id}
                onClick={() => navigateToThread(runThreadId)}
                className="inline-flex min-w-0 max-w-64 cursor-pointer items-center gap-1.5 rounded-full border border-info/40 bg-info/10 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-info/15 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
                <span className="shrink-0 text-muted-foreground">{m(botsMessages.runRunning)}</span>
                <span className="min-w-0 truncate">{runTitle}</span>
                <ArrowUpRightIcon className="size-3 shrink-0 text-muted-foreground" />
              </button>
            );
          })}
        </div>
      ) : null}
    </header>
  );
}

function BotWorkbenchMenuHistory({
  botId,
  environmentId,
  activeThreadId,
  shellById,
  onSelectThread,
}: {
  botId: BotId;
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  shellById: ReadonlyMap<ThreadId, ReturnType<typeof useQuietThreadShells>[number]>;
  onSelectThread: (threadId?: ThreadId) => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const linksResult = useAtomValue(botEnvironment.listThreads({ environmentId, input: { botId } }));
  const runsResult = useAtomValue(
    botEnvironment.runs({ environmentId, input: { botId, page: { limit: RUNS_LIMIT } } }),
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
  const runs: readonly BotRun[] = AsyncResult.isSuccess(runsResult) ? runsResult.value : [];
  const timeFormatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  if (conversationLinks.length === 0 && runs.length === 0) {
    return <p className="px-2.5 py-2 text-xs text-muted-foreground">{m(botsMessages.noHistory)}</p>;
  }

  return (
    <>
      {conversationLinks.length > 0 && (
        <MenuGroup>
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
      {runs.length > 0 && (
        <MenuGroup>
          <MenuGroupLabel>{m(botsMessages.backgroundRuns)}</MenuGroupLabel>
          {runs.map((run) => {
            const runThreadId = run.threadState === "opened" ? run.threadId : null;
            return (
              <MenuItem
                key={run.id}
                disabled={runThreadId === null}
                onClick={() => {
                  if (runThreadId) onSelectThread(runThreadId);
                }}
              >
                <span className="min-w-0 flex-1">
                  {m(runStatusMessages[run.outcome.status])}
                  {run.modelAttempts?.map((a) => (
                    <span
                      key={a.phase + ":" + a.memberId}
                      className="block text-xs whitespace-normal wrap-anywhere text-muted-foreground"
                    >
                      {[
                        a.phase,
                        a.selection.instanceId,
                        a.selection.model,
                        ...(a.selection.options ?? [])
                          .filter((o) => o.id === "effort" || o.id === "reasoningEffort")
                          .map((o) => o.value),
                        a.reason ?? a.status,
                      ].join(" · ")}
                    </span>
                  ))}
                  {(run.outcome.status === "skipped_gate" ||
                    run.outcome.status === "skipped_precheck") && (
                    <span className="block text-xs whitespace-normal wrap-anywhere text-muted-foreground">
                      {run.outcome.reason}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {timeFormatter.format(new Date(run.startedAt))}
                </span>
              </MenuItem>
            );
          })}
        </MenuGroup>
      )}
    </>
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

  const sendMessage = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || sending || !canOpen) return;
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
    setSending(false);
    if (!AsyncResult.isSuccess(opened)) {
      toastManager.add({
        type: "error",
        title: m(botsMessages.actionFailed),
        description: thrownErrorMessage(squashAtomCommandFailure(opened), m),
      });
      return;
    }
    setText("");
    appAtomRegistry.refresh(
      botEnvironment.listThreads({ environmentId, input: { botId: bot.id } }),
    );
  };

  const handleSubmit = (event: FormEvent) => {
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
          <BotAvatar avatar={bot.avatar} size="lg" interactive />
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
              disabled={sending || !canOpen}
              onClick={() => void sendMessage(prompt)}
              className="cursor-pointer rounded-full border border-border bg-muted/40 px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
            >
              {prompt}
            </button>
          ))}
        </div>
      </div>
      <form
        onSubmit={handleSubmit}
        className="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 pb-5 pt-2"
      >
        <input
          type="text"
          value={text}
          onChange={(event) => setText(event.target.value)}
          disabled={sending || !canOpen}
          placeholder={gt`Message ${{ name: bot.name }}…`}
          aria-label={gt`Message ${{ name: bot.name }}`}
          className="h-10 min-w-0 flex-1 rounded-xl border border-input bg-background px-3.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
        <Button type="submit" size="sm" disabled={!text.trim() || sending || !canOpen}>
          {m(botsMessages.send)}
        </Button>
      </form>
    </div>
  );
}

function BotHistoryFooter({
  bot,
  environmentId,
  viewedThreadId,
  isConversation,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  viewedThreadId: ThreadId;
  isConversation: boolean;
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

  return (
    <div
      data-bot-history-footer
      className="flex items-center justify-between gap-3 border-t border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground"
    >
      <span>
        {m(isConversation ? botsMessages.viewingHistory : botsMessages.viewingBackgroundRun)}
      </span>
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
