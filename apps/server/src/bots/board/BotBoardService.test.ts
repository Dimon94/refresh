import {
  PlanId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { BotId, BotRunId } from "@t3tools/contracts/bots";
import {
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as BotDatabase from "../BotDatabase.ts";
import { TopicBus, topicBusLayer } from "../contract/services.ts";
import * as BotBoardService from "./BotBoardService.ts";

const BASE_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-29T08:00:00.000Z"));
const isoAt = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + offsetMs));
const utcAt = (offsetMs: number) => DateTime.makeUnsafe(BASE_MS + offsetMs);

const primaryBotId = BotId.make("bot-primary");
const workerBotId = BotId.make("bot-worker");

interface MockProjection {
  readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
  readonly plans: Map<ThreadId, ReadonlyArray<OrchestrationV2PlanArtifact>>;
  readonly contextUsage: Map<ThreadId, { readonly usedTokens: number; readonly maxTokens: number }>;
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
    projectId: ProjectId.make("proj-refresh"),
    title: `Work ${threadId}`,
    providerInstanceId: ProviderInstanceId.make("prov-1"),
    modelSelection: { instanceId: ProviderInstanceId.make("prov-1"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/demo",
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
    activityLabel: "running vitest",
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

function makeTodoPlan(
  threadId: ThreadId,
  steps: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly status: "pending" | "running" | "completed";
  }>,
): OrchestrationV2PlanArtifact {
  const at = utcAt(0);
  return {
    id: PlanId.make(`plan-${threadId}`),
    threadId,
    runId: RunId.make("run-1"),
    kind: "todo_list",
    status: "active",
    title: "Plan",
    explanation: null,
    markdown: null,
    steps,
    createdAt: at,
    updatedAt: at,
  } as unknown as OrchestrationV2PlanArtifact;
}

const seedBots = Effect.fnUntraced(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`
    INSERT INTO bots (
      id, name, avatar_json, home_project_id, model_selection_json,
      credential_refs_json, allowed_topics_json, source_json, status, created_by_json
    )
    VALUES
      (${primaryBotId}, 'Orbit', '{}', ${ProjectId.make("proj-refresh")}, '{}', '[]', '[]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}'),
      (${workerBotId}, 'Builder', '{}', ${ProjectId.make("proj-refresh")}, '{}', '[]', '[]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
  `;
});

const withBoard = <A, E, R>(body: (projection: MockProjection) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(BASE_MS);
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-board-test-" });
    const projection: MockProjection = {
      shells: new Map(),
      plans: new Map(),
      contextUsage: new Map(),
    };

    const projectionStub: Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getThreadShell" | "getThreadRecords"
    > = {
      getThreadShell: (threadId) => Effect.sync(() => projection.shells.get(threadId) ?? null),
      getThreadRecords: ((threadId: ThreadId) => {
        const plans = projection.plans.get(threadId) ?? [];
        const usage = projection.contextUsage.get(threadId);
        const providerThreads =
          usage !== undefined ? [{ id: `pt-${threadId}`, contextUsage: usage }] : [];
        return Effect.succeed({
          thread: {} as never,
          plans,
          providerThreads,
          providerTurns: [],
        });
      }) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
    };
    const projectionLayer = Layer.succeed(
      ProjectionStore.ProjectionStoreV2,
      projectionStub as unknown as ProjectionStore.ProjectionStoreV2["Service"],
    );

    const configLayer = ServerConfig.layerTest(dir, dir);
    const dbLayer = BotDatabase.layer.pipe(Layer.provide(configLayer));
    const busLayer = topicBusLayer.pipe(Layer.provide(dbLayer));
    const boardLayer = BotBoardService.layer.pipe(
      Layer.provide(Layer.mergeAll(dbLayer, projectionLayer, busLayer)),
    );
    const fullLayer = Layer.mergeAll(dbLayer, busLayer, boardLayer, projectionLayer).pipe(
      Layer.provideMerge(configLayer),
      Layer.provideMerge(NodeCrypto.layerSecureRandom),
    );

    return yield* body(projection).pipe(Effect.provide(fullLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("BotBoardService", () => {
  it.effect(
    "supports create with dedupeKey idempotency, claim, update, block/emitInbox, approve, complete/settleCommitment, archive, and restore",
    () =>
      withBoard(() =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const board = yield* BotBoardService.BotBoardService;

          yield* sql`
            INSERT INTO bot_commitments (
              id, bot_id, run_id, origin_thread_id, criteria, wake_json,
              created_at, due_at, next_due_at, status
            )
            VALUES (
              'commit-release', ${primaryBotId}, 'run-0', ${ThreadId.make("bot-conv")},
              'Verify release build', '{"kind":"time"}',
              ${BASE_MS}, ${BASE_MS + 60_000}, ${BASE_MS + 60_000}, 'open'
            )
          `;

          const created = yield* board.create({
            botId: primaryBotId,
            title: "Ship dispatch board",
            projectId: ProjectId.make("proj-refresh"),
            priority: 1,
            dedupeKey: "ship-dispatch-board",
            linkedCommitmentId: "commit-release",
            steps: [
              { text: "Contracts", status: "completed" },
              { text: "Web UI", status: "running" },
              { text: "Tests", status: "pending" },
            ],
          });
          expect(created.lane).toBe("backlog");
          expect(created.progressDone).toBe(1);
          expect(created.progressTotal).toBe(3);

          const deduped = yield* board.create({
            botId: primaryBotId,
            title: "Duplicate ignored",
            dedupeKey: "ship-dispatch-board",
          });
          expect(deduped.id).toBe(created.id);
          expect(deduped.title).toBe("Ship dispatch board");

          const claimed = yield* board.claim({
            botId: primaryBotId,
            itemId: created.id,
            linkedThreadId: ThreadId.make("thread-work-1"),
          });
          expect(claimed.lane).toBe("in_progress");
          expect(claimed.linkedThreadId).toBe("thread-work-1");

          const blocked = yield* board.block({
            botId: primaryBotId,
            itemId: created.id,
            blockerKind: "approval",
            reason: "Approve production publish",
            emitInbox: true,
          });
          expect(blocked.lane).toBe("needs_action");
          expect(blocked.blockerKind).toBe("approval");
          expect(blocked.linkedInboxId).not.toBeNull();

          const afterApprove = yield* board.approve({
            botId: primaryBotId,
            itemId: created.id,
            resolution: "Go ahead",
          });
          const approved = afterApprove.items.find((item) => item.id === created.id);
          expect(approved?.lane).toBe("in_progress");
          expect(approved?.blockerKind).toBeNull();
          expect(approved?.blockerSummary).toBeNull();

          const completed = yield* board.complete({
            botId: primaryBotId,
            itemId: created.id,
            outcomeSummary: "All checks green",
            settleCommitment: true,
          });
          expect(completed.lane).toBe("done");
          expect(completed.outcomeSummary).toBe("All checks green");

          const commitmentRows = yield* sql<{ readonly status: string }>`
            SELECT status FROM bot_commitments WHERE id = 'commit-release'
          `;
          expect(commitmentRows[0]?.status).toBe("fulfilled");

          const archived = yield* board.archive({ botId: primaryBotId, itemId: created.id });
          expect(archived.lane).toBe("archived");
          expect(archived.archivedAt).not.toBeNull();

          const restored = yield* board.restore({ botId: primaryBotId, itemId: created.id });
          expect(restored.lane).toBe("backlog");
          expect(restored.archivedAt).toBeNull();
        }),
      ),
  );

  it.effect(
    "auto-projects delegated tasks, work sessions with todo_list progress and pending requests, inbox items, and commitments without duplicating linked cards",
    () =>
      withBoard((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const board = yield* BotBoardService.BotBoardService;

          const linkedExecThread = ThreadId.make("thread-linked-exec");
          const unlinkedWorkThread = ThreadId.make("thread-work-auto");
          const waitingWorkThread = ThreadId.make("thread-work-wait");

          yield* sql`
            INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
            VALUES (
              ${BotRunId.make("run-delegated-1")},
              ${workerBotId},
              '{"kind":"agent","threadId":"bot-conv"}',
              ${linkedExecThread},
              ${isoAt(-120_000)},
              'running'
            )
          `;
          yield* sql`
            INSERT INTO delegated_tasks (
              id, root_task_id, from_bot_id, to_bot_id, generation, run_id,
              reply_to_json, text, state, created_at
            )
            VALUES (
              'dtask-1', 'dtask-1', ${primaryBotId}, ${workerBotId}, 1,
              ${BotRunId.make("run-delegated-1")},
              '{"kind":"thread","threadId":"bot-conv"}',
              'Run migration check', 'running', ${isoAt(-120_000)}
            )
          `;
          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES
              (${primaryBotId}, ${unlinkedWorkThread}, 'launched', ${isoAt(-90_000)}),
              (${primaryBotId}, ${waitingWorkThread}, 'launched', ${isoAt(-60_000)})
          `;
          yield* sql`
            INSERT INTO topic_messages (
              id, topic, source_key, source_json, dedupe_key, payload_json, created_at
            )
            VALUES (
              'inbox-deploy', 'refresh.inbox', 'bot:primary',
              ${JSON.stringify({ kind: "bot_run", botId: primaryBotId, botRunId: "run-0" })},
              'dedupe-inbox-1', '{"title":"Approve iOS signing","detail":"Release cert expires soon"}',
              ${isoAt(-30_000)}
            )
          `;

          projection.shells.set(
            unlinkedWorkThread,
            makeShell(unlinkedWorkThread, {
              title: "Implement WebSocket sync",
              status: "running",
              activityPhase: "tool",
              activityLabel: "vp run check",
              updatedAt: utcAt(-5_000),
            }),
          );
          projection.plans.set(unlinkedWorkThread, [
            makeTodoPlan(unlinkedWorkThread, [
              { id: "s1", text: "Add schema", status: "completed" },
              { id: "s2", text: "Wire RPC", status: "completed" },
              { id: "s3", text: "Run tests", status: "running" },
            ]),
          ]);
          projection.shells.set(
            waitingWorkThread,
            makeShell(waitingWorkThread, {
              title: "Push hotfix tag",
              status: "waiting",
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make("req-perm"),
                kind: "permission",
                createdAt: utcAt(-5_000),
              },
              updatedAt: utcAt(-5_000),
            }),
          );

          // Explicit board card linked to dtask-1 should prevent duplicate auto-projected delegated item.
          yield* board.create({
            botId: primaryBotId,
            title: "Explicit card for migration check",
            lane: "in_progress",
            linkedDelegatedTaskId: "dtask-1",
            linkedThreadId: linkedExecThread,
          });

          const snap = yield* board.snapshot({ botId: primaryBotId });
          expect(snap.counts.needsAction).toBe(2); // waitingWorkThread + inbox-deploy
          expect(snap.counts.inProgress).toBe(2); // explicit dtask-1 + unlinkedWorkThread
          expect(
            snap.items.filter((item) => item.linkedDelegatedTaskId === "dtask-1"),
          ).toHaveLength(1);

          const autoWork = snap.items.find((item) => item.linkedThreadId === unlinkedWorkThread);
          expect(autoWork?.progressDone).toBe(2);
          expect(autoWork?.progressTotal).toBe(3);
          expect(autoWork?.activityLabel).toBe("vp run check");

          const autoWait = snap.items.find((item) => item.linkedThreadId === waitingWorkThread);
          expect(autoWait?.lane).toBe("needs_action");
          expect(autoWait?.blockerKind).toBe("approval");

          expect(snap.awarenessSummary).toContain("[Dispatch Board");
          expect(snap.awarenessSummary).toContain("Approve iOS signing");
          expect(snap.awarenessChars).toBeLessThanOrEqual(snap.awarenessBudgetChars);
        }),
      ),
  );

  it.effect("publishes updated snapshots over subscribe when board items change", () =>
    withBoard(() =>
      Effect.gen(function* () {
        yield* seedBots();
        const board = yield* BotBoardService.BotBoardService;
        const firstReceived = yield* Deferred.make<void>();

        const fiber = yield* board.subscribe({ botId: primaryBotId }).pipe(
          Stream.tap(() => Deferred.succeed(firstReceived, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );

        yield* Deferred.await(firstReceived);
        yield* board.create({
          botId: primaryBotId,
          title: "Reactive snapshot item",
          lane: "backlog",
        });

        const snapshots = yield* Fiber.join(fiber);
        expect(snapshots).toHaveLength(2);
        expect(snapshots[0]?.counts.backlog).toBe(0);
        expect(snapshots[1]?.counts.backlog).toBe(1);
        expect(snapshots[1]?.items[0]?.title).toBe("Reactive snapshot item");
      }),
    ),
  );

  it.effect(
    "drops earlier failed background runs from needs_action once a newer run succeeds",
    () =>
      withBoard(() =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const board = yield* BotBoardService.BotBoardService;

          yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, ended_at, status, error_reason)
          VALUES
            ('run-failed-earlier', ${primaryBotId}, '{"kind":"schedule","scheduleId":"s1"}', NULL, ${isoAt(-600_000)}, ${isoAt(-590_000)}, 'errored', 'Precheck failed'),
            ('run-succeeded-later', ${primaryBotId}, '{"kind":"schedule","scheduleId":"s1"}', NULL, ${isoAt(-60_000)}, ${isoAt(-30_000)}, 'succeeded', NULL)
        `.pipe(Effect.orDie);

          const snap = yield* board.snapshot({ botId: primaryBotId });
          expect(snap.counts.needsAction).toBe(0);
          expect(snap.items.some((item) => item.linkedRunId === "run-failed-earlier")).toBe(false);
          expect(snap.items.some((item) => item.linkedRunId === "run-succeeded-later")).toBe(true);
        }),
      ),
  );

  it.effect(
    "handles gateVerdict pass/block -> review_rejected, surfaces failureClass on failed runs/tasks, and flags context_high >= 80%",
    () =>
      withBoard((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const board = yield* BotBoardService.BotBoardService;

          const item = yield* board.create({
            botId: primaryBotId,
            title: "Ship quality-gated feature",
            lane: "in_progress",
          });

          // Blocking gate verdict parks the item in needs_action under review_rejected.
          const blocked = yield* board.complete({
            botId: primaryBotId,
            itemId: item.id,
            gateVerdict: "block",
            outcomeSummary: "Missing edge-case test for empty payload",
          });
          expect(blocked.lane).toBe("needs_action");
          expect(blocked.blockerKind).toBe("review_rejected");
          expect(blocked.blockerSummary).toContain("[quality_rejected]");
          expect(blocked.blockerSummary).toContain("Missing edge-case test");
          expect(blocked.completedAt).toBeNull();

          // Passing gate verdict completes the item cleanly.
          const passed = yield* board.complete({
            botId: primaryBotId,
            itemId: item.id,
            gateVerdict: "pass",
            outcomeSummary: "All tests and scope checks passed",
          });
          expect(passed.lane).toBe("done");
          expect(passed.blockerKind).toBeNull();
          expect(passed.completedAt).not.toBeNull();

          // Seed a failed run with failure_class, a gate-blocked delegated task, and two work sessions (85% vs 45% context).
          const highCtxThread = ThreadId.make("thread-high-ctx");
          const lowCtxThread = ThreadId.make("thread-low-ctx");
          yield* sql`
            INSERT INTO bot_runs (
              id, bot_id, trigger_json, input, started_at, ended_at, status, error_reason, failure_class
            )
            VALUES (
              ${BotRunId.make("run-fatal-1")}, ${primaryBotId}, '{"kind":"manual","by":"user"}',
              'Sync external registry', ${isoAt(-60_000)}, ${isoAt(-30_000)},
              'errored', 'API key unauthorized', 'runtime_fatal'
            )
          `;
          yield* sql`
            INSERT INTO delegated_tasks (
              id, root_task_id, from_bot_id, to_bot_id, generation, run_id,
              reply_to_json, text, state, receipt_status, receipt_summary, report_json, failure_class,
              created_at, completed_at
            )
            VALUES (
              'dtask-review-block', 'dtask-review-block', ${primaryBotId}, ${workerBotId}, 1,
              ${BotRunId.make("run-review-1")},
              '{"kind":"thread","threadId":"bot-conv"}',
              'Review checkout refactor', 'delivered', 'succeeded', 'Scope violation found',
              ${JSON.stringify({ gateVerdict: "block", summary: "Scope violation found" })},
              'quality_rejected', ${isoAt(-50_000)}, ${isoAt(-10_000)}
            )
          `;
          yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES
              (${primaryBotId}, ${highCtxThread}, 'launched', ${isoAt(-40_000)}),
              (${primaryBotId}, ${lowCtxThread}, 'launched', ${isoAt(-35_000)})
          `;
          projection.shells.set(
            highCtxThread,
            makeShell(highCtxThread, { title: "Long refactor", status: "running" }),
          );
          projection.contextUsage.set(highCtxThread, { usedTokens: 170_000, maxTokens: 200_000 });
          projection.shells.set(
            lowCtxThread,
            makeShell(lowCtxThread, { title: "Quick lookup", status: "running" }),
          );
          projection.contextUsage.set(lowCtxThread, { usedTokens: 90_000, maxTokens: 200_000 });

          const snap = yield* board.snapshot({ botId: primaryBotId });
          const fatalRun = snap.items.find((entry) => entry.id === "run:run-fatal-1");
          expect(fatalRun?.lane).toBe("needs_action");
          expect(fatalRun?.blockerSummary).toContain("[runtime_fatal]");

          const blockedTask = snap.items.find((entry) => entry.id === "task:dtask-review-block");
          expect(blockedTask?.lane).toBe("needs_action");
          expect(blockedTask?.blockerKind).toBe("review_rejected");
          expect(blockedTask?.blockerSummary).toContain("[quality_rejected]");

          const highCtxItem = snap.items.find((entry) => entry.linkedThreadId === highCtxThread);
          expect(highCtxItem?.contextUsagePct).toBe(85);
          expect(highCtxItem?.contextHigh).toBe(true);
          expect(snap.awarenessSummary).toContain("[context_high:85%]");

          const lowCtxItem = snap.items.find((entry) => entry.linkedThreadId === lowCtxThread);
          expect(lowCtxItem?.contextUsagePct).toBe(45);
          expect(lowCtxItem?.contextHigh).toBeUndefined();
          expect(snap.awarenessSummary).not.toContain("[context_high:45%]");
        }),
      ),
  );

  it.effect(
    "persists parallelGroup/stageSkill on steps and enforces manual/supervised/auto autonomyMode with approve and refresh.inbox",
    () =>
      withBoard(() =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const board = yield* BotBoardService.BotBoardService;

          // 1. parallelGroup & stageSkill persist through create/update and surface in awarenessSummary.
          const staged = yield* board.create(
            {
              botId: primaryBotId,
              title: "Ship multi-stage pipeline",
              lane: "in_progress",
              steps: [
                {
                  text: "Implement server contracts",
                  status: "completed",
                  parallelGroup: "wave-1",
                  stageSkill: "bot-dispatch",
                },
                {
                  text: "Implement web UI",
                  status: "running",
                  parallelGroup: "wave-1",
                  stageSkill: "bot-dispatch",
                },
                {
                  text: "Run quality gate",
                  status: "pending",
                  parallelGroup: "gate",
                  stageSkill: "bot-quality",
                },
              ],
            },
            "bot",
          );
          expect(staged.lane).toBe("in_progress");
          expect(staged.steps[0]?.parallelGroup).toBe("wave-1");
          expect(staged.steps[0]?.stageSkill).toBe("bot-dispatch");
          expect(staged.steps[2]?.parallelGroup).toBe("gate");
          expect(staged.steps[2]?.stageSkill).toBe("bot-quality");

          const snapWithStages = yield* board.snapshot({ botId: primaryBotId });
          expect(snapWithStages.awarenessSummary).toContain("stage=wave-1/bot-dispatch");

          // 2. Manual autonomyMode parks bot-initiated dispatch in needs_action with linked refresh.inbox until owner approves.
          yield* sql`UPDATE bots SET autonomy_mode = 'manual' WHERE id = ${primaryBotId}`;
          const manualCreated = yield* board.create(
            {
              botId: primaryBotId,
              title: "Run production migration",
              lane: "in_progress",
            },
            "bot",
          );
          expect(manualCreated.lane).toBe("needs_action");
          expect(manualCreated.blockerKind).toBe("approval");
          expect(manualCreated.blockerSummary).toContain("Manual mode approval required");
          expect(manualCreated.linkedInboxId).not.toBeNull();

          const afterManualApprove = yield* board.approve({
            botId: primaryBotId,
            itemId: manualCreated.id,
          });
          const approvedManual = afterManualApprove.items.find(
            (item) => item.id === manualCreated.id,
          );
          expect(approvedManual?.lane).toBe("in_progress");
          expect(approvedManual?.blockerKind).toBeNull();

          // 3. Supervised autonomyMode runs freely, then parks bot completion in needs_action for sign-off; approve finalizes to done.
          yield* sql`UPDATE bots SET autonomy_mode = 'supervised' WHERE id = ${primaryBotId}`;
          const supervisedItem = yield* board.create(
            {
              botId: primaryBotId,
              title: "Publish release notes",
              lane: "in_progress",
            },
            "bot",
          );
          expect(supervisedItem.lane).toBe("in_progress");

          const parkedCompletion = yield* board.complete({
            botId: primaryBotId,
            itemId: supervisedItem.id,
            outcomeSummary: "Draft verified and checks passed",
            actor: "bot",
          });
          expect(parkedCompletion.lane).toBe("needs_action");
          expect(parkedCompletion.blockerKind).toBe("approval");
          expect(parkedCompletion.blockerSummary).toContain("Supervised sign-off required");
          expect(parkedCompletion.outcomeSummary).toBe("Draft verified and checks passed");
          expect(parkedCompletion.linkedInboxId).not.toBeNull();
          expect(parkedCompletion.completedAt).toBeNull();

          const afterSupervisedApprove = yield* board.approve({
            botId: primaryBotId,
            itemId: supervisedItem.id,
          });
          const finalized = afterSupervisedApprove.items.find(
            (item) => item.id === supervisedItem.id,
          );
          expect(finalized?.lane).toBe("done");
          expect(finalized?.completedAt).not.toBeNull();
          expect(finalized?.outcomeSummary).toBe("Draft verified and checks passed");
        }),
      ),
  );

  it.effect(
    "orders tied thread links deterministically by thread_id DESC when projecting top 40",
    () =>
      withBoard((projection) =>
        Effect.gen(function* () {
          yield* seedBots();
          const sql = yield* BotDatabase.BotDatabase;
          const board = yield* BotBoardService.BotBoardService;
          const tiedAt = isoAt(-30_000);

          for (let index = 0; index < 41; index++) {
            const suffix = String(index).padStart(2, "0");
            const threadId = ThreadId.make(`thread-tied-${suffix}`);
            const relation = index % 2 === 0 ? "launched" : "handed_to";
            yield* sql`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (${primaryBotId}, ${threadId}, ${relation}, ${tiedAt})
          `;
            projection.shells.set(
              threadId,
              makeShell(threadId, {
                title: `Tied work ${suffix}`,
                status: index === 40 ? "waiting" : "running",
                ...(index === 40
                  ? {
                      pendingRuntimeRequest: {
                        id: RuntimeRequestId.make("req-tied-40"),
                        kind: "permission",
                        createdAt: utcAt(-5_000),
                      },
                    }
                  : {}),
                updatedAt: utcAt(-5_000),
              }),
            );
          }

          const snap = yield* board.snapshot({ botId: primaryBotId });
          const linkedIds = snap.items
            .map((item) => item.linkedThreadId)
            .filter((id): id is ThreadId => id !== null);
          expect(linkedIds).toHaveLength(40);
          expect(linkedIds).toContain(ThreadId.make("thread-tied-40"));
          expect(linkedIds).not.toContain(ThreadId.make("thread-tied-00"));
          expect(snap.counts.needsAction).toBe(1);
        }),
      ),
  );

  it.effect("ensures TopicBus layer resolves with BotBoardService", () =>
    withBoard(() =>
      Effect.gen(function* () {
        const bus = yield* TopicBus;
        expect(bus).toBeDefined();
      }),
    ),
  );
});
