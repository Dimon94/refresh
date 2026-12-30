import {
  AlreadyDecidedError,
  InboxPayload,
  MessageSource,
  ReasonRequiredError,
  TopicMessage,
  type DecideInboxInput,
  type DeskPage,
  type InboxItem,
  type InboxRejectionCode,
  type InboxSource,
  type InboxState,
} from "@t3tools/contracts/bots";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { BotBoardChanges, BotDatabase } from "../BotDatabase.ts";
import { TopicBus } from "../contract/services.ts";

const inbox = "refresh.inbox";
const presetReasons: Record<Exclude<InboxRejectionCode, "other">, string> = {
  wrong_timing: "Not right now",
  insufficient_basis: "Insufficient basis",
  risk_too_high: "Risk or cost too high",
  out_of_scope: "Out of scope",
};
const decodeMessage = Schema.decodeUnknownSync(TopicMessage);
const decodeSource = Schema.decodeSync(Schema.fromJsonString(MessageSource));
const decodeInboxPayloadJson = Schema.decodeUnknownOption(Schema.fromJsonString(InboxPayload));

export class CanReadInboxSourceThread extends Context.Reference<boolean>(
  "t3/bots/CanReadInboxSourceThread",
  { defaultValue: () => true },
) {}

interface MessageRow {
  readonly id: string;
  readonly seq: number;
  readonly topic: string;
  readonly source_json: string;
  readonly dedupe_key: string;
  readonly payload_json: string;
  readonly created_at: string;
}

type DecisionRow = { readonly reason_code: InboxRejectionCode | null } & (
  | { readonly kind: "adopted" | "dismissed"; readonly at: string; readonly reason: null }
  | { readonly kind: "rejected"; readonly at: string; readonly reason: string }
  | { readonly kind: null; readonly at: null; readonly reason: null }
);

type InboxRow = MessageRow & DecisionRow & { readonly proposer_name: string | null };

const toMessage = (row: MessageRow) =>
  decodeMessage({
    id: row.id,
    seq: row.seq,
    topic: row.topic,
    source: decodeSource(row.source_json),
    dedupeKey: row.dedupe_key,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at,
  });

const toInboxItem = (row: InboxRow): InboxItem => ({
  message: toMessage(row),
  decision:
    row.kind === null
      ? null
      : row.kind === "rejected"
        ? {
            kind: row.kind,
            reason: row.reason,
            at: row.at,
            ...(row.reason_code === null ? {} : { reasonCode: row.reason_code }),
          }
        : { kind: row.kind, at: row.at },
  ...(row.proposer_name === null ? {} : { proposerName: row.proposer_name }),
});

const proposerName = (sql: BotDatabase["Service"]) => sql`
  CASE json_extract(m.source_json, '$.kind')
    WHEN 'bot_run' THEN (
      SELECT b.name FROM bots b
      WHERE b.id = json_extract(m.source_json, '$.botId')
      LIMIT 1
    )
    WHEN 'thread' THEN COALESCE(
      (
        SELECT b.name FROM bots b
        WHERE b.conversation_thread_id = json_extract(m.source_json, '$.threadId')
        LIMIT 1
      ),
      (
        SELECT b.name FROM bot_thread_links l
        JOIN bots b ON b.id = l.bot_id
        WHERE l.thread_id = json_extract(m.source_json, '$.threadId')
          AND l.relation = 'conversation'
        LIMIT 1
      )
    )
    WHEN 'host' THEN (
      SELECT b.name FROM bots b
      WHERE b.id = json_extract(m.source_json, '$.run.botId')
      LIMIT 1
    )
  END
`;

export const listInbox = Effect.fn("BuiltInDesk.listInbox")(function* (
  state: InboxState,
  page: DeskPage,
) {
  const sql = yield* BotDatabase;
  const rows = yield* sql<InboxRow>`
      SELECT m.*, d.kind, d.at, d.reason, d.reason_code,
        ${proposerName(sql)} AS proposer_name
      FROM topic_messages AS m LEFT JOIN desk_decisions AS d ON d.message_id = m.id
      WHERE m.topic = ${inbox} AND (d.kind IS NULL) = ${state === "pending" ? 1 : 0}
        AND m.seq < ${page.beforeSeq ?? Number.MAX_SAFE_INTEGER}
      ORDER BY m.seq DESC LIMIT ${page.limit}
    `.pipe(Effect.orDie);
  return rows.map(toInboxItem);
});

