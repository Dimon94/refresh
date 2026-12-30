import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { ArchiveIcon, PlayIcon, PinIcon, PinOffIcon } from "lucide-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useAtomCommand } from "../state/use-atom-command";
import { toastManager } from "../components/ui/toast";
import {
  Dialog,
  DialogHeader,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../components/ui/dialog";
import { botEnvironment } from "./state";
import { useAtomValue } from "@effect/atom-react";
import {
  presenceToAvatarProps,
  presenceToAvatarState,
  projectBotPresence,
  resolveBotOpenThreadId,
  resolvePinnedBotCardModel,
  type BotPresenceEntry,
  type BotPresenceProjection,
  type BotPresenceThreadShell,
  type BotTodoKind,
} from "@t3tools/client-runtime/state/bots";
import type { Bot, BotGroup, BotId, BotRun } from "@t3tools/contracts/bots";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, useLocale, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EllipsisIcon,
  HomeIcon,
  LayoutGridIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  TerminalIcon,
} from "lucide-react";
import { createPortal } from "react-dom";
import { useId, useLayoutEffect, useRef, useState } from "react";

import {
  CircleAlertFilledIcon,
  CircleCheckFilledIcon,
  ShieldAlertFilledIcon,
} from "../components/Icons";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import { Popover, PopoverPopup } from "../components/ui/popover";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../components/ui/tabs";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "~/lib/utils";
import { BotAvatar3DCanvas } from "./avatar3d/BotAvatar3DCanvas";
import { BotAvatar } from "./BotAvatar";
import { botsMessages } from "./messages";
import {
  openBotBoardDialog,
  openBotDialog,
  openBotGroupDialog,
  primaryPendingBadgeCountAtom,
  useOpenBotConversation,
} from "./state";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useUiStateStore } from "../uiStateStore";
import { useAttentionThreads } from "./useAttentionThreads";

type RosterFilter = "all" | "running" | "idle";

export function SidebarBotInbox() {
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const selected = useLocation({ select: ({ pathname }) => pathname === "/" });
  const attentionThreads = useAttentionThreads(useAtomValue(primaryEnvironmentIdAtom));
  const pendingCount = useAtomValue(primaryPendingBadgeCountAtom) + attentionThreads.length;
  return (
    <SidebarMenu className="mt-2" data-sidebar-inbox>
      <SidebarMenuItem>
        <SidebarMenuButton
          aria-current={selected ? "page" : undefined}
          isActive={selected}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            void navigate({ to: "/" });
          }}
        >
          <HomeIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <span>{m(botsMessages.homeDesk)}</span>
          {pendingCount > 0 && (
            <span className="ml-auto rounded-md bg-accent px-1.5 text-xs tabular-nums">
              {" "}
              {pendingCount}
            </span>
          )}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function renderTodoStatusIcon(kind: BotTodoKind) {
  switch (kind) {
    case "waiting":
      return <ShieldAlertFilledIcon className="size-3.5 shrink-0 text-warning" />;
    case "error":
      return <CircleAlertFilledIcon className="size-3.5 shrink-0 text-destructive" />;
    case "unseen":
      return <CircleCheckFilledIcon className="size-3.5 shrink-0 text-success" />;
  }
}

