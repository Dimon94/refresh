import {
  BotGateVerdict,
  DELEGATED_TASK_MOUNT_ID,
  DELEGATED_TASK_SEND_TOOL,
  DELEGATED_TASK_STATUS_TOOL,
  DelegatedTaskReplyTo,
  TaskReport,
  TaskReportArtifact,
  TaskReportStatus,
  BotNotFoundError,
  BotValidationError,
  CoordinatorMailFollowUp,
  type BotFailureClass,
  type BotId,
  type BotUserTodoId,
  type DelegatedTaskAction,
  type DelegatedTaskChain,
  type DelegatedTaskChainNode,
  type DelegatedTaskListFilter,
  type DelegatedTaskSendInput,
  BotRunEndedNotification,
  type BotRunId,
} from "@t3tools/contracts/bots";
import { IsoDateTime, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ServerSettingsService } from "../../serverSettings.ts";
import {
  followThroughDelay,
  followThroughKey,
  followThroughLimit,
  followThroughMailInboxKey,
  followThroughMailInboxKeys,
} from "../commitments/followThrough.ts";
import type { TopicBus } from "../contract/services.ts";
import { classifyBotFailure, parseBotFailureClass } from "../failureTaxonomy.ts";
import { readBreaker, type WakeRequest, type WakeTicket } from "../run/wakeQueue.ts";
import { makeBotUserTodos } from "../todos/BotUserTodosService.ts";

const stringProp = (description: string) => ({ type: "string", description }) as const;

export const DELEGATED_TASK_TOOLS: ReadonlyArray<{
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly pluginId: string;
  readonly pluginTitle: string;
}> = [
  {
    name: DELEGATED_TASK_SEND_TOOL,
    description:
      "Send a delegated task to another Bot. The recipient Bot starts a run with the text as its input, and the receipt is delivered back to this conversation when the run ends. Repeating the same dispatchKey returns the original delegated task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["toBotId", "text"],
      properties: {
        toBotId: stringProp("The id of the Bot to send the delegated task to."),
        text: stringProp("The message the recipient Bot works on."),
        dispatchKey: stringProp(
          "Optional idempotency key: resending with the same key returns the original delegated task.",
        ),
        metadata: {
          type: "string",
          maxLength: 8000,
          description: "Optional metadata stored with the delegated task.",
        },
        inReplyTo: stringProp(
          "Optional id of a delegated task whose report you are answering; the new task joins that task's root.",
        ),
        outcomeTodoId: stringProp("Optional existing Bot outcome todo id to link."),
        scopeRevision: { type: "integer", minimum: 1 },
        criterionId: stringProp("Current outcome criterion id."),
        trackOutcomeTitle: stringProp("Optional short title to auto-track in Bot Outcomes."),
      },
    },
    pluginId: DELEGATED_TASK_MOUNT_ID,
    pluginTitle: "Delegated Tasks",
  },
  {
    name: DELEGATED_TASK_STATUS_TOOL,
    description:
      "Read this Bot's delegated task sender state (pause/trip flags) and recent delegated tasks, one delegated task by id, or a full cross-Bot task chain by rootTaskId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        mailId: stringProp("Optional delegated task id to read instead of the recent list."),
        rootTaskId: stringProp(
          "Optional root task id (or any task id in the chain) to read the full cross-Bot task chain.",
        ),
        includeChain: {
          type: "boolean",
          description:
            "When true with mailId or rootTaskId, include the full cross-Bot task chain for that root task.",
        },
      },
    },
    pluginId: DELEGATED_TASK_MOUNT_ID,
    pluginTitle: "Delegated Tasks",
  },
];

export interface DelegatedTaskReceipt {
  readonly mailId: string;
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly runId: BotRunId;
  readonly replyTo: DelegatedTaskReplyTo;
  readonly status: string;
  readonly summary: string | null;
  readonly report: TaskReport;
  readonly executorName?: string;
  readonly outcomeTodoId?: BotUserTodoId | undefined;
  readonly deliveryBatchKey?: string | null | undefined;
}

const fnv1a64 = (input: string, seed: bigint): string => {
  let hash = seed;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
};

export const delegatedTaskBatchKey = (mailIds: ReadonlyArray<string>): string => {
  const canonical = mailIds.toSorted().join("\0");
  return `batch:${fnv1a64(canonical, 0xcbf29ce484222325n)}${fnv1a64(canonical, 0x84222325cbf29ce4n)}`;
};

// Delivery outcomes distinguish permanent targets (deleted group, unwritable thread,
// deleted Bot) from transient ones: permanent errors fail the mail immediately, while
// transient errors retry under the bounded-attempt lease.
export type DelegatedTaskDeliveryOutcome =
  | { readonly ok: true }
  // A busy target is not a delivery miss: the receipt waits for the next run end
  // or scan without consuming the bounded terminal-failure retry budget.
  | { readonly ok: false; readonly busy: true; readonly reason: string }
  | { readonly ok: false; readonly permanent: boolean; readonly reason: string };

export const deliveryOk: DelegatedTaskDeliveryOutcome = { ok: true };
export const deliveryBusy = (reason: string): DelegatedTaskDeliveryOutcome => ({
  ok: false,
  busy: true,
  reason,
});
export const deliveryTransient = (reason: string): DelegatedTaskDeliveryOutcome => ({
  ok: false,
  permanent: false,
  reason,
});
export const deliveryPermanent = (reason: string): DelegatedTaskDeliveryOutcome => ({
  ok: false,
  permanent: true,
  reason,
});

export interface ThreadReceiptDelivery {
  (receipt: DelegatedTaskReceipt): Effect.Effect<DelegatedTaskDeliveryOutcome>;
  readonly deliverBatch?: (
    receipts: ReadonlyArray<DelegatedTaskReceipt>,
  ) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
}

export interface DelegatedTaskDeliveryAdapter {
  readonly group: (receipt: DelegatedTaskReceipt) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
  readonly thread: ThreadReceiptDelivery;
  readonly run: (receipt: DelegatedTaskReceipt) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
}

interface SenderRow {
  readonly bot_id: BotId;
  readonly paused: number;
  readonly tripped: number;
  readonly generation: number;
}

interface MailRow {
  readonly id: string;
  readonly from_bot_id: BotId;
  readonly to_bot_id: BotId;
  readonly generation: number;
  readonly dispatch_key: string | null;
  readonly run_id: BotRunId;
  readonly root_task_id: string | null;
  readonly parent_task_id: string | null;
  readonly metadata: string | null;
  readonly report_json: string | null;
  readonly reply_to_json: string;
  readonly text: string;
  readonly state: "running" | "pending" | "delivered" | "failed" | "closed";
  readonly receipt_status: string | null;
  readonly receipt_summary: string | null;
  readonly created_at: string;
  readonly completed_at: string | null;
  readonly failure_reason: string | null;
  readonly failure_class?: string | null;
  readonly attempts: number;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly next_attempt_at: string | null;
  readonly delivery_batch_key?: string | null;
}

export interface DelegatedTaskRecord {
  readonly id: string;
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly generation: number;
  readonly dispatchKey: string | null;
  readonly runId: BotRunId;
  readonly rootTaskId: string;
  readonly parentTaskId: string | null;
  readonly metadata: string | null;
  readonly report: TaskReport | null;
  readonly replyTo: DelegatedTaskReplyTo;
  readonly text: string;
  readonly state: "running" | "pending" | "delivered" | "failed" | "closed";
  readonly receiptStatus: string | null;
  readonly receiptSummary: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly failureReason: string | null;
  readonly failureClass: BotFailureClass | null;
  readonly attempts: number;
}

const decodeReplyTo = Schema.decodeUnknownSync(Schema.fromJsonString(DelegatedTaskReplyTo));
const encodeReplyTo = Schema.encodeSync(Schema.fromJsonString(DelegatedTaskReplyTo));
const decodeEnded = Schema.decodeUnknownOption(BotRunEndedNotification);
const decodeTaskReport = Schema.decodeUnknownOption(Schema.fromJsonString(TaskReport));
const encodeTaskReport = Schema.encodeSync(Schema.fromJsonString(TaskReport));
const TaskReportFinish = Schema.Struct({
  status: TaskReportStatus,
  gateVerdict: Schema.optionalKey(BotGateVerdict),
  artifacts: Schema.Array(TaskReportArtifact),
  questions: Schema.Array(Schema.String),
});
const decodeFinishReport = Schema.decodeUnknownOption(Schema.fromJsonString(TaskReportFinish));

const toMailRecord = (row: MailRow): DelegatedTaskRecord => {
  const decodedReport = row.report_json === null ? null : decodeTaskReport(row.report_json);
  const report =
    decodedReport !== null && decodedReport._tag === "Some" ? decodedReport.value : null;
  const failureClass = parseBotFailureClass(row.failure_class) ?? report?.failureClass ?? null;
  return {
    id: row.id,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    generation: row.generation,
    dispatchKey: row.dispatch_key,
    runId: row.run_id,
    rootTaskId: row.root_task_id ?? row.id,
    parentTaskId: row.parent_task_id,
    metadata: row.metadata,
    report,
    replyTo: decodeReplyTo(row.reply_to_json),
    text: row.text,
    state: row.state,
    receiptStatus: row.receipt_status,
    receiptSummary: row.receipt_summary,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
    failureClass,
    attempts: row.attempts,
  };
};

interface ChainMailRow extends MailRow {
  readonly executor_thread_id: ThreadId | null;
}

