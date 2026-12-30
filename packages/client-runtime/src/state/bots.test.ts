import {
  applyBotGroupRoomStreamEvent,
  BotGroupId,
  BotGroupMessageId,
  BotGroupTurnId,
  BotId,
  BotRunId,
  botConversationThreadId,
  botGroupThreadId,
  botHomeProjectId,
  type Bot,
  type BotGroup,
  type BotGroupMessage,
  type BotGroupRoomStreamEvent,
  type BotGroupSnapshot,
} from "@t3tools/contracts/bots";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import {
  isEmptyBotConversationThread,
  presenceToAvatarProps,
  projectBotPresence,
  reduceBotGroupRoomStream,
  resolveBotActiveThreadId,
  resolveBotOpenThreadId,
  type BotConversationShellSummary,
  type BotPresenceThreadShell,
} from "./bots.ts";
import { resolveThreadListRowStatus, hasUnseenCompletion } from "./threadStatus.ts";
import type { ThreadRunSummary, ThreadRuntimeSummary } from "./models.ts";

const botId = BotId.make("weekly-bot");
const conv1 = botConversationThreadId(botId, 1);
const conv2 = botConversationThreadId(botId, 2);

const makeShell = (
  overrides: Partial<BotConversationShellSummary> = {},
): BotConversationShellSummary => ({
  id: conv1,
  deletedAt: null,
  archivedAt: null,
  settledOverride: null,
  itemCount: 0,
  visibleItemCount: 0,
  latestUserMessageAt: null,
  latestRun: null,
  ...overrides,
});

describe("bot lazy materialization helpers", () => {
  it("flags only 0-message bot-conversation threads as empty", () => {
    expect(isEmptyBotConversationThread(makeShell())).toBe(true);
    expect(isEmptyBotConversationThread(makeShell({ id: ThreadId.make("regular-thread") }))).toBe(
      false,
    );
    expect(isEmptyBotConversationThread(makeShell({ itemCount: 1 }))).toBe(false);
    expect(isEmptyBotConversationThread(makeShell({ visibleItemCount: 1 }))).toBe(false);
    expect(
      isEmptyBotConversationThread(makeShell({ latestUserMessageAt: "2026-12-16T00:00:00.000Z" })),
    ).toBe(false);
  });

  it("resolves active thread only when present, open, and non-empty", () => {
    expect(resolveBotActiveThreadId({ conversationThreadId: null }, [makeShell()])).toBeNull();
    expect(resolveBotActiveThreadId({ conversationThreadId: conv1 }, [])).toBeNull();
    expect(resolveBotActiveThreadId({ conversationThreadId: conv1 }, [makeShell()])).toBeNull();
    expect(
      resolveBotActiveThreadId({ conversationThreadId: conv1 }, [
        makeShell({ itemCount: 2, settledOverride: "settled" }),
      ]),
    ).toBeNull();
    expect(
      resolveBotActiveThreadId({ conversationThreadId: conv1 }, [
        makeShell({ itemCount: 2, deletedAt: "2026-12-16T00:00:00.000Z" }),
      ]),
    ).toBeNull();
    expect(
      resolveBotActiveThreadId({ conversationThreadId: conv2 }, [
        makeShell({ id: conv1, itemCount: 2 }),
        makeShell({ id: conv2, itemCount: 2 }),
      ]),
    ).toBe(conv2);
  });
});

