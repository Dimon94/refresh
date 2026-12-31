import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  formatLocalDayKey,
  projectBotOutcomeTodos,
  subscribeLocalDayBoundary,
  type BotOutcomeTodoItem,
} from "@t3tools/client-runtime/state/bot-todos";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  parseBotConversationThreadId,
  type BotId,
  type BotUserTodo,
  type BotUserTodoId,
} from "@t3tools/contracts/bots";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useLocale, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, CircleIcon, PlusIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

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
import { toastManager } from "../components/ui/toast";
import { useOwnerWindow } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { useAtomCommand } from "../state/use-atom-command";
import { textDirection } from "../textDirection";
import { botEnvironment } from "./state";

const EMPTY_TODOS: ReadonlyArray<BotUserTodo> = [];
const MAX_VISIBLE_COMPLETED = 5;
const HISTORY_LIMIT = 50;

function prefersReducedMotion(win: Window): boolean {
  return (
    typeof win.matchMedia === "function" &&
    win.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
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
      originThreadId={props.threadId}
      compact={props.compact ?? false}
    />
  );
}

export function BotOutcomeTodosSection({
  environmentId,
  botId,
  originThreadId,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly originThreadId?: ThreadId;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const ownerDocument = ownerWindow.document;

  const [dayKey, setDayKey] = useState(() => formatLocalDayKey(Date.now()));
  const [collapsed, setCollapsed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [showAllCompleted, setShowAllCompleted] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [busyId, setBusyId] = useState<BotUserTodoId | null>(null);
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
  const todos = AsyncResult.getOrElse(todosResult, () => EMPTY_TODOS);
  const canToggle = useAtomValue(botEnvironment.todos.toggle.permissionAtom(environmentId));
  const canUpsert = useAtomValue(botEnvironment.todos.upsert.permissionAtom(environmentId));
  const toggleCommand = useAtomCommand(botEnvironment.todos.toggle, { reportFailure: false });
  const upsertCommand = useAtomCommand(botEnvironment.todos.upsert, { reportFailure: false });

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

  const handleToggle = async (todo: BotUserTodo) => {
    if (!canToggle || busyId === todo.id) return;
    const nextCompleted = todo.status !== "completed";
    setBusyId(todo.id);
    const result = await toggleCommand({
      environmentId,
      input: { botId, id: todo.id, completed: nextCompleted },
    });
    setBusyId(null);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update outcome`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const handleOpenAdd = () => {
    if (!canUpsert) return;
    setCollapsed(false);
    setAdding(true);
  };

  const handleCancelAdd = () => {
    setAdding(false);
    setDraftTitle("");
  };

  const handleSubmitAdd = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = draftTitle.trim();
    if (!canUpsert || submitting || title.length === 0) return;
    setSubmitting(true);
    const result = await upsertCommand({
      environmentId,
      input: {
        botId,
        title,
        status: "pending",
        ...(originThreadId === undefined ? {} : { originThreadId }),
      },
    });
    setSubmitting(false);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not add outcome`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    setDraftTitle("");
    setAdding(false);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      handleCancelAdd();
    }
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
        <>
          {canUpsert ? (
            <Button
              variant="ghost-muted"
              size="micro"
              data-bot-todos-add-trigger
              aria-label={gt`Add outcome`}
              aria-expanded={adding}
              onClick={() => {
                if (adding) handleCancelAdd();
                else handleOpenAdd();
              }}
            >
              <PlusIcon aria-hidden className="size-3 shrink-0" />
            </Button>
          ) : null}
          {countLabel ? (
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
          ) : null}
        </>
      }
      data-thread-bot-todos-panel
    >
      {collapsed ? null : (
        <div ref={listContainerRef} className="max-h-72 overflow-y-auto">
          {adding ? (
            <form
              onSubmit={(event) => void handleSubmitAdd(event)}
              className="mx-1.5 mb-1.5 flex items-center gap-1 rounded-lg border border-border/70 bg-background/50 px-2 py-1 focus-within:border-ring/60"
              data-bot-todos-add-form
            >
              <input
                type="text"
                autoFocus
                maxLength={120}
                value={draftTitle}
                disabled={submitting}
                onChange={(event) => setDraftTitle(event.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder={gt`Add an outcome…`}
                aria-label={gt`Outcome title`}
                data-bot-todos-add-input
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-hidden"
              />
              <Button
                type="submit"
                variant="ghost-muted"
                size="micro"
                disabled={submitting || draftTitle.trim().length === 0}
                aria-label={gt`Save outcome`}
                data-bot-todos-add-submit
              >
                <CheckIcon aria-hidden className="size-3 shrink-0" />
              </Button>
              <Button
                type="button"
                variant="ghost-muted"
                size="micro"
                disabled={submitting}
                aria-label={gt`Cancel adding outcome`}
                onClick={handleCancelAdd}
              >
                <XIcon aria-hidden className="size-3 shrink-0" />
              </Button>
            </form>
          ) : null}

          {projection.active.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-bot-todos-active>
              {projection.active.map((item) => (
                <ActiveOutcomeRow
                  key={item.todo.id}
                  item={item}
                  canToggle={canToggle}
                  busy={busyId === item.todo.id}
                  onToggle={() => void handleToggle(item.todo)}
                />
              ))}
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
                {visibleCompleted.map((todo) => (
                  <CompletedOutcomeRow
                    key={todo.id}
                    todo={todo}
                    locale={locale}
                    canToggle={canToggle}
                    busy={busyId === todo.id}
                    animateCheck={recentlyCompletedId === todo.id}
                    onToggle={() => void handleToggle(todo)}
                  />
                ))}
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

          {totalVisible === 0 && !adding ? (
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
        </div>
      )}

      <BotOutcomeHistoryDialog
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        environmentId={environmentId}
        botId={botId}
        canToggle={canToggle}
        busyId={busyId}
        onReopen={(todo) => void handleToggle(todo)}
      />
    </ThreadDetailsSection>
  );
}

function ActiveOutcomeRow({
  item,
  canToggle,
  busy,
  onToggle,
}: {
  readonly item: BotOutcomeTodoItem;
  readonly canToggle: boolean;
  readonly busy: boolean;
  readonly onToggle: () => void;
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

  return (
    <li data-bot-todo-row={todo.id} data-bot-todo-status={todo.status}>
      <button
        type="button"
        disabled={!canToggle || busy}
        onClick={onToggle}
        aria-label={gt`Mark "${{ title: todo.title }}" as completed`}
        className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg bg-transparent px-2.5 py-1.5 text-left transition-colors hover:bg-black/[0.035] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-70 dark:hover:bg-white/[0.08]"
      >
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
          <span className="flex min-w-0 items-baseline justify-between gap-1.5">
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
            {tag ? (
              <span className="shrink-0 text-3xs text-muted-foreground/60 tabular-nums">{tag}</span>
            ) : null}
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
      </button>
    </li>
  );
}

function CompletedOutcomeRow({
  todo,
  locale,
  canToggle,
  busy,
  animateCheck,
  onToggle,
}: {
  readonly todo: BotUserTodo;
  readonly locale: string;
  readonly canToggle: boolean;
  readonly busy: boolean;
  readonly animateCheck: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const timeLabel = formatClockTime(todo.completedAt, locale);

  return (
    <li data-bot-todo-row={todo.id} data-bot-todo-status="completed">
      <button
        type="button"
        disabled={!canToggle || busy}
        onClick={onToggle}
        aria-label={gt`Reopen "${{ title: todo.title }}"`}
        className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg bg-transparent px-2.5 py-1.5 text-left transition-colors hover:bg-black/[0.035] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-70 dark:hover:bg-white/[0.08]"
      >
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
          <span className="flex min-w-0 items-baseline justify-between gap-1.5">
            <span
              dir={textDirection(todo.title)}
              className="min-w-0 flex-1 truncate text-xs text-muted-foreground/60"
            >
              {todo.title}
            </span>
            {timeLabel ? (
              <span className="shrink-0 text-3xs text-muted-foreground/60 tabular-nums">
                {timeLabel}
              </span>
            ) : null}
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
      </button>
    </li>
  );
}

function BotOutcomeHistoryDialog({
  open,
  onOpenChange,
  environmentId,
  botId,
  canToggle,
  busyId,
  onReopen,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly canToggle: boolean;
  readonly busyId: BotUserTodoId | null;
  readonly onReopen: (todo: BotUserTodo) => void;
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
              canToggle={canToggle}
              busyId={busyId}
              onReopen={onReopen}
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
  canToggle,
  busyId,
  onReopen,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly locale: string;
  readonly canToggle: boolean;
  readonly busyId: BotUserTodoId | null;
  readonly onReopen: (todo: BotUserTodo) => void;
}) {
  const gt = useGT();
  const historyResult = useAtomValue(
    botEnvironment.todos.history({ environmentId, input: { botId, limit: HISTORY_LIMIT } }),
  );
  if (historyResult._tag === "Initial") {
    return <p className="py-4 text-center text-xs text-muted-foreground">{gt`Loading…`}</p>;
  }
  const items = AsyncResult.getOrElse(historyResult, () => EMPTY_TODOS);
  if (items.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-muted-foreground">{gt`No completed outcomes yet.`}</p>
    );
  }
  return (
    <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
      {items.map((todo) => (
        <li key={todo.id} className="flex items-start gap-2.5 py-2.5 first:pt-0 last:pb-0">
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
          {canToggle ? (
            <Button
              variant="ghost-muted"
              size="micro"
              disabled={busyId === todo.id}
              onClick={() => onReopen(todo)}
            >
              {gt`Reopen`}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