const toChainNode = (row: ChainMailRow): DelegatedTaskChainNode => {
  const decodedReport = row.report_json === null ? null : decodeTaskReport(row.report_json);
  const report =
    decodedReport !== null && decodedReport._tag === "Some" ? decodedReport.value : null;
  return {
    id: row.id,
    rootTaskId: row.root_task_id ?? row.id,
    parentTaskId: row.parent_task_id,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    runId: row.run_id,
    executorThreadId: row.executor_thread_id ?? report?.executorThreadId ?? null,
    dispatchKey: row.dispatch_key,
    metadata: row.metadata,
    replyTo: decodeReplyTo(row.reply_to_json),
    text: row.text,
    state: row.state,
    receiptStatus: row.receipt_status,
    receiptSummary: row.receipt_summary,
    report,
    createdAt: IsoDateTime.make(row.created_at),
    completedAt: row.completed_at === null ? null : IsoDateTime.make(row.completed_at),
    failureReason: row.failure_reason,
    ...(parseBotFailureClass(row.failure_class) !== null
      ? { failureClass: parseBotFailureClass(row.failure_class) }
      : report?.failureClass !== undefined
        ? { failureClass: report.failureClass }
        : {}),
    attempts: row.attempts,
  };
};

export const readDelegatedTaskChain = Effect.fn("DelegatedTasks.readChain")(function* (
  sql: SqlClient.SqlClient,
  rootTaskIdOrTaskId: string,
) {
  const [anchor] = yield* sql<{ root_id: string }>`
    SELECT COALESCE(root_task_id, id) AS root_id
    FROM delegated_tasks
    WHERE id = ${rootTaskIdOrTaskId} OR root_task_id = ${rootTaskIdOrTaskId}
    LIMIT 1
  `;
  if (anchor === undefined) return null;
  const rows = yield* sql<ChainMailRow>`
    SELECT dt.*, r.thread_id AS executor_thread_id
    FROM delegated_tasks dt
    LEFT JOIN bot_runs r ON r.id = dt.run_id
    WHERE dt.root_task_id = ${anchor.root_id} OR dt.id = ${anchor.root_id}
    ORDER BY dt.created_at ASC, dt.rowid ASC
  `;
  if (rows.length === 0) return null;
  return {
    rootTaskId: anchor.root_id,
    tasks: rows.map(toChainNode),
  } satisfies DelegatedTaskChain;
}, Effect.orDie);

export const listDelegatedTasks = Effect.fn("DelegatedTasks.listTasks")(function* (
  sql: SqlClient.SqlClient,
  filter?: DelegatedTaskListFilter,
) {
  const limit = Math.min(200, Math.max(1, filter?.limit ?? 50));
  const rootTaskId = filter?.rootTaskId ?? null;
  const fromBotId = filter?.fromBotId ?? null;
  const toBotId = filter?.toBotId ?? null;
  const state = filter?.state ?? null;
  const rows = yield* sql<ChainMailRow>`
    SELECT dt.*, r.thread_id AS executor_thread_id
    FROM delegated_tasks dt
    LEFT JOIN bot_runs r ON r.id = dt.run_id
    WHERE (${rootTaskId} IS NULL OR dt.root_task_id = ${rootTaskId} OR dt.id = ${rootTaskId})
      AND (${fromBotId} IS NULL OR dt.from_bot_id = ${fromBotId})
      AND (${toBotId} IS NULL OR dt.to_bot_id = ${toBotId})
      AND (${state} IS NULL OR dt.state = ${state})
    ORDER BY dt.created_at DESC, dt.rowid DESC
    LIMIT ${limit}
  `;
  return rows.map(toChainNode);
}, Effect.orDie);

export const readMailSender = Effect.fn("DelegatedTasks.readMailSender")(function* (
  sql: SqlClient.SqlClient,
  botId: BotId,
  mounted: boolean,
) {
  const [row] = yield* sql<SenderRow>`SELECT * FROM delegated_task_senders WHERE bot_id = ${botId}`;
  const generation = row?.generation ?? 0;
  const [undelivered] = yield* sql<{ count: number }>`
    SELECT COUNT(*) AS count FROM delegated_tasks
    WHERE from_bot_id = ${botId} AND state = 'failed' AND generation = ${generation}
  `;
  const [latestFailure] = yield* sql<{ failure_reason: string | null }>`
    SELECT failure_reason FROM delegated_tasks
    WHERE from_bot_id = ${botId} AND state = 'failed' AND generation = ${generation}
      AND failure_reason IS NOT NULL
    ORDER BY completed_at DESC, rowid DESC LIMIT 1
  `;
  const base = {
    mounted,
    paused: row !== undefined && row.paused !== 0,
    tripped: row !== undefined && row.tripped !== 0,
    undeliveredReports: undelivered?.count ?? 0,
  };
  return latestFailure?.failure_reason != null
    ? { ...base, lastUndeliveredReason: latestFailure.failure_reason }
    : base;
}, Effect.orDie);

