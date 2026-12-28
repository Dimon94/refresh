import {
  InboxDecidedNotification,
  InboxPayload,
  type BotId,
  type BotNotFoundError,
  type BotRunId,
  type BotRunTrigger,
  type TopicMessage,
} from "@t3tools/contracts/bots";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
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

interface OriginContext {
  readonly botRunId?: BotRunId;
  readonly threadId?: ThreadId | null;
}

const formatDecisionWakeInput = (
  notice: InboxDecidedNotification,
  payload: InboxPayload,
  origin: OriginContext,
): string => {
  const decisionLines =
    notice.decision.kind === "adopted"
      ? ["Human decision: ADOPTED"]
      : notice.decision.kind === "rejected"
        ? [
            "Human decision: REJECTED",
            `Rejection reason: ${notice.decision.reason}${
              notice.decision.reasonCode ? ` (${notice.decision.reasonCode})` : ""
            }`,
          ]
        : ["Human decision: DISMISSED"];

  const originLines = [
    ...(origin.botRunId !== undefined ? [`Origin Bot Run ID: ${origin.botRunId}`] : []),
    ...(origin.threadId !== undefined && origin.threadId !== null
      ? [`Origin Thread ID: ${origin.threadId}`]
      : []),
  ];

  return [
    ...decisionLines,
    `Inbox Item ID: ${notice.message.id}`,
    `Dedupe Key: ${notice.message.dedupeKey}`,
    ...originLines,
    `Title: ${payload.title}`,
    `Detail: ${payload.detail}`,
    `Basis: ${payload.basis}`,
    `Proposed action: ${payload.proposedAction}`,
    "",
    notice.decision.kind === "adopted"
      ? "Resume and proceed according to the adopted decision above."
      : "Resume and adjust or stop according to the human rejection reason above.",
  ].join("\n");
};

const isEnabledBot = Effect.fn("InboxDecisionWake.isEnabledBot")(function* (
  sql: BotDatabase["Service"],
  botId: BotId,
) {
  const [row] = yield* sql<{ readonly id: BotId }>`
    SELECT id FROM bots WHERE id = ${botId} AND status = 'enabled' LIMIT 1
  `;
  return row !== undefined;
}, Effect.orDie);

const resolveRunThreadId = Effect.fn("InboxDecisionWake.resolveRunThreadId")(function* (
  sql: BotDatabase["Service"],
  botRunId: BotRunId,
) {
  const [row] = yield* sql<{ readonly thread_id: ThreadId | null }>`
    SELECT thread_id FROM bot_runs WHERE id = ${botRunId} LIMIT 1
  `;
  return row?.thread_id ?? null;
}, Effect.orDie);

const resolveThreadOwnerBotId = Effect.fn("InboxDecisionWake.resolveThreadOwnerBotId")(function* (
  sql: BotDatabase["Service"],
  threadId: ThreadId,
) {
  const [direct] = yield* sql<{ readonly id: BotId }>`
    SELECT id FROM bots WHERE conversation_thread_id = ${threadId} AND status = 'enabled' LIMIT 1
  `;
  if (direct !== undefined) return direct.id;
  const [linked] = yield* sql<{ readonly bot_id: BotId }>`
    SELECT l.bot_id FROM bot_thread_links l
    JOIN bots b ON b.id = l.bot_id
    WHERE l.thread_id = ${threadId} AND l.relation = 'conversation' AND b.status = 'enabled'
    LIMIT 1
  `;
  if (linked !== undefined) return linked.bot_id;
  const [run] = yield* sql<{ readonly bot_id: BotId }>`
    SELECT r.bot_id FROM bot_runs r
    JOIN bots b ON b.id = r.bot_id
    WHERE r.thread_id = ${threadId} AND b.status = 'enabled'
    LIMIT 1
  `;
  if (run !== undefined) return run.bot_id;
  const [groupMember] = yield* sql<{ readonly bot_id: BotId }>`
    SELECT m.bot_id FROM bot_group_members m
    JOIN bots b ON b.id = m.bot_id
    WHERE m.thread_id = ${threadId} AND b.status = 'enabled'
    LIMIT 1
  `;
  return groupMember?.bot_id ?? null;
}, Effect.orDie);

const hasExplicitDecidedTopicRule = Effect.fn("InboxDecisionWake.hasExplicitDecidedTopicRule")(
  function* (sql: BotDatabase["Service"], botId: BotId) {
    const [rule] = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM bot_topic_rules
      WHERE bot_id = ${botId} AND 'refresh.inbox.decided' GLOB topic
      LIMIT 1
    `;
    return rule !== undefined;
  },
  Effect.orDie,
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
    let origin: OriginContext = {};

    if (notice.message.source.kind === "bot_run") {
      if (!(yield* isEnabledBot(sql, notice.message.source.botId))) {
        return null;
      }
      // Bots with an explicit refresh.inbox.decided topic subscription are already
      // woken by topicTriggers; skip here to avoid a duplicate Run.
      if (yield* hasExplicitDecidedTopicRule(sql, notice.message.source.botId)) {
        return null;
      }
      targetBotId = notice.message.source.botId;
      origin = {
        botRunId: notice.message.source.botRunId,
        threadId: yield* resolveRunThreadId(sql, notice.message.source.botRunId),
      };
    } else if (notice.message.source.kind === "thread") {
      targetBotId = yield* resolveThreadOwnerBotId(sql, notice.message.source.threadId);
      origin = { threadId: notice.message.source.threadId };
    }

    if (targetBotId === null) return null;

    return {
      botId: targetBotId,
      dedupeKey: `inbox-decision:${notice.message.id}`,
      input: formatDecisionWakeInput(notice, payload, origin),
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
        SELECT seq FROM inbox_decision_wake_cursor WHERE id = 1
      `.pipe(Effect.orDie);
      let afterSeq = cursor?.seq ?? 0;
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
          // Advance only after queuing; a replay after a crash is deduplicated by dedupeKey.
          afterSeq = noticeMessage.seq;
          yield* sql`UPDATE inbox_decision_wake_cursor SET seq = ${afterSeq} WHERE id = 1`.pipe(
            Effect.orDie,
          );
        }
        if (batch.length < 128) break;
      }
    }).pipe(Effect.catchCause((cause) => Effect.logError("Inbox decision wake failed", cause)));

    yield* bus.commits.pipe(
      Stream.mapEffect(() => drain),
      Stream.runDrain,
    );
  },
);
