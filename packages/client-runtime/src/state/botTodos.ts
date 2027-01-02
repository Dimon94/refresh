// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Local calendar-day rollover clock for React hooks, outside an Effect runtime.

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotRun, BotRunId, BotUserTodo } from "@t3tools/contracts/bots";

export interface VisibilityDocument {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener: (event: "visibilitychange", listener: () => void) => void;
  removeEventListener: (event: "visibilitychange", listener: () => void) => void;
}

export interface BotOutcomeTodoItem {
  readonly todo: BotUserTodo;
  readonly carriedOverDays: number;
  readonly isCarriedOver: boolean;
}

export interface BotOutcomeTodosProjection {
  readonly dayKey: string;
  readonly active: ReadonlyArray<BotOutcomeTodoItem>;
  readonly completedToday: ReadonlyArray<BotUserTodo>;
  readonly openCount: number;
  readonly completedTodayCount: number;
  readonly totalVisibleCount: number;
  readonly hasInProgress: boolean;
}

export type BotOutcomeTodoTargetSource = "origin" | "linked_thread" | "linked_run" | "bot_main";

export interface BotOutcomeTodoTarget {
  readonly threadId: ThreadId;
  readonly source: BotOutcomeTodoTargetSource;
}

const LINKED_THREAD_PREFIX = "thread:";

export function parseBotTodoLinkedThreadId(linkedTaskId: string | null): ThreadId | null {
  if (linkedTaskId === null || !linkedTaskId.startsWith(LINKED_THREAD_PREFIX)) return null;
  const raw = linkedTaskId.slice(LINKED_THREAD_PREFIX.length).trim();
  return raw.length > 0 ? ThreadId.make(raw) : null;
}

export function buildOpenedBotRunThreadMap(
  runs: ReadonlyArray<Pick<BotRun, "id" | "threadState" | "threadId">>,
): ReadonlyMap<BotRunId, ThreadId> {
  const map = new Map<BotRunId, ThreadId>();
  for (const run of runs) {
    if (run.threadState === "opened" && run.threadId !== null) {
      map.set(run.id, run.threadId);
    }
  }
  return map;
}

/**
 * Resolves the conversation/thread a human jumps to when clicking an outcome row.
 * Priority: `originThreadId` -> `linkedTaskId` (`thread:<id>`) -> opened `linkedRunId` -> Bot main conversation.
 * When already viewing `originThreadId` and a distinct linked thread/run exists, prefers that linked session.
 */
export function resolveBotOutcomeTodoTarget(
  todo: Pick<BotUserTodo, "originThreadId" | "linkedTaskId" | "linkedRunId">,
  options?: {
    readonly currentThreadId?: ThreadId | null | undefined;
    readonly botMainThreadId?: ThreadId | null | undefined;
    readonly runThreadIdByRunId?: ReadonlyMap<BotRunId, ThreadId> | undefined;
  },
): BotOutcomeTodoTarget | null {
  const linkedThreadId = parseBotTodoLinkedThreadId(todo.linkedTaskId);
  const linkedRunThreadId =
    todo.linkedRunId === null ? null : (options?.runThreadIdByRunId?.get(todo.linkedRunId) ?? null);
  const currentThreadId = options?.currentThreadId ?? null;

  if (todo.originThreadId !== null) {
    if (currentThreadId !== null && todo.originThreadId === currentThreadId) {
      if (linkedThreadId !== null && linkedThreadId !== currentThreadId) {
        return { threadId: linkedThreadId, source: "linked_thread" };
      }
      if (linkedRunThreadId !== null && linkedRunThreadId !== currentThreadId) {
        return { threadId: linkedRunThreadId, source: "linked_run" };
      }
    }
    return { threadId: todo.originThreadId, source: "origin" };
  }

  if (linkedThreadId !== null) {
    return { threadId: linkedThreadId, source: "linked_thread" };
  }
  if (linkedRunThreadId !== null) {
    return { threadId: linkedRunThreadId, source: "linked_run" };
  }
  if (options?.botMainThreadId != null) {
    return { threadId: options.botMainThreadId, source: "bot_main" };
  }
  return null;
}

const DEFAULT_LOCAL_DAY_FORMATTER = new Intl.DateTimeFormat("en-CA");
const DAY_MS = 24 * 60 * 60 * 1000;

export function formatLocalDayKey(dateOrMs: Date | number, timeZone?: string): string {
  const formatter = timeZone
    ? new Intl.DateTimeFormat("en-CA", { timeZone })
    : DEFAULT_LOCAL_DAY_FORMATTER;
  return formatter.format(dateOrMs);
}

function parseDayKeyUtcMs(dayKey: string): number {
  const [yearRaw, monthRaw, dayRaw] = dayKey.split("-");
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return NaN;
  return Date.UTC(year, month - 1, day);
}

