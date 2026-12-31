import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  isBotConversationThread,
  type BotThreadNotLinkedError,
  type BotThreadRunningError,
  type BotUserTodoId,
} from "@t3tools/contracts/bots";
import { type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { BotDatabase, BotUserTodoChanges } from "../../../bots/BotDatabase.ts";
import { BotThreadGuard, BotUserTodosService } from "../../../bots/contract/services.ts";
import { listActiveStandingRules } from "../../../bots/memory/StructuredMemoryService.ts";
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

export const reserveBotDelegationOutcome = Effect.fn("mcp.reserveBotDelegationOutcome")(
  function* (input: {
    readonly callerThreadId: ThreadId | undefined;
    readonly outcomeTodoId?: BotUserTodoId | undefined;
    readonly scopeRevision?: number | undefined;
    readonly criterionId?: string | undefined;
    readonly dispatchKey?: string | undefined;
    readonly plannedLink?: string | undefined;
    readonly sourceMessageId?: MessageId | undefined;
  }) {
    if (input.scopeRevision === undefined && input.criterionId === undefined) return;
    const { callerThreadId, outcomeTodoId, scopeRevision, criterionId, dispatchKey } = input;
    const bot = yield* botThreadCaller(callerThreadId);
    const service = yield* outcomeService();
    if (
      callerThreadId === undefined ||
      !isBotConversationThread(callerThreadId) ||
      bot === null ||
      service === undefined ||
      outcomeTodoId === undefined ||
      scopeRevision === undefined ||
      criterionId === undefined ||
      dispatchKey === undefined
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "An outcome dispatch requires the owning conversation, todo id, revision, criterion and clientRequestId.",
      });
    }
    yield* service
      .reserveDispatch({
        botId: bot.botId,
        originThreadId: callerThreadId,
        id: outcomeTodoId,
        scopeRevision,
        criterionId,
        dispatchKey,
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
    readonly trackOutcomeTitle?: string | undefined;
    readonly resultSummary?: string | undefined;
  }): Effect.fn.Return<BotUserTodoId | undefined> {
    const { callerThreadId } = input;
    if (callerThreadId === undefined || !isBotConversationThread(callerThreadId)) return undefined;
    const bot = yield* botThreadCaller(callerThreadId);
    if (bot === null) return undefined;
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
