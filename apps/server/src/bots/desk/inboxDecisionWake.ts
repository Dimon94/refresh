import {
  InboxDecidedNotification,
  InboxPayload,
  type BotId,
  type BotNotFoundError,
  type BotRunTrigger,
  type TopicMessage,
} from "@t3tools/contracts/bots";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { BotDatabase } from "../BotDatabase.ts";
import type { TopicBus } from "../contract/services.ts";
import type { WakeRequest, WakeTicket } from "../run/wakeQueue.ts";

const decodeDecided = Schema.decodeUnknownOption(InboxDecidedNotification);
const decodeInboxPayload = Schema.decodeUnknownOption(InboxPayload);

export interface InboxDecisionWakeTarget {
  readonly botId: BotId;
  readonly dedupeKey: string;
  readonly input: string;
}

const formatDecisionWakeInput = (
  notice: InboxDecidedNotification,
  payload: InboxPayload,
): string => {
  const decisionLine =
    notice.decision.kind === "adopted"
      ? "Human decision: ADOPTED"
      : notice.decision.kind === "rejected"
        ? `Human decision: REJECTED\nRejection reason: ${notice.decision.reason}${
            notice.decision.reasonCode ? ` (${notice.decision.reasonCode})` : ""
          }`
        : "Human decision: DISMISSED";

  if (payload.task !== undefined) {
    const lines = [
      decisionLine,
      `Task ID: ${payload.task.taskId}`,
      `Root Task ID: ${payload.task.rootTaskId}`,
      `Original Executor Run ID: ${payload.task.executorRunId}`,
      ...(payload.task.executorThreadId !== null
        ? [`Original Executor Thread ID: ${payload.task.executorThreadId}`]
        : []),
      `Inbox Message ID: ${notice.message.id}`,
      `Question / Title: ${payload.title}`,
      ...(payload.task.questions.length > 0
        ? ["Pending Questions:", ...payload.task.questions.map((question) => `- ${question}`)]
        : []),
      "",
      notice.decision.kind === "adopted"
        ? "Resume the task from your breakpoint using the adopted decision above."
        : "Resume and adjust your approach based on the human rejection reason above.",
    ];
    return lines.join("\n");
  }

  return [
    decisionLine,
    `Inbox Message ID: ${notice.message.id}`,
    `Title: ${payload.title}`,
    `Summary: ${payload.detail}`,
    `Proposed action: ${payload.proposedAction}`,
    "",
    notice.decision.kind === "adopted"
      ? "Proceed according to the adopted decision above."
      : "Adjust or stop according to the human rejection reason above.",
  ].join("\n");
};

const resolveThreadOwnerBotId = Effect.fn("InboxDecisionWake.resolveThreadOwnerBotId")(function* (
  sql: BotDatabase["Service"],
  threadId: ThreadId,
) {
  const [direct] = yield* sql<{ id: BotId }>`
      SELECT id FROM bots WHERE conversation_thread_id = ${threadId} AND status <> 'deleted' LIMIT 1
    `;
  if (direct !== undefined) return direct.id;
  const [linked] = yield* sql<{ bot_id: BotId }>`
      SELECT l.bot_id FROM bot_thread_links l
      JOIN bots b ON b.id = l.bot_id
      WHERE l.thread_id = ${threadId} AND l.relation = 'conversation' AND b.status <> 'deleted'
      LIMIT 1
    `;
  return linked?.bot_id ?? null;
}, Effect.orDie);

const hasExplicitDecidedTopicRule = Effect.fn("InboxDecisionWake.hasExplicitDecidedTopicRule")(
  function* (sql: BotDatabase["Service"], botId: BotId) {
    const [rule] = yield* sql<{ found: number }>`
      SELECT 1 AS found FROM bot_topic_rules
      WHERE bot_id = ${botId} AND 'refresh.inbox.decided' GLOB topic
      LIMIT 1
    `.pipe(Effect.orDie);
    return rule !== undefined;
  },
);

