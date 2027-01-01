import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  parseBotConversationThreadId,
  type BotId,
  type BotThreadNotLinkedError,
  type BotThreadRunningError,
  type BotUserTodoId,
} from "@t3tools/contracts/bots";
import { type MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { BotDatabase, BotUserTodoChanges } from "../../../bots/BotDatabase.ts";
import { BotThreadGuard, BotUserTodosService } from "../../../bots/contract/services.ts";
import { listActiveStandingRules } from "../../../bots/memory/StructuredMemoryService.ts";
import type { OutcomeDispatch } from "../../../bots/todos/BotOutcomeAcceptance.ts";
import { makeBotUserTodos } from "../../../bots/todos/BotUserTodosService.ts";

export const botThreadCaller = Effect.fn("mcp.botThreadCaller")(function* (
  threadId: ThreadId | undefined,
) {
  if (threadId === undefined) return null;
  const guard = yield* Effect.serviceOption(BotThreadGuard);
  if (Option.isNone(guard)) return null;
  const botId = yield* guard.value.actingBot(threadId);
  return botId === null ? null : { guard: guard.value, botId };
});

export const botActiveStandingRules = Effect.fn("mcp.botActiveStandingRules")(function* (
  threadId: ThreadId | undefined,
) {
  const bot = yield* botThreadCaller(threadId);
  if (bot === null) return undefined;
  const db = yield* Effect.serviceOption(BotDatabase);
  if (Option.isNone(db)) return undefined;
  const rules = yield* listActiveStandingRules(db.value, bot.botId).pipe(
    Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
  );
  return rules.length > 0 ? rules : undefined;
});

const outcomeService = Effect.fn("mcp.botTodos.service")(function* () {
  const service = yield* Effect.serviceOption(BotUserTodosService);
  if (Option.isSome(service)) return service.value;
  const db = yield* Effect.serviceOption(BotDatabase);
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(db) || Option.isNone(random)) return undefined;
  const changes = yield* Effect.serviceOption(BotUserTodoChanges);
  return makeBotUserTodos(db.value, random.value, Option.getOrUndefined(changes));
});

const isBotOwningConversation = Effect.fn("mcp.isBotOwningConversation")(function* (
  botId: BotId,
  threadId: ThreadId,
) {
  if (parseBotConversationThreadId(threadId)?.botId === botId) return true;
  const db = yield* Effect.serviceOption(BotDatabase);
  if (Option.isNone(db)) return false;
  const [row] = yield* db.value`
    SELECT 1 FROM bot_thread_links
    WHERE bot_id = ${botId} AND thread_id = ${threadId} AND relation = 'conversation'
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  return row !== undefined;
});

export const reserveBotDelegationOutcome = Effect.fn("mcp.reserveBotDelegationOutcome")(
  function* (input: {
    readonly callerThreadId: ThreadId | undefined;
    readonly outcomeTodoId?: BotUserTodoId | undefined;
    readonly scopeRevision?: number | undefined;
    readonly criterionId?: string | undefined;
    readonly dispatchKey?: string | undefined;
    readonly plannedLink?: string | undefined;
    readonly sourceMessageId?: MessageId | undefined;
  }): Effect.fn.Return<OutcomeDispatch | null, OrchestratorMcpFailure> {
    if (
      input.outcomeTodoId === undefined &&
      input.scopeRevision === undefined &&
      input.criterionId === undefined
    ) {
      return null;
    }
    const { callerThreadId, outcomeTodoId, scopeRevision, criterionId, dispatchKey } = input;
    const bot = yield* botThreadCaller(callerThreadId);
    const service = yield* outcomeService();
    const owningConversation =
      callerThreadId !== undefined && bot !== null
        ? yield* isBotOwningConversation(bot.botId, callerThreadId)
        : false;
    if (
      callerThreadId === undefined ||
      bot === null ||
      !owningConversation ||
      service === undefined
    ) {
      if (scopeRevision === undefined && criterionId === undefined) return null;
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "An outcome dispatch requires the owning conversation, todo id, revision, criterion and clientRequestId.",
      });
    }
    return yield* service
      .preflightDispatch({
        botId: bot.botId,
        originThreadId: callerThreadId,
        ...(outcomeTodoId === undefined ? {} : { outcomeTodoId }),
        ...(scopeRevision === undefined ? {} : { scopeRevision }),
        ...(criterionId === undefined ? {} : { criterionId }),
        ...(dispatchKey === undefined ? {} : { dispatchKey }),
        ...(input.plannedLink === undefined ? {} : { plannedLink: input.plannedLink }),
        ...(input.sourceMessageId === undefined ? {} : { sourceMessageId: input.sourceMessageId }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: cause.message,
            }),
        ),
      );
  },
);

export const releaseBotDelegationOutcome = Effect.fn("mcp.releaseBotDelegationOutcome")(function* (
  reserved: OutcomeDispatch | null,
) {
  if (reserved === null) return;
  const service = yield* outcomeService();
  if (service === undefined) return;
  yield* service.releaseDispatch(reserved).pipe(Effect.orElseSucceed(() => undefined));
});

export const bindBotLaunchedThreadRun = Effect.fn("mcp.bindBotLaunchedThreadRun")(
  function* (input: {
    readonly callerThreadId: ThreadId | undefined;
    readonly threadId: ThreadId;
    readonly sourceRunId: RunId;
    readonly sourceMessageId: MessageId;
  }) {
    const { callerThreadId } = input;
    if (callerThreadId === undefined) return;
    const bot = yield* botThreadCaller(callerThreadId);
    if (bot === null || !(yield* isBotOwningConversation(bot.botId, callerThreadId))) return;
    const service = yield* outcomeService();
    if (service === undefined) return;
    yield* service
      .bindLaunchedThreadRun({
        botId: bot.botId,
        originThreadId: callerThreadId,
        linkedTaskId: `thread:${input.threadId}`,
        sourceRunId: input.sourceRunId,
        sourceMessageId: input.sourceMessageId,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
  },
);

export const autoTrackBotDelegationOutcome = Effect.fn("mcp.autoTrackBotDelegationOutcome")(
  function* (input: {
    readonly callerThreadId: ThreadId | undefined;
    readonly linkedTaskId: string;
    readonly title: string;
    readonly dedupeKey: string;
    readonly outcomeTodoId?: BotUserTodoId | undefined;
    readonly scopeRevision?: number | undefined;
    readonly criterionId?: string | undefined;
    readonly sourceRunId?: string | undefined;
    readonly sourceMessageId?: MessageId | undefined;
    readonly trackOutcomeTitle?: string | undefined;
    readonly resultSummary?: string | undefined;
  }): Effect.fn.Return<BotUserTodoId | undefined> {
    const { callerThreadId } = input;
    if (callerThreadId === undefined) return undefined;
    const bot = yield* botThreadCaller(callerThreadId);
    if (bot === null || !(yield* isBotOwningConversation(bot.botId, callerThreadId)))
      return undefined;
    const service = yield* outcomeService();
    if (service === undefined) return undefined;
    const tracked = yield* service.autoTrackDelegation({
      ...input,
      botId: bot.botId,
      callerThreadId,
    });
    return tracked?.id;
  },
);

export const botThreadFailure = (error: BotThreadNotLinkedError | BotThreadRunningError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "BotThreadNotLinkedError" ? "capability_denied" : "invalid_request",
    message: `${error._tag}: ${error.message}`,
  });
