import {
  CommandId,
  ScheduledTaskId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BotValidationError,
  DELEGATED_TASK_MOUNT_ID,
  DelegatedTaskReplyTo,
  WorkSessionTaskReport,
  type BotId,
} from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type {
  ScheduledTask,
  ScheduledTaskRunNowInput,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import {
  WORK_SESSION_START_TOOL,
  WORK_SESSION_STATUS_TOOL,
  type WorkSessionRecord,
  type WorkSessionStartInput,
  type WorkSessionStartResult,
} from "@t3tools/contracts/workSessions";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { deliveryTransient, type DelegatedTaskDeliveryOutcome } from "../mail/BotMail.ts";
import { deriveBotCaller, resolveRunningDelegatedTaskLineage } from "../mail/callerContext.ts";

const stringProp = (description: string) => ({ type: "string", description }) as const;

export const WORK_SESSION_TOOLS: ReadonlyArray<{
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly pluginId: string;
  readonly pluginTitle: string;
}> = [
  {
    name: WORK_SESSION_START_TOOL,
    description:
      "Start a Work Session in a target work project. Runs once in an ordinary project thread isolated from Bot memory, and delivers one synthesized Task Report back to this conversation when it ends. Repeating the same dispatchKey returns the original Work Session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "text"],
      properties: {
        projectId: stringProp("The id of the target work project."),
        text: stringProp("The task instructions for the work session."),
        dispatchKey: stringProp(
          "Optional idempotency key per requester Bot: repeating the same key returns the original Work Session.",
        ),
        metadata: {
          type: "string",
          maxLength: 8000,
          description: "Optional opaque metadata stored and returned unchanged in the Task Report.",
        },
      },
    },
    pluginId: DELEGATED_TASK_MOUNT_ID,
    pluginTitle: "Delegated Tasks",
  },
  {
    name: WORK_SESSION_STATUS_TOOL,
    description: "Read this Bot's recent Work Sessions or inspect one Work Session by taskId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: stringProp("Optional Work Session taskId to read instead of the recent list."),
      },
    },
    pluginId: DELEGATED_TASK_MOUNT_ID,
    pluginTitle: "Delegated Tasks",
  },
];

