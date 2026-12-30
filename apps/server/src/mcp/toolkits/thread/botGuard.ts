import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type BotThreadNotLinkedError, type BotThreadRunningError } from "@t3tools/contracts/bots";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { BotDatabase } from "../../../bots/BotDatabase.ts";
import { BotThreadGuard } from "../../../bots/contract/services.ts";
import { listActiveStandingRules } from "../../../bots/memory/StructuredMemoryService.ts";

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

export const botThreadFailure = (error: BotThreadNotLinkedError | BotThreadRunningError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "BotThreadNotLinkedError" ? "capability_denied" : "invalid_request",
    message: `${error._tag}: ${error.message}`,
  });