function makeBot(id: string): Bot {
  const typedId = BotId.make(id);
  return {
    id: typedId,
    name: id,
    avatar: { shape: "blob", color: "green", eyes: "dot" },
    homeProjectId: ProjectId.make(`project:${id}`),
    conversationThreadId: botConversationThreadId(typedId, 1),
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
}

function makePresenceShell(
  bot: Bot,
  overrides: Partial<BotPresenceThreadShell> = {},
): BotPresenceThreadShell {
  return {
    id: bot.conversationThreadId ?? botConversationThreadId(bot.id, 1),
    projectId: bot.homeProjectId,
    title: `${bot.name} thread`,
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    itemCount: 2,
    visibleItemCount: 2,
    latestUserMessageAt: "2026-12-16T00:00:00.000Z",
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    activityPhase: null,
    activityLabel: null,
    updatedAt: "2026-12-16T00:00:00.000Z",
    lastVisitedAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  };
}

function makeRuntime(
  status: ThreadRuntimeSummary["status"],
  activeRunId: string | null,
  lastError: string | null = null,
): ThreadRuntimeSummary {
  return {
    status,
    activeRunId: activeRunId === null ? null : RunId.make(activeRunId),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError,
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
}

function makeRunSummary(
  runId: string,
  status: ThreadRunSummary["status"],
  completedAt: string | null,
): ThreadRunSummary {
  return {
    runId: RunId.make(runId),
    status,
    requestedAt: "2026-12-16T00:00:00.000Z",
    startedAt: "2026-12-16T00:00:00.000Z",
    completedAt,
    assistantMessageId: null,
  };
}

describe("projectBotPresence", () => {
  it("shares the pinned avatar priority across direct chat and background runs", () => {
    const bot = {
      ...makeBot("orbit"),
      homeProjectId: botHomeProjectId(BotId.make("orbit")),
      pinnedAt: IsoDateTime.make("2026-12-16T00:00:00.000Z"),
    };
    const threadId = ThreadId.make("background");
    const direct = makePresenceShell(bot);
    const run = {
      botId: bot.id,
      threadId,
      startedAt: IsoDateTime.make(direct.updatedAt),
      outcome: { status: "running" as const },
    };
    const state = (
      shells: BotPresenceThreadShell[],
      runningRuns: Parameters<typeof projectBotPresence>[0]["runningRuns"] = [],
    ) => {
      const projection = projectBotPresence({
        bots: [bot],
        shells: [direct, ...shells],
        runningRuns,
      });
      const entry = projection.byBotId.get(bot.id);
      expect(projection.pinned[0]?.entry).toBe(entry);
      return presenceToAvatarProps(entry);
    };
    const tool = makePresenceShell(bot, {
      id: threadId,
      runtime: makeRuntime("running", "r"),
      activityPhase: "tool",
    });
    const waiting = makePresenceShell(bot, { hasPendingApprovals: true });
    const failed = makePresenceShell(bot, {
      id: ThreadId.make("failed"),
      runtime: makeRuntime("failed", null, "failed"),
    });
    const unseen = makePresenceShell(bot, {
      id: ThreadId.make("unseen"),
      latestRun: makeRunSummary("done", "completed", "2026-12-16T02:00:00.000Z"),
      lastVisitedAt: null,
    });
    const thinking = { ...tool, activityPhase: "thinking" as const };
    const quiet = { activityState: "thinking", backgroundRunning: false };
    expect(state([]).activityState).toBe("idle");
    expect(state([thinking])).toEqual(quiet);
    expect(state([thinking], [run])).toEqual({ ...quiet, backgroundRunning: true });
    expect(state([], [run])).toEqual(quiet);
    const started = { ...run, startReceivedAt: run.startedAt };
    expect(state([], [started]).backgroundRunning).toBe(true);
    expect(state([], [{ ...started, threadState: "deleted" }])).toEqual(quiet);
    expect(state([thinking], [{ ...started, finishReceivedAt: run.startedAt }])).toEqual(quiet);
    expect(state([{ ...thinking, blockedOnThreadWait: true }], [started])).toEqual(quiet);
    expect(state([{ ...tool, runtime: makeRuntime("queued", null) }], [started])).toEqual(quiet);
    for (const status of ["queued", "preparing", "waiting", "failed"] as const) {
      expect(state([{ ...thinking, runtime: makeRuntime(status, null) }], [run])).toEqual(quiet);
    }
    expect(state([tool, failed], [run]).activityState).toBe("working");
    expect(state([thinking, waiting], [run])).toEqual({
      activityState: "waiting",
      backgroundRunning: false,
    });
    expect(state([tool, waiting], [run]).activityState).toBe("waiting");
    expect(state([failed, unseen])).toEqual({ activityState: "error", backgroundRunning: false });
    expect(state([unseen]).activityState).toBe("unseen");
  });

  it("keeps the failed result but clears the dated quota notification on visit", () => {
    const bot = makeBot("limited");
    const shell = makePresenceShell(bot, {
      runtime: { ...makeRuntime("failed", null), lastErrorClass: "usage_limit" },
      latestRun: makeRunSummary("limited", "failed", "2026-12-29T06:04:52.000Z"),
      lastVisitedAt: "2026-12-29T14:04:30.000Z",
    });
    expect(resolveThreadListRowStatus({ ...shell, lastVisitedAt: null })).toBe("limited");
    expect(resolveThreadListRowStatus(shell)).toBe("ready");
    expect(projectBotPresence({ bots: [bot], shells: [shell] }).byBotId.get(bot.id)?.bucket).toBe(
      "idle",
    );
    expect(shell.latestRun?.status).toBe("failed");
  });

  it("classifies bots into mutually exclusive running, todo (waiting > error > unseen), and idle with 3/3/3 caps", () => {
    const bots = Array.from({ length: 12 }, (_, idx) => makeBot(`bot-${idx}`));
    const shells: Array<BotPresenceThreadShell> = [
      makePresenceShell(bots[0]!, {
        runtime: makeRuntime("running", "r0"),
        activityPhase: "tool",
        activityLabel: "vp test run",
        updatedAt: "2026-12-16T01:04:00.000Z",
      }),
      makePresenceShell(bots[1]!, {
        runtime: makeRuntime("running", "r1"),
        activityPhase: "thinking",
        updatedAt: "2026-12-16T01:03:00.000Z",
      }),
      makePresenceShell(bots[2]!, {
        runtime: makeRuntime("running", "r2"),
        activityPhase: "tool",
        updatedAt: "2026-12-16T01:02:00.000Z",
      }),
      makePresenceShell(bots[3]!, {
        runtime: makeRuntime("preparing", "r3"),
        updatedAt: "2026-12-16T01:01:00.000Z",
      }),
      makePresenceShell(bots[4]!, {
        latestRun: makeRunSummary("r4", "completed", "2026-12-16T02:00:00.000Z"),
        lastVisitedAt: "2026-12-16T01:00:00.000Z",
      }),
      makePresenceShell(bots[5]!, {
        runtime: makeRuntime("failed", null, "timeout"),
        latestRun: makeRunSummary("r5", "failed", "2026-12-16T02:00:00.000Z"),
        lastVisitedAt: "2026-12-16T01:00:00.000Z",
      }),
      makePresenceShell(bots[6]!, {
        hasPendingApprovals: true,
        runtime: makeRuntime("running", "r6"),
      }),
      makePresenceShell(bots[7]!, {
        latestRun: makeRunSummary("r7", "completed", "2026-12-16T02:05:00.000Z"),
        lastVisitedAt: "2026-12-16T01:00:00.000Z",
      }),
    ];

    const projection = projectBotPresence({ bots, shells });
    expect(projection.running.total).toBe(4);
    expect(projection.running.visible).toHaveLength(3);
    expect(projection.running.overflowCount).toBe(1);
    expect(projection.running.visible[0]?.activityPhase).toBe("tool");
    expect(projection.running.visible[0]?.activityLabel).toBe("vp test run");

    const runningIds = new Set(projection.running.all.map((entry) => entry.bot.id));
    expect(projection.todos.all.some((entry) => runningIds.has(entry.bot.id))).toBe(false);

    expect(projection.todos.all.map((entry) => entry.todoKind)).toEqual([
      "waiting",
      "error",
      "unseen",
      "unseen",
    ]);
    expect(projection.todos.visible).toHaveLength(3);
    expect(projection.todos.overflowCount).toBe(1);

    expect(projection.idle.total).toBe(4);
    expect(projection.idle.visible).toHaveLength(3);
    expect(projection.idle.overflowCount).toBe(1);
  });

  it("opens the thread behind a Bot's status instead of an empty conversation", () => {
    const withoutConversation = { ...makeBot("inspection"), conversationThreadId: null };
    const withConversation = makeBot("ceo");
    const runThreadId = ThreadId.make("background-run");
    const completed = {
      id: runThreadId,
      latestRun: makeRunSummary("r-done", "completed", "2026-12-16T02:00:00.000Z"),
      lastVisitedAt: "2026-12-16T01:00:00.000Z",
    };
    const running = { id: runThreadId, runtime: makeRuntime("running", "r-live") };
    const openTarget = (bot: Bot, run: Partial<BotPresenceThreadShell>) => {
      const shells = [
        makePresenceShell(bot, run),
        ...(bot.conversationThreadId === null ? [] : [makePresenceShell(bot)]),
      ];
      const entry = projectBotPresence({ bots: [bot], shells }).byBotId.get(bot.id)!;
      return resolveBotOpenThreadId(entry, shells);
    };

    expect(openTarget(withoutConversation, completed)).toBe(runThreadId);
    expect(openTarget(withConversation, completed)).toBe(runThreadId);
    expect(openTarget(withoutConversation, running)).toBe(runThreadId);
    expect(openTarget(withConversation, running)).toBe(withConversation.conversationThreadId);
  });

  it("converges Quiet Runs directly to idle without surfacing an unseen todo", () => {
    const quietBot = makeBot("quiet-bot");
    const projection = projectBotPresence({
      bots: [quietBot],
      shells: [
        makePresenceShell(quietBot, {
          latestRun: makeRunSummary("r-quiet", "completed", "2026-12-16T02:00:00.000Z"),
          lastVisitedAt: "2026-12-16T01:00:00.000Z",
          source: { latestRunQuiet: true, pendingRuntimeRequest: null },
        }),
      ],
    });
    expect(projection.todos.total).toBe(0);
    expect(projection.running.total).toBe(0);
    expect(projection.idle.total).toBe(1);
  });

  it("excludes disabled bots from all buckets and caps", () => {
    const disabled = Array.from({ length: 3 }, (_, idx) => ({
      ...makeBot(`disabled-${idx}`),
      status: "disabled" as const,
    }));
    const enabled = makeBot("enabled-only");
    const bots = [...disabled, enabled];
    const shells = bots.map((bot) => makePresenceShell(bot, { hasPendingApprovals: true }));
    const projection = projectBotPresence({ bots, shells });
    expect(projection.todos.total).toBe(1);
    expect(projection.todos.visible.map((entry) => entry.bot.id)).toEqual([enabled.id]);
    expect(projection.todos.overflowCount).toBe(0);
    expect(projection.idle.total).toBe(0);
  });

  it("projects materialized group threads into running/waiting presence and ignores empty group threads", () => {
    const groupId = BotGroupId.make("war-room");
    const runningBot = { ...makeBot("arch"), conversationThreadId: null };
    const waitingBot = { ...makeBot("rev"), conversationThreadId: null };
    const emptyBot = { ...makeBot("qa"), conversationThreadId: null };
    const projection = projectBotPresence({
      bots: [runningBot, waitingBot, emptyBot],
      shells: [
        makePresenceShell(runningBot, {
          id: botGroupThreadId(groupId, runningBot.id, 1),
          runtime: makeRuntime("running", "r-arch"),
          activityPhase: "tool",
          activityLabel: "rg contracts",
        }),
        makePresenceShell(waitingBot, {
          id: botGroupThreadId(groupId, waitingBot.id, 1),
          hasPendingApprovals: true,
        }),
        makePresenceShell(emptyBot, {
          id: botGroupThreadId(groupId, emptyBot.id, 1),
          itemCount: 0,
          visibleItemCount: 0,
          latestUserMessageAt: null,
          latestRun: null,
          hasPendingApprovals: true,
        }),
      ],
    });
    expect(projection.running.visible.map((entry) => entry.bot.id)).toEqual([runningBot.id]);
    expect(projection.running.visible[0]?.activityPhase).toBe("tool");
    expect(projection.running.visible[0]?.activityLabel).toBe("rg contracts");
    expect(projection.todos.visible.map((entry) => entry.bot.id)).toEqual([waitingBot.id]);
    expect(projection.todos.visible[0]?.todoKind).toBe("waiting");
    expect(projection.idle.visible.map((entry) => entry.bot.id)).toEqual([emptyBot.id]);
  });

  it("promotes wakeBreaker tripped, mail tripped, and undeliveredReports bots out of idle into todo error", () => {
    const breakerBot: Bot = {
      ...makeBot("breaker"),
      wakeBreaker: {
        maxRunsPerHour: PositiveInt.make(20),
        trippedAt: IsoDateTime.make("2026-12-16T03:00:00.000Z"),
        trippedReason: null,
      },
    };
    const mailTrippedBot: Bot = {
      ...makeBot("mail-tripped"),
      mail: {
        mounted: true,
        paused: false,
        tripped: true,
        undeliveredReports: NonNegativeInt.make(0),
      },
    };
    const undeliveredBot: Bot = {
      ...makeBot("undelivered"),
      mail: {
        mounted: true,
        paused: false,
        tripped: false,
        undeliveredReports: NonNegativeInt.make(2),
        lastUndeliveredReason: "target archived",
      },
    };
    const healthyBot = makeBot("healthy");
    const bots = [breakerBot, mailTrippedBot, undeliveredBot, healthyBot];
    const shells = bots.map((bot) => makePresenceShell(bot));

    const projection = projectBotPresence({ bots, shells });
    expect(projection.idle.all.map((entry) => entry.bot.id)).toEqual([healthyBot.id]);
    expect(projection.todos.all).toHaveLength(3);
    expect(projection.todos.all.every((entry) => entry.todoKind === "error")).toBe(true);
    expect(projection.byBotId.get(breakerBot.id)).toMatchObject({
      bucket: "todo",
      todoKind: "error",
      activityLabel: "Background runs paused (20/hr limit reached)",
      updatedAt: "2026-12-16T03:00:00.000Z",
    });
    expect(projection.byBotId.get(mailTrippedBot.id)).toMatchObject({
      bucket: "todo",
      todoKind: "error",
      activityLabel: "Delegated tasks paused after error",
    });
    expect(projection.byBotId.get(undeliveredBot.id)).toMatchObject({
      bucket: "todo",
      todoKind: "error",
      activityLabel: "2 undelivered task reports: target archived",
    });
  });

  it("marks never-visited completed Bot home threads as unseen without affecting non-Bot or quiet/settled threads", () => {
    const bot: Bot = {
      ...makeBot("watcher"),
      homeProjectId: botHomeProjectId(BotId.make("watcher")),
    };
    const runThreadId = ThreadId.make("bg-run-1");
    const unvisitedCompleted = makePresenceShell(bot, {
      id: runThreadId,
      latestRun: makeRunSummary("r-bg", "completed", "2026-12-16T02:00:00.000Z"),
      lastVisitedAt: null,
    });

    expect(hasUnseenCompletion(unvisitedCompleted)).toBe(true);
    expect(
      hasUnseenCompletion({
        ...unvisitedCompleted,
        latestRun: null,
        source: {
          latestRunQuiet: false,
          lastResultAt: DateTime.makeUnsafe("2026-12-16T02:05:00.000Z"),
        },
      }),
    ).toBe(true);
    expect(
      hasUnseenCompletion({
        ...unvisitedCompleted,
        lastVisitedAt: "2026-12-16T02:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      hasUnseenCompletion({
        ...unvisitedCompleted,
        source: {
          latestRunQuiet: true,
          lastResultAt: DateTime.makeUnsafe("2026-12-16T02:00:00.000Z"),
        },
      }),
    ).toBe(false);
    expect(
      hasUnseenCompletion({
        ...unvisitedCompleted,
        settledOverride: "settled",
      }),
    ).toBe(false);
    expect(
      hasUnseenCompletion({
        ...unvisitedCompleted,
        archivedAt: "2026-12-16T02:01:00.000Z",
      }),
    ).toBe(false);
    expect(
      hasUnseenCompletion({
        ...unvisitedCompleted,
        deletedAt: "2026-12-16T02:01:00.000Z",
      }),
    ).toBe(false);
    expect(
      hasUnseenCompletion({
        ...unvisitedCompleted,
        projectId: ProjectId.make("regular-project"),
      }),
    ).toBe(false);

    const unseenProjection = projectBotPresence({
      bots: [bot],
      shells: [makePresenceShell(bot), unvisitedCompleted],
    });
    expect(unseenProjection.byBotId.get(bot.id)).toMatchObject({
      bucket: "todo",
      todoKind: "unseen",
      threadId: runThreadId,
    });

    const visitedProjection = projectBotPresence({
      bots: [bot],
      shells: [
        makePresenceShell(bot),
        { ...unvisitedCompleted, lastVisitedAt: "2026-12-16T02:00:00.000Z" },
      ],
    });
    expect(visitedProjection.byBotId.get(bot.id)?.bucket).toBe("idle");
  });

  it("projects pinned bots in pinnedAt order with runningCount and deduplicates them from dock slices", () => {
    const firstPinned: Bot = {
      ...makeBot("pin-first"),
      pinnedAt: IsoDateTime.make("2026-12-16T01:00:00.000Z"),
      mail: {
        mounted: true,
        paused: false,
        tripped: false,
        undeliveredReports: NonNegativeInt.make(1),
      },
    };
    const secondPinned: Bot = {
      ...makeBot("pin-second"),
      pinnedAt: IsoDateTime.make("2026-12-16T02:00:00.000Z"),
    };
    const unpinnedRunning = makeBot("dock-running");
    const unpinnedIdle = makeBot("dock-idle");

    const bgRunThreadId = ThreadId.make("bg-run-pin-first");
    const projection = projectBotPresence({
      bots: [secondPinned, unpinnedRunning, firstPinned, unpinnedIdle],
      shells: [
        makePresenceShell(firstPinned, {
          runtime: makeRuntime("running", "r-direct"),
          activityPhase: "tool",
          activityLabel: "running checks",
        }),
        makePresenceShell(firstPinned, {
          id: bgRunThreadId,
          runtime: makeRuntime("running", "r-bg"),
        }),
        makePresenceShell(secondPinned, { hasPendingApprovals: true }),
        makePresenceShell(unpinnedRunning, { runtime: makeRuntime("running", "r-unpinned") }),
        makePresenceShell(unpinnedIdle),
      ],
      runningRuns: [
        {
          botId: firstPinned.id,
          id: BotRunId.make("missing-precheck"),
          threadId: null,
          startedAt: IsoDateTime.make("2026-12-16T02:04:00.000Z"),
          outcome: { status: "errored", reason: "Precheck unavailable" },
        },
        {
          botId: firstPinned.id,
          threadId: bgRunThreadId,
          startedAt: IsoDateTime.make("2026-12-16T02:05:00.000Z"),
          outcome: { status: "running" },
        },
        {
          botId: firstPinned.id,
          threadId: null,
          startedAt: IsoDateTime.make("2026-12-16T02:06:00.000Z"),
          outcome: { status: "running" },
        },
      ],
    });

    // Pinned bots are sorted ascending by pinnedAt and carry deduplicated runningCount.
    expect(projection.pinned.map((item) => item.entry.bot.id)).toEqual([
      firstPinned.id,
      secondPinned.id,
    ]);
    expect(projection.pinned[0]?.entry.bucket).toBe("running");
    expect(projection.pinned[0]?.runningCount).toBe(3);
    expect(projection.pinned[0]?.pendingRun?.id).toBe("missing-precheck");
    expect(projection.pinned[0]?.healthError).toContain("undelivered");
    expect(projection.pinned[1]?.entry).toMatchObject({
      bucket: "todo",
      todoKind: "waiting",
    });
    expect(projection.pinned[1]?.runningCount).toBe(0);

    // Pinned bots are excluded from lower dock slices while remaining in byBotId.
    expect(projection.running.all.map((entry) => entry.bot.id)).toEqual([unpinnedRunning.id]);
    expect(projection.idle.all.map((entry) => entry.bot.id)).toEqual([unpinnedIdle.id]);
    expect(projection.todos.all).toEqual([]);
    expect(projection.byBotId.get(firstPinned.id)?.bucket).toBe("running");
    expect(projection.byBotId.get(secondPinned.id)?.bucket).toBe("todo");

    // When no bots are pinned, pinned is empty and existing dock behavior is unchanged.
    const unpinnedOnly = projectBotPresence({
      bots: [unpinnedRunning, unpinnedIdle],
      shells: [
        makePresenceShell(unpinnedRunning, { runtime: makeRuntime("running", "r-unpinned") }),
        makePresenceShell(unpinnedIdle),
      ],
    });
    expect(unpinnedOnly.pinned).toEqual([]);
    expect(unpinnedOnly.running.all.map((entry) => entry.bot.id)).toEqual([unpinnedRunning.id]);
    expect(unpinnedOnly.idle.all.map((entry) => entry.bot.id)).toEqual([unpinnedIdle.id]);
  });
});

function makeGroup(overrides: Partial<BotGroup> = {}): BotGroup {
  const id = BotGroupId.make("group-1");
  const at = IsoDateTime.make("2026-12-16T12:00:00.000Z");
  return {
    id,
    name: "Release Room",
    epoch: 1,
    status: "active",
    memberBotIds: [botId],
    members: [{ botId, threadId: null, joinedAt: at }],
    activeTurn: null,
    pendingQueue: [],
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function makeGroupMessage(seq: number, text: string): BotGroupMessage {
  return {
    id: BotGroupMessageId.make(`bgm-${seq}`),
    groupId: BotGroupId.make("group-1"),
    seq,
    sender: { kind: "user" },
    text,
    mentions: [],
    turnId: null,
    createdAt: IsoDateTime.make("2026-12-16T12:00:00.000Z"),
  };
}

describe("reduceBotGroupRoomStream", () => {
  it.effect(
    "merges initial snapshot, metadata-only turn deltas, appended message deltas, reconnect duplicates, and null room states",
    () =>
      Effect.gen(function* () {
        const initialGroup = makeGroup();
        const runningGroup = makeGroup({
          activeTurn: {
            id: BotGroupTurnId.make("bgt-1"),
            groupId: initialGroup.id,
            botId,
            sourceMessageId: BotGroupMessageId.make("bgm-1"),
            threadId: null,
            status: "running",
            position: 0,
            errorReason: null,
            createdAt: IsoDateTime.make("2026-12-16T12:00:01.000Z"),
            startedAt: IsoDateTime.make("2026-12-16T12:00:01.000Z"),
            endedAt: null,
          },
        });
        const settledGroup = makeGroup({
          updatedAt: IsoDateTime.make("2026-12-16T12:00:05.000Z"),
        });

        const m1 = makeGroupMessage(1, "first");
        const m2 = makeGroupMessage(2, "second");
        const m3 = makeGroupMessage(3, "third");

        const events: ReadonlyArray<BotGroupRoomStreamEvent> = [
          { kind: "snapshot", snapshot: { group: initialGroup, messages: [m1] } },
          { kind: "delta", group: runningGroup, appendedMessages: [] },
          { kind: "delta", group: settledGroup, appendedMessages: [m2] },
          { kind: "delta", group: settledGroup, appendedMessages: [m3, m2] },
          { kind: "snapshot", snapshot: null },
        ];

        const results = yield* Stream.fromIterable(events).pipe(
          reduceBotGroupRoomStream,
          Stream.runCollect,
        );

        expect(results).toHaveLength(5);
        expect(results[0]).toEqual({ group: initialGroup, messages: [m1] });
        expect(results[1]?.group).toEqual(runningGroup);
        expect(results[1]?.messages).toBe(results[0]?.messages);
        expect(results[2]).toEqual({ group: settledGroup, messages: [m1, m2] });
        expect(results[3]).toEqual({ group: settledGroup, messages: [m1, m2, m3] });
        expect(results[4]).toBeNull();
      }),
  );

  it("resets cleanly from null snapshot to fresh snapshot", () => {
    const group = makeGroup();
    const m1 = makeGroupMessage(1, "recreated");
    const afterNull: BotGroupSnapshot | null = applyBotGroupRoomStreamEvent(null, {
      kind: "snapshot",
      snapshot: null,
    });
    expect(afterNull).toBeNull();
    const recreated = applyBotGroupRoomStreamEvent(afterNull, {
      kind: "snapshot",
      snapshot: { group, messages: [m1] },
    });
    expect(recreated).toEqual({ group, messages: [m1] });
  });
});