export function SidebarBotsDock({
  bots,
  groups,
  shells,
  runningRuns,
  projection: suppliedProjection,
  environmentId,
  activeBotId,
  activeGroupId,
  activeThreadId,
  jumpLabelByBotId,
  listHost,
}: {
  bots: ReadonlyArray<Bot>;
  groups?: ReadonlyArray<BotGroup>;
  shells: ReadonlyArray<BotPresenceThreadShell>;
  projection?: BotPresenceProjection;
  runningRuns?: ReadonlyArray<Pick<BotRun, "botId" | "threadId" | "startedAt" | "outcome">>;
  environmentId: EnvironmentId;
  activeBotId: string | null;
  activeGroupId?: string | null;
  activeThreadId: ThreadId | null;
  jumpLabelByBotId?: ReadonlyMap<BotId, string>;
  listHost?: HTMLUListElement | null;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const conversation = useOpenBotConversation(environmentId);
  const [rosterOpen, setRosterOpen] = useState(false);
  const [rosterFilter, setRosterFilter] = useState<RosterFilter>("all");
  const [rosterQuery, setRosterQuery] = useState("");
  const rosterHeadingId = useId();
  const [todosExpanded, setTodosExpanded] = useState(false);
  const [menuId, setMenuId] = useState<BotGroup["id"] | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<BotGroup | null>(null);
  const archive = useAtomCommand(botEnvironment.groups.archive);
  const canArchive = useAtomValue(botEnvironment.groups.archive.permissionAtom(environmentId));
  async function archiveSelected() {
    if (!archiveTarget || !canArchive) return;
    setArchiveTarget(null);
    const result = await archive({ environmentId, input: { groupId: archiveTarget.id } });
    if (!AsyncResult.isSuccess(result))
      toastManager.add({ type: "error", title: m(botsMessages.groupArchiveFailed) });
  }
  const [groupsExpanded, setGroupsExpanded] = useState(false);
  const [clearingBotId, setClearingBotId] = useState<BotId | null>(null);
  const [botContextMenu, setBotContextMenu] = useState<{
    readonly bot: Bot;
    readonly anchor: HTMLElement;
  } | null>(null);
  const { canRunNow, runningNowBotId, triggerRunNow } = useBotRunNow(environmentId);
  const containerRef = useRef<HTMLLIElement | null>(null);
  const dockAnchorRef = useRef<HTMLDivElement | null>(null);
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());

  const projection =
    suppliedProjection ??
    projectBotPresence({
      bots,
      shells,
      ...(runningRuns ? { runningRuns } : {}),
      resolveMessage: m,
    });

  const openBotContextMenu = (bot: Bot, anchor: HTMLElement) => {
    setBotContextMenu({ bot, anchor });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- FLIP reads post-layout DOM rects and drives Web Animations API across zone moves.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const elements = [
      ...container.querySelectorAll<HTMLElement>("[data-flip-bot]"),
      ...(listHost
        ? (dockAnchorRef.current?.querySelectorAll<HTMLElement>("[data-flip-bot]") ?? [])
        : []),
    ];
    const nextRects = new Map<string, DOMRect>();
    for (const el of elements) {
      const key = el.dataset.flipBot;
      if (key) nextRects.set(key, el.getBoundingClientRect());
    }
    if (!prefersReducedMotion() && prevRectsRef.current.size > 0) {
      for (const el of elements) {
        const key = el.dataset.flipBot;
        if (!key) continue;
        const prev = prevRectsRef.current.get(key);
        const next = nextRects.get(key);
        if (!prev || !next) continue;
        const dx = prev.left - next.left;
        const dy = prev.top - next.top;
        const sx = prev.width / Math.max(1, next.width);
        const sy = prev.height / Math.max(1, next.height);
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.02) continue;
        if (typeof el.animate === "function") {
          el.animate(
            [
              {
                transformOrigin: "top left",
                transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
                opacity: 0.72,
              },
              {
                transformOrigin: "top left",
                transform: "translate(0, 0) scale(1, 1)",
                opacity: 1,
              },
            ],
            { duration: 300, easing: "cubic-bezier(0.22, 1.12, 0.36, 1)" },
          );
        }
      }
    }
    prevRectsRef.current = nextRects;
  });

  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  const isBotSelected = (bot: Bot) =>
    activeBotId === bot.id ||
    (activeThreadId !== null && bot.conversationThreadId === activeThreadId);

  const openBot = (entry: BotPresenceEntry) => {
    const { bot } = entry;
    if (!conversation.canOpen || clearingBotId === bot.id) return;
    setRosterOpen(false);
    const targetThreadId = resolveBotOpenThreadId(entry, shells);
    if (targetThreadId !== null && targetThreadId !== bot.conversationThreadId) {
      void conversation.openThread(bot.id, targetThreadId, closeMobile);
      return;
    }
    void conversation.open(bot.id, closeMobile);
  };

  const openRosterWithFilter = (filter: RosterFilter) => {
    setRosterFilter(filter);
    setRosterQuery("");
    setRosterOpen(true);
  };

  const normalizedQuery = rosterQuery.trim().toLowerCase();
  const rosterEntries: ReadonlyArray<BotPresenceEntry> = bots.flatMap((bot) => {
    const entry = projection.byBotId.get(bot.id);
    if (!entry) return [];
    if (rosterFilter === "running" && entry.bucket !== "running") return [];
    if (rosterFilter === "idle" && entry.bucket !== "idle") return [];
    if (normalizedQuery && !bot.name.toLowerCase().includes(normalizedQuery)) return [];
    return [entry];
  });

  const visibleTodos = todosExpanded ? projection.todos.all : projection.todos.visible;

  // Only the status strip moves into the header. Triage and groups stay in the scrolling list.
  const dock = (
    <div className={listHost === undefined ? undefined : "mt-1.5 px-1"}>
      <div
        ref={dockAnchorRef}
        data-sidebar-bots-dock
        aria-label={m(botsMessages.dockAriaLabel)}
        className="flex min-h-9 min-w-0 items-center justify-between gap-1 overflow-hidden rounded-lg border border-sidebar-border/70 bg-sidebar-row-hover/60 px-0.5 py-1"
      >
        <div data-bot-running-stage className="flex min-w-0 flex-nowrap items-center gap-0.5">
          {projection.running.total === 0 ? (
            <span className="truncate pl-1 text-2xs text-sidebar-muted-foreground/60">
              {m(botsMessages.dockNoRunning)}
            </span>
          ) : (
            <>
              {projection.running.visible.map((entry) => {
                const phaseText =
                  entry.activityPhase === "tool"
                    ? m(botsMessages.dockRunningPhaseTool)
                    : m(botsMessages.dockRunningPhaseThinking);
                const tooltip = entry.activityLabel
                  ? `${entry.bot.name} · ${phaseText}: ${entry.activityLabel}`
                  : `${entry.bot.name} · ${phaseText}`;
                const selected = isBotSelected(entry.bot);
                return (
                  <Tooltip key={entry.bot.id}>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          data-sidebar-bot={entry.bot.id}
                          data-flip-bot={entry.bot.id}
                          data-bot-phase={entry.activityPhase}
                          aria-current={selected ? "page" : undefined}
                          aria-label={tooltip}
                          onClick={() => openBot(entry)}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            openBotContextMenu(entry.bot, event.currentTarget);
                          }}
                          className={cn(
                            "relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            entry.activityPhase === "tool"
                              ? "border-success/45 bg-success/10 hover:bg-success/15"
                              : "border-info/45 bg-info/10 hover:bg-info/15",
                            selected && "ring-2 ring-inset ring-ring",
                          )}
                        />
                      }
                    >
                      <BotAvatar
                        avatar={entry.bot.avatar}
                        activityState={presenceToAvatarState(entry)}
                        small
                      />
                      <span
                        aria-hidden="true"
                        className={cn(
                          "pointer-events-none absolute -right-0.5 -bottom-0.5 inline-flex size-3 items-center justify-center rounded-full border bg-sidebar",
                          entry.activityPhase === "tool"
                            ? "border-success/60 text-success"
                            : "border-info/60 text-info",
                        )}
                      >
                        {entry.activityPhase === "tool" ? (
                          <TerminalIcon className="size-2" />
                        ) : (
                          <MoreHorizontalIcon className="size-2" />
                        )}
                      </span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">{tooltip}</TooltipPopup>
                  </Tooltip>
                );
              })}
              {projection.running.overflowCount > 0 ? (
                <button
                  type="button"
                  data-bot-running-overflow
                  aria-label={`+${projection.running.overflowCount} · ${m(botsMessages.dockOpenRoster)}`}
                  onClick={() => openRosterWithFilter("running")}
                  className="inline-flex h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded-md border border-dashed border-success/50 bg-success/10 px-0.5 text-3xs font-semibold tabular-nums text-foreground hover:bg-success/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  +{projection.running.overflowCount}
                </button>
              ) : null}
            </>
          )}
        </div>

        <div
          data-bot-idle-stack
          className="group/idle-stack flex shrink-0 items-center justify-end gap-0.5"
        >
          {projection.idle.visible.map((entry, index) => {
            const selected = isBotSelected(entry.bot);
            return (
              <Tooltip key={entry.bot.id}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-sidebar-bot={entry.bot.id}
                      data-flip-bot={entry.bot.id}
                      aria-current={selected ? "page" : undefined}
                      aria-label={`${entry.bot.name} · ${m(botsMessages.dockIdleLabel)}`}
                      style={{ zIndex: projection.idle.visible.length - index }}
                      onClick={() => openBot(entry)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        openBotContextMenu(entry.bot, event.currentTarget);
                      }}
                      className={cn(
                        "relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border-2 border-sidebar bg-sidebar-row-hover transition-transform duration-150 motion-reduce:transition-none hover:z-20 hover:-translate-y-0.5 focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected && "border-primary",
                      )}
                    />
                  }
                >
                  <BotAvatar avatar={entry.bot.avatar} activityState="idle" small />
                </TooltipTrigger>
                <TooltipPopup side="bottom">{entry.bot.name}</TooltipPopup>
              </Tooltip>
            );
          })}
          {projection.idle.overflowCount > 0 ? (
            <button
              type="button"
              data-bot-idle-overflow
              data-bot-roster-trigger
              aria-label={`+${projection.idle.overflowCount} · ${m(botsMessages.dockOpenRoster)}`}
              onClick={() => openRosterWithFilter("idle")}
              className="relative z-25 inline-flex h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-sidebar bg-sidebar-row-hover px-0.5 text-3xs font-semibold tabular-nums text-sidebar-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              +{projection.idle.overflowCount}
            </button>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-bot-roster-trigger
                    aria-label={m(botsMessages.dockOpenRoster)}
                    onClick={() => openRosterWithFilter("all")}
                    className="relative z-25 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-sidebar bg-sidebar-row-hover text-sidebar-muted-foreground hover:bg-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <SearchIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="bottom">{m(botsMessages.dockOpenRoster)}</TooltipPopup>
            </Tooltip>
          )}
        </div>
      </div>
    </div>
  );

  const list = (
    <li
      ref={containerRef}
      data-sidebar-bots
      className="mt-1.5 flex min-w-0 list-none flex-col gap-1 px-1 pb-1 empty:hidden"
    >
      {listHost === undefined ? dock : null}
      <Popover open={rosterOpen} onOpenChange={setRosterOpen}>
        <PopoverPopup
          anchor={dockAnchorRef}
          side="bottom"
          align="start"
          padding="compact"
          width="sm"
          data-bot-roster-popover
        >
          <Tabs
            value={rosterFilter}
            onValueChange={(value) => {
              if (value === "all" || value === "running" || value === "idle") {
                setRosterFilter(value);
              }
            }}
          >
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-1">
                <span id={rosterHeadingId} className="text-xs font-medium text-muted-foreground">
                  {m(botsMessages.name)} ({bots.length})
                </span>
                <TabsList aria-labelledby={rosterHeadingId} variant="compact" size="compact">
                  {(
                    [
                      ["all", botsMessages.rosterFilterAll],
                      ["running", botsMessages.rosterFilterRunning],
                      ["idle", botsMessages.rosterFilterIdle],
                    ] as const
                  ).map(([filterKey, label]) => (
                    <TabsTab key={filterKey} value={filterKey} data-bot-roster-filter={filterKey}>
                      {m(label)}
                    </TabsTab>
                  ))}
                </TabsList>
              </div>
              <input
                type="search"
                data-bot-roster-search
                value={rosterQuery}
                onChange={(event) => setRosterQuery(event.target.value)}
                placeholder={m(botsMessages.rosterSearchPlaceholder)}
                aria-label={m(botsMessages.rosterSearchPlaceholder)}
                autoFocus
                className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              />
              <TabsPanel value={rosterFilter}>
                <div className="grid max-h-56 grid-cols-2 gap-1 overflow-y-auto">
                  {rosterEntries.length === 0 ? (
                    <p className="col-span-2 py-3 text-center text-xs text-muted-foreground">
                      {m(botsMessages.rosterNoMatches)}
                    </p>
                  ) : (
                    rosterEntries.map((entry) => {
                      const selected = isBotSelected(entry.bot);
                      return (
                        <button
                          key={entry.bot.id}
                          type="button"
                          data-bot-roster-item={entry.bot.id}
                          onClick={() => openBot(entry)}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            openBotContextMenu(entry.bot, event.currentTarget);
                          }}
                          className={cn(
                            "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-accent",
                            selected && "bg-accent font-medium",
                          )}
                        >
                          <BotAvatar
                            avatar={entry.bot.avatar}
                            activityState={presenceToAvatarState(entry)}
                            small
                          />
                          <span className="min-w-0 flex-1 truncate">{entry.bot.name}</span>
                          {entry.bucket === "todo" ? (
                            renderTodoStatusIcon(entry.todoKind)
                          ) : entry.bucket === "running" ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                entry.activityPhase === "tool" ? "bg-success" : "bg-info",
                              )}
                            />
                          ) : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </TabsPanel>
              <div className="flex items-center justify-between gap-1.5 border-t border-border/60 pt-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setRosterOpen(false);
                    if (isMobile) setOpenMobile(false);
                    openBotGroupDialog({ mode: "create", environmentId });
                  }}
                >
                  <PlusIcon className="size-3" />
                  <span>{m(botsMessages.newGroup)}</span>
                </Button>
                {(groups ?? []).some((group) => group.status === "archived") ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setRosterOpen(false);
                      if (isMobile) setOpenMobile(false);
                      openBotGroupDialog({ mode: "archived", environmentId });
                    }}
                  >
                    <span>{m(botsMessages.groupArchivedRoomsLabel)}</span>
                  </Button>
                ) : null}
              </div>
            </div>
          </Tabs>
        </PopoverPopup>
      </Popover>

      {projection.todos.total > 0 ? (
        <div
          data-bot-triage-queue
          aria-label={m(botsMessages.triageQueueAriaLabel)}
          className="flex min-w-0 flex-col gap-0.5"
        >
          {visibleTodos.map((entry) => {
            const selected = isBotSelected(entry.bot);
            const fallbackSubtitle =
              entry.todoKind === "waiting"
                ? m(botsMessages.triageWaitingLabel)
                : entry.todoKind === "error"
                  ? m(botsMessages.triageErrorLabel)
                  : m(botsMessages.triageUnseenLabel);
            const subtitle = entry.activityLabel ?? fallbackSubtitle;
            const jumpLabel = jumpLabelByBotId?.get(entry.bot.id);
            return (
              <div
                key={entry.bot.id}
                data-sidebar-bot={entry.bot.id}
                data-flip-bot={entry.bot.id}
                data-bot-triage-row={entry.bot.id}
                data-bot-triage-kind={entry.todoKind}
                className={cn(
                  "group/bot-triage relative flex min-w-0 items-center rounded-md transition-colors hover:bg-sidebar-row-hover",
                  selected && "bg-sidebar-row-hover",
                )}
              >
                <button
                  type="button"
                  aria-current={selected ? "page" : undefined}
                  onClick={() => openBot(entry)}
                  className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 px-1.5 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="mt-0.5 shrink-0">
                    <BotAvatar
                      avatar={entry.bot.avatar}
                      activityState={presenceToAvatarState(entry)}
                      small
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {renderTodoStatusIcon(entry.todoKind)}
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-sidebar-foreground">
                        {entry.bot.name}
                      </span>
                      {jumpLabel ? (
                        <kbd className="shrink-0 rounded bg-accent px-1 font-mono text-3xs text-muted-foreground">
                          {jumpLabel}
                        </kbd>
                      ) : null}
                    </span>
                    <span className="truncate text-2xs text-sidebar-muted-foreground">
                      {subtitle}
                    </span>
                  </span>
                </button>
                <span className="pr-1 opacity-0 transition-opacity group-hover/bot-triage:opacity-100 focus-within:opacity-100">
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={m(botsMessages.botActions)}
                          onClick={(event) => event.stopPropagation()}
                        />
                      }
                    >
                      <EllipsisIcon />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem
                        disabled={!conversation.canClear || clearingBotId === entry.bot.id}
                        onClick={() => {
                          setClearingBotId(entry.bot.id);
                          void conversation
                            .clear(entry.bot.id, entry.bot.conversationThreadId, closeMobile)
                            .finally(() => setClearingBotId(null));
                        }}
                      >
                        <PlusIcon />
                        {m(botsMessages.newChat)}
                      </MenuItem>
                      <MenuItem
                        disabled={
                          !canRunNow ||
                          runningNowBotId === entry.bot.id ||
                          entry.bot.status !== "enabled"
                        }
                        onClick={() => void triggerRunNow(entry.bot)}
                      >
                        <PlayIcon />
                        {m(botsMessages.runNow)}
                      </MenuItem>
                      <BotPinItem bot={entry.bot} environmentId={environmentId} />
                      <MenuSeparator />
                      <MenuItem
                        onClick={() => {
                          closeMobile();
                          openBotDialog("manage", {
                            botId: entry.bot.id,
                            environmentId,
                            tab: "settings",
                          });
                        }}
                      >
                        <Settings2Icon />
                        {m(botsMessages.botSettings)}
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                </span>
              </div>
            );
          })}
          {projection.todos.total > 3 ? (
            <button
              type="button"
              data-bot-triage-toggle
              onClick={() => setTodosExpanded((prev) => !prev)}
              className="flex w-full cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-left text-2xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            >
              {todosExpanded ? (
                <>
                  <ChevronUpIcon className="size-3 shrink-0" />
                  <span>{m(botsMessages.triageShowFewer)}</span>
                </>
              ) : (
                <>
                  <ChevronDownIcon className="size-3 shrink-0" />
                  <span>
                    <T>
                      <Var>{projection.todos.overflowCount}</Var> more actionable
                    </T>
                  </span>
                </>
              )}
            </button>
          ) : null}
        </div>
      ) : null}
      {(() => {
        const activeGroups = (groups ?? []).filter((group) => group.status === "active");
        if (activeGroups.length === 0) return null;
        const botById = new Map(bots.map((bot) => [bot.id, bot]));
        const visibleGroups = groupsExpanded ? activeGroups : activeGroups.slice(0, 3);
        return (
          <div data-bot-groups-list className="flex min-w-0 flex-col gap-0.5">
            {visibleGroups.map((group) => {
              const selected = activeGroupId === group.id;
              const isRunning = group.activeTurn !== null;
              const hasWaiting = group.members.some((member) => {
                const entry = projection.byBotId.get(member.botId);
                return (
                  entry?.bucket === "todo" &&
                  entry.todoKind === "waiting" &&
                  member.threadId !== null &&
                  entry.threadId === member.threadId
                );
              });
              return (
                <div
                  key={group.id}
                  className="group/room relative"
                  onContextMenu={(event) => {
                    if (canArchive) {
                      event.preventDefault();
                      setMenuId(group.id);
                    }
                  }}
                >
                  <button
                    type="button"
                    data-bot-group-row={group.id}
                    aria-current={selected ? "page" : undefined}
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                      void navigate({
                        to: "/bot-groups/$environmentId/$groupId",
                        params: { environmentId, groupId: group.id },
                      });
                    }}
                    className={cn(
                      "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md py-1 pr-7 pl-1.5 text-left text-xs transition-colors hover:bg-sidebar-row-hover",
                      selected
                        ? "bg-sidebar-row-active font-medium text-sidebar-foreground"
                        : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
                    )}
                  >
                    <span className="flex shrink-0 items-center -space-x-1.5">
                      {group.memberBotIds.slice(0, 3).map((memberId) => {
                        const bot = botById.get(memberId);
                        return bot ? (
                          <span key={memberId} className="rounded-full ring-1 ring-sidebar">
                            <BotAvatar avatar={bot.avatar} small />
                          </span>
                        ) : null;
                      })}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{group.name}</span>
                    {hasWaiting ? (
                      <span
                        aria-hidden="true"
                        className="size-1.5 shrink-0 rounded-full bg-warning"
                      />
                    ) : isRunning ? (
                      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info" />
                    ) : null}
                  </button>
                  {canArchive && (
                    <Menu
                      open={menuId === group.id}
                      onOpenChange={(open) => setMenuId(open ? group.id : null)}
                    >
                      <MenuTrigger
                        render={
                          <button
                            type="button"
                            aria-label={m(botsMessages.groupArchiveAction) + " · " + group.name}
                            className="absolute top-1/2 right-1 -translate-y-1/2 rounded p-1 hover:bg-sidebar-row-hover [@media(hover:hover)]:opacity-0 group-hover/room:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100"
                          />
                        }
                      >
                        <EllipsisIcon className="size-3.5" />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => setArchiveTarget(group)}>
                          <ArchiveIcon />
                          {m(botsMessages.groupArchiveAction)}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  )}
                </div>
              );
            })}
            <Dialog
              open={!!archiveTarget}
              onOpenChange={(open) => {
                if (!open) setArchiveTarget(null);
              }}
            >
              <DialogPopup>
                <DialogHeader>
                  <DialogTitle>
                    {m(botsMessages.groupArchiveAction)} · {archiveTarget?.name}
                  </DialogTitle>
                  <DialogDescription>{m(botsMessages.archiveGroupHint)}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button variant="ghost" onClick={() => setArchiveTarget(null)}>
                    {m(botsMessages.cancel)}
                  </Button>
                  <Button onClick={() => void archiveSelected()}>
                    {m(botsMessages.groupArchiveAction)}
                  </Button>
                </DialogFooter>
              </DialogPopup>
            </Dialog>
            {activeGroups.length > 3 ? (
              <button
                type="button"
                data-bot-groups-toggle
                onClick={() => setGroupsExpanded((prev) => !prev)}
                className="flex w-full cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-left text-2xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              >
                {groupsExpanded ? (
                  <>
                    <ChevronUpIcon className="size-3 shrink-0" />
                    <span>{m(botsMessages.groupShowFewerGroups)}</span>
                  </>
                ) : (
                  <>
                    <ChevronDownIcon className="size-3 shrink-0" />
                    <span>{m(botsMessages.groupShowMoreGroups)}</span>
                  </>
                )}
              </button>
            ) : null}
          </div>
        );
      })()}
      <Menu
        open={botContextMenu !== null}
        onOpenChange={(open) => {
          if (!open) setBotContextMenu(null);
        }}
      >
        <MenuPopup anchor={botContextMenu?.anchor} align="start">
          {botContextMenu ? (
            <>
              <MenuItem
                disabled={
                  !canRunNow ||
                  runningNowBotId === botContextMenu.bot.id ||
                  botContextMenu.bot.status !== "enabled"
                }
                onClick={() => {
                  const target = botContextMenu.bot;
                  setBotContextMenu(null);
                  setRosterOpen(false);
                  void triggerRunNow(target);
                }}
              >
                <PlayIcon />
                {m(botsMessages.runNow)}
              </MenuItem>
              <MenuItem
                disabled={!conversation.canClear || clearingBotId === botContextMenu.bot.id}
                onClick={() => {
                  const target = botContextMenu.bot;
                  setBotContextMenu(null);
                  setRosterOpen(false);
                  setClearingBotId(target.id);
                  void conversation
                    .clear(target.id, target.conversationThreadId, closeMobile)
                    .finally(() => setClearingBotId(null));
                }}
              >
                <PlusIcon />
                {m(botsMessages.newChat)}
              </MenuItem>
              <BotPinItem bot={botContextMenu.bot} environmentId={environmentId} />
              <MenuSeparator />
              <MenuItem
                onClick={() => {
                  const target = botContextMenu.bot;
                  setBotContextMenu(null);
                  setRosterOpen(false);
                  closeMobile();
                  openBotDialog("manage", {
                    botId: target.id,
                    environmentId,
                    tab: "settings",
                  });
                }}
              >
                <Settings2Icon />
                {m(botsMessages.botSettings)}
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </li>
  );
  if (listHost === undefined) return list;
  return (
    <>
      {dock}
      {listHost && createPortal(list, listHost)}
    </>
  );
}

