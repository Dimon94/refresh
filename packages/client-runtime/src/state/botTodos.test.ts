// oxlint-disable effecttsgo/global-date -- Tests local calendar-day rollover arithmetic with explicit local Date fixtures.

import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { BotId, BotUserTodoId, type BotUserTodo } from "@t3tools/contracts/bots";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  daysBetweenLocalDayKeys,
  formatLocalDayKey,
  msUntilNextLocalMidnight,
  projectBotOutcomeTodos,
  subscribeLocalDayBoundary,
} from "./botTodos.ts";

function makeTodo(
  overrides: Omit<Partial<BotUserTodo>, "id"> & { readonly id: string },
): BotUserTodo {
  return {
    id: BotUserTodoId.make(overrides.id),
    botId: overrides.botId ?? BotId.make("bot-1"),
    title: overrides.title ?? `Task ${overrides.id}`,
    status: overrides.status ?? "pending",
    resultSummary: overrides.resultSummary ?? null,
    dedupeKey: overrides.dedupeKey ?? null,
    originThreadId: overrides.originThreadId ?? null,
    originMessageId: overrides.originMessageId ?? null,
    linkedRunId: overrides.linkedRunId ?? null,
    linkedTaskId: overrides.linkedTaskId ?? null,
    completedBy: overrides.completedBy ?? null,
    createdAt: overrides.createdAt ?? IsoDateTime.make("2026-12-29T02:00:00.000Z"),
    updatedAt: overrides.updatedAt ?? IsoDateTime.make("2026-12-29T02:00:00.000Z"),
    completedAt: overrides.completedAt ?? null,
  };
}

describe("botTodos client-runtime projection", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps active & carried-over items while hiding previous-day completions at local midnight", () => {
    const timeZone = "Asia/Shanghai";
    // Local Shanghai time: 2026-12-29 10:00:00 (+08:00)
    const now = Date.parse("2026-12-29T02:00:00.000Z");

    const todos: BotUserTodo[] = [
      makeTodo({
        id: "in-prog",
        title: "Active pricing audit",
        status: "in_progress",
        createdAt: IsoDateTime.make("2026-12-27T04:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-12-29T01:55:00.000Z"),
      }),
      makeTodo({
        id: "waiting-1",
        title: "Confirm release notes",
        status: "waiting",
        createdAt: IsoDateTime.make("2026-12-29T01:30:00.000Z"),
      }),
      makeTodo({
        id: "carried-yesterday",
        title: "Review dark mode contrast",
        status: "pending",
        // 2026-12-28 18:00 Shanghai = 2026-12-28T10:00:00Z
        createdAt: IsoDateTime.make("2026-12-28T10:00:00.000Z"),
      }),
      makeTodo({
        id: "pending-today",
        title: "Draft changelog",
        status: "pending",
        createdAt: IsoDateTime.make("2026-12-29T01:00:00.000Z"),
      }),
      makeTodo({
        id: "done-today",
        title: "Merge upstream",
        status: "completed",
        // 2026-12-29 00:05 Shanghai = 2026-12-28T16:05:00Z (same local day!)
        completedAt: IsoDateTime.make("2026-12-28T16:05:00.000Z"),
        completedBy: "bot",
      }),
      makeTodo({
        id: "done-yesterday",
        title: "Yesterday task",
        status: "completed",
        // 2026-12-28 23:59 Shanghai = 2026-12-28T15:59:00Z (previous local day -> hidden!)
        completedAt: IsoDateTime.make("2026-12-28T15:59:00.000Z"),
        completedBy: "bot",
      }),
      makeTodo({
        id: "dismissed",
        title: "Dismissed task",
        status: "cancelled",
      }),
    ];

    const projection = projectBotOutcomeTodos(todos, { now, timeZone });
    expect(projection.dayKey).toBe("2026-12-29");
    expect(projection.active.map((entry) => entry.todo.id)).toEqual([
      "in-prog",
      "waiting-1",
      "carried-yesterday",
      "pending-today",
    ]);
    expect(projection.active[0]?.carriedOverDays).toBe(2);
    expect(projection.active[2]?.carriedOverDays).toBe(1);
    expect(projection.active[2]?.isCarriedOver).toBe(true);
    expect(projection.active[3]?.isCarriedOver).toBe(false);
    expect(projection.completedToday.map((item) => item.id)).toEqual(["done-today"]);
    expect(projection.openCount).toBe(4);
    expect(projection.completedTodayCount).toBe(1);
    expect(projection.hasInProgress).toBe(true);

    // Cross into next local day (2026-12-30 00:01 Shanghai = 2026-12-29T16:01:00Z):
    // done-today disappears automatically while active items remain.
    const nextDay = projectBotOutcomeTodos(todos, {
      now: Date.parse("2026-12-29T16:01:00.000Z"),
      timeZone,
    });
    expect(nextDay.dayKey).toBe("2026-12-30");
    expect(nextDay.completedToday).toEqual([]);
    expect(nextDay.active.map((entry) => entry.todo.id)).toEqual([
      "in-prog",
      "waiting-1",
      "carried-yesterday",
      "pending-today",
    ]);
    expect(nextDay.active[2]?.carriedOverDays).toBe(2);
    expect(nextDay.active[3]?.carriedOverDays).toBe(1);
  });

  it("computes calendar-day differences and next local midnight accurately", () => {
    expect(daysBetweenLocalDayKeys("2026-12-28", "2026-12-29")).toBe(1);
    expect(daysBetweenLocalDayKeys("2026-12-29", "2026-12-28")).toBe(0);
    const almostMidnight = new Date(2026, 11, 29, 23, 59, 55, 0);
    expect(msUntilNextLocalMidnight(almostMidnight)).toBe(6_000);
  });

  it("fires subscribeLocalDayBoundary on midnight timeout and visibilitychange wake without polling", () => {
    vi.useFakeTimers();
    let currentTime = new Date(2026, 11, 29, 23, 59, 58, 0);
    vi.setSystemTime(currentTime);

    const listeners = new Set<() => void>();
    const fakeDoc = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (_event: "visibilitychange", listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_event: "visibilitychange", listener: () => void) => {
        listeners.delete(listener);
      },
    };
    const seen: string[] = [];
    const unsubscribe = subscribeLocalDayBoundary((dayKey) => seen.push(dayKey), {
      doc: fakeDoc,
      now: () => currentTime,
    });

    currentTime = new Date(2026, 11, 30, 0, 0, 1, 500);
    vi.advanceTimersByTime(3_500);
    expect(seen).toEqual([formatLocalDayKey(new Date(2026, 11, 30, 0, 0, 1))]);

    // Simulate laptop sleep across another day and waking up via visibilitychange.
    currentTime = new Date(2026, 11, 31, 9, 0, 0, 0);
    vi.setSystemTime(currentTime);
    for (const listener of listeners) listener();
    expect(seen).toEqual([
      formatLocalDayKey(new Date(2026, 11, 30, 0, 0, 1)),
      formatLocalDayKey(new Date(2026, 11, 31, 9, 0, 0)),
    ]);

    unsubscribe();
    expect(listeners.size).toBe(0);
  });
});
