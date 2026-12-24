import { mentionableBots } from "@t3tools/client-runtime/bot-mentions";
import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import {
  parseBotConversationThreadId,
  type AvatarColor,
  type Bot,
  type BotAvatar,
  type BotMention,
} from "@t3tools/contracts/bots";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

const NO_BOTS: ReadonlyArray<Bot> = [];
const NO_MENTIONS: ReadonlyArray<BotMention> = [];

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

const BOT_AVATAR_FILLS: Readonly<Record<AvatarColor, string>> = {
  orange: "#e58454",
  amber: "#e4ac54",
  blue: "#75a6e8",
  violet: "#ad91de",
  pink: "#d987aa",
  teal: "#66b8aa",
  green: "#5dc98d",
  brown: "#ac8b71",
  ink: "#8791a8",
  gray: "#a1a4ad",
};

export function botAvatarFill(avatar: BotAvatar): string {
  return avatar.customColor ?? BOT_AVATAR_FILLS[avatar.color];
}
