import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BotId,
  BotRunId,
  BotRunTrigger,
  BotValidationError,
  DELEGATED_TASK_MOUNT_ID,
  TaskReport,
  WorkSessionTaskReport,
} from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import { WORK_SESSION_START_TOOL, WORK_SESSION_STATUS_TOOL } from "@t3tools/contracts/workSessions";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { awaitWorkSessionExecution, findLaunchedWorkSessionThread } from "../contract/services.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as BotDatabase from "../BotDatabase.ts";
import {
  deliveryBusy,
  deliveryOk,
  deliveryPermanent,
  deliveryTransient,
  type DelegatedTaskDeliveryOutcome,
} from "../mail/BotMail.ts";
import { formatTaskReport, makeWorkSessionThreadDelivery } from "../mail/threadDelivery.ts";
import {
  WORK_SESSION_TOOLS,
  make,
  type ResolvedWorkProject,
  type WorkSessionDeliveryEnvelope,
  type WorkSessionDeps,
  type WorkSessionExecutionOutcome,
} from "./WorkSessionService.ts";

const encodeTrigger = Schema.encodeSync(Schema.fromJsonString(BotRunTrigger));
const decodeTaskReport = Schema.decodeEffect(Schema.fromJsonString(TaskReport));
const decodeWorkSessionReport = Schema.decodeEffect(Schema.fromJsonString(WorkSessionTaskReport));

const isoNow = Effect.map(DateTime.now, DateTime.formatIso);
const botId = (name: string) => BotId.make(`bot-${name}`);
const projectId = (name: string) => ProjectId.make(`project-${name}`);
const threadId = (name: string) => ThreadId.make(`thread-${name}`);

const WORK_MODEL: ModelSelection = {
  instanceId: "inst-work" as ModelSelection["instanceId"],
  model: "work-project-default-model",
};

const BOT_PRIVATE_MODEL: ModelSelection = {
  instanceId: "inst-bot-private" as ModelSelection["instanceId"],
  model: "bot-private-secret-model",
};

