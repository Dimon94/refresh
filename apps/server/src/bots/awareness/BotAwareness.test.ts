import {
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { BotId, BotRunId } from "@t3tools/contracts/bots";
import {
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as BotAwarenessService from "./BotAwarenessService.ts";
import * as BotAwarenessStore from "./BotAwarenessStore.ts";
import {
  computeAwarenessDelta,
  detectStalled,
  isAwarenessDeltaEmpty,
  renderAwarenessDelta,
  renderAwarenessSnapshot,
} from "./diff.ts";
import {
  DEFAULT_DELTA_BUDGET_CHARS,
  DEFAULT_SNAPSHOT_BUDGET_CHARS,
  MAX_ACTIVE_DELEGATED_TASKS,
  MAX_ACTIVE_WORK_SESSIONS,
  type BotLiveAwarenessSnapshot,
} from "./types.ts";

const BASE_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-29T00:00:00.000Z"));
const isoAt = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + offsetMs));
const utcAt = (offsetMs: number) => DateTime.makeUnsafe(BASE_MS + offsetMs);

const primaryBotId = BotId.make("bot-primary");
const workerBotId = BotId.make("bot-worker");
const reviewerBotId = BotId.make("bot-reviewer");
const convThreadId = ThreadId.make("bot-conv-primary");

interface MockProjectionState {
  readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
  readonly subagentsByThread: Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>;
  readonly contextUsageByThread: Map<
    ThreadId,
    { readonly usedTokens: number; readonly maxTokens: number }
  >;
  readonly recordFieldCalls: Array<ReadonlyArray<string>>;
}

