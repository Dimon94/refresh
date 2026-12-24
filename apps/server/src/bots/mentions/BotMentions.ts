import {
  type BotId,
  BotMention,
  type BotMentionErrorCode,
  BotMentionId,
  BotMentionNotFoundError,
  BotMentionRejectedError,
  BotNotFoundError,
  type RetryBotMentionInput,
  type SummonBotInput,
} from "@t3tools/contracts/bots";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { BotDatabase } from "../BotDatabase.ts";
import type { BotConversations } from "../contract/services.ts";
import { buildMentionPrompt } from "./mentionPrompt.ts";

const WAIT_SLICE_MS = 10 * 60 * 1000;

interface MentionRow {
  readonly id: string;
  readonly origin_thread_id: string;
  readonly after_message_id: string | null;
  readonly bot_id: string;
  readonly bot_name: string;
  readonly bot_avatar_json: string;
  readonly instruction: string;
  readonly prompt: string;
  readonly context_message_count: number;
  readonly context_truncated: number;
  readonly status: BotMention["status"];
  readonly attempt: number;
  readonly dm_thread_id: string | null;
  readonly dm_message_id: string;
  readonly dm_run_id: string | null;
  readonly reply_text: string | null;
  readonly error_code: string | null;
  readonly error_reason: string | null;
  readonly created_at: string;
  readonly completed_at: string | null;
}

const decodeMention = Schema.decodeUnknownSync(BotMention);
const toMention = (row: MentionRow): BotMention =>
  decodeMention({
    id: row.id,
    originThreadId: row.origin_thread_id,
    afterMessageId: row.after_message_id,
    botId: row.bot_id,
    botName: row.bot_name,
    botAvatar: JSON.parse(row.bot_avatar_json),
    instruction: row.instruction,
    contextMessageCount: row.context_message_count,
    contextTruncated: row.context_truncated === 1,
    status: row.status,
    attempt: row.attempt,
    dmThreadId: row.dm_thread_id,
    replyText: row.reply_text,
    errorCode: row.error_code,
    errorReason: row.error_reason,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  });

export const mentionDmMessageId = (mentionId: string, attempt: number) =>
  MessageId.make(`bot-mention:${mentionId}:${attempt}`);

