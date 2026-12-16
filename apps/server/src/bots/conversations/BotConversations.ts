import {
  Bot,
  BotConversationResetError,
  BotDeletedError,
  BotId,
  BotNotFoundError,
  BotThreadLink,
  CommandId,
  botConversationThreadId,
  isBotConversationThread,
  type OrchestrationV2Command,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { BotDatabase } from "../BotDatabase.ts";

const decodeConversationBot = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Bot.fields.name,
    status: Bot.fields.status,
    conversation_thread_id: Bot.fields.conversationThreadId,
    model_selection_json: Schema.fromJsonString(Bot.fields.modelSelection),
    conversation_count: Schema.Number,
  }),
);
const decodeLink = Schema.decodeUnknownSync(BotThreadLink);

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  const folders = yield* ManagedProjectFolders;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const changes = yield* PubSub.sliding<void>(1);

  const readBot = Effect.fnUntraced(function* (botId: BotId) {
    const [row] = yield* sql`
      SELECT name, status, conversation_thread_id, model_selection_json,
        (SELECT COUNT(*) FROM bot_thread_links WHERE bot_id = bots.id
          AND relation = 'conversation') AS conversation_count
      FROM bots WHERE id = ${botId}
    `;
    if (row === undefined) return yield* new BotNotFoundError({ botId });
    const bot = decodeConversationBot(row);
    if (bot.status === "deleted") return yield* new BotDeletedError({ botId });
    return bot;
  });

  const create = Effect.fn("BotConversations.create")(function* (
    botId: BotId,
    bot: ReturnType<typeof decodeConversationBot>,
  ) {
    const { projectId } = yield* folders.ensureBotHomeProject(botId, bot.name).pipe(Effect.orDie);
    const threadId = botConversationThreadId(botId, bot.conversation_count + 1);
    // The native launch commits in a separate database. A retry can reclaim the same thread.
    const existing = yield* threads.getThreadShell(threadId).pipe(Effect.orDie);
    if (existing === null) {
      yield* launch
        .launch({
          commandId: CommandId.make(threadId),
          threadId,
          projectId,
          title: bot.name,
          titleRenamed: true,
          modelSelection: bot.model_selection_json,
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.orDie);
    }

    const at = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
      VALUES (${botId}, ${threadId}, 'conversation', ${at})
    `;
    yield* sql`UPDATE bots SET conversation_thread_id = ${threadId} WHERE id = ${botId}`;
    return { threadId, created: true };
  });

  const open = Effect.fn("BotConversations.open")(
    function* (botId: BotId) {
      const bot = yield* readBot(botId);
      if (bot.conversation_thread_id !== null) {
        const thread = yield* threads.getThreadShell(bot.conversation_thread_id).pipe(Effect.orDie);
        if (thread?.deletedAt === null && thread.settledOverride !== "settled") {
          return { threadId: thread.id, created: false };
        }
      }
      return yield* create(botId, bot);
    },
    (effect) =>
      sql.withTransaction(effect).pipe(
        Effect.catchTags({ SqlError: Effect.die }),
        Effect.tap(({ created }) => (created ? PubSub.publish(changes, undefined) : Effect.void)),
        Effect.uninterruptible,
      ),
  );

  const resetConversation = Effect.fn("BotConversations.resetConversation")(
    function* (botId: BotId, expectedThreadId?: ThreadId | null) {
      const bot = yield* readBot(botId);
      const currentId = bot.conversation_thread_id;
      if (currentId !== null) {
        const current = yield* threads.getThreadShell(currentId).pipe(Effect.orDie);
        if (current?.deletedAt === null && current.settledOverride !== "settled") {
          if (expectedThreadId !== undefined && expectedThreadId !== currentId) {
            return { threadId: currentId, created: false };
          }
          yield* threads
            .dispatch({
              type: "thread.settle",
              commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
              threadId: currentId,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new BotConversationResetError({
                    botId,
                    message:
                      userFacingDispatchErrorMessage(cause) ??
                      "Could not settle the current conversation.",
                  }),
              ),
            );
        }
      }
      return yield* create(botId, bot);
    },
    (effect) =>
      sql.withTransaction(effect).pipe(
        Effect.catchTags({ SqlError: Effect.die }),
        Effect.tap(({ created }) => (created ? PubSub.publish(changes, undefined) : Effect.void)),
        Effect.uninterruptible,
      ),
  );

  const clearActiveConversation = Effect.fn("BotConversations.clearActiveConversation")(
    function* (botId: BotId, expectedThreadId?: ThreadId | null) {
      const bot = yield* readBot(botId);
      const currentId = bot.conversation_thread_id;
      if (currentId === null) {
        return { settledThreadId: null, changed: false };
      }
      if (expectedThreadId !== undefined && expectedThreadId !== currentId) {
        return { settledThreadId: null, changed: false };
      }
      const current = yield* threads.getThreadShell(currentId).pipe(Effect.orDie);
      if (current?.deletedAt === null && current.settledOverride !== "settled") {
        yield* threads
          .dispatch({
            type: "thread.settle",
            commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
            threadId: currentId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new BotConversationResetError({
                  botId,
                  message:
                    userFacingDispatchErrorMessage(cause) ??
                    "Could not settle the current conversation.",
                }),
            ),
          );
      }
      yield* sql`UPDATE bots SET conversation_thread_id = NULL WHERE id = ${botId}`;
      return {
        settledThreadId: current?.deletedAt === null ? currentId : null,
        changed: true,
      };
    },
    (effect) =>
      sql.withTransaction(effect).pipe(
        Effect.catchTags({ SqlError: Effect.die }),
        Effect.tap(({ changed }) => (changed ? PubSub.publish(changes, undefined) : Effect.void)),
        Effect.map(({ settledThreadId }) => ({ settledThreadId })),
        Effect.uninterruptible,
      ),
  );

  const restoreOnUnsettle = Effect.fn("BotConversations.restoreOnUnsettle")(function* (
    command: Extract<OrchestrationV2Command, { type: "thread.unsettle" }>,
  ) {
    if (!isBotConversationThread(command.threadId)) return yield* threads.dispatch(command);
    const outcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [owner] = yield* sql<{ botId: string; currentId: string | null }>`
          SELECT b.id AS "botId", b.conversation_thread_id AS "currentId"
          FROM bot_thread_links l JOIN bots b ON b.id = l.bot_id
          WHERE l.thread_id = ${command.threadId} AND l.relation = 'conversation'
            AND b.status <> 'deleted'
        `;
          if (!owner || owner.currentId === command.threadId) {
            return { result: yield* threads.dispatch(command), changed: false };
          }
          const target = yield* threads.getThreadShell(command.threadId).pipe(Effect.orDie);
          const replayed = yield* threads.hasReceipt(command.commandId);
          if (
            target === null ||
            target.deletedAt !== null ||
            (replayed && target.settledOverride === "settled")
          ) {
            return { result: yield* threads.dispatch(command), changed: false };
          }
          if (owner.currentId !== null) {
            const currentId = ThreadId.make(owner.currentId);
            const current = yield* threads.getThreadShell(currentId).pipe(Effect.orDie);
            if (current?.deletedAt === null && current.settledOverride !== "settled") {
              yield* threads.dispatch({
                type: "thread.settle",
                commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
                threadId: currentId,
              });
            }
          }
          const result = yield* threads.dispatch(command);
          yield* sql`UPDATE bots SET conversation_thread_id = ${command.threadId} WHERE id = ${owner.botId}`;
          return { result, changed: true };
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }), Effect.uninterruptible);
    if (outcome.changed) yield* PubSub.publish(changes, undefined);
    return outcome.result;
  });

  const listThreads = Effect.fn("BotConversations.listThreads")(function* (botId: BotId) {
    const rows = yield* sql`
      SELECT bot_id AS "botId", thread_id AS "threadId", relation, at
      FROM bot_thread_links
      WHERE bot_id = ${botId} AND relation IN ('conversation', 'run')
      UNION ALL
      SELECT r.bot_id AS "botId", r.thread_id AS "threadId", 'run' AS relation, r.started_at AS at
      FROM bot_runs r
      WHERE r.bot_id = ${botId} AND r.thread_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM bot_thread_links l
          WHERE l.bot_id = r.bot_id AND l.thread_id = r.thread_id
            AND l.relation IN ('conversation', 'run')
        )
      ORDER BY at DESC, "threadId" DESC
    `.pipe(Effect.orDie);
    return rows.map((row) => decodeLink(row));
  });

  return {
    open,
    resetConversation,
    clearActiveConversation,
    restoreOnUnsettle,
    listThreads,
    changes: Stream.fromPubSub(changes),
  };
});