function useBotRunNow(environmentId: EnvironmentId) {
  const m = useMessages();
  const [runningNowBotId, setRunningNowBotId] = useState<BotId | null>(null);
  const runNowCommand = useAtomCommand(botEnvironment.runNow, { reportFailure: false });
  const canRunNow = useAtomValue(botEnvironment.runNow.permissionAtom(environmentId));

  const triggerRunNow = async (bot: Bot) => {
    if (!canRunNow || runningNowBotId === bot.id || bot.status !== "enabled") return;
    setRunningNowBotId(bot.id);
    const result = await runNowCommand({ environmentId, input: { botId: bot.id } });
    setRunningNowBotId(null);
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

  return { canRunNow, runningNowBotId, triggerRunNow };
}

export function useBotPin(bot: Bot, environmentId: EnvironmentId) {
  const gt = useGT();
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update);
  const [pending, setPending] = useState(false);
  const pinned = bot.pinnedAt != null;
  const toggle = async () => {
    if (pending || !canUpdate) return;
    setPending(true);
    await update({ environmentId, input: { botId: bot.id, patch: { pinned: !pinned } } });
    setPending(false);
  };
  return {
    disabled: pending || !canUpdate,
    toggle,
    pinned,
    label: pinned ? gt`Unpin from sidebar` : gt`Pin to sidebar`,
  };
}

