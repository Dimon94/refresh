import {
  Bot,
  BotConversationResetError,
  BotDeletedError,
  BotId,
  BotNotFoundError,
  BotThreadLink,
  DEFAULT_BOT_RUNTIME_MODE,
  botConversationThreadId,
  isBotConversationThread,
} from "@t3tools/contracts/bots";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { type OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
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
    runtime_mode: Schema.NullOr(RuntimeMode),
    conversation_count: Schema.Number,
  }),
);
export interface InitialMessage {
  readonly messageId: MessageId;
  readonly text: string;
  readonly creationSource?: "web";
  /** Makes delivery repeatable: resending the same command never posts the message twice. */
  readonly commandId?: CommandId;
}
const decodeLink = Schema.decodeUnknownSync(BotThreadLink);

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  const folders = yield* ManagedProjectFolders;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const changes = yield* PubSub.sliding<void>(1);
  // Serializes cross-DB (bots.sqlite + orchestration) pointer transitions so concurrent
  // clearActiveConversation and restoreOnUnsettle cannot interleave and leave a settled pointer.
  const conversationLock = yield* Semaphore.make(1);

  const readBot = Effect.fnUntraced(function* (botId: BotId) {
    const [row] = yield* sql`
      SELECT name, status, conversation_thread_id, model_selection_json, runtime_mode,
        (SELECT COUNT(*) FROM bot_thread_links WHERE bot_id = bots.id
          AND relation = 'conversation') AS conversation_count
      FROM bots WHERE id = ${botId}
    `;
    if (row === undefined) return yield* new BotNotFoundError({ botId });
    const bot = decodeConversationBot(row);
    if (bot.status === "deleted") return yield* new BotDeletedError({ botId });
    return bot;
  });

  const isReusableConversation = <
    T extends {
      readonly deletedAt: unknown;
      readonly archivedAt?: unknown;
      readonly settledOverride: unknown;
    },
  >(
    thread: T | null,
  ): thread is T =>
    thread !== null &&
    thread.deletedAt === null &&
    (thread.archivedAt ?? null) === null &&
    thread.settledOverride !== "settled";

  const dispatchInitialMessage = (threadId: ThreadId, initialMessage: InitialMessage) =>
    threads
      .dispatch({
        type: "message.dispatch",
        commandId: initialMessage.commandId ?? CommandId.make(SecureRandom.uuidV4Unsafe()),
        createdBy: "user",
        creationSource: initialMessage.creationSource ?? "server",
        threadId,
        messageId: initialMessage.messageId,
        text: initialMessage.text,
        attachments: [],
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      })
      .pipe(Effect.orDie);

  const create = Effect.fn("BotConversations.create")(function* (
    botId: BotId,
    bot: ReturnType<typeof decodeConversationBot>,
    initialMessage?: InitialMessage,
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
          runtimeMode: bot.runtime_mode ?? DEFAULT_BOT_RUNTIME_MODE,
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          ...(initialMessage !== undefined && initialMessage.commandId === undefined
            ? {
                initialMessage: {
                  messageId: initialMessage.messageId,
                  text: initialMessage.text,
                  attachments: [],
                },
              }
            : {}),
          createdBy: "user",
          creationSource: initialMessage?.creationSource ?? "server",
        })
        .pipe(Effect.orDie);
    }
    // A launch message uses the launch's own command ID, so a caller's ID needs its own dispatch.
    if (
      initialMessage !== undefined &&
      (existing !== null || initialMessage.commandId !== undefined)
    ) {
      yield* dispatchInitialMessage(threadId, initialMessage);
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
    function* (botId: BotId, initialMessage?: InitialMessage) {
      const bot = yield* readBot(botId);
      if (bot.conversation_thread_id !== null) {
        const thread = yield* threads.getThreadShell(bot.conversation_thread_id).pipe(Effect.orDie);
        if (isReusableConversation(thread)) {
          if (initialMessage !== undefined) {
            yield* dispatchInitialMessage(thread.id, initialMessage);
          }
          return { threadId: thread.id, created: false };
        }
      }
      return yield* create(botId, bot, initialMessage);
    },
    (effect) =>
      conversationLock.withPermits(1)(
        sql.withTransaction(effect).pipe(
          Effect.catchTags({ SqlError: Effect.die }),
          Effect.tap(({ created }) => (created ? PubSub.publish(changes, undefined) : Effect.void)),
          Effect.uninterruptible,
        ),
      ),
  );

  const resetConversation = Effect.fn("BotConversations.resetConversation")(
    function* (botId: BotId, expectedThreadId?: ThreadId | null) {
      const bot = yield* readBot(botId);
      const currentId = bot.conversation_thread_id;
      if (currentId !== null) {
        const current = yield* threads.getThreadShell(currentId).pipe(Effect.orDie);
        if (isReusableConversation(current)) {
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
      conversationLock.withPermits(1)(
        sql.withTransaction(effect).pipe(
          Effect.catchTags({ SqlError: Effect.die }),
          Effect.tap(({ created }) => (created ? PubSub.publish(changes, undefined) : Effect.void)),
          Effect.uninterruptible,
        ),
      ),
  );

  const clearActiveConversation = Effect.fn("BotConversations.clearActiveConversation")(
    function* (botId: BotId, expectedThreadId?: ThreadId | null) {
      // Detach in bots.sqlite before settling in orchestration so a local DB failure never
      // leaves conversation_thread_id pointing at an already-settled thread.
      const detached = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const bot = yield* readBot(botId);
            const currentId = bot.conversation_thread_id;
            if (currentId === null) {
              return { previousId: null as ThreadId | null, changed: false };
            }
            if (expectedThreadId !== undefined && expectedThreadId !== currentId) {
              return { previousId: null as ThreadId | null, changed: false };
            }
            yield* sql`
              UPDATE bots
              SET conversation_thread_id = NULL
              WHERE id = ${botId} AND conversation_thread_id = ${currentId}
            `;
            return { previousId: currentId, changed: true };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: Effect.die }));

      if (!detached.changed || detached.previousId === null) {
        return { settledThreadId: null };
      }

      const previousId = detached.previousId;
      const current = yield* threads.getThreadShell(previousId).pipe(Effect.orDie);
      if (isReusableConversation(current)) {
        yield* threads
          .dispatch({
            type: "thread.settle",
            commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
            threadId: previousId,
          })
          .pipe(
            Effect.catch((cause) =>
              sql`
                UPDATE bots
                SET conversation_thread_id = ${previousId}
                WHERE id = ${botId} AND conversation_thread_id IS NULL
              `.pipe(
                Effect.ignore,
                Effect.andThen(
                  Effect.fail(
                    new BotConversationResetError({
                      botId,
                      message:
                        userFacingDispatchErrorMessage(cause) ??
                        "Could not settle the current conversation.",
                    }),
                  ),
                ),
              ),
            ),
          );
      }

      yield* PubSub.publish(changes, undefined);
      return {
        settledThreadId: current?.deletedAt === null ? previousId : null,
      };
    },
    (effect) => conversationLock.withPermits(1)(Effect.uninterruptible(effect)),
  );

  const restoreOnUnsettle = Effect.fn("BotConversations.restoreOnUnsettle")(function* (
    command: Extract<OrchestrationV2Command, { type: "thread.unsettle" }>,
  ) {
    if (!isBotConversationThread(command.threadId)) return yield* threads.dispatch(command);
    return yield* conversationLock.withPermits(1)(
      Effect.gen(function* () {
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
      }),
    );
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