export const make = Effect.fnUntraced(function* (conversations: BotConversations["Service"]) {
  const sql = yield* BotDatabase;
  const threads = yield* ThreadManagementService;
  const scope = yield* Effect.scope;
  const changes = yield* PubSub.unbounded<ThreadId>();
  const driving = new Set<string>();

  const readRow = (id: string) =>
    sql<MentionRow>`SELECT * FROM bot_mentions WHERE id = ${id}`.pipe(
      Effect.orDie,
      Effect.map((rows) => rows[0] ?? null),
    );

  const notify = (row: MentionRow) =>
    PubSub.publish(changes, ThreadId.make(row.origin_thread_id)).pipe(Effect.asVoid);

  const listThread = Effect.fn("BotMentions.listThread")(function* (threadId: ThreadId) {
    const rows = yield* sql<MentionRow>`
      SELECT * FROM bot_mentions WHERE origin_thread_id = ${threadId} ORDER BY created_at, id
    `.pipe(Effect.orDie);
    return rows.map(toMention);
  });

  const subscribeThread = (threadId: ThreadId): Stream.Stream<ReadonlyArray<BotMention>> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.succeed(threadId),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((changed) => changed === threadId),
          ),
        ).pipe(Stream.mapEffect(() => listThread(threadId)));
      }),
    );

  const finish = Effect.fnUntraced(function* (
    row: MentionRow,
    result:
      | { readonly reply: string }
      | { readonly code: BotMentionErrorCode; readonly reason: string | null },
  ) {
    const completedAt = DateTime.formatIso(yield* DateTime.now);
    const reply = "reply" in result ? result.reply : null;
    const code = "code" in result ? result.code : null;
    const reason = "reason" in result ? result.reason : null;
    yield* sql`
      UPDATE bot_mentions
      SET status = ${code === null ? "completed" : "failed"}, reply_text = ${reply},
        error_code = ${code}, error_reason = ${reason}, completed_at = ${completedAt}
      WHERE id = ${row.id} AND attempt = ${row.attempt} AND status IN ('queued', 'running')
    `.pipe(Effect.orDie);
    yield* notify(row);
  });

  const botUnavailableCode = Effect.fnUntraced(function* (botId: string) {
    const [bot] = yield* sql<{ status: string }>`
      SELECT status FROM bots WHERE id = ${botId}
    `.pipe(Effect.orDie);
    if (bot === undefined || bot.status === "deleted") return "bot_deleted" as const;
    return bot.status === "enabled" ? null : ("bot_disabled" as const);
  });

  /** A crash can land between the dispatch and our write; the receipt proves the DM exists. */
  const findDelivered = Effect.fnUntraced(function* (row: MentionRow) {
    if (row.dm_thread_id !== null) return ThreadId.make(row.dm_thread_id);
    if (!(yield* threads.hasAcceptedReceipt(CommandId.make(row.dm_message_id)))) return null;
    const links = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM bot_thread_links
      WHERE bot_id = ${row.bot_id} AND relation = 'conversation' ORDER BY at DESC
    `.pipe(Effect.orDie);
    for (const link of links) {
      const threadId = ThreadId.make(link.thread_id);
      const projection = yield* threads
        .getThreadProjection(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (projection?.messages.some((message) => message.id === row.dm_message_id)) return threadId;
    }
    return null;
  });

  const deliver = Effect.fn("BotMentions.deliver")(function* (row: MentionRow) {
    const delivered = yield* findDelivered(row);
    if (delivered !== null) return { ok: true as const, threadId: delivered };
    const unavailable = yield* botUnavailableCode(row.bot_id);
    if (unavailable !== null) return { ok: false as const, code: unavailable };
    const { threadId } = yield* conversations.open(row.bot_id as BotId, {
      messageId: MessageId.make(row.dm_message_id),
      commandId: CommandId.make(row.dm_message_id),
      text: row.prompt,
    });
    return { ok: true as const, threadId };
  });

  const process = Effect.fn("BotMentions.process")(function* (row: MentionRow) {
    const delivery = yield* deliver(row);
    if (!delivery.ok) return yield* finish(row, { code: delivery.code, reason: null });
    const { threadId } = delivery;

    const projection = yield* threads.getThreadProjection(threadId);
    const ownRun = projection.runs.find((run) => run.userMessageId === row.dm_message_id);
    const runId = row.dm_run_id === null ? ownRun?.id : RunId.make(row.dm_run_id);
    if (runId === undefined) {
      return yield* finish(row, { code: "interrupted", reason: null });
    }
    yield* sql`
      UPDATE bot_mentions SET dm_thread_id = ${threadId}, dm_run_id = ${runId}
      WHERE id = ${row.id} AND attempt = ${row.attempt}
    `;
    yield* notify(row);

    const target = { projectId: projection.thread.projectId, threadId, runId };
    let started = yield* threads.waitForThread({
      ...target,
      untilStarted: true,
      timeoutMs: WAIT_SLICE_MS,
    });
    while (started.timedOut) {
      started = yield* threads.waitForThread({
        ...target,
        untilStarted: true,
        timeoutMs: WAIT_SLICE_MS,
      });
    }
    yield* sql`
      UPDATE bot_mentions SET status = 'running'
      WHERE id = ${row.id} AND attempt = ${row.attempt} AND status = 'queued'
    `;
    yield* notify(row);

    let waited = yield* threads.waitForThread({ ...target, timeoutMs: WAIT_SLICE_MS });
    while (waited.timedOut) {
      waited = yield* threads.waitForThread({ ...target, timeoutMs: WAIT_SLICE_MS });
    }

    const run = waited.run;
    if (run?.status === "completed") {
      const settled = yield* threads.getThreadProjection(threadId);
      const reply = settled.messages.findLast(
        (message) =>
          message.role === "assistant" &&
          (message.runId === run.id || message.runId === runId) &&
          message.text.trim() !== "",
      );
      return yield* finish(
        row,
        reply === undefined
          ? { code: "unknown", reason: "The bot finished without a written reply." }
          : { reply: reply.text.trim() },
      );
    }

    const unavailable = yield* botUnavailableCode(row.bot_id);
    if (unavailable !== null) return yield* finish(row, { code: unavailable, reason: null });
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const reason = shell?.lastError ?? null;
    if (run?.status === "failed") {
      const limited = (shell?.usageLimitResetAt ?? null) !== null;
      return yield* finish(row, { code: limited ? "usage_limit" : "unknown", reason });
    }
    return yield* finish(row, { code: "interrupted", reason });
  });

  const drive = Effect.fnUntraced(function* (mentionId: string) {
    const row = yield* readRow(mentionId);
    if (row === null || (row.status !== "queued" && row.status !== "running")) return;
    if (driving.has(row.dm_message_id)) return;
    driving.add(row.dm_message_id);
    yield* process(row).pipe(
      Effect.catchCause((cause) =>
        // Shutdown interrupts this fiber; the row stays open for the next start to resume.
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Bot mention failed", { mentionId, cause }).pipe(
              Effect.andThen(finish(row, { code: "unknown", reason: null })),
            ),
      ),
      Effect.ensuring(Effect.sync(() => driving.delete(row.dm_message_id))),
    );
  });

  const start = (mentionId: string) => drive(mentionId).pipe(Effect.forkIn(scope), Effect.asVoid);

  const summon = Effect.fn("BotMentions.summon")(function* (input: SummonBotInput) {
    const existing = yield* readRow(input.mentionId);
    if (existing !== null) return toMention(existing);

    const instruction = input.instruction.trim();
    if (instruction === "") {
      return yield* new BotMentionRejectedError({ reason: "empty_instruction" });
    }
    const [bot] = yield* sql<{
      name: string;
      avatar_json: string;
      conversation_thread_id: string | null;
    }>`
      SELECT name, avatar_json, conversation_thread_id FROM bots WHERE id = ${input.botId}
    `.pipe(Effect.orDie);
    if (bot === undefined) return yield* new BotNotFoundError({ botId: input.botId });
    if (bot.conversation_thread_id === input.originThreadId) {
      return yield* new BotMentionRejectedError({ reason: "own_conversation" });
    }
    const origin = yield* threads
      .getThreadProjection(input.originThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (origin === null || origin.thread.deletedAt !== null) {
      return yield* new BotMentionRejectedError({ reason: "thread_not_found" });
    }

    const prompt = buildMentionPrompt({
      threadId: input.originThreadId,
      threadTitle: origin.thread.title,
      instruction,
      messages: origin.messages,
    });
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO bot_mentions (
        id, origin_thread_id, after_message_id, bot_id, bot_name, bot_avatar_json, instruction,
        prompt, context_message_count, context_truncated, status, attempt, dm_message_id, created_at
      ) VALUES (
        ${input.mentionId}, ${input.originThreadId}, ${origin.messages.at(-1)?.id ?? null},
        ${input.botId}, ${bot.name}, ${bot.avatar_json}, ${instruction}, ${prompt.text},
        ${prompt.messageCount}, ${prompt.truncated ? 1 : 0}, 'queued', 1,
        ${mentionDmMessageId(input.mentionId, 1)}, ${createdAt}
      ) ON CONFLICT (id) DO NOTHING
    `.pipe(Effect.orDie);
    const row = (yield* readRow(input.mentionId))!;
    yield* notify(row);
    yield* start(row.id);
    return toMention(row);
  });

  /** `attempt` is the attempt the caller wants to exist, so repeating a retry changes nothing. */
  const retry = Effect.fn("BotMentions.retry")(function* (input: RetryBotMentionInput) {
    const current = yield* readRow(input.mentionId);
    if (current === null) {
      return yield* new BotMentionNotFoundError({ mentionId: input.mentionId });
    }
    if (current.attempt >= input.attempt) return toMention(current);
    if (current.status !== "failed" || input.attempt !== current.attempt + 1) {
      return yield* new BotMentionRejectedError({ reason: "not_retryable" });
    }
    yield* sql`
      UPDATE bot_mentions
      SET status = 'queued', attempt = ${input.attempt},
        dm_message_id = ${mentionDmMessageId(input.mentionId, input.attempt)},
        dm_thread_id = NULL, dm_run_id = NULL, reply_text = NULL,
        error_code = NULL, error_reason = NULL, completed_at = NULL
      WHERE id = ${input.mentionId} AND attempt = ${current.attempt} AND status = 'failed'
    `.pipe(Effect.orDie);
    const row = (yield* readRow(input.mentionId))!;
    yield* notify(row);
    yield* start(row.id);
    return toMention(row);
  });

  const reconcile = Effect.fn("BotMentions.reconcile")(function* () {
    const rows = yield* sql<{ id: string }>`
      SELECT id FROM bot_mentions WHERE status IN ('queued', 'running') ORDER BY created_at
    `.pipe(Effect.orDie);
    yield* Effect.forEach(rows, (row) => start(BotMentionId.make(row.id)), { discard: true });
  });

  return { summon, retry, listThread, subscribeThread, reconcile };
});
