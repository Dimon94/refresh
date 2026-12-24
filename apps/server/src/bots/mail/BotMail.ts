import {
  DELEGATED_TASK_MOUNT_ID,
  DELEGATED_TASK_SEND_TOOL,
  DELEGATED_TASK_STATUS_TOOL,
  DelegatedTaskReplyTo,
  BotNotFoundError,
  BotValidationError,
  CoordinatorMailFollowUp,
  type BotId,
  type DelegatedTaskAction,
  type DelegatedTaskSendInput,
  BotRunEndedNotification,
  type BotRunId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { SqlClient } from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ServerSettingsService } from "../../serverSettings.ts";
import {
  followThroughDelay,
  followThroughKey,
  followThroughLimit,
  followThroughMailInboxKey,
} from "../commitments/followThrough.ts";
import type { TopicBus } from "../contract/services.ts";
import type { WakeRequest, WakeTicket } from "../run/wakeQueue.ts";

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
      },
    },
    pluginId: DELEGATED_TASK_MOUNT_ID,
    pluginTitle: "Delegated Tasks",
  },
  {
    name: DELEGATED_TASK_STATUS_TOOL,
    description:
      "Read this Bot's delegated task sender state (pause/trip flags) and recent delegated tasks, or one delegated task by id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        mailId: stringProp("Optional delegated task id to read instead of the recent list."),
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
}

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

export interface DelegatedTaskDeliveryAdapter {
  readonly group: (receipt: DelegatedTaskReceipt) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
  readonly thread: (receipt: DelegatedTaskReceipt) => Effect.Effect<DelegatedTaskDeliveryOutcome>;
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
  readonly reply_to_json: string;
  readonly text: string;
  readonly state: "running" | "pending" | "delivered" | "failed" | "closed";
  readonly receipt_status: string | null;
  readonly receipt_summary: string | null;
  readonly created_at: string;
  readonly completed_at: string | null;
  readonly failure_reason: string | null;
  readonly attempts: number;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly next_attempt_at: string | null;
}

export interface DelegatedTaskRecord {
  readonly id: string;
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly generation: number;
  readonly dispatchKey: string | null;
  readonly runId: BotRunId;
  readonly replyTo: DelegatedTaskReplyTo;
  readonly text: string;
  readonly state: "running" | "pending" | "delivered" | "failed" | "closed";
  readonly receiptStatus: string | null;
  readonly receiptSummary: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly failureReason: string | null;
  readonly attempts: number;
}

const decodeReplyTo = Schema.decodeUnknownSync(Schema.fromJsonString(DelegatedTaskReplyTo));
const encodeReplyTo = Schema.encodeSync(Schema.fromJsonString(DelegatedTaskReplyTo));
const decodeEnded = Schema.decodeUnknownOption(BotRunEndedNotification);

const toMailRecord = (row: MailRow): DelegatedTaskRecord => ({
  id: row.id,
  fromBotId: row.from_bot_id,
  toBotId: row.to_bot_id,
  generation: row.generation,
  dispatchKey: row.dispatch_key,
  runId: row.run_id,
  replyTo: decodeReplyTo(row.reply_to_json),
  text: row.text,
  state: row.state,
  receiptStatus: row.receipt_status,
  receiptSummary: row.receipt_summary,
  createdAt: row.created_at,
  completedAt: row.completed_at,
  failureReason: row.failure_reason,
  attempts: row.attempts,
});

export const readMailSender = Effect.fn("DelegatedTasks.readMailSender")(function* (
  sql: SqlClient,
  botId: BotId,
  mounted: boolean,
) {
  const [row] =
    yield* sql<SenderRow>`SELECT * FROM delegated_task_senders WHERE bot_id = ${botId}`.pipe(
      Effect.orDie,
    );
  return row === undefined
    ? {
        mounted,
        paused: false,
        tripped: false,
        undeliveredReports: 0,
      }
    : {
        mounted,
        paused: row.paused !== 0,
        tripped: row.tripped !== 0,
        undeliveredReports: 0,
      };
});