const withDb = <A, E>(
  body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, Scope.Scope>,
): Effect.Effect<A, E> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-work-sessions-" });
      const configLayer = ServerConfig.layerTest(dir, dir);
      const dbLayer = BotDatabase.layer.pipe(Layer.provide(configLayer));
      return yield* Effect.flatMap(BotDatabase.BotDatabase, body).pipe(Effect.provide(dbLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  ).pipe(Effect.orDie);

const insertBot = (
  sql: SqlClient.SqlClient,
  id: BotId,
  options: {
    readonly status?: string;
    readonly conversationThreadId?: ThreadId | null;
    readonly credentialRefs?: ReadonlyArray<string>;
  } = {},
) =>
  sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, conversation_thread_id,
      model_selection_json, credential_refs_json, allowed_topics_json, source_json,
      manual_prompt, status, created_by_json)
    VALUES (${id}, ${`Bot ${id}`}, '{}', ${`bot-home:${id}`}, ${options.conversationThreadId ?? null},
      ${JSON.stringify(BOT_PRIVATE_MODEL)}, ${JSON.stringify(options.credentialRefs ?? ["SECRET_BOT_KEY"])},
      '[]', '{"kind":"manual"}', 'PRIVATE BOT MEMORY AND COMMITMENTS',
      ${options.status ?? "enabled"}, '{"kind":"user"}')
  `.pipe(Effect.orDie);

interface Harness {
  readonly upserts: ScheduledTaskUpsertInput[];
  readonly tasks: Map<ScheduledTaskId, ScheduledTask>;
  readonly deliveries: WorkSessionDeliveryEnvelope[];
  readonly launchedThreads: Array<{
    readonly scheduledTaskId: ScheduledTaskId;
    readonly threadId: ThreadId;
  }>;
  readonly outcomeDeferreds: Map<string, Deferred.Deferred<WorkSessionExecutionOutcome>>;
  readonly deps: WorkSessionDeps;
  readonly completeExecution: (
    threadId: ThreadId,
    outcome: WorkSessionExecutionOutcome,
  ) => Effect.Effect<void>;
}

const makeHarness = (
  sql: SqlClient.SqlClient,
  options: {
    readonly projects?: ReadonlyMap<ProjectId, ResolvedWorkProject>;
    readonly onDeliver?: (
      envelope: WorkSessionDeliveryEnvelope,
    ) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
    readonly runNowBehavior?: (task: ScheduledTask) => Effect.Effect<
      {
        readonly task: ScheduledTask;
        readonly threadId: ThreadId | null;
        readonly dispatchFailed?: boolean;
      },
      { readonly message: string }
    >;
  } = {},
): Harness => {
  const upserts: ScheduledTaskUpsertInput[] = [];
  const tasks = new Map<ScheduledTaskId, ScheduledTask>();
  const deliveries: WorkSessionDeliveryEnvelope[] = [];
  const launchedThreads: Array<{
    readonly scheduledTaskId: ScheduledTaskId;
    readonly threadId: ThreadId;
  }> = [];
  const outcomeDeferreds = new Map<string, Deferred.Deferred<WorkSessionExecutionOutcome>>();
  let threadCounter = 0;

  const defaultProjects = new Map<ProjectId, ResolvedWorkProject>([
    [
      projectId("repo-a"),
      {
        projectId: projectId("repo-a"),
        title: "Repo A",
        modelSelection: WORK_MODEL,
        workspaceStrategy: { type: "root" },
        runtimeMode: "approval-required",
        interactionMode: "default",
      },
    ],
  ]);
  const projectMap = options.projects ?? defaultProjects;

  const deliver = (envelope: WorkSessionDeliveryEnvelope) => {
    deliveries.push(envelope);
    return options.onDeliver ? options.onDeliver(envelope) : Effect.succeed(deliveryOk);
  };

  const deps: WorkSessionDeps = {
    sql,
    scheduledTasks: {
      upsert: (input) =>
        Effect.gen(function* () {
          upserts.push(input);
          const now = yield* isoNow;
          const id = input.id ?? ScheduledTaskId.make(`scheduled-task:${upserts.length}`);
          const task: ScheduledTask = {
            id,
            title: input.title,
            prompt: input.prompt,
            enabled: input.enabled,
            schedule: input.schedule as ScheduledTask["schedule"],
            projectId: input.projectId,
            threadId: input.threadId ?? null,
            ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
            sendMode: input.sendMode ?? "queue",
            workspaceStrategy: input.workspaceStrategy,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            createdBy: input.createdBy ?? "system",
            creationSource: input.creationSource ?? "server",
            ...(input.createdFrom === undefined ? {} : { createdFrom: input.createdFrom }),
            createdAt: now,
            updatedAt: now,
            nextRunAt: null,
            lastRunAt: null,
            lastRunStatus: "never",
            lastRunError: null,
            runCount: 0,
          };
          tasks.set(id, task);
          return { task };
        }),
      runNow: ({ id }) =>
        Effect.gen(function* () {
          const task = tasks.get(id);
          if (task === undefined) {
            return yield* Effect.fail({ message: "Scheduled task not found." });
          }
          if (options.runNowBehavior !== undefined) {
            return yield* options.runNowBehavior(task);
          }
          threadCounter += 1;
          const launchedThreadId = ThreadId.make(`work-thread:${threadCounter}`);
          launchedThreads.push({ scheduledTaskId: id, threadId: launchedThreadId });
          outcomeDeferreds.set(
            launchedThreadId,
            yield* Deferred.make<WorkSessionExecutionOutcome>(),
          );
          const updated: ScheduledTask = {
            ...task,
            lastRunStatus: "succeeded",
            lastRunInProgress: true,
            runCount: task.runCount + 1,
          };
          tasks.set(id, updated);
          return { task: updated, threadId: launchedThreadId };
        }),
      find: (id) => Effect.succeed(tasks.get(id) ?? null),
    },
    resolveTargetProject: (pid) => {
      const found = projectMap.get(pid);
      if (found === undefined) {
        return Effect.fail(new BotValidationError({ message: "Target project not found." }));
      }
      return Effect.succeed(found);
    },
    resolveProjectTitle: (pid) => Effect.succeed(projectMap.get(pid)?.title ?? pid),
    resolveInitiatingThread: (tid, requesterBotId) =>
      Effect.succeed({ projectId: ProjectId.make(`bot-home:${requesterBotId}`), threadId: tid }),
    awaitExecution: ({ threadId: tid }) =>
      Effect.gen(function* () {
        let deferred = outcomeDeferreds.get(tid);
        if (deferred === undefined) {
          deferred = yield* Deferred.make<WorkSessionExecutionOutcome>();
          outcomeDeferreds.set(tid, deferred);
        }
        return yield* Deferred.await(deferred);
      }),
    delivery: {
      group: deliver,
      thread: deliver,
      run: deliver,
    },
  };

  const completeExecution = (tid: ThreadId, outcome: WorkSessionExecutionOutcome) =>
    Effect.gen(function* () {
      const deferred = outcomeDeferreds.get(tid);
      if (deferred !== undefined) {
        yield* Deferred.succeed(deferred, outcome);
      }
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
    });

  return {
    upserts,
    tasks,
    deliveries,
    launchedThreads,
    outcomeDeferreds,
    deps,
    completeExecution,
  };
};

it.effect(
  "DD-1015 dispatches a once ScheduledTask in the work project and allows multiple Bots on the same repo",
  () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const botA = botId("alpha");
        const botB = botId("beta");
        const convA = threadId("conv-a");
        const convB = threadId("conv-b");
        const repoA = projectId("repo-a");
        yield* insertBot(sql, botA, { conversationThreadId: convA });
        yield* insertBot(sql, botB, { conversationThreadId: convB });

        const harness = makeHarness(sql);
        const service = yield* make(harness.deps);

        const first = yield* service.start(convA, {
          projectId: repoA,
          text: "Implement feature X\nWith unit tests.",
        });
        const second = yield* service.start(convB, {
          projectId: repoA,
          text: "Audit repository Y",
        });

        expect(first.deduped).toBe(false);
        expect(second.deduped).toBe(false);
        expect(first.taskId).not.toBe(second.taskId);
        expect(first.scheduledTaskId).not.toBe(second.scheduledTaskId);
        expect(first.threadId).not.toBeNull();
        expect(second.threadId).not.toBeNull();
        expect(first.threadId).not.toBe(second.threadId);

        expect(harness.upserts).toHaveLength(2);
        const upsertA = harness.upserts[0]!;
        expect(upsertA.schedule.type).toBe("once");
        expect(upsertA.projectId).toBe(repoA);
        expect(upsertA.createdFrom).toEqual({
          projectId: ProjectId.make(`bot-home:${botA}`),
          threadId: convA,
        });
        expect(upsertA.threadId).toBeNull();
        expect(upsertA.threadMode).toBe("new_thread");
        expect(upsertA.createdBy).toBe("system");
        expect(upsertA.creationSource).toBe("server");
        expect(upsertA.prompt).toBe("Implement feature X\nWith unit tests.");
        expect(upsertA.title).toBe("Implement feature X");

        // Work Session tools reuse the existing delegated-task mount.
        expect(WORK_SESSION_TOOLS.map((tool) => tool.name)).toEqual([
          WORK_SESSION_START_TOOL,
          WORK_SESSION_STATUS_TOOL,
        ]);
        expect(WORK_SESSION_TOOLS.every((tool) => tool.pluginId === DELEGATED_TASK_MOUNT_ID)).toBe(
          true,
        );
      }),
    ),
);

it.effect(
  "DD-1015 rejects unknown projects, missing default models, and non-Bot callers without side effects",
  () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const botA = botId("alpha");
        const convA = threadId("conv-a");
        const plainThread = threadId("plain-project-thread");
        const missingProject = projectId("missing-repo");
        const noModelProject = projectId("no-model-repo");
        yield* insertBot(sql, botA, { conversationThreadId: convA });

        const harness = makeHarness(sql, {
          projects: new Map(),
        });
        const customDeps: WorkSessionDeps = {
          ...harness.deps,
          resolveTargetProject: (pid) =>
            pid === noModelProject
              ? Effect.fail(
                  new BotValidationError({
                    message: "Target project has no usable default model selection.",
                  }),
                )
              : Effect.fail(new BotValidationError({ message: "Target project not found." })),
        };
        const service = yield* make(customDeps);

        const unknownErr = yield* Effect.flip(
          service.start(convA, { projectId: missingProject, text: "Do work" }),
        );
        expect(unknownErr.message).toContain("Target project not found");

        const noModelErr = yield* Effect.flip(
          service.start(convA, { projectId: noModelProject, text: "Do work" }),
        );
        expect(noModelErr.message).toContain("no usable default model");

        const nonBotErr = yield* Effect.flip(
          service.start(plainThread, { projectId: projectId("repo-a"), text: "Do work" }),
        );
        expect(nonBotErr.message).toContain("Bot conversation, run or group");

        expect(harness.upserts).toHaveLength(0);
        const rows = yield* sql`SELECT * FROM work_sessions`;
        expect(rows).toHaveLength(0);
      }),
    ),
);

it.effect(
  "DD-1015 isolates Work Session prompt and model from Bot memory, credentials, runs, and delegated_tasks",
  () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const botA = botId("alpha");
        const convA = threadId("conv-a");
        const repoA = projectId("repo-a");
        yield* insertBot(sql, botA, {
          conversationThreadId: convA,
          credentialRefs: ["SECRET_BOT_KEY"],
        });

        const harness = makeHarness(sql);
        const service = yield* make(harness.deps);

        const started = yield* service.start(convA, {
          projectId: repoA,
          text: "Run repository test suite",
          metadata: '{"opaque":"secret-requester-tag"}',
        });

        expect(started.threadId).not.toBeNull();
        const upsert = harness.upserts[0]!;
        expect(upsert.modelSelection).toEqual(WORK_MODEL);
        expect(upsert.modelSelection).not.toEqual(BOT_PRIVATE_MODEL);
        expect(upsert.workspaceStrategy).toEqual({ type: "root" });
        expect(upsert.prompt).toBe("Run repository test suite");
        expect(upsert.prompt).not.toContain("PRIVATE BOT MEMORY");
        expect(upsert.prompt).not.toContain("SECRET_BOT_KEY");
        expect(upsert.prompt).not.toContain("secret-requester-tag");
        expect(upsert.prompt).not.toContain(botA);

        const botRuns = yield* sql`SELECT * FROM bot_runs`;
        expect(botRuns).toHaveLength(0);
        const delegatedRows = yield* sql`SELECT * FROM delegated_tasks`;
        expect(delegatedRows).toHaveLength(0);
      }),
    ),
);

it.effect(
  "DD-1015 synthesizes completed and failed Work Session reports with non-empty summaries and queues busy thread delivery",
  () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const botA = botId("alpha");
        const convA = threadId("conv-a");
        const repoA = projectId("repo-a");
        yield* insertBot(sql, botA, { conversationThreadId: convA });

        const dispatched: Array<Record<string, unknown>> = [];
        const threadDelivery = makeWorkSessionThreadDelivery(((
          command: Record<string, unknown>,
        ) => {
          dispatched.push(command);
          return Effect.void;
        }) as never);

        const harness = makeHarness(sql, {
          onDeliver: threadDelivery,
        });
        const service = yield* make(harness.deps);

        const s1 = yield* service.start(convA, {
          projectId: repoA,
          text: "Build release notes",
          metadata: '{"traceId":"t-1"}',
        });
        yield* harness.completeExecution(s1.threadId!, {
          status: "completed",
          summary: "Drafted release notes in CHANGELOG.md.",
        });

        const s2 = yield* service.start(convA, {
          projectId: repoA,
          text: "Run silent task",
        });
        yield* harness.completeExecution(s2.threadId!, {
          status: "completed",
          summary: "   ",
        });

        const s3 = yield* service.start(convA, {
          projectId: repoA,
          text: "Deploy to prod",
        });
        yield* harness.completeExecution(s3.threadId!, {
          status: "failed",
          reason: "Requires human approval for production deploy.",
        });

        const r1 = yield* service.getById(s1.taskId);
        expect(r1?.state).toBe("delivered");
        expect(r1?.report).toEqual({
          executorKind: "work_session",
          taskId: s1.taskId,
          rootTaskId: s1.taskId,
          parentTaskId: null,
          requesterBotId: botA,
          executorProjectId: repoA,
          executorScheduledTaskId: s1.scheduledTaskId,
          executorThreadId: s1.threadId,
          status: "completed",
          summary: "Drafted release notes in CHANGELOG.md.",
          artifacts: [],
          questions: [],
          metadata: '{"traceId":"t-1"}',
          synthesized: true,
        });

        const r2 = yield* service.getById(s2.taskId);
        expect(r2?.state).toBe("delivered");
        expect(r2?.report?.status).toBe("completed");
        expect(r2?.report?.summary.trim().length).toBeGreaterThan(0);

        const r3 = yield* service.getById(s3.taskId);
        expect(r3?.state).toBe("delivered");
        expect(r3?.report?.status).toBe("failed");
        expect(r3?.report?.summary).toBe("Requires human approval for production deploy.");
        expect(r3?.report?.questions).toEqual([]);
        expect(r3?.report?.artifacts).toEqual([]);

        expect(dispatched).toHaveLength(3);
        expect(dispatched[0]?.dispatchMode).toEqual({ type: "queue_after_active" });
        expect(dispatched[0]?.commandId).toBe(`work-session-report:${s1.taskId}`);
        expect(dispatched[0]?.messageId).toBe(`work-session:${s1.taskId}`);
        expect(String(dispatched[0]?.text)).not.toContain("inReplyTo");
        expect(String(dispatched[2]?.text)).toContain("Failed");
        expect(String(dispatched[2]?.text)).not.toContain("inReplyTo");
      }),
    ),
);

it.effect(
  "DD-1015 recovers delivery after transient failure, lease expiry, and permanent refusal without dropping the report",
  () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const botA = botId("alpha");
        const convA = threadId("conv-a");
        const repoA = projectId("repo-a");
        yield* insertBot(sql, botA, { conversationThreadId: convA });

        let attempts = 0;
        const harness = makeHarness(sql, {
          onDeliver: () => {
            attempts += 1;
            if (attempts === 1) return Effect.succeed(deliveryBusy("target busy"));
            if (attempts === 2) return Effect.succeed(deliveryTransient("temporary failure"));
            return Effect.succeed(deliveryOk);
          },
        });
        const service = yield* make(harness.deps);

        const started = yield* service.start(convA, {
          projectId: repoA,
          text: "Task with retry",
        });
        yield* harness.completeExecution(started.threadId!, {
          status: "completed",
          summary: "Done after retry.",
        });

        // First attempt was busy -> attempt refunded, still pending.
        const afterBusy = yield* service.getById(started.taskId);
        expect(afterBusy?.state).toBe("pending");
        expect(afterBusy?.attempts).toBe(0);

        // Second attempt transient -> backoff scheduled.
        yield* service.reconcile();
        const afterTransient = yield* service.getById(started.taskId);
        expect(afterTransient?.state).toBe("pending");
        expect(afterTransient?.attempts).toBe(1);

        // Simulate restart with stale lease and advance past backoff -> third attempt delivers.
        yield* sql`
          UPDATE work_sessions
          SET lease_owner = 'crashed-worker', lease_expires_at = '2099-01-01T00:00:00.000Z'
          WHERE id = ${started.taskId}
        `;
        yield* TestClock.adjust("15 seconds");
        yield* service.reconcile({ resetLeases: true });

        const delivered = yield* service.getById(started.taskId);
        expect(delivered?.state).toBe("delivered");
        expect(delivered?.report?.summary).toBe("Done after retry.");

        // Permanent failure records failureReason once while preserving the report record.
        const permHarness = makeHarness(sql, {
          onDeliver: () => Effect.succeed(deliveryPermanent("The target thread is unwritable.")),
        });
        const permService = yield* make(permHarness.deps);
        const sPerm = yield* permService.start(convA, {
          projectId: repoA,
          text: "Task to deleted thread",
        });
        yield* permHarness.completeExecution(sPerm.threadId!, {
          status: "completed",
          summary: "Work finished before thread deletion.",
        });
        const failed = yield* permService.getById(sPerm.taskId);
        expect(failed?.state).toBe("failed");
        expect(failed?.failureReason).toBe("The target thread is unwritable.");
        expect(failed?.report?.summary).toBe("Work finished before thread deletion.");

        // Thread delivery error classification matches permanent vs transient.
        const rejectedOutcome = yield* makeWorkSessionThreadDelivery((() =>
          Effect.fail(
            new OrchestratorCommandRejectedError({
              commandId: "cmd-1" as never,
              commandType: "message.dispatch",
              cause: "rejected",
            }),
          )) as never)({
          taskId: sPerm.taskId,
          requesterBotId: botA,
          replyTo: { kind: "thread", threadId: convA },
          report: failed!.report!,
          executorName: "Repo A",
        });
        expect(rejectedOutcome).toEqual(
          deliveryPermanent("The target thread rejected the report."),
        );

        const transientOutcome = yield* makeWorkSessionThreadDelivery((() =>
          Effect.fail(
            new OrchestratorDispatchError({
              commandId: "cmd-2" as never,
              commandType: "message.dispatch",
              cause: "SQLITE_BUSY",
            }),
          )) as never)({
          taskId: sPerm.taskId,
          requesterBotId: botA,
          replyTo: { kind: "thread", threadId: convA },
          report: failed!.report!,
          executorName: "Repo A",
        });
        expect(transientOutcome).toEqual(
          deliveryTransient("Thread delivery failed; it will be retried."),
        );
      }),
    ),
);

it.effect(
  "DD-1015 enforces per-Bot dispatchKey dedupe across restarts and records task-chain lineage",
  () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const botA = botId("alpha");
        const botB = botId("beta");
        const convA = threadId("conv-a");
        const convB = threadId("conv-b");
        const runThreadA = threadId("run-thread-a");
        const repoA = projectId("repo-a");
        yield* insertBot(sql, botA, { conversationThreadId: convA });
        yield* insertBot(sql, botB, { conversationThreadId: convB });

        // Seed a running Bot Run executing a Delegated Task so lineage inheritance is exercised.
        const now = yield* isoNow;
        yield* sql`
          INSERT INTO delegated_tasks (
            id, root_task_id, parent_task_id, from_bot_id, to_bot_id, generation,
            run_id, reply_to_json, text, state, created_at
          ) VALUES (
            'parent-task-1', 'root-task-0', 'root-task-0', ${botB}, ${botA}, 0,
            'run-parent-1', ${JSON.stringify({ kind: "thread", threadId: convB })},
            'Delegate work', 'running', ${now}
          )
        `;
        yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, input, thread_id, started_at, status)
          VALUES (
            'run-parent-1', ${botA},
            ${encodeTrigger({ kind: "agent", threadId: convB, mailId: "parent-task-1" })},
            'Delegate work', ${runThreadA}, ${now}, 'running'
          )
        `;

        const harness1 = makeHarness(sql);
        const service1 = yield* make(harness1.deps);

        // Dispatch from Delegated Task run inherits rootTaskId and names parentTaskId.
        const nested = yield* service1.start(runThreadA, {
          projectId: repoA,
          text: "Execute child repo task",
          dispatchKey: "same-key",
        });
        expect(nested.rootTaskId).toBe("root-task-0");
        expect(nested.parentTaskId).toBe("parent-task-1");
        expect(nested.replyTo).toEqual({ kind: "run", runId: BotRunId.make("run-parent-1") });
        expect(nested.deduped).toBe(false);

        // Repeat with same dispatchKey on a restarted service instance returns original identity.
        const harness2 = makeHarness(sql);
        const service2 = yield* make(harness2.deps);
        const repeated = yield* service2.start(convA, {
          projectId: repoA,
          text: "Different text should not create second task",
          dispatchKey: "same-key",
        });
        expect(repeated.deduped).toBe(true);
        expect(repeated.taskId).toBe(nested.taskId);
        expect(repeated.scheduledTaskId).toBe(nested.scheduledTaskId);
        expect(harness2.upserts).toHaveLength(0);

        // Another Bot can use the same dispatchKey independently and is its own root.
        const otherBot = yield* service2.start(convB, {
          projectId: repoA,
          text: "Independent work",
          dispatchKey: "same-key",
        });
        expect(otherBot.deduped).toBe(false);
        expect(otherBot.taskId).not.toBe(nested.taskId);
        expect(otherBot.rootTaskId).toBe(otherBot.taskId);
        expect(otherBot.parentTaskId).toBeNull();

        // Lineage records are readable for M4 chain queries.
        const chain = yield* service2.listByRootTaskId("root-task-0");
        expect(chain).toHaveLength(1);
        expect(chain[0]?.id).toBe(nested.taskId);
        expect(chain[0]?.parentTaskId).toBe("parent-task-1");

        const statusOne = yield* service2.status(convA, nested.taskId);
        expect(statusOne.session?.id).toBe(nested.taskId);
      }),
    ),
);