export interface ResolvedWorkProject {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface WorkSessionDeliveryEnvelope {
  readonly taskId: string;
  readonly requesterBotId: BotId;
  readonly replyTo: DelegatedTaskReplyTo;
  readonly report: WorkSessionTaskReport;
  readonly executorName: string;
}

export interface WorkSessionDeliveryAdapter {
  readonly group: (
    envelope: WorkSessionDeliveryEnvelope,
  ) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
  readonly thread: (
    envelope: WorkSessionDeliveryEnvelope,
  ) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
  readonly run: (
    envelope: WorkSessionDeliveryEnvelope,
  ) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
}

export type WorkSessionExecutionOutcome =
  | { readonly status: "completed"; readonly summary: string | undefined }
  | { readonly status: "failed"; readonly reason: string | undefined };

export interface WorkSessionScheduledTasks {
  readonly upsert: (
    input: ScheduledTaskUpsertInput,
  ) => Effect.Effect<{ readonly task: ScheduledTask }, { readonly message: string }>;
  readonly runNow: (input: ScheduledTaskRunNowInput) => Effect.Effect<
    {
      readonly task: ScheduledTask;
      readonly threadId: ThreadId | null;
      readonly dispatchFailed?: boolean;
    },
    { readonly message: string }
  >;
  readonly find: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ScheduledTask | null, { readonly message: string }>;
}

export interface WorkSessionDeps {
  readonly sql: SqlClient.SqlClient;
  readonly scheduledTasks: WorkSessionScheduledTasks;
  readonly resolveTargetProject: (
    projectId: ProjectId,
  ) => Effect.Effect<ResolvedWorkProject, BotValidationError>;
  readonly resolveProjectTitle: (projectId: ProjectId) => Effect.Effect<string>;
  readonly resolveInitiatingThread: (
    threadId: ThreadId,
    requesterBotId: BotId,
  ) => Effect.Effect<OrchestrationV2ThreadReference>;
  readonly findLaunchedThread?: (input: {
    readonly projectId: ProjectId;
    readonly scheduledTaskId: ScheduledTaskId;
  }) => Effect.Effect<ThreadId | null>;
  readonly awaitExecution: (input: {
    readonly taskId: string;
    readonly projectId: ProjectId;
    readonly scheduledTaskId: ScheduledTaskId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<WorkSessionExecutionOutcome>;
  readonly delivery: WorkSessionDeliveryAdapter;
}

interface WorkSessionRow {
  readonly id: string;
  readonly root_task_id: string;
  readonly parent_task_id: string | null;
  readonly requester_bot_id: BotId;
  readonly initiating_thread_id: ThreadId;
  readonly project_id: ProjectId;
  readonly scheduled_task_id: ScheduledTaskId;
  readonly executor_thread_id: ThreadId | null;
  readonly dispatch_key: string | null;
  readonly metadata: string | null;
  readonly reply_to_json: string;
  readonly text: string;
  readonly state: "running" | "pending" | "delivered" | "failed";
  readonly report_json: string | null;
  readonly created_at: string;
  readonly completed_at: string | null;
  readonly failure_reason: string | null;
  readonly attempts: number;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly next_attempt_at: string | null;
}

const decodeReplyTo = Schema.decodeUnknownSync(Schema.fromJsonString(DelegatedTaskReplyTo));
const encodeReplyTo = Schema.encodeSync(Schema.fromJsonString(DelegatedTaskReplyTo));
const decodeWorkSessionReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(WorkSessionTaskReport),
);
const encodeWorkSessionReport = Schema.encodeSync(Schema.fromJsonString(WorkSessionTaskReport));

const MAX_DELIVERY_ATTEMPTS = 3;
const DELIVERY_BACKOFF_MS = 10_000;
const DELIVERY_LEASE_MS = 120_000;
const RECONCILE_INTERVAL_SECONDS = 10;

const deriveWorkSessionTitle = (text: string): string => {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const base = (firstLine ?? text.trim()).replace(/\s+/g, " ");
  return base.length <= 80 ? base : `${base.slice(0, 77).trimEnd()}...`;
};

const toRecord = (row: WorkSessionRow): WorkSessionRecord => {
  const decoded = row.report_json === null ? null : decodeWorkSessionReport(row.report_json);
  return {
    id: row.id,
    rootTaskId: row.root_task_id,
    parentTaskId: row.parent_task_id,
    requesterBotId: row.requester_bot_id,
    initiatingThreadId: row.initiating_thread_id,
    projectId: row.project_id,
    scheduledTaskId: row.scheduled_task_id,
    executorThreadId: row.executor_thread_id,
    dispatchKey: row.dispatch_key,
    metadata: row.metadata,
    replyTo: decodeReplyTo(row.reply_to_json),
    text: row.text,
    state: row.state,
    report: decoded !== null && decoded._tag === "Some" ? decoded.value : null,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
    attempts: row.attempts,
  };
};

const toStartResult = (row: WorkSessionRow, deduped: boolean): WorkSessionStartResult => ({
  taskId: row.id,
  rootTaskId: row.root_task_id,
  parentTaskId: row.parent_task_id,
  projectId: row.project_id,
  scheduledTaskId: row.scheduled_task_id,
  threadId: row.executor_thread_id,
  replyTo: decodeReplyTo(row.reply_to_json),
  deduped,
});

const buildWorkSessionReport = (
  row: Pick<
    WorkSessionRow,
    | "id"
    | "root_task_id"
    | "parent_task_id"
    | "requester_bot_id"
    | "project_id"
    | "scheduled_task_id"
    | "executor_thread_id"
    | "metadata"
  >,
  outcome: WorkSessionExecutionOutcome,
): WorkSessionTaskReport => {
  const summary =
    outcome.status === "completed"
      ? outcome.summary !== undefined && outcome.summary.trim().length > 0
        ? outcome.summary.trim()
        : "Work session completed without a text reply."
      : outcome.reason !== undefined && outcome.reason.trim().length > 0
        ? outcome.reason.trim()
        : "Work session ended without completing.";
  return {
    executorKind: "work_session",
    taskId: row.id,
    rootTaskId: row.root_task_id,
    parentTaskId: row.parent_task_id,
    requesterBotId: row.requester_bot_id,
    executorProjectId: row.project_id,
    executorScheduledTaskId: row.scheduled_task_id,
    executorThreadId: row.executor_thread_id,
    status: outcome.status,
    summary,
    artifacts: [],
    questions: [],
    ...(row.metadata !== null ? { metadata: row.metadata } : {}),
    synthesized: true,
  };
};

export const make = Effect.fn("WorkSessions.make")(function* (deps: WorkSessionDeps) {
  const {
    sql,
    scheduledTasks,
    resolveTargetProject,
    resolveProjectTitle,
    resolveInitiatingThread,
    findLaunchedThread,
    awaitExecution,
    delivery,
  } = deps;
  const instanceId = SecureRandom.uuidV4Unsafe();
  const activeWatchers = yield* FiberMap.make<string>();
  const inFlightStarts = new Set<string>();

  const claimAttempts = Effect.fn("WorkSessions.claimAttempts")(function* (
    taskId: string,
    attemptCount: number,
    leaseExpiry: string,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    return yield* sql<WorkSessionRow>`
      UPDATE work_sessions SET attempts = attempts + 1, lease_owner = ${instanceId},
        lease_expires_at = ${leaseExpiry}
      WHERE id = ${taskId} AND state = 'pending' AND attempts = ${attemptCount}
        AND (next_attempt_at IS NULL OR next_attempt_at <= ${nowIso})
        AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
      RETURNING *
    `.pipe(Effect.orDie);
  });

  const attemptDelivery = Effect.fn("WorkSessions.attemptDelivery")(function* (taskId: string) {
    const nowMs = yield* Clock.currentTimeMillis;
    const [prior] = yield* sql<{ attempts: number }>`
      SELECT attempts FROM work_sessions WHERE id = ${taskId}
    `.pipe(Effect.orDie);
    if (prior === undefined) return;
    const expiry = DateTime.formatIso(DateTime.makeUnsafe(nowMs + DELIVERY_LEASE_MS));
    const [claimed] = yield* claimAttempts(taskId, prior.attempts, expiry);
    if (claimed === undefined) return;
    const attempt = claimed.attempts;
    const decodedReport =
      claimed.report_json === null ? null : decodeWorkSessionReport(claimed.report_json);
    const report =
      decodedReport !== null && decodedReport._tag === "Some"
        ? decodedReport.value
        : buildWorkSessionReport(claimed, {
            status: "failed",
            reason: claimed.failure_reason ?? "Work session ended without a report.",
          });
    const replyTo = decodeReplyTo(claimed.reply_to_json);
    const executorName = yield* resolveProjectTitle(claimed.project_id);
    const outcome = yield* delivery[replyTo.kind]({
      taskId: claimed.id,
      requesterBotId: claimed.requester_bot_id,
      replyTo,
      report,
      executorName,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Work session delivery attempt failed", cause).pipe(
          Effect.as(deliveryTransient("delivery attempt raised")),
        ),
      ),
    );
    const finishAt = yield* DateTime.now;
    const now = DateTime.formatIso(finishAt);
    if (outcome.ok) {
      yield* sql`
        UPDATE work_sessions SET state = 'delivered', lease_owner = NULL,
          lease_expires_at = NULL, next_attempt_at = NULL, failure_reason = NULL
        WHERE id = ${taskId} AND lease_owner = ${instanceId}
          AND attempts = ${attempt} AND lease_expires_at = ${expiry}
      `.pipe(Effect.orDie);
      return;
    }
    if ("busy" in outcome) {
      yield* sql`
        UPDATE work_sessions SET lease_owner = NULL, lease_expires_at = NULL,
          attempts = attempts - 1
        WHERE id = ${taskId} AND lease_owner = ${instanceId}
          AND attempts = ${attempt} AND lease_expires_at = ${expiry}
      `.pipe(Effect.orDie);
      return;
    }
    if (outcome.permanent || attempt >= MAX_DELIVERY_ATTEMPTS) {
      yield* sql`
        UPDATE work_sessions SET state = 'failed', failure_reason = ${outcome.reason},
          completed_at = COALESCE(completed_at, ${now}), lease_owner = NULL,
          lease_expires_at = NULL, next_attempt_at = NULL
        WHERE id = ${taskId} AND lease_owner = ${instanceId}
          AND attempts = ${attempt} AND lease_expires_at = ${expiry}
      `.pipe(Effect.orDie);
      return;
    }
    const backoff = DELIVERY_BACKOFF_MS * 2 ** (attempt - 1);
    const retryAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(finishAt) + backoff),
    );
    yield* sql`
      UPDATE work_sessions SET lease_owner = NULL, lease_expires_at = NULL,
        next_attempt_at = ${retryAt}, failure_reason = ${outcome.reason}
      WHERE id = ${taskId} AND lease_owner = ${instanceId}
        AND attempts = ${attempt} AND lease_expires_at = ${expiry}
    `.pipe(Effect.orDie);
  });