export const applyMailSenderAction = Effect.fn("DelegatedTasks.applyMailSenderAction")(function* (
  sql: SqlClient,
  botId: BotId,
  action: Exclude<DelegatedTaskAction, { action: "setMounted" }>,
) {
  switch (action.action) {
    case "pause":
      yield* sql`INSERT INTO delegated_task_senders (bot_id, paused) VALUES (${botId}, 1)
        ON CONFLICT (bot_id) DO UPDATE SET paused = 1`.pipe(Effect.orDie);
      return;
    case "resume":
      yield* sql`INSERT INTO delegated_task_senders (bot_id) VALUES (${botId})
        ON CONFLICT (bot_id) DO UPDATE SET paused = 0`.pipe(Effect.orDie);
      return;
    case "reset": {
      yield* sql`UPDATE delegated_task_senders
        SET tripped = 0, generation = generation + 1 WHERE bot_id = ${botId}`.pipe(Effect.orDie);
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE delegated_tasks SET state = 'closed', completed_at = COALESCE(completed_at, ${now})
        WHERE from_bot_id = ${botId} AND state NOT IN ('delivered', 'failed', 'closed')`.pipe(
        Effect.orDie,
      );
      return;
    }
  }
});

// Legacy managing bots get bot-mail mounted once: the backfill rows flip applied on the
// same run, so a later user unmount is never overridden.
export const applyLegacyMailMounts = Effect.fn("DelegatedTasks.applyLegacyMailMounts")(function* (
  sql: SqlClient,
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

export interface DelegatedTaskDeps {
  readonly sql: SqlClient;
  readonly runs: DelegatedTaskRuns;
  readonly bus: Pick<TopicBus["Service"], "subscribe" | "emit">;
  readonly wake: PubSub.PubSub<BotId>;
  readonly delivery: DelegatedTaskDeliveryAdapter;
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
  const { sql, runs, bus, wake, delivery } = deps;
  const followUpLock = Semaphore.makeUnsafe(1);
  const instanceId = SecureRandom.uuidV4Unsafe();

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
        return {
          taskId: existing.id,
          rootTaskId: existing.id,
          runId: existing.run_id,
          replyTo: decodeReplyTo(existing.reply_to_json),
          deduped: true,
        };
      }
    }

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
          reply_to_json, text, state, receipt_status, receipt_summary,
          created_at, completed_at, next_attempt_at
        ) VALUES (
          ${mailId}, ${fromBotId}, ${input.toBotId}, ${senderRow?.generation ?? 0},
          ${input.dispatchKey ?? null}, ${orphan.id}, ${encodeReplyTo(replyTo)},
          ${input.text}, ${state}, ${terminal ? orphan.status : null},
          ${terminal ? (orphan.finish_summary ?? orphan.error_reason) : null}, ${now},
          ${terminal ? now : null}, ${terminal ? now : null}
        )
      `.pipe(Effect.orDie);
      yield* processRun(orphan.id).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Delegated task post-persist delivery failed", cause),
        ),
      );
      return { taskId: mailId, rootTaskId: mailId, runId: orphan.id, replyTo, deduped: true };
    }

    // The task and its wake commit together: a refused or failed wake spends
    // nothing, and the target Run cannot end before its receipt row exists.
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
          reply_to_json, text, state, created_at
        ) VALUES (
          ${mailId}, ${fromBotId}, ${input.toBotId}, ${reservation.generation},
          ${input.dispatchKey ?? null}, ${runId}, ${encodeReplyTo(replyTo)},
          ${input.text}, 'running', ${now}
        )
      `;
      return true;
    }, Effect.orDie);

    const ticket = yield* runs.requestWake({
      botId: input.toBotId,
      trigger: { kind: "agent", threadId: callerThreadId, mailId },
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
      rootTaskId: mailId,
      runId: ticket.runId,
      replyTo,
      deduped: ticket.deduped,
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
    return yield* deliver(fromBotId, replyTo, callerThreadId, input, SecureRandom.uuidV4Unsafe());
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

  const status = Effect.fn("DelegatedTasks.status")(function* (
    callerThreadId: ThreadId,
    mailId?: string,
  ) {
    const { fromBotId } = yield* deriveCaller(callerThreadId);
    const sender = yield* readMailSender(sql, fromBotId, true);
    if (mailId !== undefined) {
      const [row] = yield* sql<MailRow>`
        SELECT * FROM delegated_tasks WHERE id = ${mailId} AND from_bot_id = ${fromBotId}
      `.pipe(Effect.orDie);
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
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const mails = yield* sql<MailRow>`
            SELECT * FROM delegated_tasks WHERE run_id = ${runId} AND state = 'running' ORDER BY rowid
          `;
          if (mails.length === 0) return;
          const [runRow] = yield* sql<{
            status: string;
            error_reason: string | null;
            finish_summary: string | null;
          }>`SELECT status, error_reason, finish_summary FROM bot_runs WHERE id = ${runId}`;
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
            if (runRow.status === "timed_out") {
              yield* sql`UPDATE delegated_task_senders SET tripped = 1 WHERE bot_id = ${mail.from_bot_id}`;
            }
            // Delivery is due immediately; a paused sender's claim query excludes it, so the
            // mail simply waits for resume here rather than carrying its own pending branch.
            yield* sql`UPDATE delegated_tasks SET state = 'pending', receipt_status = ${receiptStatus},
              receipt_summary = ${receiptSummary}, completed_at = ${now}, next_attempt_at = ${now}
              WHERE id = ${mail.id} AND state = 'running'`;
          }
        }),
      )
      .pipe(Effect.orDie);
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
    const attempt = claimed.attempts;
    const outcome = yield* delivery[decodeReplyTo(claimed.reply_to_json).kind]({
      mailId: claimed.id,
      fromBotId: claimed.from_bot_id,
      toBotId: claimed.to_bot_id,
      runId: claimed.run_id,
      replyTo: decodeReplyTo(claimed.reply_to_json),
      status: claimed.receipt_status ?? "unknown",
      summary: claimed.receipt_summary,
    } satisfies DelegatedTaskReceipt).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Delegated task delivery attempt failed", cause).pipe(
          Effect.as(deliveryTransient("delivery attempt raised")),
        ),
      ),
    );
    const finishAt = yield* DateTime.now;
    const now = DateTime.formatIso(finishAt);
    // Every finalization is keyed on the exact claim: owner, attempt count, and expiry.
    // After a lease expires, another worker's re-claim increments attempts, so a stale
    // worker's writes match no row and cannot overwrite the live claim.
    if (outcome.ok) {
      yield* sql`UPDATE delegated_tasks SET state = 'delivered', lease_owner = NULL,
        lease_expires_at = NULL, next_attempt_at = NULL, failure_reason = NULL
        WHERE id = ${mailId} AND lease_owner = ${instanceId}
          AND attempts = ${attempt} AND lease_expires_at = ${expiry}`.pipe(Effect.orDie);
      return;
    }
    if ("busy" in outcome) {
      // A busy target is not a miss: the claim's attempt increment is refunded in
      // the same keyed write, so attempts counts genuine misses only. A stale
      // worker's refund matches no row because any live re-claim has already moved
      // the count forward.
      yield* sql`UPDATE delegated_tasks SET lease_owner = NULL, lease_expires_at = NULL,
        attempts = attempts - 1
        WHERE id = ${mailId} AND lease_owner = ${instanceId}
          AND attempts = ${attempt} AND lease_expires_at = ${expiry}`.pipe(Effect.orDie);
      return;
    }
    if (outcome.permanent || attempt >= MAX_DELIVERY_ATTEMPTS) {
      yield* sql`UPDATE delegated_tasks SET state = 'failed', failure_reason = ${outcome.reason},
        completed_at = ${now}, lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL
        WHERE id = ${mailId} AND lease_owner = ${instanceId}
          AND attempts = ${attempt} AND lease_expires_at = ${expiry}`.pipe(Effect.orDie);
      return;
    }
    const backoff = DELIVERY_BACKOFF_MS * 2 ** (attempt - 1);
    const retryAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(finishAt) + backoff),
    );
    yield* sql`UPDATE delegated_tasks SET lease_owner = NULL, lease_expires_at = NULL,
      next_attempt_at = ${retryAt}, failure_reason = ${outcome.reason}
      WHERE id = ${mailId} AND lease_owner = ${instanceId}
        AND attempts = ${attempt} AND lease_expires_at = ${expiry}`.pipe(Effect.orDie);
  });

  const processRun = Effect.fn("DelegatedTasks.processRun")(function* (runId: BotRunId) {
    yield* recordReceipt(runId);
    const mails = yield* sql<{ id: string }>`
      SELECT id FROM delegated_tasks WHERE run_id = ${runId} AND state = 'pending' ORDER BY rowid
    `.pipe(Effect.orDie);
    yield* Effect.forEach(mails, (mail) => attemptDelivery(mail.id), { discard: true });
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
    const rows = yield* sql<{ run_id: BotRunId; id: string; state: string }>`
        SELECT run_id, id, state FROM delegated_tasks WHERE state IN ('running', 'pending')
        ${fromBotId === undefined ? sql`` : sql`AND from_bot_id = ${fromBotId}`}
      `.pipe(Effect.orDie);
    yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          yield* recordReceipt(row.run_id);
          const [pending] = yield* sql<{ id: string }>`
              SELECT id FROM delegated_tasks WHERE id = ${row.id} AND state = 'pending'
            `;
          if (pending !== undefined) yield* attemptDelivery(row.id);
        }),
      { discard: true },
    );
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
        Stream.mapEffect((ended) =>
          onRunEnded(ended.runId).pipe(
            Effect.andThen(reconcile(ended.botId)),
            Effect.catchCause((cause) =>
              Effect.logError("Delegated task receipt delivery failed", cause),
            ),
          ),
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

  return { send, followUp, status, readSender, applyAction, onRunEnded, reconcile, listen };
};
