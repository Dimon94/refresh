import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildOpenedBotRunThreadMap,
  formatLocalDayKey,
  projectBotOutcomeTodos,
  resolveBotOutcomeTodoTarget,
  subscribeLocalDayBoundary,
  type BotOutcomeTodoItem,
  type BotOutcomeTodoTarget,
} from "@t3tools/client-runtime/state/bot-todos";
import { resolveBotActiveThreadId } from "@t3tools/client-runtime/state/bots";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  parseBotConversationThreadId,
  parseBotGroupThreadId,
  type Bot,
  type BotId,
  type BotRun,
  type BotRunId,
  type BotUserTodo,
  type BotUserTodoId,
} from "@t3tools/contracts/bots";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useLocale } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CircleIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { useOwnerWindow } from "../lib/ownerWindow";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShells } from "../state/entities";
import { textDirection } from "../textDirection";
import { botEnvironment } from "./state";

const EMPTY_TODOS: ReadonlyArray<BotUserTodo> = [];
const EMPTY_BOTS: ReadonlyArray<Bot> = [];
const EMPTY_RUNS: ReadonlyArray<BotRun> = [];
const MAX_VISIBLE_COMPLETED = 5;
const HISTORY_LIMIT = 50;
const LOADING_DELAY_MS = 250;
const NO_RUNS_ATOM = Atom.make<AsyncResult.AsyncResult<readonly BotRun[], unknown> | null>(null);

