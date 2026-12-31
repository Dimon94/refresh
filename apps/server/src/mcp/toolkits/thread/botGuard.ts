import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  isBotConversationThread,
  type BotThreadNotLinkedError,
  type BotThreadRunningError,
  type BotUserTodoId,
} from "@t3tools/contracts/bots";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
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

export const autoTrackBotDelegationOutcome = Effect.fn("mcp.autoTrackBotDelegationOutcome")(
  function* (input: {
    readonly callerThreadId: ThreadId | undefined;
    readonly linkedTaskId: string;
    readonly title: string;
    readonly dedupeKey: string;
    readonly outcomeTodoId?: BotUserTodoId | undefined;
    readonly trackOutcomeTitle?: string | undefined;
    readonly resultSummary?: string | undefined;
  }): Effect.fn.Return<BotUserTodoId | undefined> {
    if (input.callerThreadId === undefined || !isBotConversationThread(input.callerThreadId)) {
      return undefined;
    }
    const bot = yield* botThreadCaller(input.callerThreadId);
    if (bot === null) return undefined;

    const payload = {
      botId: bot.botId,
      callerThreadId: input.callerThreadId,
      linkedTaskId: input.linkedTaskId,
      title: input.title,
      dedupeKey: input.dedupeKey,
      ...(input.outcomeTodoId === undefined ? {} : { outcomeTodoId: input.outcomeTodoId }),
      ...(input.trackOutcomeTitle === undefined
        ? {}
        : { trackOutcomeTitle: input.trackOutcomeTitle }),
      ...(input.resultSummary === undefined ? {} : { resultSummary: input.resultSummary }),
    };

    const todosService = yield* Effect.serviceOption(BotUserTodosService);
    if (Option.isSome(todosService)) {
      const tracked = yield* todosService.value.autoTrackDelegation(payload);
      return tracked?.id;
    }

    const db = yield* Effect.serviceOption(BotDatabase);
    if (Option.isNone(db)) return undefined;
    const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
    if (Option.isNone(random)) return undefined;
    const todoChanges = yield* Effect.serviceOption(BotUserTodoChanges);
    const todos = makeBotUserTodos(
      db.value,
      random.value,
      Option.isSome(todoChanges) ? todoChanges.value : undefined,
    );
    const tracked = yield* todos.autoTrackDelegation(payload);
    return tracked?.id;
  },
);

export const botThreadFailure = (error: BotThreadNotLinkedError | BotThreadRunningError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "BotThreadNotLinkedError" ? "capability_denied" : "invalid_request",
    message: `${error._tag}: ${error.message}`,
  });