function makeShell(
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const createdAt = utcAt(0);
  return {
    createdBy: "agent",
    creationSource: "mcp",
    id: threadId,
    projectId: ProjectId.make("proj-1"),
    title: `Work ${threadId}`,
    providerInstanceId: ProviderInstanceId.make("prov-1"),
    modelSelection: { instanceId: ProviderInstanceId.make("prov-1"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: RunId.make("run-1"),
    activeRunId: RunId.make("run-1"),
    activityPhase: "tool",
    activityLabel: "running tests",
    status: "running",
    lastError: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeSubagent(
  threadId: ThreadId,
  id: string,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  const at = utcAt(0);
  return {
    id: NodeId.make(id),
    threadId,
    runId: RunId.make("run-conv-1"),
    parentNodeId: NodeId.make("node-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("prov-1"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`child-${id}`),
    nativeTaskRef: null,
    prompt: `Investigate ${id}`,
    title: `Subagent ${id}`,
    model: "gpt-5",
    status: "running",
    progress: "scanning files",
    result: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    ...overrides,
  };
}

const seedBots = Effect.fnUntraced(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`
    INSERT INTO bots (
      id, name, avatar_json, home_project_id, model_selection_json,
      credential_refs_json, allowed_topics_json, source_json, status, created_by_json
    )
    VALUES
      (${primaryBotId}, 'Coordinator', '{}', ${ProjectId.make("home-primary")}, '{}', '[]', '[]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}'),
      (${workerBotId}, 'Builder', '{}', ${ProjectId.make("home-worker")}, '{}', '[]', '[]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}'),
      (${reviewerBotId}, 'Reviewer', '{}', ${ProjectId.make("home-reviewer")}, '{}', '[]', '[]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
  `;
});

const withAwareness = <A, E, R>(
  body: (projection: MockProjectionState) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(BASE_MS);
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-awareness-test-" });
    const projection: MockProjectionState = {
      shells: new Map(),
      subagentsByThread: new Map(),
      contextUsageByThread: new Map(),
      recordFieldCalls: [],
    };

    const projectionStub: Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getThreadShell" | "getThreadRecords"
    > = {
      getThreadShell: (threadId) => Effect.sync(() => projection.shells.get(threadId) ?? null),
      getThreadRecords: ((threadId: ThreadId, fields: ReadonlyArray<string>) => {
        projection.recordFieldCalls.push(fields);
        const subagents = projection.subagentsByThread.get(threadId);
        const usage = projection.contextUsageByThread.get(threadId);
        if (subagents === undefined && usage === undefined) {
          return Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));
        }
        return Effect.succeed({
          thread: {} as never,
          subagents: subagents ?? [],
          providerThreads: usage ? [{ id: `pt-${threadId}`, contextUsage: usage }] : [],
          providerTurns: [],
        });
      }) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
    };
    const projectionLayer = Layer.succeed(
      ProjectionStore.ProjectionStoreV2,
      projectionStub as unknown as ProjectionStore.ProjectionStoreV2["Service"],
    );

    const dbLayer = BotDatabase.layer.pipe(Layer.provide(ServerConfig.layerTest(dir, dir)));
    const storeLayer = BotAwarenessStore.layer.pipe(Layer.provide(dbLayer));
    const serviceLayer = BotAwarenessService.layer.pipe(
      Layer.provide(Layer.mergeAll(dbLayer, projectionLayer)),
    );
    const fullLayer = Layer.mergeAll(dbLayer, storeLayer, serviceLayer, projectionLayer);

    return yield* body(projection).pipe(Effect.provide(fullLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("BotAwareness pure diff & rendering", () => {
  it("detects stalled work sessions on no progress and pending requests deterministically", () => {
    expect(
      detectStalled({
        kind: "work_session",
        activeRunId: "run-1",
        status: "running",
        pendingRequestKind: null,
        updatedAtMs: BASE_MS,
        nowMs: BASE_MS + 4 * 60_000,
      }),
    ).toEqual({ stalled: false, reason: null, idleSec: 240 });

    expect(
      detectStalled({
        kind: "work_session",
        activeRunId: "run-1",
        status: "running",
        pendingRequestKind: null,
        updatedAtMs: BASE_MS,
        nowMs: BASE_MS + 5 * 60_000,
      }),
    ).toEqual({ stalled: true, reason: "no_progress", idleSec: 300 });

    expect(
      detectStalled({
        kind: "work_session",
        activeRunId: "run-1",
        status: "waiting",
        pendingRequestKind: "user_input",
        updatedAtMs: BASE_MS,
        nowMs: BASE_MS + 10_000,
      }),
    ).toEqual({ stalled: true, reason: "waiting_input:user_input", idleSec: 10 });

    expect(
      detectStalled({
        kind: "delegated_task",
        state: "running",
        lastActivityAtMs: BASE_MS,
        nowMs: BASE_MS + 10 * 60_000,
      }),
    ).toEqual({ stalled: true, reason: "no_progress", idleSec: 600 });
  });

  it("ignores elapsed/idle tick changes when computing delta and returns undefined for empty delta", () => {
    const baseSnapshot: BotLiveAwarenessSnapshot = {
      capturedAt: isoAt(0),
      activeDelegatedTasks: [
        {
          taskId: "task-1",
          rootTaskId: "task-1",
          direction: "outgoing",
          peerBotId: "bot-worker",
          peerBotName: "Builder",
          state: "running",
          runId: "run-1",
          executorThreadId: "thread-exec-1",
          startedAt: isoAt(0),
          elapsedSec: 10,
          stalled: false,
          stalledReason: null,
        },
      ],
      activeWorkSessions: [
        {
          threadId: "ws-1",
          title: "Refactor auth",
          relation: "launched",
          status: "running",
          activeRunId: "run-ws-1",
          activityPhase: "tool",
          activityLabel: "running tests",
          pendingRequestKind: null,
          updatedAt: isoAt(0),
          idleSec: 10,
          stalled: false,
          stalledReason: null,
          lastError: null,
        },
      ],
      activeBackgroundRuns: [],
      activeSubagents: [],
      recentEvents: [],
      counts: { openCommitments: 1, pendingInbox: 0 },
    };

    const laterSnapshot: BotLiveAwarenessSnapshot = {
      ...baseSnapshot,
      capturedAt: isoAt(60_000),
      activeDelegatedTasks: [{ ...baseSnapshot.activeDelegatedTasks[0]!, elapsedSec: 70 }],
      activeWorkSessions: [{ ...baseSnapshot.activeWorkSessions[0]!, idleSec: 70 }],
    };

    const delta = computeAwarenessDelta(baseSnapshot, laterSnapshot, []);
    expect(isAwarenessDeltaEmpty(delta)).toBe(true);
    expect(renderAwarenessDelta(delta)).toBeUndefined();
  });

  it("enforces strict character budgets on oversized snapshots and deltas", () => {
    const hugeSnapshot: BotLiveAwarenessSnapshot = {
      capturedAt: isoAt(0),
      activeDelegatedTasks: Array.from({ length: 12 }, (_, index) => ({
        taskId: `task-${index}`,
        rootTaskId: `root-${index}`,
        direction: "outgoing" as const,
        peerBotId: `bot-${index}`,
        peerBotName: `Worker Bot With Very Long Descriptive Name ${index}`,
        state: "running" as const,
        runId: `run-${index}`,
        executorThreadId: `thread-exec-${index}`,
        startedAt: isoAt(-index * 1000),
        elapsedSec: 120 + index,
        stalled: index === 0,
        stalledReason: index === 0 ? "no_progress" : null,
      })),
      activeWorkSessions: Array.from({ length: 12 }, (_, index) => ({
        threadId: `ws-${index}`,
        title:
          `Very long work session title describing a large multi-step migration ${index} `.repeat(
            3,
          ),
        relation: "launched" as const,
        status: "running",
        activeRunId: `run-ws-${index}`,
        activityPhase: "tool" as const,
        activityLabel: "running a very long command with many arguments and details ".repeat(3),
        pendingRequestKind: index === 0 ? "user_input" : null,
        updatedAt: isoAt(-index * 1000),
        idleSec: 320,
        stalled: index === 0,
        stalledReason: index === 0 ? "waiting_input:user_input" : null,
        lastError: null,
      })),
      activeBackgroundRuns: [],
      activeSubagents: [],
      recentEvents: Array.from({ length: 8 }, (_, index) => ({
        eventId: `evt-${index}`,
        kind: "delegated_task" as const,
        entityId: `done-${index}`,
        status: "failed",
        summary: `Long failure diagnostic message for event ${index} `.repeat(4),
        threadId: `thread-done-${index}`,
        occurredAt: isoAt(-index * 1000),
      })),
      counts: { openCommitments: 4, pendingInbox: 2 },
    };

    const renderedDefault = renderAwarenessSnapshot(hugeSnapshot);
    expect(renderedDefault).toBeDefined();
    expect(renderedDefault!.length).toBeLessThanOrEqual(DEFAULT_SNAPSHOT_BUDGET_CHARS);
    expect(renderedDefault).toContain("[STALLED:no_progress]");
    expect(renderedDefault).toContain("truncated");

    const renderedTight = renderAwarenessSnapshot(hugeSnapshot, 260);
    expect(renderedTight).toBeDefined();
    expect(renderedTight!.length).toBeLessThanOrEqual(260);

    const emptyPrev: BotLiveAwarenessSnapshot = {
      capturedAt: isoAt(-60_000),
      activeDelegatedTasks: [],
      activeWorkSessions: [],
      activeBackgroundRuns: [],
      activeSubagents: [],
      recentEvents: [],
      counts: { openCommitments: 0, pendingInbox: 0 },
    };
    const hugeDelta = computeAwarenessDelta(emptyPrev, hugeSnapshot, hugeSnapshot.recentEvents);
    const renderedDeltaDefault = renderAwarenessDelta(hugeDelta);
    expect(renderedDeltaDefault).toBeDefined();
    expect(renderedDeltaDefault!.length).toBeLessThanOrEqual(DEFAULT_DELTA_BUDGET_CHARS);

    const renderedDeltaTight = renderAwarenessDelta(hugeDelta, 220);
    expect(renderedDeltaTight).toBeDefined();
    expect(renderedDeltaTight!.length).toBeLessThanOrEqual(220);
  });
});

describe("BotAwarenessService integration", () => {
  it.effect(
    "emits full snapshot on turn 1, noop on unchanged turn 2, and lightweight ProjectionStore queries only",
    () =>
      withAwareness((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const awareness = yield* BotAwarenessService.BotAwarenessService;
          const store = yield* BotAwarenessStore.BotAwarenessStore;

          const execThreadId = ThreadId.make("thread-exec-1");
          const wsThreadId = ThreadId.make("thread-ws-1");
          const bgRunThreadId = ThreadId.make("thread-bg-1");

          yield* sql`
            INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
            VALUES
              (${BotRunId.make("run-worker-1")}, ${workerBotId}, '{"kind":"agent","threadId":"bot-conv-primary"}', ${execThreadId}, ${isoAt(-60_000)}, 'running'),
              (${BotRunId.make("run-bg-1")}, ${primaryBotId}, '{"kind":"schedule","scheduleId":"s1","dueAt":"2026-12-29T00:00:00.000Z"}', ${bgRunThreadId}, ${isoAt(-30_000)}, 'running')
          `;
          yield* sql`
            INSERT INTO delegated_tasks (
              id, root_task_id, from_bot_id, to_bot_id, generation, run_id,
              reply_to_json, text, state, created_at
            )
            VALUES (
              'task-1', 'task-1', ${primaryBotId}, ${workerBotId}, 1, ${BotRunId.make("run-worker-1")},
              '{"kind":"thread","threadId":"bot-conv-primary"}', 'Build feature', 'running', ${isoAt(-60_000)}
            )
          `;
          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (${primaryBotId}, ${wsThreadId}, 'launched', ${isoAt(-45_000)})
          `;
          yield* sql`
            INSERT INTO bot_commitments (
              id, bot_id, run_id, origin_thread_id, criteria, wake_json,
              created_at, due_at, next_due_at, status
            )
            VALUES (
              'commit-1', ${primaryBotId}, 'run-bg-1', ${convThreadId}, 'Verify release',
              '{"kind":"time"}', ${BASE_MS}, ${BASE_MS + 60_000}, ${BASE_MS + 60_000}, 'open'
            )
          `;
          yield* sql`
            INSERT INTO topic_messages (
              id, topic, source_key, source_json, dedupe_key, payload_json, created_at
            )
            VALUES (
              'inbox-1', 'refresh.inbox', 'bot:primary',
              ${JSON.stringify({ kind: "bot_run", botId: primaryBotId, botRunId: "run-bg-1" })},
              'dedupe-1', '{"title":"Approve deploy"}', ${isoAt(-10_000)}
            )
          `;

          projection.shells.set(
            execThreadId,
            makeShell(execThreadId, { title: "Worker Run", updatedAt: utcAt(-20_000) }),
          );
          projection.shells.set(
            wsThreadId,
            makeShell(wsThreadId, {
              title: "Fix checkout flow",
              status: "running",
              activityPhase: "tool",
              activityLabel: "vitest",
              updatedAt: utcAt(-15_000),
            }),
          );
          projection.shells.set(
            bgRunThreadId,
            makeShell(bgRunThreadId, { title: "Scheduled check", updatedAt: utcAt(-10_000) }),
          );
          projection.subagentsByThread.set(convThreadId, [makeSubagent(convThreadId, "sub-1")]);

          let workLinks: ReturnType<Statement.Statement<unknown>["compile"]> | undefined;
          const observeWorkLinks: Statement.Transformer = (statement) => {
            const compiled = statement.compile();
            if (compiled[0].includes("FROM bot_thread_links") && compiled[0].includes("LIMIT 40")) {
              workLinks = compiled;
            }
            return Effect.succeed(statement);
          };
          const turn1 = yield* awareness
            .renderForTurn({
              botId: primaryBotId,
              threadId: convThreadId,
              providerThreadId: "pth-1",
              latestCompactionItemId: null,
              ordinal: 1,
            })
            .pipe(Effect.provideService(Statement.CurrentTransformer, observeWorkLinks));
          if (workLinks === undefined) throw new Error("Work link query did not run");
          const [query, parameters] = workLinks;
          const plan = yield* sql.unsafe<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${query}`,
            parameters,
          );
          expect(plan.some((row) => row.detail.includes("bot_thread_links_recent_work"))).toBe(
            true,
          );
          expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);

          expect(turn1.mode).toBe("snapshot");
          expect(turn1.reanchored).toBe(true);
          expect(turn1.text).toBeDefined();
          expect(turn1.text).toContain("[Live Runtime Snapshot");
          expect(turn1.text).toContain("-> Builder task=task-1");
          expect(turn1.text).toContain("Fix checkout flow");
          expect(turn1.text).toContain("run=run-bg-1 trigger=schedule");
          expect(turn1.text).toContain("Subagent sub-1");
          expect(turn1.text).toContain("openCommitments=1");
          expect(turn1.text).toContain("pendingInbox=1");
          expect(projection.recordFieldCalls.length).toBeGreaterThan(0);
          for (const fields of projection.recordFieldCalls) {
            expect(fields).not.toContain("messages");
            expect(fields).not.toContain("turnItems");
          }

          const savedCursor = yield* store.readCursor(convThreadId);
          expect(savedCursor).not.toBeNull();
          expect(savedCursor?.providerThreadId).toBe("pth-1");
          expect(savedCursor?.lastCompactionItemId).toBeNull();

          yield* TestClock.adjust(Duration.seconds(60));
          const turn2 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 2,
          });

          expect(turn2).toEqual({ mode: "noop", text: undefined, reanchored: false });
          for (const fields of projection.recordFieldCalls) {
            expect(fields).not.toContain("messages");
            expect(fields).not.toContain("turnItems");
          }
        }),
      ),
  );

  it.effect("reads new activity after a quiet cursor and persists each visible transition", () =>
    withAwareness((projection) =>
      Effect.gen(function* () {
        yield* seedBots();
        const sql = yield* BotDatabase.BotDatabase;
        const awareness = yield* BotAwarenessService.BotAwarenessService;
        const store = yield* BotAwarenessStore.BotAwarenessStore;
        const workspaceThread = ThreadId.make("brief-work-session");
        const identity = { botId: primaryBotId, threadId: convThreadId };
        const render = (ordinal: number) =>
          awareness.renderForTurn({
            ...identity,
            providerThreadId: "stable-provider-thread",
            latestCompactionItemId: null,
            ordinal,
          });
        expect((yield* render(1)).mode).toBe("snapshot");

        const verifyTurn = Effect.fnUntraced(function* (ordinal: number) {
          const cursor = yield* store.readCursor(convThreadId);
          expect(cursor).not.toBeNull();
          const expected = yield* awareness.collectSnapshot({
            ...identity,
            recentSinceIso: cursor!.lastEventAt,
          });
          const expectedText = renderAwarenessDelta(
            computeAwarenessDelta(cursor!.snapshot, expected, expected.recentEvents),
          );
          const queries: string[] = [];
          const turn = yield* render(ordinal).pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              queries.push(statement.compile()[0].trim());
              return Effect.succeed(statement);
            }),
          );
          expect(turn).toEqual({
            mode: expectedText === undefined ? "noop" : "delta",
            text: expectedText,
            reanchored: false,
          });
          expect(yield* store.readCursor(convThreadId)).toEqual(
            expectedText === undefined
              ? cursor
              : {
                  ...cursor,
                  snapshot: expected,
                  lastEventAt: expected.capturedAt,
                  updatedAt: expected.capturedAt,
                },
          );
          return { turn, queries };
        });

        const quiet = yield* verifyTurn(2);
        expect(quiet.turn.mode).toBe("noop");
        expect(
          quiet.queries.some((query) => query.startsWith("SELECT thread_id, relation, at")),
        ).toBe(false);

        yield* TestClock.adjust(Duration.seconds(1));
        yield* sql`
          INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
          VALUES (${primaryBotId}, ${workspaceThread}, 'launched', ${isoAt(1000)})
        `;
        projection.shells.set(
          workspaceThread,
          makeShell(workspaceThread, { title: "Short review" }),
        );
        const added = yield* verifyTurn(3);
        expect(added.turn.text).toContain("Added:");
        expect(added.turn.text).toContain("Short review");
        expect(
          added.queries.some((query) => query.startsWith("SELECT thread_id, relation, at")),
        ).toBe(true);

        yield* TestClock.adjust(Duration.seconds(1));
        projection.shells.set(
          workspaceThread,
          makeShell(workspaceThread, {
            title: "Short review",
            status: "waiting",
            updatedAt: utcAt(2000),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("review-confirmation"),
              kind: "user_input",
              createdAt: utcAt(2000),
            },
          }),
        );
        const changed = yield* verifyTurn(4);
        expect(changed.turn.text).toContain("Changed:");
        expect(changed.turn.text).toContain("waiting_input:user_input");
        expect(added.queries).toHaveLength(changed.queries.length);

        yield* TestClock.adjust(Duration.seconds(1));
        yield* sql`DELETE FROM bot_thread_links WHERE bot_id = ${primaryBotId} AND thread_id = ${workspaceThread}`;
        const removed = yield* verifyTurn(5);
        expect(removed.turn.text).toContain("Resolved:");
        expect(removed.turn.text).toContain("Short review");
        expect((yield* verifyTurn(6)).queries).toHaveLength(quiet.queries.length);
      }),
    ),
  );

  it.effect(
    "emits delta when a work session becomes stalled or hits pendingRuntimeRequest, then noop when unchanged",
    () =>
      withAwareness((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const awareness = yield* BotAwarenessService.BotAwarenessService;
          const wsThreadId = ThreadId.make("thread-ws-stall");

          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (${primaryBotId}, ${wsThreadId}, 'launched', ${isoAt(0)})
          `;
          projection.shells.set(
            wsThreadId,
            makeShell(wsThreadId, {
              title: "Deploy pipeline",
              status: "running",
              updatedAt: utcAt(0),
            }),
          );

          const turn1 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 1,
          });
          expect(turn1.mode).toBe("snapshot");
          expect(turn1.text).not.toContain("STALLED");

          yield* TestClock.adjust(Duration.minutes(5));
          const turn2 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 2,
          });
          expect(turn2.mode).toBe("delta");
          expect(turn2.reanchored).toBe(false);
          expect(turn2.text).toContain("Changed:");
          expect(turn2.text).toContain("Deploy pipeline");
          expect(turn2.text).toContain("stalled(no_progress");

          yield* TestClock.adjust(Duration.minutes(1));
          const turn3 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 3,
          });
          expect(turn3).toEqual({ mode: "noop", text: undefined, reanchored: false });

          projection.shells.set(
            wsThreadId,
            makeShell(wsThreadId, {
              title: "Deploy pipeline",
              status: "waiting",
              updatedAt: utcAt(6 * 60_000),
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make("req-1"),
                kind: "user_input",
                createdAt: utcAt(6 * 60_000),
              },
            }),
          );
          const turn4 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 4,
          });
          expect(turn4.mode).toBe("delta");
          expect(turn4.reanchored).toBe(false);
          expect(turn4.text).toContain("pending_request:user_input");
          expect(turn4.text).toContain("waiting_input:user_input");
        }),
      ),
  );

  it.effect(
    "emits delta for delegated task completion and failure including recentEvents and executor thread pointers",
    () =>
      withAwareness((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const awareness = yield* BotAwarenessService.BotAwarenessService;
          const execThread1 = ThreadId.make("thread-task-1");
          const execThread2 = ThreadId.make("thread-task-2");

          yield* sql`
            INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
            VALUES
              (${BotRunId.make("run-t1")}, ${workerBotId}, '{"kind":"agent","threadId":"bot-conv-primary"}', ${execThread1}, ${isoAt(0)}, 'running'),
              (${BotRunId.make("run-t2")}, ${reviewerBotId}, '{"kind":"agent","threadId":"bot-conv-primary"}', ${execThread2}, ${isoAt(0)}, 'running')
          `;
          yield* sql`
            INSERT INTO delegated_tasks (
              id, root_task_id, from_bot_id, to_bot_id, generation, run_id,
              reply_to_json, text, state, created_at
            )
            VALUES
              ('task-done', 'task-done', ${primaryBotId}, ${workerBotId}, 1, ${BotRunId.make("run-t1")}, '{"kind":"thread","threadId":"bot-conv-primary"}', 'Ship A', 'running', ${isoAt(0)}),
              ('task-fail', 'task-fail', ${primaryBotId}, ${reviewerBotId}, 1, ${BotRunId.make("run-t2")}, '{"kind":"thread","threadId":"bot-conv-primary"}', 'Ship B', 'running', ${isoAt(0)})
          `;
          projection.shells.set(execThread1, makeShell(execThread1, { updatedAt: utcAt(0) }));
          projection.shells.set(execThread2, makeShell(execThread2, { updatedAt: utcAt(0) }));

          const turn1 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 1,
          });
          expect(turn1.mode).toBe("snapshot");

          yield* TestClock.adjust(Duration.seconds(30));
          yield* sql`
            UPDATE delegated_tasks
            SET state = 'delivered',
                receipt_status = 'completed',
                receipt_summary = 'PR #42 merged cleanly',
                completed_at = ${isoAt(25_000)}
            WHERE id = 'task-done'
          `;
          yield* sql`
            UPDATE delegated_tasks
            SET state = 'failed',
                receipt_status = 'failed',
                failure_reason = 'Build failed on missing env var',
                completed_at = ${isoAt(28_000)}
            WHERE id = 'task-fail'
          `;
          // Fast task that started and failed entirely between turns -> surfaces via recentEvents.
          yield* sql`
            INSERT INTO delegated_tasks (
              id, root_task_id, from_bot_id, to_bot_id, generation, run_id,
              reply_to_json, text, state, failure_reason, created_at, completed_at
            )
            VALUES (
              'task-fast-err', 'task-fast-err', ${primaryBotId}, ${workerBotId}, 1, ${BotRunId.make("run-t2")},
              '{"kind":"thread","threadId":"bot-conv-primary"}', 'Quick probe', 'failed',
              'Target bot disabled', ${isoAt(10_000)}, ${isoAt(29_000)}
            )
          `;

          const turn2 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 2,
          });
          expect(turn2.mode).toBe("delta");
          expect(turn2.reanchored).toBe(false);
          expect(turn2.text).toContain("Resolved:");
          expect(turn2.text).toContain("PR #42 merged cleanly");
          expect(turn2.text).toContain("Build failed on missing env var");
          expect(turn2.text).toContain(`thread=${execThread1}`);
          expect(turn2.text).toContain("Recent Events:");
          expect(turn2.text).toContain("task-fast-err");
          expect(turn2.text).toContain("Target bot disabled");

          const turn3 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-1",
            latestCompactionItemId: null,
            ordinal: 3,
          });
          expect(turn3).toEqual({ mode: "noop", text: undefined, reanchored: false });
        }),
      ),
  );

  it.effect(
    "forces full snapshot reanchor on compaction, provider switch, forceSnapshot, and clearCursor",
    () =>
      withAwareness((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const awareness = yield* BotAwarenessService.BotAwarenessService;
          const wsThreadId = ThreadId.make("thread-ws-reanchor");

          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (${primaryBotId}, ${wsThreadId}, 'launched', ${isoAt(0)})
          `;
          projection.shells.set(
            wsThreadId,
            makeShell(wsThreadId, { title: "Long indexing job", updatedAt: utcAt(0) }),
          );

          const turn1 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-codex-1",
            latestCompactionItemId: null,
            ordinal: 1,
          });
          expect(turn1.mode).toBe("snapshot");
          expect(turn1.reanchored).toBe(true);

          const turn2 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-codex-1",
            latestCompactionItemId: null,
            ordinal: 2,
          });
          expect(turn2.mode).toBe("noop");

          // Compaction item changed -> force snapshot reanchor.
          const afterCompaction = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-codex-1",
            latestCompactionItemId: "compaction-item-1",
            ordinal: 3,
          });
          expect(afterCompaction.mode).toBe("snapshot");
          expect(afterCompaction.reanchored).toBe(true);
          expect(afterCompaction.text).toContain("Long indexing job");

          const postCompactionQuiet = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-codex-1",
            latestCompactionItemId: "compaction-item-1",
            ordinal: 4,
          });
          expect(postCompactionQuiet.mode).toBe("noop");

          // Provider thread switched -> force snapshot reanchor.
          const afterProviderSwitch = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-claude-2",
            latestCompactionItemId: "compaction-item-1",
            ordinal: 5,
          });
          expect(afterProviderSwitch.mode).toBe("snapshot");
          expect(afterProviderSwitch.reanchored).toBe(true);
          expect(afterProviderSwitch.text).toContain("Long indexing job");

          // Explicit forceSnapshot -> force snapshot reanchor even with no changes.
          const forced = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-claude-2",
            latestCompactionItemId: "compaction-item-1",
            ordinal: 6,
            forceSnapshot: true,
          });
          expect(forced.mode).toBe("snapshot");
          expect(forced.reanchored).toBe(true);

          // Cleared cursor -> next non-first turn reanchors.
          yield* awareness.clearCursor(convThreadId);
          const afterClear = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-claude-2",
            latestCompactionItemId: "compaction-item-1",
            ordinal: 7,
          });
          expect(afterClear.mode).toBe("snapshot");
          expect(afterClear.reanchored).toBe(true);
        }),
      ),
  );

  it.effect("caps oversized lists and prioritizes stalled items within snapshot budget", () =>
    withAwareness((projection) =>
      Effect.gen(function* () {
        yield* seedBots();
        const sql = yield* BotDatabase.BotDatabase;
        const awareness = yield* BotAwarenessService.BotAwarenessService;

        for (let i = 0; i < 20; i += 1) {
          const wsId = ThreadId.make(`ws-bulk-${i}`);
          const runId = BotRunId.make(`run-bulk-${i}`);
          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (${primaryBotId}, ${wsId}, 'launched', ${isoAt(-i * 1000)})
          `;
          projection.shells.set(
            wsId,
            makeShell(wsId, {
              title: `Bulk work session ${i} with extra diagnostic description`,
              updatedAt: i === 18 ? utcAt(-10 * 60_000) : utcAt(-i * 1000),
            }),
          );
          yield* sql`
            INSERT INTO delegated_tasks (
              id, root_task_id, from_bot_id, to_bot_id, generation, run_id,
              reply_to_json, text, state, created_at
            )
            VALUES (
              ${`task-bulk-${i}`}, ${`task-bulk-${i}`}, ${primaryBotId}, ${workerBotId}, 1, ${runId},
              '{"kind":"thread","threadId":"bot-conv-primary"}', 'Bulk task', 'running',
              ${i === 19 ? isoAt(-20 * 60_000) : isoAt(-i * 1000)}
            )
          `;
        }

        const snapshot = yield* awareness.collectSnapshot({
          botId: primaryBotId,
          threadId: convThreadId,
        });
        expect(snapshot.activeWorkSessions.length).toBe(MAX_ACTIVE_WORK_SESSIONS);
        expect(snapshot.activeDelegatedTasks.length).toBe(MAX_ACTIVE_DELEGATED_TASKS);
        expect(snapshot.activeWorkSessions[0]?.threadId).toBe("ws-bulk-18");
        expect(snapshot.activeWorkSessions[0]?.stalled).toBe(true);
        expect(snapshot.activeDelegatedTasks[0]?.taskId).toBe("task-bulk-19");
        expect(snapshot.activeDelegatedTasks[0]?.stalled).toBe(true);

        const turn1 = yield* awareness.renderForTurn({
          botId: primaryBotId,
          threadId: convThreadId,
          providerThreadId: "pth-bulk",
          latestCompactionItemId: null,
          ordinal: 1,
        });
        expect(turn1.mode).toBe("snapshot");
        expect(turn1.text).toBeDefined();
        expect(turn1.text!.length).toBeLessThanOrEqual(DEFAULT_SNAPSHOT_BUDGET_CHARS);
        expect(turn1.text).toContain("task-bulk-19");
      }),
    ),
  );

  it.effect(
    "injects budgeted [Dispatch Board] snapshot, skips noop turns at 0 tokens, and emits delta on board lane transitions",
    () =>
      withAwareness(() =>
        Effect.gen(function* () {
          yield* TestClock.setTime(BASE_MS + 3_600_000);
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const awareness = yield* BotAwarenessService.BotAwarenessService;

          yield* sql`
            INSERT INTO bot_board_items (
              id, bot_id, title, lane, kind, priority,
              blocker_kind, blocker_summary,
              steps_json,
              created_by, created_at, updated_at, completed_at
            )
            VALUES
              (
                'brd-need', ${primaryBotId}, 'Approve release build', 'needs_action', 'dispatch', 0,
                'approval', 'Waiting for sign-off', '[]',
                'bot', ${isoAt(3_540_000)}, ${isoAt(3_540_000)}, NULL
              ),
              (
                'brd-run', ${primaryBotId}, 'Run E2E suite', 'in_progress', 'dispatch', 1,
                NULL, NULL, '[{"id":"s1","text":"Build","status":"completed"},{"id":"s2","text":"Tests","status":"running"}]',
                'bot', ${isoAt(3_570_000)}, ${isoAt(3_570_000)}, NULL
              ),
              (
                'brd-done', ${primaryBotId}, 'Publish changelog', 'done', 'dispatch', 1,
                NULL, NULL, '[]',
                'bot', ${isoAt(3_480_000)}, ${isoAt(3_590_000)}, ${isoAt(3_590_000)}
              )
          `;

          const turn1 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-board",
            latestCompactionItemId: null,
            ordinal: 1,
          });
          expect(turn1.mode).toBe("snapshot");
          expect(turn1.text).toContain("Dispatch Board:");
          expect(turn1.text).toContain("needs_action=1");
          expect(turn1.text).toContain("done_today=1");
          expect(turn1.text).toContain("[1/2]");
          expect(turn1.text).toContain("Approve release build");
          expect(turn1.text).toContain("Run E2E suite");
          // Done today items stay count-only in initial snapshot to save tokens.
          expect(turn1.text).not.toContain("Publish changelog");

          // Unchanged turn -> 0-token noop.
          yield* TestClock.adjust(Duration.seconds(45));
          const turn2 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-board",
            latestCompactionItemId: null,
            ordinal: 2,
          });
          expect(turn2).toEqual({ mode: "noop", text: undefined, reanchored: false });

          // Transition brd-need -> in_progress -> emits delta.
          yield* sql`
            UPDATE bot_board_items
            SET lane = 'in_progress', blocker_kind = NULL, blocker_summary = NULL, updated_at = ${isoAt(3_645_000)}
            WHERE id = 'brd-need'
          `;
          const turn3 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-board",
            latestCompactionItemId: null,
            ordinal: 3,
          });
          expect(turn3.mode).toBe("delta");
          expect(turn3.text).toContain("[board_item]");
          expect(turn3.text).toContain("needs_action -> in_progress");
          expect(turn3.text).toContain("Approve release build");
        }),
      ),
  );

  it.effect(
    "surfaces context_high >= 80% warnings with zero noise below threshold and propagates failureClass in recentEvents",
    () =>
      withAwareness((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const awareness = yield* BotAwarenessService.BotAwarenessService;
          const wsThreadId = ThreadId.make("thread-ctx-watch");

          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (${primaryBotId}, ${wsThreadId}, 'launched', ${isoAt(-60_000)})
          `;
          yield* sql`
            INSERT INTO bot_runs (
              id, bot_id, trigger_json, started_at, ended_at, status, error_reason, failure_class
            )
            VALUES (
              ${BotRunId.make("run-fail-tax")}, ${primaryBotId}, '{"kind":"manual","by":"user"}',
              ${isoAt(-40_000)}, ${isoAt(-10_000)}, 'errored', 'Missing API credential', 'runtime_fatal'
            )
          `;
          yield* sql`
            INSERT INTO delegated_tasks (
              id, root_task_id, from_bot_id, to_bot_id, generation, run_id,
              reply_to_json, text, state, failure_reason, failure_class, created_at, completed_at
            )
            VALUES (
              'dtask-invalid-1', 'dtask-invalid-1', ${primaryBotId}, ${workerBotId}, 1,
              ${BotRunId.make("run-invalid-1")}, '{"kind":"thread","threadId":"bot-conv-primary"}',
              'Deploy bad config', 'failed', 'Invalid project parameter', 'dispatch_invalid',
              ${isoAt(-35_000)}, ${isoAt(-5_000)}
            )
          `;

          projection.shells.set(
            wsThreadId,
            makeShell(wsThreadId, {
              title: "Big migration",
              status: "running",
              updatedAt: utcAt(0),
            }),
          );
          projection.contextUsageByThread.set(wsThreadId, {
            usedTokens: 100_000,
            maxTokens: 200_000,
          });

          const turn1 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-ctx",
            latestCompactionItemId: null,
            ordinal: 1,
          });
          expect(turn1.mode).toBe("snapshot");
          expect(turn1.text).not.toContain("context_high");
          expect(turn1.text).toContain("[background_run:errored] class=runtime_fatal");
          expect(turn1.text).toContain("[delegated_task:failed] class=dispatch_invalid");

          // Crossing 80% triggers a compact delta with context_high warning.
          projection.contextUsageByThread.set(wsThreadId, {
            usedTokens: 168_000,
            maxTokens: 200_000,
          });
          const turn2 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-ctx",
            latestCompactionItemId: null,
            ordinal: 2,
          });
          expect(turn2.mode).toBe("delta");
          expect(turn2.text).toContain("context_high(84%)");
        }),
      ),
  );

  it.effect(
    "surfaces recent non-quiet succeeded background runs in recentEvents while keeping quiet and NO_REPLY runs silent",
    () =>
      withAwareness(() =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const awareness = yield* BotAwarenessService.BotAwarenessService;

          yield* sql`
            INSERT INTO bot_runs (
              id, bot_id, trigger_json, thread_id, started_at, ended_at,
              status, finish_summary, quiet
            )
            VALUES
              (
                ${BotRunId.make("run-ok-visible")}, ${primaryBotId}, '{"kind":"schedule","scheduleId":"s-daily","dueAt":"2026-12-29T00:00:00.000Z"}',
                ${ThreadId.make("thread-run-ok")}, ${isoAt(-40_000)}, ${isoAt(-10_000)},
                'succeeded', 'Found 2 regressions in nightly build', 0
              ),
              (
                ${BotRunId.make("run-ok-quiet")}, ${primaryBotId}, '{"kind":"schedule","scheduleId":"s-patrol","dueAt":"2026-12-29T00:00:00.000Z"}',
                ${ThreadId.make("thread-run-quiet")}, ${isoAt(-35_000)}, ${isoAt(-8_000)},
                'succeeded', 'Everything clean', 1
              ),
              (
                ${BotRunId.make("run-ok-noreply")}, ${primaryBotId}, '{"kind":"schedule","scheduleId":"s-noop","dueAt":"2026-12-29T00:00:00.000Z"}',
                ${ThreadId.make("thread-run-noreply")}, ${isoAt(-30_000)}, ${isoAt(-5_000)},
                'succeeded', '[NO_REPLY]', 0
              )
          `;

          const turn1 = yield* awareness.renderForTurn({
            botId: primaryBotId,
            threadId: convThreadId,
            providerThreadId: "pth-runs",
            latestCompactionItemId: null,
            ordinal: 1,
          });
          expect(turn1.mode).toBe("snapshot");
          expect(turn1.text).toContain("[background_run:succeeded]");
          expect(turn1.text).toContain("Found 2 regressions in nightly build");
          expect(turn1.text).not.toContain("Everything clean");
          expect(turn1.text).not.toContain("[NO_REPLY]");
        }),
      ),
  );
});