  const recordOutcome = Effect.fn("WorkSessions.recordOutcome")(function* (
    taskId: string,
    outcome: WorkSessionExecutionOutcome,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const transitioned = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<WorkSessionRow>`
            SELECT * FROM work_sessions WHERE id = ${taskId} AND state = 'running'
          `;
          if (row === undefined) return false;
          const report = buildWorkSessionReport(row, outcome);
          const reportJson = encodeWorkSessionReport(report);
          yield* sql`
            UPDATE work_sessions
            SET state = 'pending', report_json = ${reportJson},
                completed_at = ${now}, next_attempt_at = ${now}
            WHERE id = ${taskId} AND state = 'running'
          `;
          return true;
        }),
      )
      .pipe(Effect.orDie);
    if (transitioned) {
      yield* attemptDelivery(taskId);
    }
  });

  const watchSession = Effect.fn("WorkSessions.watchSession")(function* (taskId: string) {
    if (yield* FiberMap.has(activeWatchers, taskId)) return;
    yield* FiberMap.run(
      activeWatchers,
      taskId,
      Effect.gen(function* () {
        const [row] = yield* sql<WorkSessionRow>`
          SELECT * FROM work_sessions WHERE id = ${taskId} AND state = 'running'
        `.pipe(Effect.orDie);
        if (row === undefined || row.executor_thread_id === null) return;
        const outcome = yield* awaitExecution({
          taskId: row.id,
          projectId: row.project_id,
          scheduledTaskId: row.scheduled_task_id,
          threadId: row.executor_thread_id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Work session execution observer failed", cause).pipe(
              Effect.as({
                status: "failed" as const,
                reason: "Work session observer stopped unexpectedly.",
              }),
            ),
          ),
        );
        yield* recordOutcome(taskId, outcome);
      }),
      { onlyIfMissing: true },
    );
  });

  const dispatchScheduledTask = Effect.fn("WorkSessions.dispatchScheduledTask")(function* (
    taskId: string,
    scheduledTaskId: ScheduledTaskId,
  ) {
    const runResult = yield* scheduledTasks.runNow({ id: scheduledTaskId }).pipe(
      Effect.match({
        onFailure: (error) => ({
          ok: false as const,
          reason: error.message || "Work session failed to start.",
        }),
        onSuccess: (result) =>
          result.threadId !== null && result.dispatchFailed !== true
            ? { ok: true as const, threadId: result.threadId }
            : {
                ok: false as const,
                reason: result.task.lastRunError ?? "Work session failed to launch a thread.",
              },
      }),
    );

    if (!runResult.ok) {
      yield* recordOutcome(taskId, { status: "failed", reason: runResult.reason });
      return null;
    }

    yield* sql`
      UPDATE work_sessions SET executor_thread_id = ${runResult.threadId}
      WHERE id = ${taskId}
    `.pipe(Effect.orDie);
    yield* watchSession(taskId);
    return runResult.threadId;
  });

  const start = Effect.fn("WorkSessions.start")(function* (
    callerThreadId: ThreadId,
    input: WorkSessionStartInput,
  ) {
    const { fromBotId: requesterBotId, replyTo } = yield* deriveBotCaller(
      sql,
      callerThreadId,
      "Work sessions can only be started from a Bot conversation, run or group.",
    );
    const [enabledBot] = yield* sql<{ id: BotId }>`
      SELECT id FROM bots WHERE id = ${requesterBotId} AND status = 'enabled'
    `.pipe(Effect.orDie);
    if (enabledBot === undefined) {
      return yield* new BotValidationError({ message: "The requester Bot is not enabled." });
    }

    if (input.dispatchKey !== undefined) {
      const [existing] = yield* sql<WorkSessionRow>`
        SELECT * FROM work_sessions
        WHERE requester_bot_id = ${requesterBotId} AND dispatch_key = ${input.dispatchKey}
      `.pipe(Effect.orDie);
      if (existing !== undefined) {
        return toStartResult(existing, true);
      }
    }

    const target = yield* resolveTargetProject(input.projectId);
    const createdFrom = yield* resolveInitiatingThread(callerThreadId, requesterBotId);
    const taskId = SecureRandom.uuidV4Unsafe();
    const scheduledTaskId = ScheduledTaskId.make(`work-session:${taskId}`);
    const lineage = yield* resolveRunningDelegatedTaskLineage(
      sql,
      requesterBotId,
      callerThreadId,
      taskId,
    );
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    const inserted = yield* sql<WorkSessionRow>`
      INSERT OR IGNORE INTO work_sessions (
        id, root_task_id, parent_task_id, requester_bot_id, initiating_thread_id,
        project_id, scheduled_task_id, executor_thread_id, dispatch_key, metadata,
        reply_to_json, text, state, created_at
      ) VALUES (
        ${taskId}, ${lineage.rootTaskId}, ${lineage.parentTaskId}, ${requesterBotId},
        ${callerThreadId}, ${input.projectId}, ${scheduledTaskId}, NULL,
        ${input.dispatchKey ?? null}, ${input.metadata ?? null},
        ${encodeReplyTo(replyTo)}, ${input.text}, 'running', ${nowIso}
      )
      RETURNING *
    `.pipe(Effect.orDie);

    if (inserted.length === 0 && input.dispatchKey !== undefined) {
      const [existing] = yield* sql<WorkSessionRow>`
        SELECT * FROM work_sessions
        WHERE requester_bot_id = ${requesterBotId} AND dispatch_key = ${input.dispatchKey}
      `.pipe(Effect.orDie);
      if (existing !== undefined) {
        return toStartResult(existing, true);
      }
    }

    inFlightStarts.add(taskId);
    return yield* Effect.gen(function* () {
      const upsertResult = yield* scheduledTasks
        .upsert({
          id: scheduledTaskId,
          commandId: CommandId.make(`work-session:${taskId}`),
          title: deriveWorkSessionTitle(input.text),
          prompt: input.text,
          enabled: false,
          schedule: { type: "once", runAt: nowIso },
          projectId: input.projectId,
          threadId: null,
          threadMode: "new_thread",
          workspaceStrategy: target.workspaceStrategy,
          modelSelection: target.modelSelection,
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          createdBy: "system",
          creationSource: "server",
          createdFrom,
        })
        .pipe(
          Effect.catch((error) =>
            sql`DELETE FROM work_sessions WHERE id = ${taskId}`.pipe(
              Effect.orDie,
              Effect.andThen(
                Effect.fail(
                  new BotValidationError({
                    message: error.message || "Could not create Work Session scheduled task.",
                  }),
                ),
              ),
            ),
          ),
        );

      const launchedThreadId = yield* dispatchScheduledTask(taskId, upsertResult.task.id);
      return {
        taskId,
        rootTaskId: lineage.rootTaskId,
        parentTaskId: lineage.parentTaskId,
        projectId: input.projectId,
        scheduledTaskId: upsertResult.task.id,
        threadId: launchedThreadId,
        replyTo,
        deduped: false,
      } satisfies WorkSessionStartResult;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightStarts.delete(taskId);
        }),
      ),
    );
  });

  const status = Effect.fn("WorkSessions.status")(function* (
    callerThreadId: ThreadId,
    taskId?: string,
  ) {
    const { fromBotId: requesterBotId } = yield* deriveBotCaller(
      sql,
      callerThreadId,
      "Work sessions can only be inspected from a Bot conversation, run or group.",
    );
    if (taskId !== undefined) {
      const [row] = yield* sql<WorkSessionRow>`
        SELECT * FROM work_sessions WHERE id = ${taskId} AND requester_bot_id = ${requesterBotId}
      `.pipe(Effect.orDie);
      return {
        session: row === undefined ? null : toRecord(row),
        sessions: [] as ReadonlyArray<WorkSessionRecord>,
      };
    }
    const rows = yield* sql<WorkSessionRow>`
      SELECT * FROM work_sessions WHERE requester_bot_id = ${requesterBotId}
      ORDER BY created_at DESC, id LIMIT 20
    `.pipe(Effect.orDie);
    return { session: null, sessions: rows.map(toRecord) };
  });

  const getById = Effect.fn("WorkSessions.getById")(function* (taskId: string) {
    const [row] = yield* sql<WorkSessionRow>`
      SELECT * FROM work_sessions WHERE id = ${taskId}
    `.pipe(Effect.orDie);
    return row === undefined ? null : toRecord(row);
  });

  const listByRootTaskId = Effect.fn("WorkSessions.listByRootTaskId")(function* (
    rootTaskId: string,
  ) {
    const rows = yield* sql<WorkSessionRow>`
      SELECT * FROM work_sessions WHERE root_task_id = ${rootTaskId}
      ORDER BY created_at ASC, id ASC
    `.pipe(Effect.orDie);
    return rows.map(toRecord);
  });

  const reconcile = Effect.fn("WorkSessions.reconcile")(function* (options?: {
    readonly resetLeases?: boolean;
  }) {
    if (options?.resetLeases) {
      yield* sql`
        UPDATE work_sessions SET lease_owner = NULL, lease_expires_at = NULL
        WHERE state = 'pending' AND lease_owner IS NOT NULL
      `.pipe(Effect.orDie);
    }
    const rows = yield* sql<WorkSessionRow>`
      SELECT * FROM work_sessions WHERE state IN ('running', 'pending')
      ORDER BY created_at ASC, id ASC
    `.pipe(Effect.orDie);
    yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          if (inFlightStarts.has(row.id)) {
            return;
          }
          const [fresh] = yield* sql<WorkSessionRow>`
            SELECT * FROM work_sessions WHERE id = ${row.id}
          `.pipe(Effect.orDie);
          if (fresh === undefined) return;
          if (fresh.state === "pending") {
            yield* attemptDelivery(fresh.id);
            return;
          }
          if (fresh.state !== "running") return;
          if (fresh.executor_thread_id !== null) {
            yield* watchSession(fresh.id);
            return;
          }
          const task = yield* scheduledTasks
            .find(fresh.scheduled_task_id)
            .pipe(Effect.orElseSucceed(() => null));
          if (task === null) {
            yield* recordOutcome(fresh.id, {
              status: "failed",
              reason: "Scheduled task was removed before the work session started.",
            });
            return;
          }
          if (task.lastRunStatus === "never") {
            inFlightStarts.add(fresh.id);
            yield* dispatchScheduledTask(fresh.id, fresh.scheduled_task_id).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  inFlightStarts.delete(fresh.id);
                }),
              ),
            );
            return;
          }
          const recoveredThreadId =
            task.threadId ??
            (findLaunchedThread === undefined
              ? null
              : yield* findLaunchedThread({
                  projectId: fresh.project_id,
                  scheduledTaskId: fresh.scheduled_task_id,
                }).pipe(Effect.orElseSucceed(() => null)));
          if (recoveredThreadId !== null) {
            yield* sql`
              UPDATE work_sessions SET executor_thread_id = ${recoveredThreadId}
              WHERE id = ${fresh.id} AND executor_thread_id IS NULL
            `.pipe(Effect.orDie);
            yield* watchSession(fresh.id);
            return;
          }
          yield* recordOutcome(fresh.id, {
            status: "failed",
            reason:
              task.lastRunError ?? "Work session thread could not be recovered after restart.",
          });
        }),
      { discard: true },
    );
  });

  const listen = (ready: Effect.Effect<void>) =>
    Effect.andThen(
      ready,
      Stream.callback<undefined>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Recovery deadlines are wall-clock; a substituted test clock must not freeze the scan.
            const timer = setInterval(() => {
              Queue.offerUnsafe(queue, undefined);
            }, RECONCILE_INTERVAL_SECONDS * 1000);
            timer.unref();
            return timer;
          }),
          (timer) => Effect.sync(() => clearInterval(timer)),
        ),
      ).pipe(
        Stream.mapEffect(() =>
          reconcile().pipe(
            Effect.catchCause((cause) => Effect.logError("Work session reconcile failed", cause)),
          ),
        ),
        Stream.runDrain,
      ),
    );

  return { start, status, getById, listByRootTaskId, recordOutcome, reconcile, listen };
});
