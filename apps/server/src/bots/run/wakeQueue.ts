import {
  BOT_DEFAULT_MAX_RUNS_PER_HOUR,
  BotRunId,
  BotRunTrigger,
  type BotId,
} from "@t3tools/contracts/bots";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { BotDatabase } from "../BotDatabase.ts";

/** How long the first background wake waits for others to join its Run. */
export const BotWakeWindow = Context.Reference<number>("t3/bots/BotWakeWindow", {
  defaultValue: () => 5_000,
});
const BREAKER_WINDOW_MS = 60 * 60_000;
const MAX_BATCH_WAKES = 20;
const DISPATCHED_RETENTION_MS = 7 * 24 * 60 * 60_000;

const triggerCodec = Schema.fromJsonString(BotRunTrigger);
const encodeTrigger = Schema.encodeSync(triggerCodec);
const decodeTrigger = Schema.decodeSync(triggerCodec);
const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));

type Sql = BotDatabase["Service"];

export interface WakeRequest {
  readonly botId: BotId;
  readonly trigger: BotRunTrigger;
  readonly input?: string | undefined;
  /** Stable per source event, so a replayed delivery resolves to the Run that carried it. */
  readonly dedupeKey: string;
  readonly now: number;
  /** Runs in the enqueue transaction; false abandons the wake. */
  readonly claim?: ((runId: BotRunId) => Effect.Effect<boolean>) | undefined;
}

export interface WakeTicket {
  readonly runId: BotRunId;
  readonly deduped: boolean;
  readonly coalesced: boolean;
}

export interface QueuedWake {
  readonly trigger: BotRunTrigger;
  readonly input: string | null;
  /** Gate attempts already spent on this wake; the Run that carries it inherits them. */
  readonly modelAttempts: string | null;
}

export interface WakeHead {
  readonly bot_id: BotId;
  readonly batch_run_id: BotRunId;
  readonly ready_at: number;
}

export interface WakeBreaker {
  readonly maxRunsPerHour: number;
  readonly runsInWindow: number;
  readonly trippedAt: number | null;
  readonly trippedReason: string | null;
}

/** Commitment and group wakes carry a claim that also widens the Run's tool approvals. */
export const isClaimWake = (trigger: BotRunTrigger) =>
  trigger.kind === "agent" &&
  (trigger.commitmentId !== undefined || trigger.dispatchGroupId !== undefined);

/** Claims and delegated tasks get their own Run, so neither authority nor task lineage is shared. */
export const isExclusiveWake = (trigger: BotRunTrigger) =>
  isClaimWake(trigger) || (trigger.kind === "agent" && trigger.mailId !== undefined);

/** Returns undefined when the Bot is gone or the claim was refused. */
export const enqueue = Effect.fn("BotWakeQueue.enqueue")(
  function* (sql: Sql, random: SecureRandom.SecureRandom["Service"], request: WakeRequest) {
    const { botId, trigger, dedupeKey, now } = request;
    const [previous] = yield* sql<{ batch_run_id: BotRunId }>`
      SELECT batch_run_id FROM bot_wake_queue WHERE bot_id = ${botId} AND dedupe_key = ${dedupeKey}
    `;
    if (previous !== undefined)
      return { runId: previous.batch_run_id, deduped: true, coalesced: false } as WakeTicket;
    const [bot] = yield* sql`SELECT 1 FROM bots WHERE id = ${botId} AND status <> 'deleted'`;
    if (bot === undefined) return undefined;
    const exclusive = isExclusiveWake(trigger);
    // A batch held back by a busy Bot keeps absorbing wakes; joining never moves its ready_at.
    const [open] = exclusive
      ? []
      : yield* sql<{ batch_run_id: BotRunId; ready_at: number }>`
          SELECT batch_run_id, MIN(ready_at) AS ready_at FROM bot_wake_queue
          WHERE bot_id = ${botId} AND state = 'queued'
          GROUP BY batch_run_id
          HAVING COUNT(*) < ${MAX_BATCH_WAKES}
            AND SUM(json_extract(trigger_json, '$.commitmentId') IS NOT NULL
              OR json_extract(trigger_json, '$.dispatchGroupId') IS NOT NULL
              OR json_extract(trigger_json, '$.mailId') IS NOT NULL) = 0
          ORDER BY MIN(seq) LIMIT 1
        `;
    const runId = open?.batch_run_id ?? BotRunId.make(yield* random.uuidV4());
    const readyAt = open?.ready_at ?? now + (exclusive ? 0 : yield* BotWakeWindow);
    if (request.claim !== undefined && !(yield* request.claim(runId))) return undefined;
    yield* sql`
      INSERT INTO bot_wake_queue
        (bot_id, batch_run_id, dedupe_key, trigger_json, input, ready_at, created_at)
      VALUES (${botId}, ${runId}, ${dedupeKey}, ${encodeTrigger(trigger)}, ${request.input ?? null},
        ${readyAt}, ${now})
    `;
    return { runId, deduped: false, coalesced: open !== undefined } as WakeTicket;
  },
  (effect, sql) => sql.withTransaction(effect).pipe(Effect.orDie),
);