export function daysBetweenLocalDayKeys(earlierDayKey: string, laterDayKey: string): number {
  const earlierMs = parseDayKeyUtcMs(earlierDayKey);
  const laterMs = parseDayKeyUtcMs(laterDayKey);
  if (!Number.isFinite(earlierMs) || !Number.isFinite(laterMs)) return 0;
  return Math.max(0, Math.round((laterMs - earlierMs) / DAY_MS));
}

/** Milliseconds until 00:00:01 of the next local calendar day (single-shot timer, no polling). */
export function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0);
  return Math.max(1_000, nextMidnight.getTime() - now.getTime());
}

/**
 * Watches local calendar-day rollover using a single timer targeting 00:00:01 plus a
 * visibilitychange recalibration after sleep/wake. Zero polling.
 */
export function subscribeLocalDayBoundary(
  onDayChange: (dayKey: string) => void,
  options?: {
    readonly doc?: VisibilityDocument | null;
    readonly now?: () => Date;
  },
): () => void {
  const getNow = options?.now ?? (() => new Date());
  let currentDayKey = formatLocalDayKey(getNow());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const checkAndReschedule = () => {
    if (disposed) return;
    clearTimer();
    const now = getNow();
    const nextDayKey = formatLocalDayKey(now);
    if (nextDayKey !== currentDayKey) {
      currentDayKey = nextDayKey;
      onDayChange(nextDayKey);
    }
    timer = setTimeout(checkAndReschedule, msUntilNextLocalMidnight(now));
  };

  const handleVisibility = () => {
    if (options?.doc && options.doc.visibilityState !== "visible") return;
    checkAndReschedule();
  };

  timer = setTimeout(checkAndReschedule, msUntilNextLocalMidnight(getNow()));
  options?.doc?.addEventListener("visibilitychange", handleVisibility);

  return () => {
    disposed = true;
    clearTimer();
    options?.doc?.removeEventListener("visibilitychange", handleVisibility);
  };
}

function activeStatusRank(status: BotUserTodo["status"]): number {
  switch (status) {
    case "in_progress":
      return 0;
    case "waiting":
      return 1;
    case "pending":
      return 2;
    default:
      return 3;
  }
}

export function projectBotOutcomeTodos(
  todos: ReadonlyArray<BotUserTodo>,
  options?: {
    readonly now?: Date | number;
    readonly dayKey?: string;
    readonly timeZone?: string;
  },
): BotOutcomeTodosProjection {
  const timeZone = options?.timeZone;
  const dayKey = options?.dayKey ?? formatLocalDayKey(options?.now ?? Date.now(), timeZone);

  const active: Array<BotOutcomeTodoItem> = [];
  const completedToday: Array<BotUserTodo> = [];

  for (const todo of todos) {
    if (todo.status === "cancelled") continue;
    if (todo.status === "completed") {
      if (todo.completedAt === null) continue;
      const completedMs = Date.parse(todo.completedAt);
      if (!Number.isFinite(completedMs)) continue;
      if (formatLocalDayKey(completedMs, timeZone) === dayKey) {
        completedToday.push(todo);
      }
      continue;
    }

    const createdMs = Date.parse(todo.createdAt);
    const createdDayKey = Number.isFinite(createdMs)
      ? formatLocalDayKey(createdMs, timeZone)
      : dayKey;
    const carriedOverDays = daysBetweenLocalDayKeys(createdDayKey, dayKey);
    active.push({
      todo,
      carriedOverDays,
      isCarriedOver: carriedOverDays > 0,
    });
  }

  active.sort((left, right) => {
    const rankDiff = activeStatusRank(left.todo.status) - activeStatusRank(right.todo.status);
    if (rankDiff !== 0) return rankDiff;
    if (left.todo.status === "in_progress") {
      return (
        right.todo.updatedAt.localeCompare(left.todo.updatedAt) ||
        right.todo.id.localeCompare(left.todo.id)
      );
    }
    if (right.carriedOverDays !== left.carriedOverDays) {
      return right.carriedOverDays - left.carriedOverDays;
    }
    return (
      left.todo.createdAt.localeCompare(right.todo.createdAt) ||
      left.todo.id.localeCompare(right.todo.id)
    );
  });

  completedToday.sort((left, right) => {
    const leftAt = left.completedAt ?? left.updatedAt;
    const rightAt = right.completedAt ?? right.updatedAt;
    return rightAt.localeCompare(leftAt) || right.id.localeCompare(left.id);
  });

  return {
    dayKey,
    active,
    completedToday,
    openCount: active.length,
    completedTodayCount: completedToday.length,
    totalVisibleCount: active.length + completedToday.length,
    hasInProgress: active.some((item) => item.todo.status === "in_progress"),
  };
}