export const listInboxForThread = Effect.fn("BuiltInDesk.listInboxForThread")(function* (
  threadId: ThreadId,
) {
  const sql = yield* BotDatabase;
  const rows = yield* sql<InboxRow>`
      SELECT m.*, d.kind, d.at, d.reason, d.reason_code,
        ${proposerName(sql)} AS proposer_name
      FROM topic_messages AS m LEFT JOIN desk_decisions AS d ON d.message_id = m.id
      WHERE m.topic = ${inbox}
        AND (
          json_extract(m.payload_json, '$.anchorThreadId') = ${threadId}
          OR (
            json_extract(m.payload_json, '$.anchorThreadId') IS NULL
            AND (
              (
                json_extract(m.payload_json, '$.targetBotId') IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM bots b
                  WHERE b.id = json_extract(m.payload_json, '$.targetBotId')
                    AND b.conversation_thread_id = ${threadId}
                )
              )
              OR (
                json_extract(m.source_json, '$.kind') = 'thread'
                AND json_extract(m.source_json, '$.threadId') = ${threadId}
              )
              OR (
                json_extract(m.source_json, '$.kind') = 'bot_run'
                AND (
                  EXISTS (
                    SELECT 1 FROM bots b
                    WHERE b.id = json_extract(m.source_json, '$.botId')
                      AND b.conversation_thread_id = ${threadId}
                  )
                  OR EXISTS (
                    SELECT 1 FROM bot_runs r
                    WHERE r.id = json_extract(m.source_json, '$.botRunId')
                      AND r.thread_id = ${threadId}
                  )
                )
              )
              OR (
                json_extract(m.source_json, '$.kind') = 'host'
                AND EXISTS (
                  SELECT 1 FROM bots b
                  WHERE b.id = json_extract(m.source_json, '$.run.botId')
                    AND b.conversation_thread_id = ${threadId}
                )
              )
              OR EXISTS (
                SELECT 1 FROM bot_board_items bi
                JOIN bots b ON b.id = bi.bot_id
                WHERE bi.linked_inbox_id = m.id
                  AND b.conversation_thread_id = ${threadId}
              )
            )
          )
        )
      ORDER BY m.seq ASC
    `.pipe(Effect.orDie);
  return rows.map(toInboxItem);
});

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  const bus = yield* TopicBus;
  const threads = yield* ThreadManagementService;
  const decisions = yield* PubSub.sliding<void>(1);
  const boardChanges = yield* Effect.serviceOption(BotBoardChanges);

  const decide = Effect.fn("BuiltInDesk.decide")(function* (
    messageId: string,
    input: DecideInboxInput,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<MessageRow & { kind: string | null }>`
          SELECT m.*, d.kind FROM topic_messages AS m
          LEFT JOIN desk_decisions AS d ON d.message_id = m.id
          WHERE m.id = ${messageId} AND m.topic = ${inbox}
        `;
          if (row === undefined)
            return yield* Effect.die(new Error("Inbox message was not found."));
          if (row.kind !== null) return yield* new AlreadyDecidedError({ messageId });
          const reasonCode = input.kind === "rejected" ? input.reasonCode : undefined;
          const reason =
            input.kind === "rejected"
              ? input.reason.trim() ||
                (reasonCode !== undefined && reasonCode !== "other"
                  ? presetReasons[reasonCode]
                  : "")
              : null;
          if (reason === "") return yield* new ReasonRequiredError({ messageId });

          const at = DateTime.formatIso(yield* DateTime.now);
          const decision =
            input.kind === "dismissed"
              ? ({ kind: "dismissed", at } as const)
              : input.kind === "adopted"
                ? ({ kind: "adopted", at } as const)
                : ({
                    kind: "rejected",
                    at,
                    reason: reason ?? "",
                    ...(reasonCode === undefined ? {} : { reasonCode }),
                  } as const);
          yield* sql`
          INSERT INTO desk_decisions (message_id, kind, at, reason, reason_code)
          VALUES (${messageId}, ${decision.kind}, ${at}, ${reason}, ${reasonCode ?? null})
        `;
          const item = { message: toMessage(row), decision };
          yield* bus.notifyInboxDecided(item);
          yield* sql.afterCommit(PubSub.publish(decisions, undefined).pipe(Effect.asVoid));
          return item;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  const countPending = Effect.fn("BuiltInDesk.countPending")(function* () {
    const [row] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM topic_messages AS m
      LEFT JOIN desk_decisions AS d ON d.message_id = m.id
      WHERE m.topic = ${inbox} AND d.message_id IS NULL
    `.pipe(Effect.orDie);
    return row!.count;
  });

  const pendingInboxCount = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(decisions);
        return Stream.merge(
          Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription)),
          bus.subscribe(inbox).pipe(Stream.as(undefined)),
        ).pipe(Stream.mapEffect(countPending), Stream.changes);
      }),
    );

  const subscribeThreadInbox = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const decisionSub = yield* PubSub.subscribe(decisions);
        const boardEvents = Option.isSome(boardChanges)
          ? Stream.fromSubscription(yield* PubSub.subscribe(boardChanges.value)).pipe(
              Stream.as(undefined),
            )
          : Stream.empty;
        const busReady = yield* Deferred.make<void>();
        const busEvents = bus
          .subscribe(inbox, Deferred.succeed(busReady, undefined).pipe(Effect.asVoid))
          .pipe(Stream.as(undefined));
        const streams: Array<Stream.Stream<void>> = [
          Stream.fromEffect(Deferred.await(busReady)),
          Stream.fromSubscription(decisionSub),
          busEvents,
          boardEvents,
        ];
        return Stream.mergeAll(streams, { concurrency: "unbounded" }).pipe(
          Stream.mapEffect(() =>
            listInboxForThread(threadId).pipe(Effect.provideService(BotDatabase, sql)),
          ),
        );
      }),
    );

  const sourceOf = Effect.fn("BuiltInDesk.sourceOf")(function* (
    messageId: string,
  ): Effect.fn.Return<InboxSource> {
    if (!(yield* CanReadInboxSourceThread)) return { kind: "forbidden" };
    const [row] = yield* sql<{
      readonly source_json: string;
      readonly payload_json: string;
    }>`
      SELECT source_json, payload_json FROM topic_messages WHERE id = ${messageId} AND topic = ${inbox}
    `.pipe(Effect.orDie);
    if (row === undefined) return { kind: "none" };
    const source = decodeSource(row.source_json);
    const decodedPayload = decodeInboxPayloadJson(row.payload_json);
    const payload = decodedPayload._tag === "Some" ? decodedPayload.value : undefined;

    let threadId: ThreadId | null = payload?.anchorThreadId ?? null;

    if (threadId === null && payload?.targetBotId !== undefined) {
      const [bot] = yield* sql<{ readonly conversation_thread_id: ThreadId | null }>`
        SELECT conversation_thread_id FROM bots WHERE id = ${payload.targetBotId}
      `.pipe(Effect.orDie);
      threadId = bot?.conversation_thread_id ?? null;
    }

    if (threadId === null && source.kind === "thread") {
      threadId = source.threadId;
    }

    if (threadId === null && source.kind === "bot_run") {
      const [bot] = yield* sql<{ readonly conversation_thread_id: ThreadId | null }>`
        SELECT conversation_thread_id FROM bots WHERE id = ${source.botId}
      `.pipe(Effect.orDie);
      threadId = bot?.conversation_thread_id ?? null;
      if (threadId === null) {
        const [run] = yield* sql<{ readonly thread_id: ThreadId | null }>`
          SELECT thread_id FROM bot_runs WHERE id = ${source.botRunId}
        `.pipe(Effect.orDie);
        threadId = run?.thread_id ?? null;
      }
    }

    if (threadId === null && source.kind === "host" && source.run !== undefined) {
      const [bot] = yield* sql<{ readonly conversation_thread_id: ThreadId | null }>`
        SELECT conversation_thread_id FROM bots WHERE id = ${source.run.botId}
      `.pipe(Effect.orDie);
      threadId = bot?.conversation_thread_id ?? null;
    }

    if (threadId === null) {
      const [linked] = yield* sql<{ readonly conversation_thread_id: ThreadId | null }>`
        SELECT b.conversation_thread_id FROM bot_board_items bi
        JOIN bots b ON b.id = bi.bot_id
        WHERE bi.linked_inbox_id = ${messageId}
          AND b.conversation_thread_id IS NOT NULL
        LIMIT 1
      `.pipe(Effect.orDie);
      threadId = linked?.conversation_thread_id ?? null;
    }

    if (threadId === null) return { kind: "none" };
    const titles = yield* threads.getThreadTitles([threadId]).pipe(Effect.orDie);
    return Object.hasOwn(titles, threadId) ? { kind: "thread", threadId } : { kind: "deleted" };
  });

  return {
    listInbox: (state: InboxState, page: DeskPage) =>
      listInbox(state, page).pipe(Effect.provideService(BotDatabase, sql)),
    listInboxForThread: (threadId: ThreadId) =>
      listInboxForThread(threadId).pipe(Effect.provideService(BotDatabase, sql)),
    subscribeThreadInbox,
    decide,
    pendingInboxCount,
    sourceOf,
  };
});