export const applyMailSenderAction = Effect.fn("DelegatedTasks.applyMailSenderAction")(function* (
  sql: SqlClient.SqlClient,
  botId: BotId,
  action: Exclude<DelegatedTaskAction, { action: "setMounted" }>,
  mailChanges?: PubSub.PubSub<void>,
) {
  switch (action.action) {
    case "pause":
      yield* sql`INSERT INTO delegated_task_senders (bot_id, paused) VALUES (${botId}, 1)
        ON CONFLICT (bot_id) DO UPDATE SET paused = 1`.pipe(Effect.orDie);
      if (mailChanges !== undefined) yield* PubSub.publish(mailChanges, undefined);
      return;
    case "resume":
      yield* sql`INSERT INTO delegated_task_senders (bot_id) VALUES (${botId})
        ON CONFLICT (bot_id) DO UPDATE SET paused = 0`.pipe(Effect.orDie);
      if (mailChanges !== undefined) yield* PubSub.publish(mailChanges, undefined);
      return;
    case "reset": {
      yield* sql`UPDATE delegated_task_senders
        SET tripped = 0, generation = generation + 1 WHERE bot_id = ${botId}`.pipe(Effect.orDie);
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE delegated_tasks SET state = 'closed', completed_at = COALESCE(completed_at, ${now})
        WHERE from_bot_id = ${botId} AND state NOT IN ('delivered', 'failed', 'closed')`.pipe(
        Effect.orDie,
      );
      if (mailChanges !== undefined) yield* PubSub.publish(mailChanges, undefined);
      return;
    }
  }
});

// Legacy managing bots get bot-mail mounted once: the backfill rows flip applied on the
// same run, so a later user unmount is never overridden.
export const applyLegacyMailMounts = Effect.fn("DelegatedTasks.applyLegacyMailMounts")(function* (
  sql: SqlClient.SqlClient,
  settings: ServerSettingsService["Service"],
) {
  const rows = yield* sql<{ bot_id: BotId; home_project_id: string }>`
    SELECT f.bot_id, b.home_project_id FROM delegated_task_mount_backfill f
    JOIN bots b ON b.id = f.bot_id WHERE f.applied = 0
  `.pipe(Effect.orDie);
  if (rows.length === 0) return;
  const current = yield* settings.getSettings;
  yield* settings.updateSettings({
    projectSettingsOverrides: Object.fromEntries(
      rows.map((row) => [
        row.home_project_id,
        {
          ...current.projectSettingsOverrides[row.home_project_id as ProjectId],
          plugins: {
            ...current.projectSettingsOverrides[row.home_project_id as ProjectId]?.plugins,
            [DELEGATED_TASK_MOUNT_ID]: true,
          },
        },
      ]),
    ) as Record<ProjectId, NonNullable<(typeof current.projectSettingsOverrides)[ProjectId]>>,
  });
  for (const row of rows) {
    yield* sql`UPDATE delegated_task_mount_backfill SET applied = 1 WHERE bot_id = ${row.bot_id}`.pipe(
      Effect.orDie,
    );
  }
});

export interface DelegatedTaskRuns {
  readonly requestWake: (
    request: Omit<WakeRequest, "now">,
  ) => Effect.Effect<WakeTicket | undefined, BotNotFoundError>;
}

export const THREAD_BATCH_WINDOW_MS = 2_000;

export interface DelegatedTaskDeps {
  readonly sql: SqlClient.SqlClient;
  readonly runs: DelegatedTaskRuns;
  readonly bus: Pick<TopicBus["Service"], "subscribe" | "emit">;
  readonly wake: PubSub.PubSub<BotId>;
  readonly mailChanges?: PubSub.PubSub<void> | undefined;
  readonly todoChanges?: PubSub.PubSub<BotId> | undefined;
  readonly delivery: DelegatedTaskDeliveryAdapter;
  readonly lastAssistantText: (runId: BotRunId) => Effect.Effect<string | undefined>;
  readonly threadBatchWindowMs?: number | undefined;
}

interface RunReceiptRow {
  readonly id: BotRunId;
  readonly bot_id: BotId;
  readonly thread_id: ThreadId | null;
  readonly status: string;
  readonly error_reason: string | null;
  readonly failure_class: string | null;
  readonly finish_summary: string | null;
  readonly finish_report_json: string | null;
  readonly executor_name: string | null;
}

const invalid = (message: string) => new BotValidationError({ message });
const denied = () => invalid("Coordinator access denied.");
const decodeMailFollowUp = Schema.decodeUnknownOption(CoordinatorMailFollowUp);

// DD-951 delivery recovery policy: three delivery attempts per mail, exponential backoff
// starting at ten seconds, and a finite lease so a crashed worker's claim is reclaimed
// rather than pinning the receipt forever. The lease is generous because a stale owner
// must never finish after a live re-claim, not because delivery is slow.
const MAX_DELIVERY_ATTEMPTS = 3;
const DELIVERY_BACKOFF_MS = 10_000;
const DELIVERY_LEASE_MS = 120_000;
const RECONCILE_INTERVAL_SECONDS = 10;

export const make = (deps: DelegatedTaskDeps) => {
  const { sql, runs, bus, wake, delivery, lastAssistantText } = deps;
  const threadBatchWindowMs = Math.max(0, deps.threadBatchWindowMs ?? THREAD_BATCH_WINDOW_MS);
  const followUpLock = Semaphore.makeUnsafe(1);
  const threadLocks = new Map<ThreadId, { readonly lock: Semaphore.Semaphore; active: number }>();
  const withThreadLock = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = threadLocks.get(threadId);
        if (entry === undefined) {
          entry = { lock: Semaphore.makeUnsafe(1), active: 0 };
          threadLocks.set(threadId, entry);
        }
        entry.active += 1;
        return entry;
      }),
      (entry) => entry.lock.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.active -= 1;
          if (entry.active === 0 && threadLocks.get(threadId) === entry) {
            threadLocks.delete(threadId);
          }
        }),
    );
  const pendingThreadWindows = new Map<
    ThreadId,
    { readonly wake: Deferred.Deferred<void>; readonly done: Deferred.Deferred<void> }
  >();
  const instanceId = SecureRandom.uuidV4Unsafe();
  const userTodos = makeBotUserTodos(
    sql,
    {
      uuidV4: () => Effect.sync(() => SecureRandom.uuidV4Unsafe()),
    } as SecureRandom.SecureRandom["Service"],
    deps.todoChanges,
  );

  /** The caller is always the thread the tool ran in; input never picks the sender. */
  const deriveCaller = Effect.fn("DelegatedTasks.deriveCaller")(function* (
    callerThreadId: ThreadId,
  ) {
    const [turn] = yield* sql<{ bot_id: BotId; group_id: string }>`
      SELECT bot_id, group_id FROM bot_group_turns
      WHERE status = 'running' AND thread_id = ${callerThreadId} LIMIT 1
    `.pipe(Effect.orDie);
    if (turn !== undefined)
      return {
        fromBotId: turn.bot_id,
        replyTo: { kind: "group", groupId: turn.group_id } as const,
      };
    const [member] = yield* sql<{ bot_id: BotId; group_id: string }>`
      SELECT bot_id, group_id FROM bot_group_members
      WHERE thread_id = ${callerThreadId} LIMIT 1
    `.pipe(Effect.orDie);
    if (member !== undefined)
      return {
        fromBotId: member.bot_id,
        replyTo: { kind: "group", groupId: member.group_id } as const,
      };
    const [run] = yield* sql<{ bot_id: BotId; id: BotRunId }>`
      SELECT bot_id, id FROM bot_runs WHERE thread_id = ${callerThreadId} LIMIT 1
    `.pipe(Effect.orDie);
    if (run !== undefined)
      return {
        fromBotId: run.bot_id,
        replyTo: { kind: "run", runId: run.id } as const,
      };
    const [bot] = yield* sql<{ id: BotId }>`
      SELECT id FROM bots WHERE conversation_thread_id = ${callerThreadId} LIMIT 1
    `.pipe(Effect.orDie);
    if (bot !== undefined)
      return {
        fromBotId: bot.id,
        replyTo: { kind: "thread", threadId: callerThreadId } as const,
      };
    const [link] = yield* sql<{ bot_id: BotId }>`
      SELECT bot_id FROM bot_thread_links
      WHERE thread_id = ${callerThreadId} AND relation = 'conversation' LIMIT 1
    `.pipe(Effect.orDie);
    if (link !== undefined)
      return {
        fromBotId: link.bot_id,
        replyTo: { kind: "thread", threadId: callerThreadId } as const,
      };
    return yield* invalid(
      "Delegated tasks can only be sent from a Bot conversation, run or group.",
    );
  });

  const resolveExecutorName = Effect.fn("DelegatedTasks.resolveExecutorName")(function* (
    botId: BotId,
  ) {
    const [row] = yield* sql<{ name: string | null }>`
      SELECT name FROM bots WHERE id = ${botId}
    `.pipe(Effect.orDie);
    return row?.name !== undefined && row.name !== null && row.name.length > 0 ? row.name : botId;
  });

  const readRunReceipt = Effect.fn("DelegatedTasks.readRunReceipt")(function* (runId: BotRunId) {
    const [row] = yield* sql<RunReceiptRow>`
      SELECT r.id, r.bot_id, r.thread_id, r.status, r.error_reason, r.failure_class,
        r.finish_summary, r.finish_report_json, b.name AS executor_name
      FROM bot_runs r LEFT JOIN bots b ON b.id = r.bot_id WHERE r.id = ${runId}
    `.pipe(Effect.orDie);
    return row;
  });

  const executorNameFor = (runRow: RunReceiptRow | undefined, fallbackBotId: BotId) => {
    const name = runRow?.executor_name;
    return name !== undefined && name !== null && name.length > 0
      ? name
      : (runRow?.bot_id ?? fallbackBotId);
  };

  const resolveLineage = Effect.fn("DelegatedTasks.resolveLineage")(function* (
    fromBotId: BotId,
    callerThreadId: ThreadId,
    mailId: string,
  ) {
    const [run] = yield* sql<{
      mail_id: string | null;
      root_task_id: string | null;
      parent_task_id: string | null;
      reply_mail_id: string | null;
    }>`
      SELECT
        json_extract(r.trigger_json, '$.mailId') AS mail_id,
        json_extract(r.trigger_json, '$.rootTaskId') AS root_task_id,
        json_extract(r.trigger_json, '$.parentTaskId') AS parent_task_id,
        json_extract(r.trigger_json, '$.replyMailId') AS reply_mail_id
      FROM bot_runs r
      WHERE r.thread_id = ${callerThreadId} AND r.bot_id = ${fromBotId}
        AND r.status = 'running'
      ORDER BY r.started_at DESC, r.id DESC LIMIT 1
    `;
    if (run !== undefined && run.root_task_id !== null && run.root_task_id.length > 0) {
      if (run.mail_id !== null && run.mail_id.length > 0) {
        return { parentTaskId: run.mail_id, rootTaskId: run.root_task_id };
      }
      return {
        parentTaskId: run.parent_task_id ?? run.reply_mail_id ?? run.root_task_id,
        rootTaskId: run.root_task_id,
      };
    }
    if (run !== undefined && run.mail_id !== null && run.mail_id.length > 0) {
      const [parent] = yield* sql<{ id: string; root_task_id: string | null }>`
        SELECT id, root_task_id FROM delegated_tasks
        WHERE id = ${run.mail_id} AND to_bot_id = ${fromBotId}
        LIMIT 1
      `;
      if (parent !== undefined) {
        return { parentTaskId: parent.id, rootTaskId: parent.root_task_id ?? parent.id };
      }
    }
    if (run !== undefined && run.reply_mail_id !== null && run.reply_mail_id.length > 0) {
      const [answered] = yield* sql<{
        id: string;
        root_task_id: string | null;
        parent_task_id: string | null;
      }>`
        SELECT id, root_task_id, parent_task_id FROM delegated_tasks
        WHERE id = ${run.reply_mail_id} AND from_bot_id = ${fromBotId}
        LIMIT 1
      `;
      if (answered !== undefined) {
        return {
          parentTaskId: answered.parent_task_id ?? answered.id,
          rootTaskId: answered.root_task_id ?? answered.id,
        };
      }
    }
    return { parentTaskId: null, rootTaskId: mailId };
  }, Effect.orDie);

  const resolveAnsweredLineage = Effect.fn("DelegatedTasks.resolveAnsweredLineage")(function* (
    fromBotId: BotId,
    inReplyTo: string,
  ) {
    const [answered] = yield* sql<
      Pick<MailRow, "id" | "from_bot_id" | "root_task_id" | "parent_task_id">
    >`
      SELECT id, from_bot_id, root_task_id, parent_task_id FROM delegated_tasks
      WHERE id = ${inReplyTo}
    `.pipe(Effect.orDie);
    if (answered === undefined || answered.from_bot_id !== fromBotId)
      return yield* invalid("inReplyTo must name a delegated task this Bot sent.");
    return {
      parentTaskId: answered.parent_task_id,
      rootTaskId: answered.root_task_id ?? answered.id,
    };
  });

  const buildTaskReport = Effect.fn("DelegatedTasks.buildTaskReport")(function* (
    mail: MailRow,
    runId: BotRunId,
    runRow: RunReceiptRow,
  ) {
    let status: TaskReport["status"];
    let gateVerdict: BotGateVerdict | undefined;
    let summary: string;
    let artifacts: ReadonlyArray<TaskReport["artifacts"][number]> = [];
    let questions: ReadonlyArray<string> = [];
    let synthesized = false;
    const executorName = executorNameFor(runRow, mail.to_bot_id);
    const finishSummary = runRow.finish_summary?.trim()
      ? runRow.finish_summary
      : `${executorName} finished without a summary.`;
    const decodedFinish =
      runRow.finish_report_json === null ? null : decodeFinishReport(runRow.finish_report_json);
    if (decodedFinish !== null && decodedFinish._tag === "Some") {
      status = decodedFinish.value.status;
      gateVerdict = decodedFinish.value.gateVerdict;
      summary = finishSummary;
      artifacts = decodedFinish.value.artifacts;
      questions = decodedFinish.value.questions;
    } else if (runRow.finish_summary !== null) {
      status = "completed";
      summary = finishSummary;
    } else {
      const lastText = yield* lastAssistantText(runId).pipe(Effect.orElseSucceed(() => undefined));
      const assistantText = lastText?.trim();
      synthesized = true;
      if (assistantText !== undefined && assistantText.length > 0) {
        const runFailed =
          ["failed", "errored", "timed_out"].includes(runRow.status) ||
          runRow.error_reason !== null;
        status = runFailed ? "failed" : "completed";
        const quoted = assistantText
          .split("\n")
          .map((line) => (line.length > 0 ? `> ${line}` : ">"))
          .join("\n");
        summary = `${executorName} ended without writing a report. Its last message:\n\n${quoted}`;
        if (runFailed && runRow.error_reason !== null) {
          summary += `\n\nRun stopped: ${runRow.error_reason}`;
        }
      } else {
        status = "failed";
        const noReplyReason =
          runRow.status === "timed_out"
            ? "Timed out without a reply."
            : runRow.status === "silent_failure"
              ? `${executorName} ended its turn without a reply or report.`
              : `${executorName} ended without a reply.`;
        summary = runRow.error_reason ?? noReplyReason;
      }
    }
    const failureClass =
      parseBotFailureClass(runRow.failure_class) ??
      (gateVerdict === "block"
        ? "quality_rejected"
        : status === "failed" ||
            runRow.status === "errored" ||
            runRow.status === "timed_out" ||
            runRow.status === "silent_failure"
          ? classifyBotFailure({
              status: runRow.status,
              reason: runRow.error_reason ?? summary,
              gateVerdict,
            })
          : null);
    const report: TaskReport = {
      taskId: mail.id,
      rootTaskId: mail.root_task_id ?? mail.id,
      parentTaskId: mail.parent_task_id,
      requesterBotId: mail.from_bot_id,
      executorBotId: mail.to_bot_id,
      executorThreadId: runRow.thread_id,
      executorRunId: runId,
      status,
      ...(gateVerdict === undefined ? {} : { gateVerdict }),
      ...(failureClass === null ? {} : { failureClass }),
      summary,
      artifacts,
      questions,
      ...(mail.metadata !== null ? { metadata: mail.metadata } : {}),
      synthesized,
    };
    return report;
  });

  const reportForDelivery = Effect.fn("DelegatedTasks.reportForDelivery")(function* (
    mail: MailRow,
  ) {
    if (mail.report_json !== null) {
      const decoded = decodeTaskReport(mail.report_json);
      if (decoded._tag === "Some") {
        return {
          report: decoded.value,
          executorName: yield* resolveExecutorName(mail.to_bot_id),
        };
      }
    }
    const runRow = yield* readRunReceipt(mail.run_id);
    const executorName =
      runRow !== undefined && runRow.executor_name !== null && runRow.executor_name.length > 0
        ? runRow.executor_name
        : yield* resolveExecutorName(mail.to_bot_id);
    if (runRow !== undefined) {
      return {
        report: yield* buildTaskReport(mail, mail.run_id, runRow),
        executorName,
      };
    }
    const receiptStatus = mail.receipt_status;
    const failed =
      receiptStatus === "failed" ||
      receiptStatus === "errored" ||
      receiptStatus === "timed_out" ||
      receiptStatus === "silent_failure";
    const report: TaskReport = {
      taskId: mail.id,
      rootTaskId: mail.root_task_id ?? mail.id,
      parentTaskId: mail.parent_task_id,
      requesterBotId: mail.from_bot_id,
      executorBotId: mail.to_bot_id,
      executorThreadId: null,
      executorRunId: mail.run_id,
      status: failed ? "failed" : "completed",
      summary:
        mail.receipt_summary ??
        (failed ? "The Run ended without a reply." : "The Run ended without a summary."),
      artifacts: [],
      questions: [],
      ...(mail.metadata !== null ? { metadata: mail.metadata } : {}),
      synthesized: false,
    };
    return { report, executorName };
  });

  const trackMailOutcome = Effect.fn("DelegatedTasks.trackOutcome")(function* (
    fromBotId: BotId,
    callerThreadId: ThreadId,
    replyTo: DelegatedTaskReplyTo,
    input: DelegatedTaskSendInput,
    mailId: string,
    runId: BotRunId,
  ) {
    if (replyTo.kind !== "thread" || replyTo.threadId !== callerThreadId) return undefined;
    const todo = yield* userTodos.autoTrackDelegation({
      botId: fromBotId,
      callerThreadId,
      linkedTaskId: `mail:${mailId}`,
      sourceRunId: runId,
      title: input.text,
      dedupeKey: `mail:${input.dispatchKey ?? mailId}`,
      outcomeTodoId: input.outcomeTodoId,
      scopeRevision: input.scopeRevision,
      criterionId: input.criterionId,
      trackOutcomeTitle: input.trackOutcomeTitle,
    });
    return todo?.id;
  });

  const deliver = Effect.fn("DelegatedTasks.deliver")(function* (
    fromBotId: BotId,
    replyTo: DelegatedTaskReplyTo,
    callerThreadId: ThreadId,
    input: DelegatedTaskSendInput,
    mailId: string,
  ) {
    if (input.dispatchKey !== undefined) {
      const [existing] = yield* sql<MailRow>`
        SELECT * FROM delegated_tasks
        WHERE from_bot_id = ${fromBotId} AND to_bot_id = ${input.toBotId}
          AND dispatch_key = ${input.dispatchKey}
      `.pipe(Effect.orDie);
      if (existing !== undefined) {
        const outcomeTodoId = yield* trackMailOutcome(
          fromBotId,
          callerThreadId,
          replyTo,
          input,
          existing.id,
          existing.run_id,
        );
        return {
          taskId: existing.id,
          rootTaskId: existing.root_task_id ?? existing.id,
          runId: existing.run_id,
          replyTo: decodeReplyTo(existing.reply_to_json),
          deduped: true,
          ...(outcomeTodoId === undefined ? {} : { outcomeTodoId }),
        };
      }
    }

    const lineage =
      input.inReplyTo === undefined
        ? yield* resolveLineage(fromBotId, callerThreadId, mailId)
        : yield* resolveAnsweredLineage(fromBotId, input.inReplyTo);

    // Crash repair: a run already carrying this mail id in its trigger means an earlier
    // delivery crashed between triggering the run and writing the receipt. The receipt
    // is re-inserted against that run instead of creating a new run.
    const [orphan] = yield* sql<{
      id: BotRunId;
      status: string;
      error_reason: string | null;
      finish_summary: string | null;
    }>`
      SELECT id, status, error_reason, finish_summary FROM bot_runs WHERE bot_id = ${input.toBotId}
        AND json_extract(trigger_json, '$.mailId') = ${mailId} LIMIT 1
    `.pipe(Effect.orDie);
    if (orphan !== undefined) {
      const [senderRow] = yield* sql<{ generation: number }>`
        SELECT generation FROM delegated_task_senders WHERE bot_id = ${fromBotId}
      `.pipe(Effect.orDie);
      const now = DateTime.formatIso(yield* DateTime.now);
      const terminal = orphan.status !== "running";
      const state = terminal ? "pending" : "running";
      yield* sql`
        INSERT INTO delegated_tasks (
          id, from_bot_id, to_bot_id, generation, dispatch_key, run_id,
          root_task_id, parent_task_id, metadata,
          reply_to_json, text, state, receipt_status, receipt_summary,
          created_at, completed_at, next_attempt_at
        ) VALUES (
          ${mailId}, ${fromBotId}, ${input.toBotId}, ${senderRow?.generation ?? 0},
          ${input.dispatchKey ?? null}, ${orphan.id},
          ${lineage.rootTaskId}, ${lineage.parentTaskId}, ${input.metadata ?? null},
          ${encodeReplyTo(replyTo)}, ${input.text}, ${state}, ${terminal ? orphan.status : null},
          ${terminal ? (orphan.finish_summary ?? orphan.error_reason) : null}, ${now},
          ${terminal ? now : null}, ${terminal ? now : null}
        )
      `.pipe(Effect.orDie);
      const outcomeTodoId = yield* trackMailOutcome(
        fromBotId,
        callerThreadId,
        replyTo,
        input,
        mailId,
        orphan.id,
      );
      yield* processRun(orphan.id).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Delegated task post-persist delivery failed", cause),
        ),
      );
      return {
        taskId: mailId,
        rootTaskId: lineage.rootTaskId,
        runId: orphan.id,
        replyTo,
        deduped: true,
        ...(outcomeTodoId === undefined ? {} : { outcomeTodoId }),
      };
    }

    const breaker = yield* readBreaker(sql, input.toBotId, yield* Clock.currentTimeMillis);
    if (breaker.trippedAt !== null)
      return yield* invalid(
        "The target Bot hit its hourly run limit; reset it in its Bot settings first.",
      );

    // The task and its wake commit together: a refused or failed wake spends
    // nothing, and the target Run cannot end before its receipt row exists.
    let outcomeTodoId: BotUserTodoId | undefined;
    const claim = Effect.fn("DelegatedTasks.claim")(function* (runId: BotRunId) {
      yield* sql`INSERT OR IGNORE INTO delegated_task_senders (bot_id) VALUES (${fromBotId})`;
      const [reservation] = yield* sql<{ generation: number }>`
        UPDATE delegated_task_senders SET generation = generation
        WHERE bot_id = ${fromBotId} AND paused = 0 AND tripped = 0
        RETURNING generation
      `;
      if (reservation === undefined) return false;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO delegated_tasks (
          id, from_bot_id, to_bot_id, generation, dispatch_key, run_id,
          root_task_id, parent_task_id, metadata,
          reply_to_json, text, state, created_at
        ) VALUES (
          ${mailId}, ${fromBotId}, ${input.toBotId}, ${reservation.generation},
          ${input.dispatchKey ?? null}, ${runId},
          ${lineage.rootTaskId}, ${lineage.parentTaskId}, ${input.metadata ?? null},
          ${encodeReplyTo(replyTo)}, ${input.text}, 'running', ${now}
        )
      `;
      outcomeTodoId = yield* trackMailOutcome(
        fromBotId,
        callerThreadId,
        replyTo,
        input,
        mailId,
        runId,
      );
      return true;
    }, Effect.orDie);

    const ticket = yield* runs.requestWake({
      botId: input.toBotId,
      trigger: {
        kind: "agent",
        threadId: callerThreadId,
        mailId,
        rootTaskId: lineage.rootTaskId,
        ...(lineage.parentTaskId === null ? {} : { parentTaskId: lineage.parentTaskId }),
      },
      input: input.text,
      dedupeKey: `mail:${mailId}`,
      claim,
    });
    if (ticket === undefined) {
      const sender = yield* readMailSender(sql, fromBotId, true);
      if (sender.paused) return yield* invalid("Delegated tasks are paused for this Bot.");
      if (sender.tripped)
        return yield* invalid("Delegated tasks tripped its breaker; reset it first.");
      return yield* invalid("The delegated task could not be queued.");
    }
    return {
      taskId: mailId,
      rootTaskId: lineage.rootTaskId,
      runId: ticket.runId,
      replyTo,
      deduped: ticket.deduped,
      ...(outcomeTodoId === undefined ? {} : { outcomeTodoId }),
    };
  });

  const send = Effect.fn("DelegatedTasks.send")(function* (
    callerThreadId: ThreadId,
    input: DelegatedTaskSendInput,
  ) {
    const { fromBotId, replyTo } = yield* deriveCaller(callerThreadId);
    if (input.toBotId === fromBotId)
      return yield* invalid("A Bot cannot delegate a task to itself.");
    const enabled = yield* sql<{ id: BotId }>`
      SELECT id FROM bots WHERE id IN (${input.toBotId}, ${fromBotId}) AND status = 'enabled'
    `.pipe(Effect.orDie);
    if (!enabled.some((row) => row.id === input.toBotId))
      return yield* new BotNotFoundError({ botId: input.toBotId });
    if (!enabled.some((row) => row.id === fromBotId))
      return yield* invalid("The sending Bot is not enabled.");
    const mailId = SecureRandom.uuidV4Unsafe();
    const reserved =
      input.outcomeTodoId !== undefined ||
      input.scopeRevision !== undefined ||
      input.criterionId !== undefined
        ? replyTo.kind !== "thread" || replyTo.threadId !== callerThreadId
          ? input.scopeRevision !== undefined || input.criterionId !== undefined
            ? yield* invalid(
                "An outcome dispatch requires the owning conversation, todo id, revision, criterion and dispatchKey.",
              )
            : null
          : yield* userTodos.preflightDispatch({
              botId: fromBotId,
              originThreadId: callerThreadId,
              ...(input.outcomeTodoId === undefined ? {} : { outcomeTodoId: input.outcomeTodoId }),
              ...(input.scopeRevision === undefined ? {} : { scopeRevision: input.scopeRevision }),
              ...(input.criterionId === undefined ? {} : { criterionId: input.criterionId }),
              ...(input.dispatchKey === undefined
                ? {}
                : { dispatchKey: `mail:${input.dispatchKey}` }),
              dispatchTarget: input.toBotId,
              plannedLink: `mail:${mailId}`,
            })
        : null;
    return yield* deliver(fromBotId, replyTo, callerThreadId, input, mailId).pipe(
      Effect.tapError((error) =>
        reserved !== null && error._tag === "BotValidationError"
          ? userTodos.releaseDispatch(reserved).pipe(Effect.orElseSucceed(() => undefined))
          : Effect.void,
      ),
    );
  });

  const followUp = Effect.fn("DelegatedTasks.followUp")(
    function* (callerThreadId: ThreadId, raw: unknown) {
      const decoded = decodeMailFollowUp(raw);
      if (decoded._tag === "None") return yield* denied();
      const request = decoded.value;
      const { botId: target, subjectId, openedAt } = request;

      const [senderRun] = yield* sql<{ id: BotRunId; bot_id: BotId }>`
        SELECT r.id, r.bot_id FROM bot_runs r JOIN bots b ON b.id = r.bot_id
        WHERE r.thread_id = ${callerThreadId} AND r.status = 'running' AND b.status = 'enabled'
        LIMIT 1
      `.pipe(Effect.orDie);
      if (senderRun === undefined) return yield* denied();
      const sender = senderRun.bot_id;
      const senderRunId = senderRun.id;
      if (target === sender) return yield* denied();
      const [targetRow] = yield* sql<{ status: string }>`
        SELECT status FROM bots WHERE id = ${target}
      `.pipe(Effect.orDie);
      if (targetRow === undefined || targetRow.status !== "enabled") return yield* denied();

      const keys = Array.from({ length: followThroughLimit + 1 }, (_, slot) =>
        followThroughKey(subjectId, openedAt, slot),
      );

      // Adopting the work row is the authority: the first writer owns the subject and
      // every later caller must agree on the target. A legacy relay record for the same
      // subject anywhere (any group, even archived) takes precedence over a fresh adoption.
      const [priorWork] = yield* sql<{ target: BotId; inbox_id: string | null }>`
        SELECT target, inbox_id FROM delegated_task_follow_up_work
        WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
      `;

      // Slot 0 is admitted only after all local gates pass. Trigger can still lose a
      // race with a target run starting, so the failure path below removes the fresh
      // claim and work row as well.
      if (priorWork === undefined) {
        const [legacyWork] = yield* sql<{ found: number }>`
          SELECT 1 AS found FROM bot_commitment_coordinator_work
          WHERE subject_id = ${subjectId} AND opened_at = ${openedAt} LIMIT 1
        `;
        const [legacyDispatch] = yield* sql<{ found: number }>`
          SELECT 1 AS found FROM bot_group_dispatch WHERE dispatch_id IN ${sql.in(keys)} LIMIT 1
        `;
        if (legacyWork !== undefined || legacyDispatch !== undefined) return yield* denied();
        const senderState = yield* readMailSender(sql, sender, true);
        if (senderState.paused || senderState.tripped) return { action: "wait" } as const;
        const [runningTarget] = yield* sql<{ id: BotRunId }>`
          SELECT id FROM bot_runs WHERE bot_id = ${target} AND status = 'running' LIMIT 1
        `.pipe(Effect.orDie);
        if (runningTarget !== undefined) return { action: "wait" } as const;
      }

      const work = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [existing] = yield* sql<{ target: BotId; inbox_id: string | null }>`
              SELECT target, inbox_id FROM delegated_task_follow_up_work
              WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
            `;
            if (existing === undefined) {
              const [legacyWork] = yield* sql<{ found: number }>`
                SELECT 1 AS found FROM bot_commitment_coordinator_work
                WHERE subject_id = ${subjectId} AND opened_at = ${openedAt} LIMIT 1
              `;
              const [legacyDispatch] = yield* sql<{ found: number }>`
                SELECT 1 AS found FROM bot_group_dispatch WHERE dispatch_id IN ${sql.in(keys)} LIMIT 1
              `;
              if (legacyWork !== undefined || legacyDispatch !== undefined) return yield* denied();
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* sql`
                INSERT INTO delegated_task_follow_up_work (
                  sender_bot_id, subject_id, opened_at, target, inbox_id, created_at
                ) VALUES (${sender}, ${subjectId}, ${openedAt}, ${target}, NULL, ${now})
              `;
              return { target, inbox_id: null, created: true };
            }
            if (existing.target !== target) return yield* denied();
            return { ...existing, created: false };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: Effect.die }));

      if (work.inbox_id !== null) return { action: "wait" } as const;

      const receipts = yield* sql<{
        dispatch_key: string | null;
        state: string;
        receipt_status: string | null;
        started_at: string | null;
        run_status: string | null;
      }>`
        SELECT m.dispatch_key, m.state, m.receipt_status, r.started_at, r.status AS run_status FROM delegated_tasks m
        LEFT JOIN bot_runs r ON r.id = m.run_id
        WHERE m.from_bot_id = ${sender} AND m.to_bot_id = ${target}
          AND m.dispatch_key IN ${sql.in(keys)}
      `.pipe(Effect.orDie);
      // Once one follow-up succeeded end to end the subject is handled; retrying it
      // would only repeat work the target already finished.
      if (
        receipts.some(
          (receipt) =>
            receipt.receipt_status === "succeeded" &&
            (receipt.state === "delivered" ||
              receipt.state === "pending" ||
              receipt.state === "closed"),
        )
      )
        return { action: "wait" } as const;
      // A follow-up still queued behind the target's other work has not had its chance yet.
      if (receipts.some((receipt) => receipt.state === "running" && receipt.run_status === null))
        return { action: "wait" } as const;
      const n = receipts.length;
      const nowMs = yield* Clock.currentTimeMillis;
      if (n > 0) {
        const last = receipts.reduce<number | null>((latest, receipt) => {
          if (receipt.started_at === null) return latest;
          const at = Date.parse(receipt.started_at);
          if (!Number.isFinite(at)) return latest;
          return latest === null || at > latest ? at : latest;
        }, null);
        if (last !== null && nowMs < last + followThroughDelay) return { action: "wait" } as const;
      }

      if (n > followThroughLimit) {
        const inboxKeys = followThroughMailInboxKeys(sender, subjectId, openedAt);
        const [priorInbox] = yield* sql<{ id: string }>`
          SELECT id FROM topic_messages
          WHERE topic = 'refresh.inbox' AND dedupe_key IN ${sql.in(inboxKeys)}
            AND json_extract(source_json, '$.kind') = 'bot_run'
            AND json_extract(source_json, '$.botId') = ${sender}
          ORDER BY seq LIMIT 1
        `.pipe(Effect.orDie);
        if (priorInbox !== undefined) {
          yield* sql`
            UPDATE delegated_task_follow_up_work SET inbox_id = ${priorInbox.id}
            WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
          `.pipe(Effect.orDie);
          return { action: "wait" } as const;
        }
        const receipt = yield* bus
          .emit(
            { kind: "bot_run", botId: sender, botRunId: senderRunId },
            {
              topic: "refresh.inbox",
              dedupeScope: "bot",
              dedupeKey: followThroughMailInboxKey(sender, subjectId, openedAt),
              payload: request.escalation,
            },
          )
          .pipe(Effect.orDie);
        yield* sql`
          UPDATE delegated_task_follow_up_work SET inbox_id = ${receipt.message.id}
          WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
        `.pipe(Effect.orDie);
        return { action: "escalate_inbox", result: receipt } as const;
      }

      const slot = n;
      const mailId = SecureRandom.uuidV4Unsafe();
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT OR IGNORE INTO delegated_task_follow_up_slots (
          sender_bot_id, subject_id, opened_at, slot, mail_id, claimed_at
        ) VALUES (${sender}, ${subjectId}, ${openedAt}, ${slot}, ${mailId}, ${now})
      `.pipe(Effect.orDie);
      const [claim] = yield* sql<{ mail_id: string }>`
        SELECT mail_id FROM delegated_task_follow_up_slots
        WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
          AND slot = ${slot}
      `.pipe(Effect.orDie);
      const claimedMailId = claim?.mail_id ?? mailId;
      const cleanupInitialClaim = Effect.gen(function* () {
        if (slot !== 0 || !work.created) return;
        yield* sql`
          DELETE FROM delegated_task_follow_up_slots
          WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
            AND slot = 0 AND mail_id = ${claimedMailId}
            AND NOT EXISTS (SELECT 1 FROM delegated_tasks WHERE id = ${claimedMailId})
        `;
        yield* sql`
          DELETE FROM delegated_task_follow_up_work
          WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
            AND NOT EXISTS (
              SELECT 1 FROM delegated_task_follow_up_slots
              WHERE sender_bot_id = ${sender} AND subject_id = ${subjectId} AND opened_at = ${openedAt}
            )
            AND NOT EXISTS (
              SELECT 1 FROM delegated_tasks
              WHERE from_bot_id = ${sender} AND dispatch_key IN ${sql.in(keys)}
            )
        `;
      }).pipe(Effect.orDie);
      // A Run already carrying this mail is a crashed delivery that `deliver` repairs, not other work.
      const [busyTarget] = yield* sql`
        SELECT 1 FROM bot_runs WHERE bot_id = ${target} AND status = 'running'
          AND json_extract(trigger_json, '$.mailId') IS NOT ${claimedMailId} LIMIT 1
      `.pipe(Effect.orDie);
      if (busyTarget !== undefined) {
        yield* cleanupInitialClaim;
        return { action: "wait" } as const;
      }
      const result = yield* deliver(
        sender,
        { kind: "run", runId: senderRunId },
        callerThreadId,
        {
          toBotId: target,
          text: request.input,
          dispatchKey: followThroughKey(subjectId, openedAt, slot),
        },
        claimedMailId,
      ).pipe(
        // Slot claims for later nudges survive a busy gate. A failed slot-0 admission
        // removes its fresh claim and work row, so the next call starts cleanly.
        Effect.catchTags({
          BotValidationError: () => cleanupInitialClaim.pipe(Effect.as(null)),
          BotNotFoundError: () => cleanupInitialClaim.pipe(Effect.andThen(Effect.fail(denied()))),
        }),
      );
      if (result === null) return { action: "wait" } as const;
      return { action: slot === 0 ? "dispatch" : "nudge", result } as const;
    },
    (effect) => followUpLock.withPermits(1)(effect),
  );

  const readSender = Effect.fn("DelegatedTasks.readSender")(function* (
    botId: BotId,
    mounted: boolean,
  ) {
    return yield* readMailSender(sql, botId, mounted);
  });

  const applyAction = Effect.fn("DelegatedTasks.applyAction")(function* (
    botId: BotId,
    action: Exclude<DelegatedTaskAction, { action: "setMounted" }>,
  ) {
    yield* applyMailSenderAction(sql, botId, action);
    if (action.action === "resume") yield* PubSub.publish(wake, botId);
  });

  const readChain = (rootTaskIdOrTaskId: string) => readDelegatedTaskChain(sql, rootTaskIdOrTaskId);
  const listTasks = (filter?: DelegatedTaskListFilter) => listDelegatedTasks(sql, filter);

  const status = Effect.fn("DelegatedTasks.status")(function* (
    callerThreadId: ThreadId,
    query?:
      | string
      | {
          readonly mailId?: string | undefined;
          readonly rootTaskId?: string | undefined;
          readonly includeChain?: boolean | undefined;
        },
  ) {
    const { fromBotId } = yield* deriveCaller(callerThreadId);
    const sender = yield* readMailSender(sql, fromBotId, true);
    const mailId = typeof query === "string" ? query : query?.mailId;
    const rootTaskId = typeof query === "string" ? undefined : query?.rootTaskId;
    const includeChain = typeof query === "string" ? false : (query?.includeChain ?? false);

    if (rootTaskId !== undefined) {
      const chain = yield* readChain(rootTaskId);
      const [row] =
        mailId === undefined
          ? []
          : yield* sql<MailRow>`
              SELECT * FROM delegated_tasks WHERE id = ${mailId} AND from_bot_id = ${fromBotId}
            `.pipe(Effect.orDie);
      return {
        sender,
        mail: row === undefined ? null : toMailRecord(row),
        mails: [] as ReadonlyArray<DelegatedTaskRecord>,
        chain,
      };
    }

    if (mailId !== undefined) {
      const [row] = yield* sql<MailRow>`
        SELECT * FROM delegated_tasks WHERE id = ${mailId} AND from_bot_id = ${fromBotId}
      `.pipe(Effect.orDie);
      if (includeChain) {
        const chain = yield* readChain(row ? (row.root_task_id ?? row.id) : mailId);
        return {
          sender,
          mail: row === undefined ? null : toMailRecord(row),
          mails: [] as ReadonlyArray<DelegatedTaskRecord>,
          chain,
        };
      }
      return {
        sender,
        mail: row === undefined ? null : toMailRecord(row),
        mails: [] as ReadonlyArray<DelegatedTaskRecord>,
      };
    }
    const rows = yield* sql<MailRow>`
      SELECT * FROM delegated_tasks WHERE from_bot_id = ${fromBotId}
      ORDER BY created_at DESC, id LIMIT 20
    `.pipe(Effect.orDie);
    return { sender, mail: null, mails: rows.map(toMailRecord) };
  });

  // Receipt recording is pure bookkeeping: once the target run is terminal the receipt
  // status is durable evidence, independent of when or whether the reply gets delivered.
  const recordReceipt = Effect.fn("DelegatedTasks.recordReceipt")(function* (runId: BotRunId) {
    const todoSyncs: Array<{
      readonly botId: BotId;
      readonly linkedTaskId: string;
      readonly outcome: "completed" | "failed" | "needs_input";
      readonly sourceRunId: BotRunId;
      readonly originThreadId: ThreadId;
      readonly summary: string;
    }> = [];
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const mails = yield* sql<MailRow>`
            SELECT * FROM delegated_tasks WHERE run_id = ${runId} AND state = 'running' ORDER BY rowid
          `;
          if (mails.length === 0) return;
          const runRow = yield* readRunReceipt(runId);
          if (runRow === undefined || runRow.status === "running") return;
          const receiptStatus = runRow.status;
          const receiptSummary = runRow.finish_summary ?? runRow.error_reason;
          const now = DateTime.formatIso(yield* DateTime.now);
          for (const mail of mails) {
            const [sender] = yield* sql<SenderRow>`
              SELECT * FROM delegated_task_senders WHERE bot_id = ${mail.from_bot_id}
            `;
            // A receipt for a mail written before a reset belongs to the old generation:
            // record it as closed evidence and never wake the sender.
            if ((sender?.generation ?? 0) !== mail.generation) {
              yield* sql`UPDATE delegated_tasks SET state = 'closed', receipt_status = ${receiptStatus},
                receipt_summary = ${receiptSummary}, completed_at = ${now}
                WHERE id = ${mail.id} AND state = 'running'`;
              continue;
            }
            const report = yield* buildTaskReport(mail, runId, runRow);
            const reportJson = encodeTaskReport(report);
            const failureClass = report.failureClass ?? parseBotFailureClass(runRow.failure_class);
            // Delivery is due immediately; a paused sender's claim query excludes it, so the
            // mail simply waits for resume here rather than carrying its own pending branch.
            yield* sql`UPDATE delegated_tasks SET state = 'pending', receipt_status = ${receiptStatus},
              receipt_summary = ${receiptSummary}, report_json = ${reportJson},
              failure_class = COALESCE(${failureClass}, failure_class),
              completed_at = ${now}, next_attempt_at = ${now}
              WHERE id = ${mail.id} AND state = 'running'`;
            const replyTo = decodeReplyTo(mail.reply_to_json);
            if (replyTo.kind === "thread") {
              todoSyncs.push({
                botId: mail.from_bot_id,
                linkedTaskId: `mail:${mail.id}`,
                originThreadId: replyTo.threadId,
                sourceRunId: runId,
                outcome:
                  failureClass === "quality_rejected" || report.gateVerdict === "block"
                    ? "failed"
                    : report.status,
                summary: report.summary,
              });
            }
          }
        }),
      )
      .pipe(Effect.orDie);
    for (const sync of todoSyncs) {
      yield* userTodos
        .syncLinkedTaskOutcome({ ...sync, readBack: false })
        .pipe(Effect.ignoreCause({ log: true }));
    }
  });

  const claimAttempts = Effect.fn("DelegatedTasks.claimAttempts")(function* (
    mailId: string,
    attemptCount: number,
    leaseExpiry: string,
  ) {
    // The atomic claim: one worker transitions a due, unpaused, unclaimed (or expired)
    // pending mail. The attempt count is durable identity for the claim — finalization
    // must match owner, attempts, and expiry, so a stale worker can never overwrite a
    // live re-claim even if it re-claims the same lease owner instance.
    return yield* sql<MailRow>`
      UPDATE delegated_tasks SET attempts = attempts + 1, lease_owner = ${instanceId},
        lease_expires_at = ${leaseExpiry}
      WHERE id = ${mailId} AND state = 'pending' AND attempts = ${attemptCount}
        AND (next_attempt_at IS NULL OR next_attempt_at <= ${DateTime.formatIso(
          yield* DateTime.now,
        )})
        AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${DateTime.formatIso(
          yield* DateTime.now,
        )})
        AND NOT EXISTS (
          SELECT 1 FROM delegated_task_senders s
          WHERE s.bot_id = delegated_tasks.from_bot_id AND s.paused = 1
        )
      RETURNING *
    `.pipe(Effect.orDie);
  });

  const buildReceipt = Effect.fn("DelegatedTasks.buildReceipt")(function* (claimed: MailRow) {
    const { report, executorName } = yield* reportForDelivery(claimed);
    const linkedTodo = yield* userTodos.findOpenByLinkedTask(
      claimed.from_bot_id,
      `mail:${claimed.id}`,
    );
    return {
      mailId: claimed.id,
      fromBotId: claimed.from_bot_id,
      toBotId: claimed.to_bot_id,
      runId: claimed.run_id,
      replyTo: decodeReplyTo(claimed.reply_to_json),
      status: claimed.receipt_status ?? "unknown",
      summary: claimed.receipt_summary,
      report,
      executorName,
      ...(linkedTodo === null ? {} : { outcomeTodoId: linkedTodo.id }),
      ...(claimed.delivery_batch_key == null
        ? {}
        : { deliveryBatchKey: claimed.delivery_batch_key }),
    } satisfies DelegatedTaskReceipt;
  });

  // Every finalization is keyed on the exact claim: owner, attempt count, and expiry.
  // After a lease expires, another worker's re-claim increments attempts, so a stale
  // worker's writes match no row and cannot overwrite the live claim.
  const finalizeClaim = Effect.fn("DelegatedTasks.finalizeClaim")(function* (
    claim: { readonly mailId: string; readonly attempt: number; readonly expiry: string },
    outcome: DelegatedTaskDeliveryOutcome,
    finishAt: DateTime.Utc,
  ) {
    const now = DateTime.formatIso(finishAt);
    if (outcome.ok) {
      yield* sql`UPDATE delegated_tasks SET state = 'delivered', lease_owner = NULL,
        lease_expires_at = NULL, next_attempt_at = NULL, failure_reason = NULL
        WHERE id = ${claim.mailId} AND lease_owner = ${instanceId}
          AND attempts = ${claim.attempt} AND lease_expires_at = ${claim.expiry}`.pipe(
        Effect.orDie,
      );
      return;
    }
    if ("busy" in outcome) {
      // A busy target is not a miss: the claim's attempt increment is refunded in
      // the same keyed write, so attempts counts genuine misses only.
      yield* sql`UPDATE delegated_tasks SET lease_owner = NULL, lease_expires_at = NULL,
        attempts = attempts - 1
        WHERE id = ${claim.mailId} AND lease_owner = ${instanceId}
          AND attempts = ${claim.attempt} AND lease_expires_at = ${claim.expiry}`.pipe(
        Effect.orDie,
      );
      return;
    }
    if (outcome.permanent || claim.attempt >= MAX_DELIVERY_ATTEMPTS) {
      const deliveryFailureClass = classifyBotFailure({
        reason: outcome.reason,
        permanent: outcome.permanent,
      });
      yield* sql`UPDATE delegated_tasks SET state = 'failed', failure_reason = ${outcome.reason},
        failure_class = ${deliveryFailureClass},
        completed_at = ${now}, lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL
        WHERE id = ${claim.mailId} AND lease_owner = ${instanceId}
          AND attempts = ${claim.attempt} AND lease_expires_at = ${claim.expiry}`.pipe(
        Effect.orDie,
      );
      if (deps.mailChanges !== undefined) {
        yield* PubSub.publish(deps.mailChanges, undefined);
      }
      return;
    }
    const backoff = DELIVERY_BACKOFF_MS * 2 ** (claim.attempt - 1);
    const retryAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(finishAt) + backoff),
    );
    yield* sql`UPDATE delegated_tasks SET lease_owner = NULL, lease_expires_at = NULL,
      next_attempt_at = ${retryAt}, failure_reason = ${outcome.reason}
      WHERE id = ${claim.mailId} AND lease_owner = ${instanceId}
        AND attempts = ${claim.attempt} AND lease_expires_at = ${claim.expiry}`.pipe(Effect.orDie);
  });

  // A delivery attempt touches the outside world outside any transaction. Finalization is
  // keyed on the exact claim, and terminal states are only ever written forward: delivered
  // after the adapter confirmed, failed with a visible reason when the target is permanent
  // or the bounded attempts are exhausted. Transient misses retry with exponential backoff.
  const attemptDelivery = Effect.fn("DelegatedTasks.attemptDelivery")(function* (mailId: string) {
    const nowMs = yield* Clock.currentTimeMillis;
    const [prior] = yield* sql<{
      attempts: number;
    }>`SELECT attempts FROM delegated_tasks WHERE id = ${mailId}`.pipe(Effect.orDie);
    if (prior === undefined) return;
    const expiry = DateTime.formatIso(DateTime.makeUnsafe(nowMs + DELIVERY_LEASE_MS));
    const [claimed] = yield* claimAttempts(mailId, prior.attempts, expiry);
    if (claimed === undefined) return;
    const receipt = yield* buildReceipt(claimed);
    const outcome = yield* delivery[receipt.replyTo.kind](receipt).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Delegated task delivery attempt failed", cause).pipe(
          Effect.as(deliveryTransient("delivery attempt raised")),
        ),
      ),
    );
    yield* finalizeClaim(
      { mailId, attempt: claimed.attempts, expiry },
      outcome,
      yield* DateTime.now,
    );
  });

  // Serializes delivery per target thread so receipts arriving while one dispatch is in
  // flight accumulate in SQLite and flush together on the next turn without losing per-mail claims.
  const attemptThreadBatchDelivery = Effect.fn("DelegatedTasks.attemptThreadBatchDelivery")(
    function* (threadId: ThreadId, fromBotId?: BotId) {
      const replyToJson = encodeReplyTo({ kind: "thread", threadId });
      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      const expiry = DateTime.formatIso(DateTime.makeUnsafe(nowMs + DELIVERY_LEASE_MS));
      const deliverBatch = delivery.thread.deliverBatch;
      const seedCandidates = yield* sql<{
        readonly id: string;
        readonly delivery_batch_key: string | null;
      }>`
        SELECT id, delivery_batch_key FROM delegated_tasks
        WHERE state = 'pending'
          AND reply_to_json = ${replyToJson}
          ${fromBotId === undefined ? sql`` : sql`AND from_bot_id = ${fromBotId}`}
          AND (next_attempt_at IS NULL OR next_attempt_at <= ${nowIso})
          AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
          AND NOT EXISTS (
            SELECT 1 FROM delegated_task_senders s
            WHERE s.bot_id = delegated_tasks.from_bot_id AND s.paused = 1
          )
        ORDER BY rowid ASC
      `.pipe(Effect.orDie);
      if (seedCandidates.length === 0) return;

      const boundBatchKeys: Array<string> = [];
      const seenBatchKeys = new Set<string>();
      let hasUnbound = false;
      for (const candidate of seedCandidates) {
        if (candidate.delivery_batch_key !== null) {
          if (!seenBatchKeys.has(candidate.delivery_batch_key)) {
            seenBatchKeys.add(candidate.delivery_batch_key);
            boundBatchKeys.push(candidate.delivery_batch_key);
          }
        } else {
          hasUnbound = true;
        }
      }

      // Untraced: runs inside the attemptThreadBatchDelivery span per claimed group.
      const deliverClaimedGroup = Effect.fnUntraced(function* (
        claimedRows: ReadonlyArray<MailRow>,
      ) {
        if (claimedRows.length === 0) return;
        const claimedItems: Array<{
          readonly mailId: string;
          readonly attempt: number;
          readonly expiry: string;
          readonly receipt: DelegatedTaskReceipt;
        }> = [];
        for (const claimed of claimedRows) {
          claimedItems.push({
            mailId: claimed.id,
            attempt: claimed.attempts,
            expiry,
            receipt: yield* buildReceipt(claimed),
          });
        }
        if (claimedItems.length === 1 || deliverBatch === undefined) {
          for (const item of claimedItems) {
            const outcome = yield* delivery
              .thread(item.receipt)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("Delegated task delivery attempt failed", cause).pipe(
                    Effect.as(deliveryTransient("delivery attempt raised")),
                  ),
                ),
              );
            yield* finalizeClaim(item, outcome, yield* DateTime.now);
          }
          return;
        }
        const outcome = yield* deliverBatch(claimedItems.map((item) => item.receipt)).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Delegated task batch delivery attempt failed", cause).pipe(
              Effect.as(deliveryTransient("delivery attempt raised")),
            ),
          ),
        );
        const finishAt = yield* DateTime.now;
        for (const item of claimedItems) {
          yield* finalizeClaim(item, outcome, finishAt);
        }
      });

      // Replay already-bound batches intact regardless of fromBotId so commandId stays 100% idempotent.
      for (const batchKey of boundBatchKeys) {
        const claimedBound = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const groupRows = yield* sql<MailRow>`
                SELECT * FROM delegated_tasks
                WHERE state = 'pending'
                  AND reply_to_json = ${replyToJson}
                  AND delivery_batch_key = ${batchKey}
                ORDER BY rowid ASC
              `;
              if (groupRows.length === 0) return [] as ReadonlyArray<MailRow>;
              const claimableRows = yield* sql<MailRow>`
                SELECT * FROM delegated_tasks
                WHERE state = 'pending'
                  AND reply_to_json = ${replyToJson}
                  AND delivery_batch_key = ${batchKey}
                  AND (next_attempt_at IS NULL OR next_attempt_at <= ${nowIso})
                  AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
                  AND NOT EXISTS (
                    SELECT 1 FROM delegated_task_senders s
                    WHERE s.bot_id = delegated_tasks.from_bot_id AND s.paused = 1
                  )
                ORDER BY rowid ASC
              `;
              if (claimableRows.length !== groupRows.length) return [] as ReadonlyArray<MailRow>;
              const claimed: Array<MailRow> = [];
              for (const row of claimableRows) {
                const [updated] = yield* sql<MailRow>`
                  UPDATE delegated_tasks
                  SET attempts = attempts + 1, lease_owner = ${instanceId}, lease_expires_at = ${expiry}
                  WHERE id = ${row.id} AND state = 'pending' AND attempts = ${row.attempts}
                    AND delivery_batch_key = ${batchKey}
                  RETURNING *
                `;
                if (updated !== undefined) claimed.push(updated);
              }
              return claimed;
            }),
          )
          .pipe(Effect.orDie);
        yield* deliverClaimedGroup(claimedBound);
      }

      if (hasUnbound) {
        const claimedUnbound = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const unboundRows = yield* sql<MailRow>`
                SELECT * FROM delegated_tasks
                WHERE state = 'pending'
                  AND reply_to_json = ${replyToJson}
                  AND delivery_batch_key IS NULL
                  ${fromBotId === undefined ? sql`` : sql`AND from_bot_id = ${fromBotId}`}
                  AND (next_attempt_at IS NULL OR next_attempt_at <= ${nowIso})
                  AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
                  AND NOT EXISTS (
                    SELECT 1 FROM delegated_task_senders s
                    WHERE s.bot_id = delegated_tasks.from_bot_id AND s.paused = 1
                  )
                ORDER BY rowid ASC
              `;
              if (unboundRows.length === 0) return [] as ReadonlyArray<MailRow>;
              const sharedBatchKey =
                unboundRows.length > 1 && deliverBatch !== undefined
                  ? delegatedTaskBatchKey(unboundRows.map((row) => row.id))
                  : null;
              const claimed: Array<MailRow> = [];
              for (const row of unboundRows) {
                const rowBatchKey = sharedBatchKey ?? `single:${row.id}`;
                const [updated] = yield* sql<MailRow>`
                  UPDATE delegated_tasks
                  SET attempts = attempts + 1,
                    lease_owner = ${instanceId},
                    lease_expires_at = ${expiry},
                    delivery_batch_key = ${rowBatchKey}
                  WHERE id = ${row.id} AND state = 'pending' AND attempts = ${row.attempts}
                    AND delivery_batch_key IS NULL
                  RETURNING *
                `;
                if (updated !== undefined) claimed.push(updated);
              }
              return claimed;
            }),
          )
          .pipe(Effect.orDie);
        if (claimedUnbound.length > 0 && deliverBatch === undefined) {
          for (const row of claimedUnbound) {
            yield* deliverClaimedGroup([row]);
          }
        } else {
          yield* deliverClaimedGroup(claimedUnbound);
        }
      }
    },
    (effect, threadId, _fromBotId?: BotId) => withThreadLock(threadId, effect),
  );

  const deliverThreadCoalesced = Effect.fn("DelegatedTasks.deliverThreadCoalesced")(function* (
    threadId: ThreadId,
  ) {
    if (delivery.thread.deliverBatch === undefined || threadBatchWindowMs === 0) {
      return yield* attemptThreadBatchDelivery(threadId);
    }
    const replyToJson = encodeReplyTo({ kind: "thread", threadId });
    // Synchronously reserve or join the window before the first yield so concurrent run.ended
    // fibers cannot race past the check and overwrite each other.
    const existingWindow = pendingThreadWindows.get(threadId);
    if (existingWindow !== undefined) {
      const [runningSibling] = yield* sql<{ found: number }>`
        SELECT 1 AS found FROM delegated_tasks
        WHERE state = 'running' AND reply_to_json = ${replyToJson}
        LIMIT 1
      `.pipe(Effect.orDie);
      if (runningSibling === undefined) {
        yield* Deferred.succeed(existingWindow.wake, undefined);
      }
      yield* Deferred.await(existingWindow.done);
      return yield* attemptThreadBatchDelivery(threadId);
    }
    const window = {
      wake: Deferred.makeUnsafe<void>(),
      done: Deferred.makeUnsafe<void>(),
    };
    pendingThreadWindows.set(threadId, window);
    let flushNeeded = false;
    yield* Effect.gen(function* () {
      const [runningSibling] = yield* sql<{ found: number }>`
        SELECT 1 AS found FROM delegated_tasks
        WHERE state = 'running' AND reply_to_json = ${replyToJson}
        LIMIT 1
      `.pipe(Effect.orDie);
      if (runningSibling === undefined) {
        flushNeeded = true;
        return;
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const [dueUnpaused] = yield* sql<{ found: number }>`
        SELECT 1 AS found FROM delegated_tasks
        WHERE state = 'pending' AND reply_to_json = ${replyToJson}
          AND (next_attempt_at IS NULL OR next_attempt_at <= ${nowIso})
          AND NOT EXISTS (
            SELECT 1 FROM delegated_task_senders s
            WHERE s.bot_id = delegated_tasks.from_bot_id AND s.paused = 1
          )
        LIMIT 1
      `.pipe(Effect.orDie);
      if (dueUnpaused === undefined) return;
      flushNeeded = true;
      yield* Effect.raceFirst(
        Deferred.await(window.wake),
        Effect.sleep(Duration.millis(threadBatchWindowMs)),
      );
    }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (pendingThreadWindows.get(threadId) === window) {
            pendingThreadWindows.delete(threadId);
          }
        }),
      ),
      Effect.andThen(
        Effect.suspend(() => (flushNeeded ? attemptThreadBatchDelivery(threadId) : Effect.void)),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (pendingThreadWindows.get(threadId) === window) {
            pendingThreadWindows.delete(threadId);
          }
        }).pipe(Effect.andThen(Deferred.succeed(window.done, undefined))),
      ),
    );
  });

  const processRun = Effect.fn("DelegatedTasks.processRun")(function* (runId: BotRunId) {
    yield* recordReceipt(runId);
    const mails = yield* sql<{ id: string; reply_to_json: string }>`
      SELECT id, reply_to_json FROM delegated_tasks
      WHERE run_id = ${runId} AND state = 'pending' ORDER BY rowid
    `.pipe(Effect.orDie);
    const seenThreads = new Set<ThreadId>();
    for (const mail of mails) {
      const replyTo = decodeReplyTo(mail.reply_to_json);
      if (replyTo.kind === "thread") {
        if (seenThreads.has(replyTo.threadId)) continue;
        seenThreads.add(replyTo.threadId);
        yield* deliverThreadCoalesced(replyTo.threadId);
      } else {
        yield* attemptDelivery(mail.id);
      }
    }
  });

  const onRunEnded = Effect.fn("DelegatedTasks.onRunEnded")(function* (runId: BotRunId) {
    yield* processRun(runId);
  });

  const reconcile = Effect.fn("DelegatedTasks.reconcile")(function* (
    fromBotId?: BotId,
    options?: { readonly resetLeases?: boolean },
  ) {
    if (options?.resetLeases) {
      // Startup reclamation: this process is the only live worker on this database, so
      // every lease it finds belongs to a dead owner. Clearing them at startup makes
      // receipts due immediately instead of after the lease would have expired.
      yield* sql`UPDATE delegated_tasks SET lease_owner = NULL, lease_expires_at = NULL
          WHERE state = 'pending' AND lease_owner IS NOT NULL`.pipe(Effect.orDie);
    }
    const runningRuns = yield* sql<{ run_id: BotRunId }>`
      SELECT DISTINCT run_id FROM delegated_tasks WHERE state = 'running'
      ${fromBotId === undefined ? sql`` : sql`AND from_bot_id = ${fromBotId}`}
    `.pipe(Effect.orDie);
    yield* Effect.forEach(runningRuns, (row) => recordReceipt(row.run_id), { discard: true });
    const pending = yield* sql<{ id: string; reply_to_json: string }>`
      SELECT id, reply_to_json FROM delegated_tasks WHERE state = 'pending'
      ${fromBotId === undefined ? sql`` : sql`AND from_bot_id = ${fromBotId}`}
      ORDER BY rowid ASC
    `.pipe(Effect.orDie);
    const seenThreads = new Set<ThreadId>();
    for (const row of pending) {
      const replyTo = decodeReplyTo(row.reply_to_json);
      if (replyTo.kind === "thread") {
        if (seenThreads.has(replyTo.threadId)) continue;
        seenThreads.add(replyTo.threadId);
        const activeWindow = pendingThreadWindows.get(replyTo.threadId);
        if (activeWindow !== undefined) {
          yield* Deferred.succeed(activeWindow.wake, undefined);
        }
        yield* attemptThreadBatchDelivery(replyTo.threadId, fromBotId);
      } else {
        yield* attemptDelivery(row.id);
      }
    }
  });

  // Reconcile after the subscription cursor is fixed so a completion during startup
  // cannot fall between them.
  const listen = (ready: Effect.Effect<void>) =>
    Stream.merge(
      bus.subscribe("refresh.bot.run.ended", ready).pipe(
        Stream.mapEffect((message) => {
          if (message.source.kind !== "host") return Effect.succeed(null);
          const payload = decodeEnded(message.payload);
          return Effect.succeed(
            payload._tag === "Some"
              ? { runId: payload.value.runId, botId: payload.value.botId }
              : null,
          );
        }),
        Stream.filter(
          (ended): ended is { readonly runId: BotRunId; readonly botId: BotId } => ended !== null,
        ),
        Stream.mapEffect(
          (ended) =>
            onRunEnded(ended.runId).pipe(
              Effect.andThen(reconcile(ended.botId)),
              Effect.catchCause((cause) =>
                Effect.logError("Delegated task receipt delivery failed", cause),
              ),
            ),
          { concurrency: "unbounded" },
        ),
      ),
      Stream.merge(
        Stream.fromPubSub(wake).pipe(
          Stream.mapEffect((botId) =>
            reconcile(botId).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Delegated task reconcile failed", cause),
              ),
            ),
          ),
        ),
        // Lease deadlines are compared with sqlite unixepoch(), so the periodic scan is
        // driven by a plain wall-clock interval: the Effect clock may be substituted by a
        // frozen test clock, which must not freeze recovery.
        Stream.callback<undefined>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Recovery deadlines are wall-clock; a substituted test clock must not freeze the scan.
              const timer = setInterval(() => {
                Effect.runFork(Queue.offer(queue, undefined));
              }, RECONCILE_INTERVAL_SECONDS * 1000);
              timer.unref();
              return timer;
            }),
            (timer) => Effect.sync(() => clearInterval(timer)),
          ),
        ).pipe(
          Stream.mapEffect(() =>
            reconcile().pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Delegated task reconcile failed", cause),
              ),
            ),
          ),
        ),
      ),
    ).pipe(Stream.runDrain);

  return {
    send,
    followUp,
    status,
    readChain,
    listTasks,
    readSender,
    applyAction,
    onRunEnded,
    reconcile,
    listen,
  };
};