it.effect(
  "DD-1015 preserves Bot Task Report wire compatibility, fields, and needs_input formatting alongside work_session reports",
  () =>
    Effect.gen(function* () {
      const legacyBotReportJson = JSON.stringify({
        taskId: "task-bot-1",
        rootTaskId: "root-1",
        parentTaskId: null,
        requesterBotId: "bot-alpha",
        executorBotId: "bot-beta",
        executorThreadId: "thread-exec-1",
        executorRunId: "run-exec-1",
        status: "needs_input",
        summary: "Need approval on schema.",
        artifacts: [{ url: "https://example.com/pr/1", title: "PR 1" }],
        questions: ["Should we drop the legacy column?"],
        metadata: '{"ref":"m2"}',
        synthesized: false,
      });

      const decodedBot = yield* decodeTaskReport(legacyBotReportJson);
      expect(decodedBot.executorKind).toBeUndefined();
      expect("executorBotId" in decodedBot && decodedBot.executorBotId).toBe("bot-beta");
      expect("executorRunId" in decodedBot && decodedBot.executorRunId).toBe("run-exec-1");
      expect(decodedBot.executorThreadId).toBe("thread-exec-1");
      expect(decodedBot.questions).toEqual(["Should we drop the legacy column?"]);
      expect(formatTaskReport(decodedBot, "Beta")).toContain(
        "Answer with a new delegated task and inReplyTo `task-bot-1`.",
      );

      const workSessionReportJson = JSON.stringify({
        executorKind: "work_session",
        taskId: "task-ws-1",
        rootTaskId: "root-1",
        parentTaskId: "task-bot-1",
        requesterBotId: "bot-alpha",
        executorProjectId: "project-repo-a",
        executorScheduledTaskId: "work-session:task-ws-1",
        executorThreadId: "work-thread:1",
        status: "completed",
        summary: "All tests pass.",
        artifacts: [],
        questions: [],
        metadata: '{"ref":"m3"}',
        synthesized: true,
      });
      const decodedWs = yield* decodeTaskReport(workSessionReportJson);
      const decodedWsStrict = yield* decodeWorkSessionReport(workSessionReportJson);
      expect(decodedWs).toEqual(decodedWsStrict);
      expect(decodedWs.executorKind).toBe("work_session");
      expect(formatTaskReport(decodedWs, "Repo A")).toBe(
        "**Task Report** from Repo A · Completed\n\nAll tests pass.",
      );
    }),
);

