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
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

const NO_BOTS: ReadonlyArray<Bot> = [];
const NO_MENTIONS: ReadonlyArray<BotMention> = [];
const NO_TODOS: ReadonlyArray<BotUserTodo> = [];

/** Bots the composer of this thread can address with a leading `@`. */
export function useMentionableBots(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ReadonlyArray<Bot> {
  const result = useOptionalAtomValue(
    threadId === null ? null : botEnvironment.list({ environmentId, input: {} }),
  );
  const bots = result === null ? null : AsyncResult.getOrElse(result, () => null);
  if (threadId === null || bots === null) return NO_BOTS;
  return mentionableBots(bots, parseBotConversationThreadId(threadId)?.botId ?? null);
}

export function useThreadBotMentions(ref: ScopedThreadRef | null): ReadonlyArray<BotMention> {
  const result = useOptionalAtomValue(
    ref === null
      ? null
      : botEnvironment.mentions.mentionsForThread({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        }),
  );
  return (result === null ? null : AsyncResult.getOrElse(result, () => null)) ?? NO_MENTIONS;
}

export function useBotOutcomeTodos(environmentId: EnvironmentId, botId: BotId | null) {
  const result = useOptionalAtomValue(
    botId === null ? null : botEnvironment.todos.subscribe({ environmentId, input: { botId } }),
  );
  const todos = (result === null ? null : AsyncResult.getOrElse(result, () => null)) ?? NO_TODOS;
  return projectBotOutcomeTodos(todos);
}
