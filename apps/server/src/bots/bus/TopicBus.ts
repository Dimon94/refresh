// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 fingerprints canonical JSON at the persistence boundary.
import * as NodeCrypto from "node:crypto";

import {
  ActivityPayload,
  BotRunEndedError,
  BotRunNotFoundError,
  InboxPayload,
  MessageSource,
  PayloadInvalidError,
  TopicNotAllowedError,
  type ActivityUndoneNotification,
  type BotId,
  type BotRunId,
  type BotRunEndedNotification,
  type EmitInput,
  type InboxDecidedNotification,
  type TopicPage,
} from "@t3tools/contracts/bots";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { BotDatabase } from "../BotDatabase.ts";

const topicName = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/;
export const isTopicName = (topic: string) => topicName.test(topic);
const payloadLimit = 64 * 1024;
const hostInboxFields = ["proposerBotId", "proposerName"] as const;
const routedInboxFields = ["anchorThreadId", "targetBotId"] as const;
const isJson = Schema.is(Schema.Json);
const isActivity = Schema.is(ActivityPayload);
const isInbox = Schema.is(InboxPayload);
const isPayloadError = Schema.is(PayloadInvalidError);
const sourceCodec = Schema.fromJsonString(MessageSource);
const encodeSource = Schema.encodeSync(sourceCodec);
const decodeSource = Schema.decodeSync(sourceCodec);
const decodeAllowedTopics = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodePayload = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

export interface MessageRow {
  readonly seq: number;
  readonly id: string;
  readonly topic: string;
  readonly source_json: string;
  readonly dedupe_key: string;
  readonly payload_json: string;
  readonly created_at: string;
}

export const toMessage = (row: MessageRow) => ({
  id: row.id,
  seq: row.seq,
  topic: row.topic,
  source: decodeSource(row.source_json),
  dedupeKey: row.dedupe_key,
  payload: decodePayload(row.payload_json),
  createdAt: row.created_at,
});

const sourceKey = (source: MessageSource) => {
  switch (source.kind) {
    case "bot_run":
      return `bot_run:${source.botRunId}`;
    case "thread":
      return `thread:${source.threadId}`;
    case "plugin":
      return `plugin:${source.pluginId}`;
    case "host":
    case "user":
      return source.kind;
  }
};

export const readBySource = Effect.fn("TopicBus.readBySource")(function* (
  topic: string,
  source: MessageSource,
  limit: number,
  dedupeKey?: string,
) {
  const sql = yield* BotDatabase;
  const rows = yield* sql<MessageRow>`
    SELECT * FROM topic_messages WHERE source_key = ${sourceKey(source)} AND topic = ${topic}
      ${dedupeKey === undefined ? sql`` : sql`AND dedupe_key = ${dedupeKey}`}
    ORDER BY seq LIMIT ${limit}
  `.pipe(Effect.orDie);
  return rows.map(toMessage);
});

const encodePayload = (topic: string, payload: unknown) => {
  if (!isJson(payload)) {
    throw new PayloadInvalidError({ message: "The topic payload must be JSON." });
  }
  if (
    (topic === "refresh.activity" && !isActivity(payload)) ||
    (topic === "refresh.inbox" && !isInbox(payload))
  ) {
    throw new PayloadInvalidError({ message: `Invalid payload for ${topic}.` });
  }
  const json = stableStringify(payload);
  if (Buffer.byteLength(json, "utf8") > payloadLimit) {
    throw new PayloadInvalidError({ message: "The topic payload exceeds 64 KB." });
  }
  return json;
};

interface RunIdentity {
  readonly id: BotRunId;
  readonly bot_id: BotId;
}

