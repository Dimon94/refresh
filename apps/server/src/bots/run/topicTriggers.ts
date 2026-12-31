import type { BotId, BotNotFoundError } from "@t3tools/contracts/bots";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Queue from "effect/Queue";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import type { BotDatabase } from "../BotDatabase.ts";

export const cooldownMs = 30_000;
interface EventRow {
  bot_id: BotId;
  seq: number;
  topic: string;
  created_at: string;
}

const collect = (sql: BotDatabase["Service"], through: number) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const [last] = yield* sql<{ seq: number | null }>`
        SELECT MAX(seq) AS seq FROM (
          SELECT seq FROM topic_messages WHERE seq <= ${through} AND seq > (
            SELECT MIN(r.cursor) FROM bot_topic_rules r JOIN bots b ON b.id=r.bot_id
            WHERE b.status='enabled'
          ) ORDER BY seq LIMIT 128
        )`;
      if (last?.seq == null) return false;
      const rows = yield* sql<EventRow>`
    SELECT DISTINCT r.bot_id,m.seq,m.topic,m.created_at
    FROM bot_topic_rules r JOIN bots b ON b.id=r.bot_id
    JOIN topic_messages m ON m.seq>r.cursor AND m.seq<=${last.seq} AND m.topic GLOB r.topic
    WHERE b.status='enabled' AND CASE m.topic
      WHEN 'refresh.inbox.decided' THEN json_extract(m.source_json,'$.kind')='host'
        AND json_extract(m.payload_json,'$.message.source.kind')='bot_run'
        AND json_extract(m.payload_json,'$.message.source.botId')=r.bot_id
        AND json_extract(m.payload_json,'$.decision.kind') IN ('adopted','rejected')
      WHEN 'refresh.bot.run.ended' THEN json_extract(m.source_json,'$.kind')='host'
        AND json_extract(m.payload_json,'$.botId')=r.source
        AND NOT EXISTS (SELECT 1 FROM bot_group_dispatch d
          WHERE d.run_id=json_extract(m.payload_json,'$.runId') AND d.coordinator=r.bot_id)
        AND NOT EXISTS (SELECT 1 FROM delegated_tasks bm
          WHERE bm.run_id=json_extract(m.payload_json,'$.runId') AND bm.from_bot_id=r.bot_id)
      ELSE 1 END
    ORDER BY m.seq`;
      for (const row of rows) {
        const at = Date.parse(row.created_at);
        if (!row.topic.startsWith("refresh.")) {
          const replaced = yield* sql`UPDATE bot_topic_pending SET seq=${row.seq}
        WHERE bot_id=${row.bot_id} AND seq=(
          SELECT p.seq FROM bot_topic_pending p JOIN topic_messages m ON m.seq=p.seq
          WHERE p.bot_id=${row.bot_id} AND p.due>${at} AND m.topic=${row.topic}
          ORDER BY p.seq DESC LIMIT 1)
        RETURNING seq`;
          if (replaced.length) continue;
        }
        yield* sql`INSERT INTO bot_topic_pending(bot_id,seq,due)
      VALUES(${row.bot_id},${row.seq},${at + 1000})`;
      }
      yield* sql`UPDATE bot_topic_rules SET cursor=${last.seq} WHERE cursor<${last.seq}
    AND bot_id IN (SELECT id FROM bots WHERE status='enabled')`;
      return last.seq < through;
    }),
  );

interface ReadyEvent {
  readonly bot_id: BotId;
  readonly seq: number;
  readonly topic: string;
  readonly id: string;
  readonly payload_json: string;
  readonly due: number;
}

type DeliveryRow = ReadyEvent | { readonly seq: null; readonly due: number };

const ready = (sql: BotDatabase["Service"], now: number) => sql<DeliveryRow>`
  WITH pending AS MATERIALIZED (
    SELECT b.id AS bot_id,(SELECT MIN(p.due) FROM bot_topic_pending p WHERE p.bot_id=b.id) AS first_due
    FROM (SELECT 1 WHERE EXISTS (SELECT 1 FROM bot_topic_pending)) AS work
    CROSS JOIN bots b WHERE b.status='enabled'
  ), deadlines AS MATERIALIZED (
    SELECT p.bot_id,MAX(p.first_due,COALESCE((
      SELECT CAST(ROUND(unixepoch(started_at,'subsec')*1000) AS INTEGER)+${cooldownMs}
      FROM bot_runs WHERE bot_id=p.bot_id AND json_extract(trigger_json,'$.kind')='topic'
      ORDER BY started_at DESC LIMIT 1
    ),0)) AS due
    FROM pending p WHERE p.first_due IS NOT NULL
  )
  SELECT d.bot_id,m.seq,m.topic,m.id,m.payload_json,MAX(d.due,COALESCE(p.due,d.due)) AS due
  FROM deadlines d
  LEFT JOIN bot_topic_pending p ON p.bot_id=d.bot_id AND d.due<=${now} AND p.due<=${now}
  LEFT JOIN topic_messages m ON m.seq=p.seq
  WHERE p.seq IS NULL OR m.seq IS NOT NULL
  ORDER BY m.seq`;

export const runTopicTriggers = Effect.fn("BotRunService.runTopicTriggers")(function* (
  sql: BotDatabase["Service"],
  commits: Stream.Stream<void>,
  request: (event: ReadyEvent) => Effect.Effect<unknown, BotNotFoundError>,
) {
  const wake = yield* Queue.sliding<void>(1);
  let collectedThrough: number | undefined;
  yield* Stream.runForEach(commits, () => Queue.offer(wake, undefined)).pipe(Effect.forkScoped);
  return yield* Effect.gen(function* () {
    // Finish the captured backlog before reserving so one debounce window cannot split across pages.
    const [watermark] = yield* sql<{ seq: number; pending: number }>`
      SELECT (SELECT COALESCE(MAX(seq),0) FROM topic_messages) AS seq,
        EXISTS(SELECT 1 FROM bot_topic_pending) AS pending
    `;
    if (watermark !== undefined && watermark.seq !== collectedThrough) {
      yield* collect(sql, watermark.seq).pipe(Effect.repeat({ while: (more) => more }));
      // Rules added or re-enabled after this point start at the current Topic watermark.
      collectedThrough = watermark.seq;
    } else if (watermark?.pending === 0) {
      yield* Queue.take(wake);
      return;
    }
    const rows = yield* ready(sql, yield* Clock.currentTimeMillis);
    const due = rows.filter((row) => row.seq !== null);
    if (due.length) {
      yield* Effect.forEach(
        due,
        (event) =>
          request(event).pipe(
            Effect.ignore,
            Effect.catchDefect((cause) =>
              SqlError.isSqlError(cause) ? Effect.fail(cause) : Effect.die(cause),
            ),
          ),
        { discard: true },
      );
      return;
    }
    const changed = Queue.take(wake);
    if (!rows.length) yield* changed;
    else {
      const now = yield* Clock.currentTimeMillis;
      const nextDue = rows.reduce((first, row) => Math.min(first, row.due), Infinity);
      yield* changed.pipe(Effect.timeoutOption(Math.max(0, nextDue - now)));
    }
  }).pipe(
    Effect.retry({
      schedule: Schedule.exponential("250 millis").pipe(Schedule.jittered),
      times: 5,
    }),
    Effect.catchTags({
      SqlError: (error) =>
        Effect.logError("Bot topic delivery failed", error).pipe(
          Effect.andThen(Effect.sleep("30 seconds")),
        ),
    }),
    Effect.forever,
  );
});
