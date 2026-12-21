import type {
  BotId,
  BotRunTrigger,
  BotRun,
  BotBusyError,
  BotNotFoundError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Queue from "effect/Queue";
import { isSqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import type { BotDatabase } from "../BotDatabase.ts";

export const cooldownMs = 30_000;
type TopicTrigger = Extract<BotRunTrigger, { kind: "topic" }>;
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
      WHEN 'refresh.bot.run.ended' THEN json_extract(m.source_json,'$.kind')='host'
        AND json_extract(m.payload_json,'$.botId')=r.source
        AND NOT EXISTS (SELECT 1 FROM bot_group_dispatch d
          WHERE d.run_id=json_extract(m.payload_json,'$.runId') AND d.coordinator=r.bot_id)
        AND NOT EXISTS (SELECT 1 FROM bot_mail bm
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

const ready = (sql: BotDatabase["Service"]) => sql<{
  bot_id: BotId;
  seq: number;
  topic: string;
  id: string;
  payload_json: string;
  due: number;
}>`SELECT p.bot_id,p.seq,m.topic,m.id,m.payload_json,
  MAX(p.due,COALESCE((SELECT CAST(ROUND(unixepoch(started_at,'subsec')*1000) AS INTEGER)+${cooldownMs}
    FROM bot_runs WHERE bot_id=p.bot_id AND json_extract(trigger_json,'$.kind')='topic'
    ORDER BY started_at DESC LIMIT 1),0)) AS due
  FROM bot_topic_pending p JOIN topic_messages m ON m.seq=p.seq
  JOIN bots b ON b.id=p.bot_id AND b.status='enabled'
  WHERE NOT EXISTS (SELECT 1 FROM bot_runs WHERE bot_id=p.bot_id AND status='running')
    AND p.seq=(SELECT MIN(seq) FROM bot_topic_pending WHERE bot_id=p.bot_id)`;

export const runTopicTriggers = Effect.fn("BotRunService.runTopicTriggers")(function* (
  sql: BotDatabase["Service"],
  commits: Stream.Stream<void>,
  trigger: (
    id: BotId,
    by: TopicTrigger,
    input: string,
  ) => Effect.Effect<BotRun, BotBusyError | BotNotFoundError>,
) {
  const wake = yield* Queue.sliding<void>(1);
  yield* Stream.runForEach(commits, () => Queue.offer(wake, undefined)).pipe(Effect.forkScoped);
  return yield* Effect.gen(function* () {
    // Finish the captured backlog before reserving so one debounce window cannot split across pages.
    const [watermark] = yield* sql<{
      seq: number;
    }>`SELECT COALESCE(MAX(seq),0) AS seq FROM topic_messages`;
    if (watermark)
      yield* collect(sql, watermark.seq).pipe(Effect.repeat({ while: (more) => more }));
    const rows = yield* ready(sql);
    const now = yield* Clock.currentTimeMillis;
    const due = rows.filter((r) => r.due <= now);
    if (due.length) {
      yield* Effect.forEach(
        due,
        (r) =>
          trigger(
            r.bot_id,
            { kind: "topic", topic: r.topic, messageId: r.id, seq: r.seq },
            r.payload_json,
          ).pipe(
            Effect.ignore,
            Effect.catchDefect((cause) =>
              isSqlError(cause) ? Effect.fail(cause) : Effect.die(cause),
            ),
          ),
        { discard: true, concurrency: 8 },
      );
      return;
    }
    const changed = Queue.take(wake);
    if (!rows.length) yield* changed;
    else
      yield* changed.pipe(
        Effect.timeoutOption(Math.max(0, Math.min(...rows.map((r) => r.due)) - now)),
      );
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