it.effect(
  "DD-1015 recovers restart windows between upsert/runNow and after launch, and does not race in-flight start",
  () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const botA = botId("alpha");
        const convA = threadId("conv-a");
        const repoA = projectId("repo-a");
        yield* insertBot(sql, botA, { conversationThreadId: convA });

        // P1-3: periodic reconcile while start's upsert is still in flight must NOT fail the session.
        const upsertGate = yield* Deferred.make<void>();
        const upsertEntered = yield* Deferred.make<void>();
        const harnessRace = makeHarness(sql);
        const raceDeps: WorkSessionDeps = {
          ...harnessRace.deps,
          scheduledTasks: {
            ...harnessRace.deps.scheduledTasks,
            upsert: (input) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(upsertEntered, undefined);
                yield* Deferred.await(upsertGate);
                return yield* harnessRace.deps.scheduledTasks.upsert(input);
              }),
          },
        };
        const raceService = yield* make(raceDeps);
        const startFiber = yield* Effect.forkScoped(
          raceService.start(convA, { projectId: repoA, text: "Slow upsert task" }),
        );
        yield* Deferred.await(upsertEntered);
        yield* raceService.reconcile();
        expect(harnessRace.deliveries).toHaveLength(0);
        yield* Deferred.succeed(upsertGate, undefined);
        const started = yield* Fiber.await(startFiber);
        expect(started._tag).toBe("Success");
        if (started._tag === "Success") {
          yield* harnessRace.completeExecution(started.value.threadId!, {
            status: "completed",
            summary: "Completed after slow upsert.",
          });
          const rec = yield* raceService.getById(started.value.taskId);
          expect(rec?.state).toBe("delivered");
          expect(rec?.report?.status).toBe("completed");
          expect(rec?.report?.summary).toBe("Completed after slow upsert.");
        }

        // P1-2: crash between upsert and runNow (lastRunStatus === "never") dispatches on reconcile.
        const now = yield* isoNow;
        const harnessPreRun = makeHarness(sql);
        const preRunTaskId = ScheduledTaskId.make("work-session:pre-run-1");
        yield* harnessPreRun.deps.scheduledTasks
          .upsert({
            id: preRunTaskId,
            title: "Pre-run crash",
            prompt: "Finish after restart",
            enabled: false,
            schedule: { type: "once", runAt: now },
            projectId: repoA,
            threadId: null,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: WORK_MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.orDie);
        yield* sql`
          INSERT INTO work_sessions (
            id, root_task_id, parent_task_id, requester_bot_id, initiating_thread_id,
            project_id, scheduled_task_id, executor_thread_id, dispatch_key, metadata,
            reply_to_json, text, state, created_at
          ) VALUES (
            'pre-run-1', 'pre-run-1', NULL, ${botA}, ${convA},
            ${repoA}, ${preRunTaskId}, NULL, NULL, NULL,
            ${JSON.stringify({ kind: "thread", threadId: convA })},
            'Finish after restart', 'running', ${now}
          )
        `;
        const preRunService = yield* make(harnessPreRun.deps);
        yield* preRunService.reconcile({ resetLeases: true });
        const recoveredPreRun = yield* preRunService.getById("pre-run-1");
        expect(recoveredPreRun?.executorThreadId).not.toBeNull();
        yield* harnessPreRun.completeExecution(recoveredPreRun!.executorThreadId!, {
          status: "completed",
          summary: "Recovered pre-run task.",
        });
        const donePreRun = yield* preRunService.getById("pre-run-1");
        expect(donePreRun?.state).toBe("delivered");
        expect(donePreRun?.report?.summary).toBe("Recovered pre-run task.");

        // P1-1: crash after new_thread launch (task.threadId is null, lastRunStatus === "succeeded")
        // recovers thread via findLaunchedThread, or synthesizes failure when unrecoverable.
        const recoveredThread = ThreadId.make("recovered-work-thread-1");
        const postLaunchTaskId = ScheduledTaskId.make("work-session:post-launch-1");
        const unrecoverableTaskId = ScheduledTaskId.make("work-session:unrecoverable-1");
        const harnessPost = makeHarness(sql);
        yield* harnessPost.deps.scheduledTasks
          .upsert({
            id: postLaunchTaskId,
            title: "Post-launch crash",
            prompt: "Recover thread",
            enabled: false,
            schedule: { type: "once", runAt: now },
            projectId: repoA,
            threadId: null,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: WORK_MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.orDie);
        harnessPost.tasks.set(postLaunchTaskId, {
          ...harnessPost.tasks.get(postLaunchTaskId)!,
          lastRunStatus: "succeeded",
          runCount: 1,
        });
        yield* harnessPost.deps.scheduledTasks
          .upsert({
            id: unrecoverableTaskId,
            title: "Unrecoverable crash",
            prompt: "Lost thread",
            enabled: false,
            schedule: { type: "once", runAt: now },
            projectId: repoA,
            threadId: null,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: WORK_MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.orDie);
        harnessPost.tasks.set(unrecoverableTaskId, {
          ...harnessPost.tasks.get(unrecoverableTaskId)!,
          lastRunStatus: "succeeded",
          runCount: 1,
        });
        yield* sql`
          INSERT INTO work_sessions (
            id, root_task_id, parent_task_id, requester_bot_id, initiating_thread_id,
            project_id, scheduled_task_id, executor_thread_id, dispatch_key, metadata,
            reply_to_json, text, state, created_at
          ) VALUES
            ('post-launch-1', 'post-launch-1', NULL, ${botA}, ${convA}, ${repoA}, ${postLaunchTaskId}, NULL, NULL, NULL, ${JSON.stringify({ kind: "thread", threadId: convA })}, 'Recover thread', 'running', ${now}),
            ('unrecoverable-1', 'unrecoverable-1', NULL, ${botA}, ${convA}, ${repoA}, ${unrecoverableTaskId}, NULL, NULL, NULL, ${JSON.stringify({ kind: "thread", threadId: convA })}, 'Lost thread', 'running', ${now})
        `;
        const postService = yield* make({
          ...harnessPost.deps,
          findLaunchedThread: ({ scheduledTaskId: stid }) =>
            Effect.succeed(stid === postLaunchTaskId ? recoveredThread : null),
        });
        yield* postService.reconcile({ resetLeases: true });
        yield* harnessPost.completeExecution(recoveredThread, {
          status: "completed",
          summary: "Recovered via scheduledTaskId lookup.",
        });
        const donePost = yield* postService.getById("post-launch-1");
        expect(donePost?.state).toBe("delivered");
        expect(donePost?.executorThreadId).toBe(recoveredThread);
        expect(donePost?.report?.summary).toBe("Recovered via scheduledTaskId lookup.");

        const failedUnrecoverable = yield* postService.getById("unrecoverable-1");
        expect(failedUnrecoverable?.state).toBe("delivered");
        expect(failedUnrecoverable?.report?.status).toBe("failed");
        expect(failedUnrecoverable?.report?.summary).toContain("could not be recovered");
      }),
    ),
);