/** The oldest batch of every Bot that could run now; blocked Bots wake the dispatcher later. */
export const heads = Effect.fn("BotWakeQueue.heads")(function* (sql: Sql) {
  return yield* sql<WakeHead>`
    SELECT q.bot_id, q.batch_run_id, q.ready_at FROM bot_wake_queue q
    JOIN bots b ON b.id = q.bot_id AND b.status = 'enabled'
    WHERE q.state = 'queued'
      AND q.seq = (SELECT MIN(seq) FROM bot_wake_queue WHERE bot_id = q.bot_id AND state = 'queued')
      AND NOT EXISTS (SELECT 1 FROM bot_runs WHERE bot_id = q.bot_id AND status = 'running')
      AND NOT EXISTS (SELECT 1 FROM bot_wake_breakers
        WHERE bot_id = q.bot_id AND tripped_at IS NOT NULL)
    ORDER BY q.ready_at, q.seq
  `;
}, Effect.orDie);

export const readBatch = Effect.fn("BotWakeQueue.readBatch")(function* (sql: Sql, runId: BotRunId) {
  const rows = yield* sql<{
    trigger_json: string;
    input: string | null;
    model_attempts_json: string | null;
  }>`
    SELECT trigger_json, input, model_attempts_json FROM bot_wake_queue
    WHERE batch_run_id = ${runId} AND state = 'queued' ORDER BY seq
  `;
  return rows.map((row): QueuedWake => ({
    trigger: decodeTrigger(row.trigger_json),
    input: row.input,
    modelAttempts: row.model_attempts_json,
  }));
}, Effect.orDie);

/** Call in the transaction that reserves the Run, so a wake is never both queued and running. */
export const markDispatched = Effect.fn("BotWakeQueue.markDispatched")(function* (
  sql: Sql,
  runId: BotRunId,
  now: number,
) {
  yield* sql`UPDATE bot_wake_queue SET state = 'dispatched' WHERE batch_run_id = ${runId}`;
  yield* sql`
    DELETE FROM bot_wake_queue
    WHERE state = 'dispatched' AND created_at < ${now - DISPATCHED_RETENTION_MS}
  `;
}, Effect.orDie);

const sourceLabel = (trigger: BotRunTrigger) => {
  switch (trigger.kind) {
    case "topic":
      return `topic ${trigger.topic}`;
    case "schedule":
      return `schedule ${trigger.scheduleId}`;
    case "webhook":
      return `webhook ${trigger.taskId}`;
    case "plugin":
      return `plugin ${trigger.pluginId}`;
    case "agent":
      return trigger.mailId === undefined
        ? `agent thread ${trigger.threadId}`
        : `Delegated task ${trigger.mailId}`;
    case "manual":
      return "manual";
  }
};

