import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotId } from "@t3tools/contracts/bots";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type {
  BotNotFoundError,
  BotDeletedError,
  BotHandoffThreadNotFoundError,
  BotThreadAttribution,
  BotThreadAttributionInput,
  BotThreadLink,
  BotThreadAction,
  BotThreadNotLinkedError,
  BotThreadRunningError,
} from "@t3tools/contracts/bots";

/**
 * The tag alone, free of the bot implementation graph: orchestration code resolves
 * bot-ness without loading BotRunService, which itself depends on the orchestration
 * services and would otherwise close an import cycle.
 */
export class BotThreadGuard extends Context.Service<
  BotThreadGuard,
  {
    readonly actingBot: (callerThreadId: ThreadId) => Effect.Effect<BotId | null>;
    readonly check: (
      botId: BotId,
      threadId: ThreadId,
      action: BotThreadAction,
    ) => Effect.Effect<void, BotThreadNotLinkedError | BotThreadRunningError>;
    readonly recordLaunched: (botId: BotId, threadId: ThreadId) => Effect.Effect<BotThreadLink>;
    readonly handTo: (
      botId: BotId,
      threadId: ThreadId,
      by: { kind: "user" },
    ) => Effect.Effect<
      BotThreadLink,
      BotNotFoundError | BotDeletedError | BotHandoffThreadNotFoundError
    >;
    readonly attribution: (
      input: BotThreadAttributionInput,
    ) => Effect.Effect<BotThreadAttribution | null>;
  }
>()("t3/bots/contract/BotThreadGuard") {}
