import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { isWithinBotQuietHours } from "@t3tools/shared/botNotifications";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { evaluateWakePrecheck } from "../../scheduledTasks/scheduleWake.ts";
import { type ServerSettingsService } from "../../serverSettings.ts";
import { type BotDatabase } from "../BotDatabase.ts";

const DAY = 24 * 60 * 60 * 1000;
const RECENT_ACTIVITY = 7 * DAY;
const SLOT_HOURS = [9, 13, 17, 21];
const MAX_CANDIDATES = 8;
const MAX_SOURCE_ROWS = 32;

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

interface Signal {
  readonly source: string;
  readonly thread_id: ThreadId;
  readonly kind: "blocked" | "completed" | "commitment";
  readonly title: string;
  readonly detail: string;
}

function briefFor(signal: Signal) {
  const title = signal.title.trim().slice(0, 200);
  const detail = signal.detail.trim().slice(0, 400);
  if (!title || !detail) return "";
  switch (signal.kind) {
    case "blocked":
      return `“${title}” is blocked. ${detail}`;
    case "completed":
      return `“${title}” is complete. ${detail}`;
    case "commitment":
      return `An open commitment is due within 24 hours. ${detail}`;
  }
}

export const makeProactiveCheckIn = Effect.fn("BotRunService.makeProactiveCheckIn")(function* <
  E1,
  E2,
>(input: {
  readonly sql: BotDatabase["Service"];
  readonly settings: ServerSettingsService["Service"];
  readonly readThread: (id: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E1>;
  readonly post: (id: ThreadId, messageId: string, text: string) => Effect.Effect<unknown, E2>;
}) {
  const { sql } = input;
  const lastSlot = yield* Ref.make<string | undefined>(undefined);

  const isAllowed = (now: number) =>
    input.settings.getSettings.pipe(
      Effect.map(
        ({ refresh: { botNotifications } }) =>
          botNotifications.proactiveCheckIns === true &&
          !isWithinBotQuietHours(botNotifications.quietHours, now),
      ),
      Effect.orElseSucceed(() => false),
    );

  const readThread = (threadId: ThreadId) =>
    input.readThread(threadId).pipe(Effect.orElseSucceed(() => null));

  const signals = (now: number) => sql<Signal>`
    WITH board AS (
      SELECT 'board:' || i.id || ':' || i.lane AS source, i.bot_id,
        CASE WHEN i.lane = 'needs_action' THEN 'blocked' ELSE 'completed' END AS kind,
        i.title,
        CASE WHEN i.lane = 'needs_action' THEN i.blocker_summary ELSE i.outcome_summary END AS detail,
        CASE WHEN i.lane = 'needs_action' THEN 1 ELSE 2 END AS priority, i.updated_at AS at
      FROM bot_board_items i
      WHERE i.updated_at >= ${iso(now - RECENT_ACTIVITY)} AND i.updated_at <= ${iso(now)}
        AND i.lane IN ('needs_action', 'done')
        AND i.linked_inbox_id IS NULL AND i.linked_run_id IS NULL
        AND i.linked_delegated_task_id IS NULL AND i.linked_commitment_id IS NULL
        AND (i.lane = 'needs_action' AND i.blocker_kind NOT IN ('approval', 'error')
          OR i.lane = 'done' AND i.kind = 'outcome')
      ORDER BY i.updated_at DESC, i.id
      LIMIT ${MAX_SOURCE_ROWS}
    ), commitments AS (
      SELECT 'commitment:' || c.id AS source, c.bot_id, 'commitment' AS kind,
        c.criteria AS title, c.criteria AS detail, 0 AS priority, ${iso(now)} AS at
      FROM bot_commitments c
      WHERE c.status = 'open' AND c.nudges = 0 AND c.due_at > ${now} AND c.due_at <= ${now + DAY}
        AND c.next_due_at > ${now} AND c.next_due_at <= ${now + DAY}
      ORDER BY c.next_due_at, c.id
      LIMIT ${MAX_SOURCE_ROWS}
    ), signals AS (
      SELECT * FROM board UNION ALL SELECT * FROM commitments
    )
    SELECT s.source, b.conversation_thread_id AS thread_id, s.kind, s.title, s.detail
    FROM signals s JOIN bots b ON b.id = s.bot_id
    WHERE b.status = 'enabled' AND b.conversation_thread_id IS NOT NULL
      AND length(trim(s.detail)) > 0
      AND NOT EXISTS (SELECT 1 FROM bot_proactive_check_ins WHERE source = s.source)
      AND NOT EXISTS (SELECT 1 FROM bot_runs WHERE bot_id = b.id AND status = 'running')
    ORDER BY s.priority, s.at DESC, s.source
    LIMIT ${MAX_CANDIDATES}
  `;

  const checkIn = Effect.fn("BotRunService.proactiveCheckIn")(function* (
    slot: string,
    now: number,
  ) {
    if (!(yield* isAllowed(now))) return;
    // Claim the slot before reading signals. Restarts and clock changes cannot replay it.
    const [claim] = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM bot_proactive_check_ins WHERE checked_at < ${now - 2 * RECENT_ACTIVITY}`;
        return yield* sql`
          INSERT INTO bot_proactive_check_ins (slot, checked_at) VALUES (${slot}, ${now})
          ON CONFLICT DO NOTHING RETURNING slot
        `;
      }),
    );
    if (!claim) return;

    const [previous] = yield* sql<{ readonly thread_id: ThreadId; readonly checked_at: number }>`
      SELECT thread_id, checked_at FROM bot_proactive_check_ins
      WHERE thread_id IS NOT NULL AND checked_at > ${now - DAY}
      ORDER BY checked_at DESC LIMIT 1
    `;
    if (previous) {
      const lastReply = (yield* readThread(previous.thread_id))?.latestUserAuthoredMessageAt;
      if (!lastReply || DateTime.toEpochMillis(lastReply) <= previous.checked_at) return;
    }

    for (const signal of yield* signals(now)) {
      const decision = evaluateWakePrecheck({ hasWork: true, signal: briefFor(signal) });
      if (decision.status !== "wake" || !decision.brief) continue;
      const shell = yield* readThread(signal.thread_id);
      const lastReply = shell?.latestUserAuthoredMessageAt;
      if (
        !shell ||
        shell.activeRunId !== null ||
        shell.archivedAt !== null ||
        shell.snoozedAt ||
        shell.activityRunStatus ||
        shell.pendingRuntimeRequest ||
        !lastReply
      )
        continue;
      const lastReplyAt = DateTime.toEpochMillis(lastReply);
      if (lastReplyAt > now || lastReplyAt < now - RECENT_ACTIVITY) continue;
      if (!(yield* isAllowed(yield* Clock.currentTimeMillis))) return;

      // Reserve the source before posting across stores so even an interrupted delivery cannot repeat.
      const [reserved] = yield* sql`
        UPDATE OR IGNORE bot_proactive_check_ins SET source = ${signal.source}, thread_id = ${signal.thread_id}
        WHERE slot = ${slot} AND EXISTS (
          SELECT 1 FROM bots WHERE conversation_thread_id = ${signal.thread_id} AND status = 'enabled'
        )
        RETURNING slot
      `;
      if (!reserved) continue;
      yield* input.post(signal.thread_id, `bot-proactive-check-in:${slot}`, decision.brief);
      return;
    }
  });

  const scan = Effect.fn("BotRunService.scanProactiveCheckIns")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const zoned = DateTime.setZone(DateTime.makeUnsafe(now), DateTime.zoneMakeLocal());
    const { year, month, day, hour, minute } = DateTime.toParts(zoned);
    if (minute !== 30 || !SLOT_HOURS.includes(hour)) return;
    const slot = `${year}-${month}-${day}T${hour}:30`;
    if (slot === (yield* Ref.getAndSet(lastSlot, slot))) return;
    yield* checkIn(slot, now).pipe(
      Effect.timeout("3 seconds"),
      Effect.catchCause((cause) => Effect.logWarning("Proactive check-in skipped", { cause })),
    );
  });
  return scan();
});