it.effect(
  "DD-1015 findLaunchedWorkSessionThread recovers launched threads from migrated orchestration projection tables",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const repoA = projectId("repo-a");
      const repoB = projectId("repo-b");
      const launched = ThreadId.make("launched-work-thread-1");
      const otherThread = ThreadId.make("other-project-thread-1");
      const taskId = ScheduledTaskId.make("work-session:proj-lookup-1");
      const now = yield* isoNow;

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES
          (${launched}, ${repoA}, 'Work', 'codex', 'approval-required', 'default', ${now}, ${now}, '{}'),
          (${otherThread}, ${repoB}, 'Other', 'codex', 'approval-required', 'default', ${now}, ${now}, '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES
          ('msg-1', ${launched}, 'user', 0, ${now}, ${now}, ${JSON.stringify({ scheduledTaskId: taskId })}),
          ('msg-2', ${otherThread}, 'user', 0, ${now}, ${now}, ${JSON.stringify({ scheduledTaskId: taskId })})
      `;

      const found = yield* findLaunchedWorkSessionThread(sql, {
        projectId: repoA,
        scheduledTaskId: taskId,
      });
      expect(found).toBe(launched);

      const missing = yield* findLaunchedWorkSessionThread(sql, {
        projectId: repoA,
        scheduledTaskId: ScheduledTaskId.make("work-session:missing"),
      });
      expect(missing).toBeNull();
    }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.orDie),
);

it.effect("DD-1015 waits for a pending restart continuation instead of reporting the cut run", () =>
  Effect.gen(function* () {
    const scheduledTaskId = ScheduledTaskId.make("work-session:restart-cut");
    const thread = threadId("restart-cut");
    const cut = {
      id: RunId.make("run-cut"),
      ordinal: 1,
      status: "cancelled",
      userMessageId: MessageId.make("msg-start"),
    };
    const continuation = {
      id: RunId.make("run-continuation"),
      ordinal: 2,
      status: "completed",
      userMessageId: MessageId.make("msg-continue"),
      restartContinuationOfRunId: cut.id,
    };
    const runs: Array<typeof cut> = [cut];
    const messages = [{ id: cut.userMessageId, role: "user", runId: cut.id, scheduledTaskId }];
    const threads = {
      getThreadShell: () => Effect.succeed({ projectId: projectId("repo-a"), deletedAt: null }),
      getProjectThreadRecords: () =>
        Effect.sync(() => ({
          runs: [...runs],
          messages: [
            ...messages,
            ...(runs.length > 1
              ? [
                  {
                    id: MessageId.make("msg-answer"),
                    role: "assistant",
                    runId: continuation.id,
                    text: "Finished after the restart.",
                  },
                ]
              : []),
          ],
          turnItems: [],
        })),
      waitForThread: () =>
        Effect.sync(() => {
          if (runs.length > 1) return { threadId: thread, run: continuation, timedOut: false };
          runs.push(continuation);
          return { threadId: thread, run: cut, timedOut: true };
        }),
    } as unknown as Parameters<typeof awaitWorkSessionExecution>[0]["threads"];

    const outcome = yield* awaitWorkSessionExecution({
      threads,
      scheduledTasks: { find: () => Effect.die("unused") },
    })({
      taskId: "restart-cut",
      projectId: projectId("repo-a"),
      scheduledTaskId,
      threadId: thread,
    });
    expect(outcome).toEqual({ status: "completed", summary: "Finished after the restart." });
  }),
);

it.effect(
  "DD-1015 stops and fails a Work Session when a pending human question or approval blocks execution",
  () =>
    Effect.gen(function* () {
      const scheduledTaskId = ScheduledTaskId.make("work-session:human-decision");
      const thread = threadId("human-decision");
      const running = {
        id: RunId.make("run-blocked"),
        ordinal: 1,
        status: "running",
        userMessageId: MessageId.make("msg-start"),
      };
      const messages = [
        { id: running.userMessageId, role: "user", runId: running.id, scheduledTaskId },
      ];

      // Case 1: pending user_input question surfaces via waitForThread.
      const interruptedQuestion: Array<{ readonly runId?: RunId; readonly reason?: string }> = [];
      const questionThreads = {
        getThreadShell: () => Effect.succeed({ projectId: projectId("repo-a"), deletedAt: null }),
        getProjectThreadRecords: () =>
          Effect.succeed({ runs: [running], messages, runtimeRequests: [], turnItems: [] }),
        waitForThread: () =>
          Effect.succeed({
            threadId: thread,
            run: running,
            timedOut: false,
            pendingQuestionRequestIds: ["req-question-1"],
          }),
        interruptThread: (input: { readonly runId?: RunId; readonly reason?: string }) =>
          Effect.sync(() => {
            interruptedQuestion.push(input);
            return { type: "interrupted" as const };
          }),
      } as unknown as Parameters<typeof awaitWorkSessionExecution>[0]["threads"];

      const questionOutcome = yield* awaitWorkSessionExecution({
        threads: questionThreads,
        scheduledTasks: { find: () => Effect.die("unused") },
      })({
        taskId: "human-question",
        projectId: projectId("repo-a"),
        scheduledTaskId,
        threadId: thread,
      });
      expect(questionOutcome).toEqual({
        status: "failed",
        reason: "Work session stopped: requires human input.",
      });
      expect(interruptedQuestion).toHaveLength(1);
      expect(interruptedQuestion[0]?.runId).toBe(running.id);

      // Case 2: pending human approval on runtimeRequests stops the run with the approval kind.
      const interruptedApproval: Array<{ readonly runId?: RunId; readonly reason?: string }> = [];
      const approvalThreads = {
        getThreadShell: () => Effect.succeed({ projectId: projectId("repo-a"), deletedAt: null }),
        getProjectThreadRecords: () =>
          Effect.succeed({
            runs: [running],
            messages,
            runtimeRequests: [{ id: "req-approval-1", kind: "command", status: "pending" }],
            turnItems: [],
          }),
        waitForThread: () => Effect.die("should interrupt before waiting when approval is pending"),
        interruptThread: (input: { readonly runId?: RunId; readonly reason?: string }) =>
          Effect.sync(() => {
            interruptedApproval.push(input);
            return { type: "interrupted" as const };
          }),
      } as unknown as Parameters<typeof awaitWorkSessionExecution>[0]["threads"];

      const approvalOutcome = yield* awaitWorkSessionExecution({
        threads: approvalThreads,
        scheduledTasks: { find: () => Effect.die("unused") },
      })({
        taskId: "human-approval",
        projectId: projectId("repo-a"),
        scheduledTaskId,
        threadId: thread,
      });
      expect(approvalOutcome).toEqual({
        status: "failed",
        reason: "Work session stopped: requires human approval (command).",
      });
      expect(interruptedApproval).toHaveLength(1);
      expect(interruptedApproval[0]?.runId).toBe(running.id);

      // Case 3: non-blocking Codex async question (responseCapability.type === "message") must NOT stop the run.
      const completed = { ...running, status: "completed" };
      let asyncChecks = 0;
      const interruptedAsync: Array<unknown> = [];
      const asyncQuestionThreads = {
        getThreadShell: () => Effect.succeed({ projectId: projectId("repo-a"), deletedAt: null }),
        getProjectThreadRecords: () =>
          Effect.sync(() => {
            asyncChecks += 1;
            const done = asyncChecks >= 2;
            return {
              runs: [done ? completed : running],
              messages: [
                ...messages,
                ...(done
                  ? [
                      {
                        id: MessageId.make("msg-async-done"),
                        role: "assistant",
                        runId: running.id,
                        text: "Completed despite async question.",
                      },
                    ]
                  : []),
              ],
              runtimeRequests: [
                {
                  id: "req-async-1",
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                },
              ],
              turnItems: [],
            };
          }),
        waitForThread: () =>
          Effect.sync(() => ({
            threadId: thread,
            run: asyncChecks >= 2 ? completed : running,
            timedOut: false,
          })),
        interruptThread: (input: unknown) =>
          Effect.sync(() => {
            interruptedAsync.push(input);
            return { type: "interrupted" as const };
          }),
      } as unknown as Parameters<typeof awaitWorkSessionExecution>[0]["threads"];

      const asyncOutcome = yield* awaitWorkSessionExecution({
        threads: asyncQuestionThreads,
        scheduledTasks: { find: () => Effect.die("unused") },
      })({
        taskId: "async-question",
        projectId: projectId("repo-a"),
        scheduledTaskId,
        threadId: thread,
      });
      expect(asyncOutcome).toEqual({
        status: "completed",
        summary: "Completed despite async question.",
      });
      expect(interruptedAsync).toHaveLength(0);
    }),
);