export const resolveInboxDecisionWake = Effect.fn("InboxDecisionWake.resolveInboxDecisionWake")(
  function* (sql: BotDatabase["Service"], noticeMessage: TopicMessage) {
    if (noticeMessage.source.kind !== "host" || noticeMessage.topic !== "refresh.inbox.decided") {
      return null;
    }
    const decoded = decodeDecided(noticeMessage.payload);
    if (decoded._tag === "None") return null;
    const notice = decoded.value;
    // Dismiss closes the item without waking any Bot.
    if (notice.decision.kind === "dismissed") return null;
    const payloadDecoded = decodeInboxPayload(notice.message.payload);
    if (payloadDecoded._tag === "None") return null;
    const payload = payloadDecoded.value;

    let targetBotId: BotId | null = null;
    if (payload.task !== undefined) {
      targetBotId = payload.task.executorBotId;
    } else if (notice.message.source.kind === "bot_run") {
      // Legacy bots with an explicit refresh.inbox.decided topic subscription are
      // already woken by topicTriggers; skip here to prevent a duplicate Run.
      if (yield* hasExplicitDecidedTopicRule(sql, notice.message.source.botId)) {
        return null;
      }
      targetBotId = notice.message.source.botId;
    } else if (notice.message.source.kind === "thread") {
      targetBotId = yield* resolveThreadOwnerBotId(sql, notice.message.source.threadId);
    }

    if (targetBotId === null) return null;

    return {
      botId: targetBotId,
      dedupeKey: `inbox-decision:${notice.message.id}`,
      input: formatDecisionWakeInput(notice, payload),
    } satisfies InboxDecisionWakeTarget;
  },
);

export const runInboxDecisionWakes = Effect.fn("InboxDecisionWake.runInboxDecisionWakes")(
  function* (
    sql: BotDatabase["Service"],
    bus: Pick<TopicBus["Service"], "commits" | "read">,
    requestWake: (
      request: Omit<WakeRequest, "now">,
    ) => Effect.Effect<WakeTicket | undefined, BotNotFoundError>,
  ) {
    const drain = Effect.gen(function* () {
      const [cursor] = yield* sql<{ readonly seq: number }>`
        SELECT seq FROM inbox_decision_wake_cursor
      `.pipe(Effect.orDie);
      let afterSeq = cursor!.seq;
      while (true) {
        const batch = yield* bus.read("refresh.inbox.decided", { afterSeq, limit: 128 });
        if (batch.length === 0) break;
        for (const noticeMessage of batch) {
          const target = yield* resolveInboxDecisionWake(sql, noticeMessage);
          if (target !== null) {
            const trigger: BotRunTrigger = {
              kind: "topic",
              topic: "refresh.inbox.decided",
              messageId: noticeMessage.id,
              seq: noticeMessage.seq,
            };
            yield* requestWake({
              botId: target.botId,
              trigger,
              input: target.input,
              dedupeKey: target.dedupeKey,
            }).pipe(
              Effect.catchTags({
                BotNotFoundError: () => Effect.void,
              }),
            );
          }
          // Advance only after the wake is queued; a replay after a crash is deduplicated there.
          afterSeq = noticeMessage.seq;
          yield* sql`UPDATE inbox_decision_wake_cursor SET seq = ${afterSeq}`.pipe(Effect.orDie);
        }
        if (batch.length < 128) break;
      }
    }).pipe(
      Effect.sandbox,
      Effect.retry({ schedule: Schedule.exponential("1 second"), times: 10 }),
      // The cursor has not moved, so the next commit or restart picks the decision up again.
      Effect.catch((cause) => Effect.logError("Inbox decision wake failed", cause)),
    );

    yield* bus.commits.pipe(
      Stream.mapEffect(() => drain),
      Stream.runDrain,
    );
  },
);
