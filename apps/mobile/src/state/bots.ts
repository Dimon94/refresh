import { mentionableBots } from "@t3tools/client-runtime/bot-mentions";
import { projectBotOutcomeTodos } from "@t3tools/client-runtime/state/bot-todos";
import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import {
  parseBotConversationThreadId,
  type Bot,
  type BotId,
  type BotMention,
  type BotUserTodo,
} from "@t3tools/contracts/bots";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

const NO_BOTS: ReadonlyArray<Bot> = [];
const NO_MENTIONS: ReadonlyArray<BotMention> = [];
const NO_TODOS: ReadonlyArray<BotUserTodo> = [];

/** Bots the composer of this thread can address with a leading `@`. */
export function useMentionableBots(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ReadonlyArray<Bot> {
  const bots = useEnvironmentQuery(
    threadId === null ? null : botEnvironment.list({ environmentId, input: {} }),
  ).data;
  if (threadId === null || !bots) return NO_BOTS;
  return mentionableBots(bots, parseBotConversationThreadId(threadId)?.botId ?? null);
}

export function useThreadBotMentions(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ReadonlyArray<BotMention> {
  return (
    useEnvironmentQuery(
      threadId === null
        ? null
        : botEnvironment.mentions.mentionsForThread({ environmentId, input: { threadId } }),
    ).data ?? NO_MENTIONS
  );
}

export function useBotOutcomeTodos(environmentId: EnvironmentId, botId: BotId | null) {
  const todos =
    useEnvironmentQuery(
      botId === null ? null : botEnvironment.todos.subscribe({ environmentId, input: { botId } }),
    ).data ?? NO_TODOS;
  return projectBotOutcomeTodos(todos);
}