export const renderInput = (wakes: readonly QueuedWake[]): string | undefined => {
  if (wakes.length <= 1) return wakes[0]?.input ?? undefined;
  return [
    `${wakes.length} events arrived together. Handle every one of them in this Run.`,
    ...wakes.map(
      ({ trigger, input }, index) =>
        `[${index + 1}/${wakes.length}] ${sourceLabel(trigger)}\n${input ?? "(no payload)"}`,
    ),
  ].join("\n\n");
};

export const readBreaker = Effect.fn("BotWakeQueue.readBreaker")(function* (
  sql: Sql,
  botId: BotId,
  now: number,
) {
  const [row] = yield* sql<{
    max_runs_per_hour: number;
    tripped_at: number | null;
    tripped_reason: string | null;
    reset_at: number | null;
  }>`SELECT * FROM bot_wake_breakers WHERE bot_id = ${botId}`;
  const since = Math.max(now - BREAKER_WINDOW_MS, row?.reset_at ?? 0);
  const [used] = yield* sql<{ count: number }>`
    SELECT COUNT(*) AS count FROM bot_runs
    WHERE bot_id = ${botId} AND started_at > ${iso(since)}
      AND status NOT IN ('skipped_precheck', 'skipped_gate')
      AND json_extract(trigger_json, '$.kind') <> 'manual'
  `;
  return {
    maxRunsPerHour: row?.max_runs_per_hour ?? BOT_DEFAULT_MAX_RUNS_PER_HOUR,
    runsInWindow: used?.count ?? 0,
    trippedAt: row?.tripped_at ?? null,
    trippedReason: row?.tripped_reason ?? null,
  } satisfies WakeBreaker;
}, Effect.orDie);

/** Trips a Bot that has used its hourly budget. `tripped` is true only for the call that did it. */
export const checkBreaker = Effect.fn("BotWakeQueue.checkBreaker")(
  function* (sql: Sql, botId: BotId, now: number) {
    const breaker = yield* readBreaker(sql, botId, now);
    if (breaker.trippedAt !== null) return { open: true, tripped: false, breaker };
    if (breaker.runsInWindow < breaker.maxRunsPerHour)
      return { open: false, tripped: false, breaker };
    const reason = `${breaker.runsInWindow} background runs in one hour reached the limit of ${breaker.maxRunsPerHour}.`;
    yield* sql`
      INSERT INTO bot_wake_breakers (bot_id, tripped_at, tripped_reason)
      VALUES (${botId}, ${now}, ${reason})
      ON CONFLICT (bot_id) DO UPDATE SET tripped_at = ${now}, tripped_reason = ${reason}
    `;
    return {
      open: true,
      tripped: true,
      breaker: { ...breaker, trippedAt: now, trippedReason: reason },
    };
  },
  (effect, sql) => sql.withTransaction(effect).pipe(Effect.orDie),
);

export const resetBreaker = Effect.fn("BotWakeQueue.resetBreaker")(function* (
  sql: Sql,
  botId: BotId,
  now: number,
) {
  yield* sql`
    INSERT INTO bot_wake_breakers (bot_id, reset_at) VALUES (${botId}, ${now})
    ON CONFLICT (bot_id) DO UPDATE SET tripped_at = NULL, tripped_reason = NULL, reset_at = ${now}
  `;
}, Effect.orDie);

/** Raising the limit does not clear a trip; that takes an explicit reset. */
export const setMaxRunsPerHour = Effect.fn("BotWakeQueue.setMaxRunsPerHour")(function* (
  sql: Sql,
  botId: BotId,
  limit: number,
) {
  yield* sql`
    INSERT INTO bot_wake_breakers (bot_id, max_runs_per_hour) VALUES (${botId}, ${limit})
    ON CONFLICT (bot_id) DO UPDATE SET max_runs_per_hour = ${limit}
  `;
}, Effect.orDie);