export const resolveEmitSource = Effect.fn("TopicBus.resolveEmitSource")(function* (input: {
  readonly runId?: BotRunId;
  readonly threadId?: ThreadId;
  readonly callerThreadId?: ThreadId;
}): Effect.fn.Return<MessageSource, BotRunNotFoundError, BotDatabase> {
  const sql = yield* BotDatabase;
  const threadId = input.callerThreadId ?? input.threadId;
  if (input.runId !== undefined) {
    const [run] = yield* sql<RunIdentity>`
      SELECT id, bot_id FROM bot_runs WHERE id = ${input.runId}
        AND (${input.callerThreadId ?? null} IS NULL OR thread_id = ${input.callerThreadId ?? null})
    `.pipe(Effect.orDie);
    if (run === undefined) {
      return yield* new BotRunNotFoundError({ botRunId: input.runId });
    }
    return { kind: "bot_run", botRunId: run.id, botId: run.bot_id };
  }
  if (threadId === undefined) return { kind: "user" };

  const [run] = yield* sql<RunIdentity>`
    SELECT id, bot_id FROM bot_runs WHERE thread_id = ${threadId}
  `.pipe(Effect.orDie);
  return run === undefined
    ? { kind: "thread", threadId }
    : { kind: "bot_run", botRunId: run.id, botId: run.bot_id };
});

