import { mentionableBots } from "@t3tools/client-runtime/bot-mentions";
import { parseBotConversationThreadId, type Bot, type BotMention } from "@t3tools/contracts/bots";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";

import { useEnvironmentQueryData } from "../state/query";
import { botEnvironment } from "./state";

const NO_BOTS: ReadonlyArray<Bot> = [];
const NO_MENTIONS: ReadonlyArray<BotMention> = [];

/** Bots the composer of this thread can address with a leading `@`. */
export function useMentionableBots(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ReadonlyArray<Bot> {
  const bots = useEnvironmentQueryData(
    threadId === null ? null : botEnvironment.list({ environmentId, input: {} }),
  );
  if (threadId === null || !bots) return NO_BOTS;
  return mentionableBots(bots, parseBotConversationThreadId(threadId)?.botId ?? null);
}

export function useThreadBotMentions(ref: ScopedThreadRef | null): ReadonlyArray<BotMention> {
  return (
    useEnvironmentQueryData(
      ref === null
        ? null
        : botEnvironment.mentions.mentionsForThread({
            environmentId: ref.environmentId,
            input: { threadId: ref.threadId },
          }),
    ) ?? NO_MENTIONS
  );
}