function prefersReducedMotion(win: Window): boolean {
  return (
    typeof win.matchMedia === "function" &&
    win.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function useDelayedLoading(loading: boolean, win: Window): boolean {
  const [elapsed, setElapsed] = useState(false);
  if (!loading && elapsed) {
    setElapsed(false);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- delays loading indicator by 250ms so fast local RPC responses do not flash
  useEffect(() => {
    if (!loading) return;
    const timer = win.setTimeout(() => setElapsed(true), LOADING_DELAY_MS);
    return () => win.clearTimeout(timer);
  }, [loading, win]);
  return loading && elapsed;
}

function formatClockTime(iso: string | null, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(ms);
}

function formatHistoryDate(iso: string | null, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(ms);
}

export function BotOutcomeTodosPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly compact?: boolean;
}) {
  const conversation = parseBotConversationThreadId(props.threadId);
  return conversation === null ? null : (
    <BotOutcomeTodosSection
      environmentId={props.environmentId}
      botId={conversation.botId}
      currentThreadId={props.threadId}
      compact={props.compact ?? false}
    />
  );
}

export function BotOutcomeTodosSection({
  environmentId,
  botId,
  currentThreadId,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly currentThreadId?: ThreadId;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const ownerDocument = ownerWindow.document;

  const [dayKey, setDayKey] = useState(() => formatLocalDayKey(Date.now()));
  const [collapsed, setCollapsed] = useState(false);
  const [showAllCompleted, setShowAllCompleted] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recentlyCompletedId, setRecentlyCompletedId] = useState<BotUserTodoId | null>(null);

  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const prevCompletedIdsRef = useRef<Set<string> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to local calendar-day rollover via a single midnight timeout and visibilitychange listener
  useEffect(() => {
    return subscribeLocalDayBoundary(
      (nextDayKey) => {
        setDayKey(nextDayKey);
      },
      { doc: ownerDocument },
    );
  }, [ownerDocument]);

  const todosResult = useAtomValue(
    botEnvironment.todos.subscribe({ environmentId, input: { botId } }),
  );
  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const runningRunsResult = useAtomValue(botEnvironment.runningRuns({ environmentId, input: {} }));
  const allShells = useQuietThreadShells();

  const isLoading = todosResult._tag === "Initial";
  const isFailure = todosResult._tag === "Failure";
  const showLoading = useDelayedLoading(isLoading, ownerWindow);
  const todos = AsyncResult.getOrElse(todosResult, () => EMPTY_TODOS);

  const envShells = allShells.filter((shell) => shell.environmentId === environmentId);
  const shellById = new Map(envShells.map((shell) => [shell.id, shell] as const));
  const bots = AsyncResult.getOrElse(botsResult, () => EMPTY_BOTS);
  const bot = bots.find((candidate) => candidate.id === botId);
  const botMainThreadId =
    bot === undefined
      ? null
      : (resolveBotActiveThreadId(bot, envShells) ??
        (bot.conversationThreadId !== null &&
        !envShells.some(
          (shell) =>
            shell.id === bot.conversationThreadId &&
            (shell.deletedAt !== null || shell.archivedAt !== null),
        )
          ? bot.conversationThreadId
          : null));

  const runningRuns = AsyncResult.getOrElse(runningRunsResult, () => EMPTY_RUNS).filter(
    (run) => run.botId === botId,
  );
  const runningRunThreadMap = buildOpenedBotRunThreadMap(runningRuns);
  const needsHistoricalRunLookup = todos.some(
    (item) => item.linkedRunId !== null && !runningRunThreadMap.has(item.linkedRunId),
  );
  const historicalRunsResult = useAtomValue(
    needsHistoricalRunLookup
      ? botEnvironment.runs({ environmentId, input: { botId, page: { limit: HISTORY_LIMIT } } })
      : NO_RUNS_ATOM,
  );
  const historicalRuns =
    historicalRunsResult === null
      ? EMPTY_RUNS
      : AsyncResult.getOrElse(historicalRunsResult, () => EMPTY_RUNS);
  const runThreadIdByRunId: ReadonlyMap<BotRunId, ThreadId> =
    historicalRuns.length === 0
      ? runningRunThreadMap
      : buildOpenedBotRunThreadMap([...historicalRuns, ...runningRuns]);

  const projection = projectBotOutcomeTodos(todos, { dayKey });
  const totalVisible = projection.totalVisibleCount;
  const hiddenCompletedCount = Math.max(
    0,
    todos.filter((item) => item.status === "completed").length - projection.completedTodayCount,
  );
  const hasAnyTodos = totalVisible > 0 || hiddenCompletedCount > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures row DOM rects after commit to drive one-shot WAAPI FLIP and check-draw feedback
  useLayoutEffect(() => {
    const completedIds = new Set(projection.completedToday.map((item) => item.id));
    if (prevCompletedIdsRef.current !== null) {
      for (const id of completedIds) {
        if (!prevCompletedIdsRef.current.has(id)) {
          setRecentlyCompletedId(id);
          break;
        }
      }
    }
    prevCompletedIdsRef.current = completedIds;

    const container = listContainerRef.current;
    if (!container) return;
    const rows = container.querySelectorAll<HTMLElement>("[data-bot-todo-row]");
    const nextRects = new Map<string, DOMRect>();
    for (const row of rows) {
      const id = row.dataset.botTodoRow;
      if (id) nextRects.set(id, row.getBoundingClientRect());
    }

    if (!prefersReducedMotion(ownerWindow) && prevRectsRef.current.size > 0) {
      for (const row of rows) {
        const id = row.dataset.botTodoRow;
        if (!id) continue;
        const prev = prevRectsRef.current.get(id);
        const next = nextRects.get(id);
        if (!prev || !next) continue;
        const dy = prev.top - next.top;
        if (Math.abs(dy) < 2) continue;
        if (typeof row.animate === "function") {
          row.animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }], {
            duration: 260,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          });
        }
      }
    }
    prevRectsRef.current = nextRects;
  });

  const resolveTarget = (todo: BotUserTodo): BotOutcomeTodoTarget | null =>
    resolveBotOutcomeTodoTarget(todo, {
      currentThreadId,
      botMainThreadId,
      runThreadIdByRunId,
    });

  const openTargetConversation = (target: BotOutcomeTodoTarget) => {
    const { threadId, source } = target;
    const botConversation = parseBotConversationThreadId(threadId);
    if (botConversation !== null) {
      const isActiveMain =
        botConversation.botId === botId && botMainThreadId !== null && threadId === botMainThreadId;
      void navigate({
        to: "/bots/$environmentId/$botId",
        params: { environmentId, botId: botConversation.botId },
        search: isActiveMain ? {} : { threadId },
      });
      return;
    }

    const botGroup = parseBotGroupThreadId(threadId);
    if (botGroup !== null) {
      void navigate({
        to: "/bot-groups/$environmentId/$groupId",
        params: { environmentId, groupId: botGroup.groupId },
      });
      return;
    }

    if (source === "linked_run") {
      void navigate({
        to: "/bots/$environmentId/$botId",
        params: { environmentId, botId },
        search: { threadId },
      });
      return;
    }

    const threadRef = scopeThreadRef(environmentId, threadId);
    const shell = shellById.get(threadId) ?? null;
    const routeRef = resolveThreadOpenRoute(threadRef, shell, ownerWindow !== window);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: routeRef.environmentId, threadId: routeRef.threadId },
    });
  };

  const handleRetryLoad = () => {
    appAtomRegistry.refresh(botEnvironment.todos.subscribe({ environmentId, input: { botId } }));
  };

  const countLabel = totalVisible > 0 ? `${projection.completedTodayCount}/${totalVisible}` : null;

  if (compact) {
    const lead =
      projection.active[0]?.todo.title ??
      (projection.completedTodayCount > 0 ? gt`All done today` : gt`None`);
    return (
      <ThreadDetailsSection
        headingId="thread-details-bot-todos-heading"
        title={gt`Outcomes`}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <div className="flex h-6 min-w-0 items-center gap-2 px-2.5 text-xs">
          <span className="shrink-0 text-muted-foreground">{gt`Outcomes`}</span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-left",
              totalVisible > 0 ? "text-foreground/80" : "text-muted-foreground/65",
            )}
            dir={textDirection(lead)}
          >
            {lead}
          </span>
          {countLabel ? (
            <span className="text-2xs font-medium text-muted-foreground tabular-nums">
              {countLabel}
            </span>
          ) : null}
        </div>
      </ThreadDetailsSection>
    );
  }

  const visibleCompleted = showAllCompleted
    ? projection.completedToday
    : projection.completedToday.slice(0, MAX_VISIBLE_COMPLETED);
  const extraCompletedCount = Math.max(
    0,
    projection.completedToday.length - visibleCompleted.length,
  );

  return (
    <ThreadDetailsSection
      headingId="thread-details-bot-todos-heading"
      title={gt`Outcomes`}
      actions={
        countLabel ? (
          <Button
            variant="ghost-muted"
            size="micro"
            aria-expanded={!collapsed}
            aria-label={
              collapsed
                ? gt`Expand outcomes, ${{ done: projection.completedTodayCount }} of ${{ total: totalVisible }} completed`
                : gt`Collapse outcomes, ${{ done: projection.completedTodayCount }} of ${{ total: totalVisible }} completed`
            }
            onClick={() => setCollapsed((value) => !value)}
          >
            <span className="text-2xs font-medium tabular-nums">{countLabel}</span>
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0 transition-transform", collapsed && "-rotate-90")}
            />
          </Button>
        ) : null
      }
      data-thread-bot-todos-panel
    >
      {collapsed ? null : (
        <div ref={listContainerRef} className="max-h-72 overflow-y-auto">
          {isFailure ? (
            <div
              className="flex items-center justify-between gap-2 px-2.5 py-1 text-xs text-muted-foreground"
              role="alert"
              data-bot-todos-error
            >
              <span>{gt`Could not load outcomes`}</span>
              <Button variant="ghost-muted" size="micro" onClick={handleRetryLoad}>
                {gt`Retry`}
              </Button>
            </div>
          ) : isLoading ? (
            showLoading ? (
              <p
                className="px-2.5 py-1 text-xs text-muted-foreground/65"
                role="status"
                data-bot-todos-loading
              >
                {gt`Loading…`}
              </p>
            ) : null
          ) : (
            <>
              {projection.active.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-bot-todos-active>
                  {projection.active.map((item) => {
                    const target = resolveTarget(item.todo);
                    return (
                      <ActiveOutcomeRow
                        key={item.todo.id}
                        item={item}
                        target={target}
                        onOpenTarget={openTargetConversation}
                      />
                    );
                  })}
                </ul>
              ) : null}

              {projection.completedToday.length > 0 ? (
                <>
                  <div
                    className={cn(
                      "mx-2.5 flex items-center justify-between text-3xs text-muted-foreground/60 select-none",
                      projection.active.length > 0
                        ? "mt-1.5 border-t border-border/65 pt-1.5 pb-0.5"
                        : "pb-0.5",
                    )}
                  >
                    <span>{gt`Done today`}</span>
                    <span>{gt`Hides tomorrow`}</span>
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-bot-todos-completed>
                    {visibleCompleted.map((todo) => {
                      const target = resolveTarget(todo);
                      return (
                        <CompletedOutcomeRow
                          key={todo.id}
                          todo={todo}
                          locale={locale}
                          animateCheck={recentlyCompletedId === todo.id}
                          target={target}
                          onOpenTarget={openTargetConversation}
                        />
                      );
                    })}
                  </ul>
                  {extraCompletedCount > 0 ? (
                    <div className="px-1.5 pt-0.5">
                      <Button
                        variant="ghost-muted"
                        size="micro"
                        onClick={() => setShowAllCompleted(true)}
                      >
                        {gt`Show ${{ count: extraCompletedCount }} more`}
                      </Button>
                    </div>
                  ) : null}
                </>
              ) : null}

              {totalVisible === 0 ? (
                <p className="px-2.5 py-1 text-xs text-muted-foreground/65" data-bot-todos-empty>
                  {hiddenCompletedCount > 0 ? gt`No active outcomes` : gt`No outcomes yet`}
                </p>
              ) : null}

              {hasAnyTodos ? (
                <div className="px-1.5 pt-1">
                  <Button
                    variant="ghost-muted"
                    size="micro"
                    data-bot-todos-history-trigger
                    onClick={() => setHistoryOpen(true)}
                  >
                    {gt`Completed history`}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}

      <BotOutcomeHistoryDialog
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        environmentId={environmentId}
        botId={botId}
        currentThreadId={currentThreadId}
        botMainThreadId={botMainThreadId}
        runThreadIdByRunId={runThreadIdByRunId}
        onOpenTarget={(target) => {
          setHistoryOpen(false);
          openTargetConversation(target);
        }}
      />
    </ThreadDetailsSection>
  );
}

const INTERACTIVE_ROW_CLASS =
  "group/todo-row flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg bg-transparent px-2.5 py-1.5 text-left transition-colors hover:bg-black/[0.035] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]";

const READONLY_ROW_CLASS =
  "flex w-full min-w-0 items-start gap-2 rounded-lg px-2.5 py-1.5 text-left";

function ActiveOutcomeRow({
  item,
  target,
  onOpenTarget,
}: {
  readonly item: BotOutcomeTodoItem;
  readonly target: BotOutcomeTodoTarget | null;
  readonly onOpenTarget: (target: BotOutcomeTodoTarget) => void;
}) {
  const gt = useGT();
  const { todo, carriedOverDays } = item;
  const tag =
    todo.status === "in_progress"
      ? gt`In progress`
      : todo.status === "waiting"
        ? gt`Waiting`
        : carriedOverDays === 1
          ? gt`Yesterday`
          : carriedOverDays > 1
            ? gt`${{ days: carriedOverDays }}d ago`
            : null;

  const content = (
    <>
      <span aria-hidden className="relative flex h-4 w-3.5 shrink-0 items-center justify-center">
        {todo.status === "in_progress" ? (
          <>
            <span className="absolute size-2.5 rounded-full bg-info/60 opacity-0 motion-safe:animate-status-ping" />
            <span className="size-1.5 rounded-full bg-info ring-2 ring-info/20 motion-safe:animate-status-pulse" />
          </>
        ) : todo.status === "waiting" ? (
          <span className="size-1.5 rounded-full bg-warning" />
        ) : (
          <CircleIcon className="size-3.5 text-muted-foreground/45" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center justify-between gap-1.5">
          <span
            dir={textDirection(todo.title)}
            className={cn(
              "min-w-0 flex-1 truncate text-xs",
              todo.status === "in_progress"
                ? "font-medium text-foreground/90"
                : "font-normal text-foreground/80",
            )}
          >
            {todo.title}
          </span>
          <span className="flex shrink-0 items-center gap-0.5">
            {tag ? (
              <span className="text-3xs text-muted-foreground/60 tabular-nums">{tag}</span>
            ) : null}
            {target !== null ? (
              <ChevronRightIcon
                aria-hidden
                className="size-3 text-muted-foreground/45 transition-all motion-reduce:transition-none group-hover/todo-row:translate-x-0.5 group-hover/todo-row:text-foreground/75 group-focus-visible/todo-row:text-foreground/75"
              />
            ) : null}
          </span>
        </span>
        {todo.resultSummary ? (
          <span
            dir={textDirection(todo.resultSummary)}
            className="mt-0.5 block truncate text-2xs text-muted-foreground/75"
          >
            {todo.resultSummary}
          </span>
        ) : null}
      </span>
    </>
  );

  return (
    <li data-bot-todo-row={todo.id} data-bot-todo-status={todo.status}>
      {target !== null ? (
        <button
          type="button"
          onClick={() => onOpenTarget(target)}
          aria-label={gt`Open conversation for "${{ title: todo.title }}"`}
          data-bot-todo-target-thread={target.threadId}
          data-bot-todo-target-source={target.source}
          className={INTERACTIVE_ROW_CLASS}
        >
          {content}
        </button>
      ) : (
        <div data-bot-todo-readonly="true" className={READONLY_ROW_CLASS}>
          {content}
        </div>
      )}
    </li>
  );
}

function CompletedOutcomeRow({
  todo,
  locale,
  animateCheck,
  target,
  onOpenTarget,
}: {
  readonly todo: BotUserTodo;
  readonly locale: string;
  readonly animateCheck: boolean;
  readonly target: BotOutcomeTodoTarget | null;
  readonly onOpenTarget: (target: BotOutcomeTodoTarget) => void;
}) {
  const gt = useGT();
  const timeLabel = formatClockTime(todo.completedAt, locale);

  const content = (
    <>
      <span
        aria-hidden
        className="flex h-4 w-3.5 shrink-0 items-center justify-center text-success"
      >
        <CheckIcon
          className={cn(
            "size-3.5",
            animateCheck &&
              "[&_path]:[stroke-dasharray:24] [&_path]:motion-safe:animate-check-draw",
          )}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center justify-between gap-1.5">
          <span
            dir={textDirection(todo.title)}
            className="min-w-0 flex-1 truncate text-xs text-muted-foreground/60"
          >
            {todo.title}
          </span>
          <span className="flex shrink-0 items-center gap-0.5">
            {timeLabel ? (
              <span className="text-3xs text-muted-foreground/60 tabular-nums">{timeLabel}</span>
            ) : null}
            {target !== null ? (
              <ChevronRightIcon
                aria-hidden
                className="size-3 text-muted-foreground/40 transition-all motion-reduce:transition-none group-hover/todo-row:translate-x-0.5 group-hover/todo-row:text-foreground/70 group-focus-visible/todo-row:text-foreground/70"
              />
            ) : null}
          </span>
        </span>
        {todo.resultSummary ? (
          <span
            dir={textDirection(todo.resultSummary)}
            className="mt-0.5 block truncate text-2xs text-muted-foreground/65"
          >
            {todo.resultSummary}
          </span>
        ) : null}
      </span>
    </>
  );

  return (
    <li data-bot-todo-row={todo.id} data-bot-todo-status="completed">
      {target !== null ? (
        <button
          type="button"
          onClick={() => onOpenTarget(target)}
          aria-label={gt`Open conversation for "${{ title: todo.title }}"`}
          data-bot-todo-target-thread={target.threadId}
          data-bot-todo-target-source={target.source}
          className={INTERACTIVE_ROW_CLASS}
        >
          {content}
        </button>
      ) : (
        <div data-bot-todo-readonly="true" className={READONLY_ROW_CLASS}>
          {content}
        </div>
      )}
    </li>
  );
}

function BotOutcomeHistoryDialog({
  open,
  onOpenChange,
  environmentId,
  botId,
  currentThreadId,
  botMainThreadId,
  runThreadIdByRunId,
  onOpenTarget,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly currentThreadId?: ThreadId | undefined;
  readonly botMainThreadId: ThreadId | null;
  readonly runThreadIdByRunId: ReadonlyMap<BotRunId, ThreadId>;
  readonly onOpenTarget: (target: BotOutcomeTodoTarget) => void;
}) {
  const gt = useGT();
  const locale = useLocale();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md" data-bot-todos-history-dialog>
        <DialogHeader>
          <DialogTitle>{gt`Completed history`}</DialogTitle>
          <DialogDescription>
            {gt`Completed outcomes hide automatically the next day, and stay archived here.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {open ? (
            <BotOutcomeHistoryList
              environmentId={environmentId}
              botId={botId}
              locale={locale}
              currentThreadId={currentThreadId}
              botMainThreadId={botMainThreadId}
              runThreadIdByRunId={runThreadIdByRunId}
              onOpenTarget={onOpenTarget}
            />
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function BotOutcomeHistoryList({
  environmentId,
  botId,
  locale,
  currentThreadId,
  botMainThreadId,
  runThreadIdByRunId,
  onOpenTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly locale: string;
  readonly currentThreadId?: ThreadId | undefined;
  readonly botMainThreadId: ThreadId | null;
  readonly runThreadIdByRunId: ReadonlyMap<BotRunId, ThreadId>;
  readonly onOpenTarget: (target: BotOutcomeTodoTarget) => void;
}) {
  const gt = useGT();
  const historyResult = useAtomValue(
    botEnvironment.todos.history({ environmentId, input: { botId, limit: HISTORY_LIMIT } }),
  );
  if (historyResult._tag === "Initial") {
    return <p className="py-4 text-center text-xs text-muted-foreground">{gt`Loading…`}</p>;
  }
  if (historyResult._tag === "Failure") {
    return (
      <div className="flex flex-col items-center gap-2 py-4 text-center" role="alert">
        <p className="text-xs text-muted-foreground">{gt`Could not load outcomes`}</p>
        <Button
          variant="ghost-muted"
          size="micro"
          onClick={() =>
            appAtomRegistry.refresh(
              botEnvironment.todos.history({
                environmentId,
                input: { botId, limit: HISTORY_LIMIT },
              }),
            )
          }
        >
          {gt`Retry`}
        </Button>
      </div>
    );
  }
  const items = AsyncResult.getOrElse(historyResult, () => EMPTY_TODOS);
  if (items.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-muted-foreground">{gt`No completed outcomes yet.`}</p>
    );
  }
  return (
    <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
      {items.map((todo) => {
        const target = resolveBotOutcomeTodoTarget(todo, {
          currentThreadId,
          botMainThreadId,
          runThreadIdByRunId,
        });
        const body = (
          <>
            <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
            <div className="min-w-0 flex-1">
              <p dir={textDirection(todo.title)} className="text-xs font-medium text-foreground/90">
                {todo.title}
              </p>
              {todo.resultSummary ? (
                <p
                  dir={textDirection(todo.resultSummary)}
                  className="mt-0.5 text-2xs text-muted-foreground"
                >
                  {todo.resultSummary}
                </p>
              ) : null}
              <p className="mt-0.5 text-3xs text-muted-foreground/70 tabular-nums">
                {formatHistoryDate(todo.completedAt, locale)}
              </p>
            </div>
            {target !== null ? (
              <ChevronRightIcon
                aria-hidden
                className="mt-1 size-3.5 shrink-0 text-muted-foreground/45 transition-all motion-reduce:transition-none group-hover/todo-row:translate-x-0.5 group-hover/todo-row:text-foreground/75 group-focus-visible/todo-row:text-foreground/75"
              />
            ) : null}
          </>
        );

        return (
          <li key={todo.id} className="py-1.5 first:pt-0 last:pb-0">
            {target !== null ? (
              <button
                type="button"
                onClick={() => onOpenTarget(target)}
                aria-label={gt`Open conversation for "${{ title: todo.title }}"`}
                data-bot-todo-history-target-thread={target.threadId}
                className="group/todo-row flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-black/[0.035] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]"
              >
                {body}
              </button>
            ) : (
              <div
                data-bot-todo-history-readonly="true"
                className="flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2 py-1.5 text-left"
              >
                {body}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