const canSupersede = (publisher: MessageSource, target: MessageSource) => {
  if (publisher.kind === "host" || publisher.kind === "user") return true;
  if (target.kind !== publisher.kind) return false;
  if (publisher.kind === "plugin" && target.kind === "plugin")
    return publisher.pluginId === target.pluginId;
  if (publisher.kind === "bot_run" && target.kind === "bot_run")
    return publisher.botId === target.botId;
  if (publisher.kind === "thread" && target.kind === "thread")
    return publisher.threadId === target.threadId;
  return false;
};

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  // The stream reads committed rows by cursor, so one wake-up can cover several commits.
  const committed = yield* PubSub.sliding<void>(1);

  const persistRecord = Effect.fn("TopicBus.persistRecord")(function* (
    source: MessageSource,
    topic: string,
    payload: string,
    dedupeKey: string,
    createdAt?: string,
  ) {
    const at =
      createdAt ?? (yield* DateTime.nowAsDate.pipe(Effect.map((now) => now.toISOString())));
    const key = sourceKey(source);
    const [inserted] = yield* sql<MessageRow>`
      INSERT INTO topic_messages (id, topic, source_key, source_json, dedupe_key, payload_json, created_at)
      VALUES (${NodeCrypto.randomUUID()}, ${topic}, ${key}, ${encodeSource(source)}, ${dedupeKey}, ${payload}, ${at})
      ON CONFLICT (source_key, topic, dedupe_key) DO NOTHING
      RETURNING *
    `;
    let existing: MessageRow | undefined;
    if (inserted === undefined) {
      [existing] = yield* sql<MessageRow>`
        SELECT * FROM topic_messages
        WHERE source_key = ${key} AND topic = ${topic} AND dedupe_key = ${dedupeKey}
      `;
    }
    return { inserted, existing };
  });

  const persistMessage = Effect.fn("TopicBus.persistMessage")(function* (
    source: MessageSource,
    topic: string,
    payload: string,
    dedupeKey: string,
    scope?: "bot",
    supersede?: readonly string[],
  ) {
    const persist = Effect.gen(function* () {
      if (source.kind === "bot_run") {
        const [bot] = yield* sql<{
          readonly allowed_topics_json: string;
          readonly run_status: string | null;
        }>`
          SELECT allowed_topics_json,
            (SELECT status FROM bot_runs WHERE id = ${source.botRunId}) AS run_status
          FROM bots WHERE id = ${source.botId}
        `;
        if (bot !== undefined && bot.run_status !== null && bot.run_status !== "running") {
          return yield* new BotRunEndedError({ botRunId: source.botRunId });
        }
        if (bot === undefined || !decodeAllowedTopics(bot.allowed_topics_json).includes(topic)) {
          return yield* new TopicNotAllowedError({ topic });
        }
        if (scope === "bot") {
          const [prior] = yield* sql<MessageRow>`
            SELECT * FROM topic_messages WHERE topic=${topic} AND dedupe_key=${dedupeKey}
              AND json_extract(source_json,'$.kind')='bot_run'
              AND json_extract(source_json,'$.botId')=${source.botId} ORDER BY seq LIMIT 1`;
          if (prior) return { message: toMessage(prior), duplicate: true };
        }
      }
      const createdAt = yield* DateTime.nowAsDate.pipe(Effect.map((now) => now.toISOString()));
      const { inserted, existing } = yield* persistRecord(
        source,
        topic,
        payload,
        dedupeKey,
        createdAt,
      );
      if (inserted === undefined) {
        if (existing === undefined) {
          return yield* Effect.die(
            new Error("Topic deduplication did not find the existing message."),
          );
        }
        return { message: toMessage(existing), duplicate: true };
      }
      if (source.kind === "bot_run") {
        yield* sql`
          UPDATE bot_runs SET output_count = output_count + 1 WHERE id = ${source.botRunId}
        `;
      }
      if (supersede !== undefined && topic === "refresh.inbox") {
        for (const prefixKey of supersede) {
          if (prefixKey === dedupeKey) continue;
          const prefix = prefixKey.replace(/[%_\\]/g, (c) => "\\" + c) + "%";
          const targets = yield* sql<MessageRow>`
            SELECT m.* FROM topic_messages AS m
            LEFT JOIN desk_decisions AS d ON d.message_id = m.id
            WHERE m.topic = ${topic} AND m.dedupe_key LIKE ${prefix} ESCAPE '\\'
              AND m.id <> ${inserted.id} AND d.message_id IS NULL
          `;
          for (const target of targets) {
            const targetSource = decodeSource(target.source_json);
            if (!canSupersede(source, targetSource)) continue;
            yield* sql`
              INSERT INTO desk_decisions (message_id, kind, at, reason, reason_code)
              VALUES (${target.id}, 'dismissed', ${createdAt}, NULL, NULL)
            `;
            const item = {
              message: toMessage(target),
              decision: { kind: "dismissed" as const, at: createdAt },
            };
            yield* persistRecord(
              { kind: "host" },
              "refresh.inbox.decided",
              stableStringify(item),
              target.id,
            );
          }
        }
      }
      yield* sql.afterCommit(PubSub.publish(committed, undefined).pipe(Effect.asVoid));
      return { message: toMessage(inserted), duplicate: false };
    });
    return yield* sql.withTransaction(persist).pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  const emit = Effect.fn("TopicBus.emit")(function* (source: MessageSource, input: EmitInput) {
    const { topic } = input;
    if (
      !isTopicName(topic) ||
      (source.kind !== "host" &&
        topic.startsWith("refresh.") &&
        topic !== "refresh.activity" &&
        topic !== "refresh.inbox")
    ) {
      return yield* new TopicNotAllowedError({ topic });
    }

    if (
      input.dedupeScope === "bot" &&
      (source.kind !== "bot_run" || topic !== "refresh.inbox" || !input.dedupeKey?.trim())
    )
      return yield* new PayloadInvalidError({
        message: "Bot scope requires an Inbox item from a Bot Run with a dedupe key.",
      });
    if (topic === "refresh.inbox") {
      if (
        source.kind !== "host" &&
        hostInboxFields.some((field) => Predicate.hasProperty(input.payload, field))
      ) {
        return yield* new PayloadInvalidError({
          message: "Only the host may set Inbox proposer fields.",
        });
      }
      if (
        source.kind !== "host" &&
        source.kind !== "plugin" &&
        routedInboxFields.some((field) => Predicate.hasProperty(input.payload, field))
      ) {
        return yield* new PayloadInvalidError({
          message: "Only the host or a plugin may route an Inbox item.",
        });
      }
    }
    const payload = yield* Effect.try({
      try: () => encodePayload(topic, input.payload),
      catch: (error) =>
        isPayloadError(error)
          ? error
          : new PayloadInvalidError({ message: "The topic payload must be JSON." }),
    });
    if (input.supersede !== undefined && topic !== "refresh.inbox")
      return yield* new PayloadInvalidError({
        message: "Supersede only applies to refresh.inbox items.",
      });
    const dedupeKey =
      input.dedupeKey ?? NodeCrypto.createHash("sha256").update(payload).digest("hex");
    return yield* persistMessage(
      source,
      topic,
      payload,
      dedupeKey,
      input.dedupeScope,
      input.supersede,
    );
  });

  // Desk notifications include the full accepted message and can exceed the emit limit.
  const notifyDesk = (
    topic: "refresh.activity.undone" | "refresh.inbox.decided",
    item: ActivityUndoneNotification | InboxDecidedNotification,
  ) =>
    persistMessage({ kind: "host" }, topic, stableStringify(item), item.message.id).pipe(
      Effect.orDie,
      Effect.asVoid,
    );

  const notifyActivityUndone = Effect.fn("TopicBus.notifyActivityUndone")(
    (item: ActivityUndoneNotification) => notifyDesk("refresh.activity.undone", item),
  );

  const notifyInboxDecided = Effect.fn("TopicBus.notifyInboxDecided")(
    (item: InboxDecidedNotification) => notifyDesk("refresh.inbox.decided", item),
  );

  const read = Effect.fn("TopicBus.read")(function* (topic: string, page: TopicPage) {
    const rows = yield* sql<MessageRow>`
      SELECT * FROM topic_messages
      WHERE topic = ${topic} AND seq > ${page.afterSeq ?? 0}
      ORDER BY seq LIMIT ${page.limit}
    `.pipe(Effect.orDie);
    return rows.map(toMessage);
  });

  const subscribe = (topic: string, onReady?: Effect.Effect<void>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(committed);
        // Attach before recording the cursor so commits after the snapshot cannot be missed.
        const [watermark] = yield* sql<{ readonly seq: number }>`
          SELECT COALESCE(MAX(seq), 0) AS seq FROM topic_messages WHERE topic = ${topic}
        `.pipe(Effect.orDie);
        if (onReady) yield* onReady;
        let afterSeq = watermark?.seq ?? 0;
        const limit = 128;
        return Stream.fromSubscription(subscription).pipe(
          Stream.flatMap(() =>
            Stream.paginate(afterSeq, (cursor) =>
              read(topic, { afterSeq: cursor, limit }).pipe(
                Effect.map((batch) => {
                  afterSeq = batch.at(-1)?.seq ?? cursor;
                  return [
                    batch,
                    batch.length === limit ? Option.some(afterSeq) : Option.none(),
                  ] as const;
                }),
              ),
            ),
          ),
        );
      }),
    );

  const notifyRunEnded = Effect.fn("TopicBus.notifyRunEnded")((item: BotRunEndedNotification) =>
    persistMessage(
      { kind: "host" },
      "refresh.bot.run.ended",
      stableStringify(item),
      item.runId,
    ).pipe(Effect.orDie, Effect.asVoid),
  );
  const readRunEnded = Effect.fn("TopicBus.readRunEnded")(function* (id: BotRunId) {
    const [message] = yield* readBySource("refresh.bot.run.ended", { kind: "host" }, 1, id).pipe(
      Effect.provideService(BotDatabase, sql),
    );
    return message;
  });
  const commits = Stream.unwrap(
    Effect.map(PubSub.subscribe(committed), (subscription) =>
      Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription)),
    ),
  );
  const activityRevision = () =>
    commits.pipe(
      Stream.mapEffect(() =>
        sql<{ readonly seq: number }>`
              SELECT MAX(
                COALESCE((SELECT MAX(seq) FROM topic_messages WHERE topic = 'refresh.activity'), 0),
                COALESCE((SELECT MAX(seq) FROM topic_messages WHERE topic = 'refresh.activity.undone'), 0)
              ) AS seq
            `.pipe(
          Effect.orDie,
          Effect.map(([row]) => row!.seq),
        ),
      ),
      Stream.changes,
    );

  return {
    commits,
    notifyRunEnded,
    readRunEnded,
    emit,
    read,
    subscribe,
    activityRevision,
    notifyActivityUndone,
    notifyInboxDecided,
  };
});