function BotPinItem({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const pin = useBotPin(bot, environmentId);
  return (
    <MenuItem disabled={pin.disabled} onClick={() => void pin.toggle()}>
      {pin.pinned ? <PinOffIcon /> : <PinIcon />}
      {pin.label}
    </MenuItem>
  );
}

export function SidebarPinnedBots({
  environmentId,
  pinned,
  shells,
  activeBotId,
}: {
  environmentId: EnvironmentId;
  pinned: BotPresenceProjection["pinned"];
  shells: ReadonlyArray<BotPresenceThreadShell>;
  activeBotId: string | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const conversation = useOpenBotConversation(environmentId);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  const { canRunNow, runningNowBotId, triggerRunNow } = useBotRunNow(environmentId);
  const [menu, setMenu] = useState<BotId | null>(null);
  const [clearing, setClearing] = useState<BotId | null>(null);
  return (
    <div
      data-sidebar-pinned-bots
      className="mt-1 grid max-h-[28dvh] min-w-0 gap-1 overflow-y-auto px-1"
    >
      {pinned.map((item) => {
        const { entry } = item;
        const bot = entry.bot;
        const card = resolvePinnedBotCardModel(item);
        const formatPendingLabel = (startedAt: string) =>
          `${m(botsMessages.homeTabTriage)} · ${new Date(startedAt).toLocaleTimeString(locale, {
            hour: "numeric",
            minute: "2-digit",
          })}`;
        const openRuns = (runId?: BotRun["id"]) => {
          if (runId) useUiStateStore.getState().acknowledgeBotPendingRun(runId);
          closeMobile();
          openBotDialog("manage", {
            environmentId,
            botId: bot.id,
            tab: "runs",
            runId,
          });
        };
        const openHealthTarget = () => {
          if (bot.wakeBreaker?.trippedAt) void conversation.open(bot.id, closeMobile);
          else {
            closeMobile();
            openBotDialog("manage", { environmentId, botId: bot.id, tab: "advanced" });
          }
        };
        const openBoard = () => {
          closeMobile();
          openBotBoardDialog({ environmentId, botId: bot.id });
        };
        const target = resolveBotOpenThreadId(entry, shells);

        const renderPrimarySubtitle = () => {
          const baseClass =
            "relative z-10 w-fit max-w-full cursor-pointer truncate text-start text-xs underline-offset-2 transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
          const emphasizedClass = cn(baseClass, "font-medium text-sidebar-foreground");
          const mutedClass = cn(
            baseClass,
            "text-sidebar-muted-foreground hover:text-sidebar-foreground",
          );

          switch (card.primary.kind) {
            case "pending_run": {
              const runId = card.primary.runId;
              const label = formatPendingLabel(card.primary.startedAt);
              return (
                <button
                  type="button"
                  data-pending-run={runId}
                  className={cn(emphasizedClass, "tabular-nums")}
                  onClick={() => openRuns(runId)}
                >
                  {label}
                </button>
              );
            }
            case "error":
              if (card.primary.isHealthError) {
                const detail = card.primary.detail ?? m(botsMessages.triageErrorLabel);
                return (
                  <button
                    type="button"
                    data-pinned-bot-health-error={bot.id}
                    className={emphasizedClass}
                    onClick={openHealthTarget}
                  >
                    {detail}
                  </button>
                );
              }
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  className={emphasizedClass}
                  onClick={openBoard}
                >
                  {m(botsMessages.triageErrorLabel)}
                </button>
              );
            case "waiting":
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  className={emphasizedClass}
                  onClick={openBoard}
                >
                  {m(botsMessages.triageWaitingLabel)}
                </button>
              );
            case "unseen":
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  className={emphasizedClass}
                  onClick={openBoard}
                >
                  {m(botsMessages.triageUnseenLabel)}
                </button>
              );
            case "assigned_running": {
              const { count, sessionTitle } = card.primary;
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  dir={sessionTitle ? "auto" : undefined}
                  className={mutedClass}
                  onClick={openBoard}
                >
                  {sessionTitle ??
                    gt`${plural(
                      { count },
                      {
                        one: part`${{ count }} assigned session running`,
                        other: part`${{ count }} assigned sessions running`,
                      },
                    )}`}
                </button>
              );
            }
            case "self_running":
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  className={mutedClass}
                  onClick={openBoard}
                >
                  {m(
                    card.primary.phase === "tool"
                      ? botsMessages.dockRunningPhaseTool
                      : botsMessages.dockRunningPhaseThinking,
                  )}
                </button>
              );
            case "disabled":
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  className={mutedClass}
                  onClick={openBoard}
                >
                  {m(botsMessages.disabled)}
                </button>
              );
            case "delegation_paused":
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  className={mutedClass}
                  onClick={openBoard}
                >
                  {m(botsMessages.liveStatusDelegationPaused)}
                </button>
              );
            case "idle":
              return (
                <button
                  type="button"
                  data-pinned-bot-board-trigger={bot.id}
                  className={mutedClass}
                  onClick={openBoard}
                >
                  {m(botsMessages.dockIdleLabel)}
                </button>
              );
          }
        };

        return (
          <div
            key={bot.id}
            data-sidebar-bot={bot.id}
            data-pinned-bot={bot.id}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu(bot.id);
            }}
            className="group/hero relative flex min-w-0 flex-col items-stretch rounded-2xl bg-sidebar-foreground/[0.13] transition-colors hover:bg-sidebar-foreground/[0.18] has-[button[aria-current]]:bg-sidebar-row-hover"
          >
            <div className="relative flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5">
              <BotAvatar3DCanvas
                {...bot.avatar}
                seed={bot.id}
                size="hero"
                motion={
                  entry.bucket === "running" ||
                  activeBotId === bot.id ||
                  (activeBotId === null && pinned.length === 1)
                    ? "active"
                    : "once"
                }
                {...presenceToAvatarProps(entry)}
                interactionLabel={`${bot.name} · ${m(botsMessages.avatar)}`}
                className="z-10"
              />
              <div className="grid min-w-0 flex-1 gap-0.5">
                <button
                  type="button"
                  disabled={!conversation.canOpen}
                  aria-current={activeBotId === bot.id ? "page" : undefined}
                  onClick={() => {
                    if (item.pendingRun) {
                      useUiStateStore.getState().acknowledgeBotPendingRun(item.pendingRun.id);
                    }
                    if (target && target !== bot.conversationThreadId)
                      void conversation.openThread(bot.id, target, closeMobile);
                    else void conversation.open(bot.id, closeMobile);
                  }}
                  className="flex min-w-0 items-center gap-1.5 pe-1 text-start after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                >
                  {card.statusIcon ? renderTodoStatusIcon(card.statusIcon) : null}
                  <bdi className="min-w-0 flex-1 truncate text-sm font-semibold">{bot.name}</bdi>
                  {card.headerAssignedRunningCount > 0 ? (
                    <span
                      data-pinned-bot-running-count={bot.id}
                      className="max-w-[48%] shrink-0 truncate text-2xs tabular-nums text-sidebar-muted-foreground group-focus-within/hero:invisible group-hover/hero:invisible"
                    >
                      {gt`${{ count: card.headerAssignedRunningCount }} running`}
                    </span>
                  ) : null}
                </button>
                {renderPrimarySubtitle()}
              </div>
            </div>
            {card.secondaryHealthError || card.secondaryPendingRun ? (
              <div className="flex min-w-0 items-center gap-2 px-2.5 pb-1.5 text-2xs">
                {card.secondaryHealthError ? (
                  <button
                    type="button"
                    data-pinned-bot-health-error={bot.id}
                    className="relative z-10 min-w-0 truncate text-start text-sidebar-foreground underline-offset-2 hover:underline"
                    onClick={openHealthTarget}
                  >
                    {card.secondaryHealthError}
                  </button>
                ) : null}
                {card.secondaryPendingRun ? (
                  <button
                    type="button"
                    data-pending-run={card.secondaryPendingRun.id}
                    className="relative z-10 min-w-0 truncate text-start text-sidebar-foreground underline-offset-2 hover:underline"
                    onClick={() => openRuns(card.secondaryPendingRun?.id)}
                  >
                    {formatPendingLabel(card.secondaryPendingRun.startedAt)}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="absolute end-1 top-1 opacity-0 group-focus-within/hero:opacity-100 group-hover/hero:opacity-100 has-[[aria-expanded=true]]:opacity-100 [@media(hover:none)]:opacity-100">
              <Menu open={menu === bot.id} onOpenChange={(open) => setMenu(open ? bot.id : null)}>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={m(botsMessages.botActions)}
                    />
                  }
                >
                  <EllipsisIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem
                    disabled={!conversation.canClear || clearing === bot.id}
                    onClick={() => {
                      setClearing(bot.id);
                      void conversation
                        .clear(bot.id, bot.conversationThreadId, closeMobile)
                        .finally(() => setClearing(null));
                    }}
                  >
                    <PlusIcon />
                    {m(botsMessages.newChat)}
                  </MenuItem>
                  <MenuItem
                    disabled={!canRunNow || runningNowBotId === bot.id || bot.status !== "enabled"}
                    onClick={() => void triggerRunNow(bot)}
                  >
                    <PlayIcon />
                    {m(botsMessages.runNow)}
                  </MenuItem>
                  <MenuItem
                    data-pinned-bot-board-menu-item={bot.id}
                    onClick={() => {
                      closeMobile();
                      openBotBoardDialog({ environmentId, botId: bot.id });
                    }}
                  >
                    <LayoutGridIcon />
                    {gt`Dispatch board`}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    onClick={() => {
                      closeMobile();
                      openBotDialog("manage", { environmentId, botId: bot.id, tab: "settings" });
                    }}
                  >
                    <Settings2Icon />
                    {m(botsMessages.botSettings)}
                  </MenuItem>
                  <BotPinItem bot={bot} environmentId={environmentId} />
                </MenuPopup>
              </Menu>
            </div>
          </div>
        );
      })}
    </div>
  );
}
