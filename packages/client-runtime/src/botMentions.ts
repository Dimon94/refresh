import type { BotMention, RetryBotMentionInput } from "@t3tools/contracts/bots";
import { foldSearchText } from "@t3tools/shared/path";

const BOT_MENTION_LIMIT = 8;

export interface MentionableBot {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

/** Bots an `@` can address here: turned on, and not the one this conversation belongs to. */
export function mentionableBots<T extends MentionableBot>(
  bots: ReadonlyArray<T>,
  ownBotId: string | null,
): T[] {
  return bots.filter((bot) => bot.status === "enabled" && bot.id !== ownBotId);
}

/** Ranks bots for an `@` query: name prefix, then word prefix, then anywhere in the name. */
export function rankComposerBotMentions<T extends MentionableBot>(
  bots: ReadonlyArray<T>,
  query: string,
): T[] {
  const needle = foldSearchText(query).trim();
  if (needle === "") return bots.slice(0, BOT_MENTION_LIMIT);
  return bots
    .flatMap((bot) => {
      const name = foldSearchText(bot.name);
      const index = name.indexOf(needle);
      if (index === -1) return [];
      const rank = index === 0 ? 0 : /[\p{L}\p{N}]/u.test(name[index - 1]!) ? 2 : 1;
      return [{ bot, rank }];
    })
    .sort((left, right) => left.rank - right.rank)
    .slice(0, BOT_MENTION_LIMIT)
    .map(({ bot }) => bot);
}

export interface LeadingBotSummon<T> {
  readonly bot: T;
  readonly instruction: string;
}

/**
 * Reads `@<bot name> <instruction>` at the start of a message. The longest matching name wins, so
 * "@Review Bot" is not taken by a bot called "Review". An `@` later in the text is ordinary text.
 */
export function parseLeadingBotSummon<T extends MentionableBot>(
  text: string,
  bots: ReadonlyArray<T>,
): LeadingBotSummon<T> | null {
  const start = text.trimStart();
  if (!start.startsWith("@")) return null;
  const body = start.slice(1);
  let match: LeadingBotSummon<T> | null = null;
  let matchedLength = 0;
  for (const bot of bots) {
    const name = bot.name.trim();
    if (name.length <= matchedLength) continue;
    if (body.slice(0, name.length).toLowerCase() !== name.toLowerCase()) continue;
    const rest = body.slice(name.length);
    if (rest !== "" && !/^\s/u.test(rest)) continue;
    match = { bot, instruction: rest.trim() };
    matchedLength = name.length;
  }
  return match;
}

export interface TimelineBotMention {
  readonly id: string;
  readonly afterMessageId: string | null;
  readonly createdAt: string;
}

/**
 * Places bot mentions in a thread's timeline. A mention follows the message it was sent after, and
 * anything else that was already on screen by then.
 */
export function mergeBotMentionsIntoTimeline<
  Entry,
  Mention extends TimelineBotMention,
  Placed,
>(input: {
  readonly entries: ReadonlyArray<Entry>;
  readonly mentions: ReadonlyArray<Mention>;
  readonly messageIdOf: (entry: Entry) => string | null;
  readonly createdAtOf: (entry: Entry) => string;
  readonly place: (mention: Mention) => Placed;
}): Array<Entry | Placed> {
  const { entries, mentions, messageIdOf, createdAtOf, place } = input;
  if (mentions.length === 0) return [...entries];
  const mentionsBeforeIndex = new Map<number, Mention[]>();
  const ordered = [...mentions].sort(
    (left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id.localeCompare(right.id),
  );
  for (const mention of ordered) {
    const sentAt = Date.parse(mention.createdAt);
    const anchor =
      mention.afterMessageId === null
        ? -1
        : entries.findLastIndex((entry) => messageIdOf(entry) === mention.afterMessageId);
    let index = anchor + 1;
    while (index < entries.length && Date.parse(createdAtOf(entries[index]!)) <= sentAt) index += 1;
    const placed = mentionsBeforeIndex.get(index);
    if (placed) placed.push(mention);
    else mentionsBeforeIndex.set(index, [mention]);
  }
  const merged: Array<Entry | Placed> = [];
  for (let index = 0; index <= entries.length; index += 1) {
    for (const mention of mentionsBeforeIndex.get(index) ?? []) merged.push(place(mention));
    if (index < entries.length) merged.push(entries[index]!);
  }
  return merged;
}

const LONG_REPLY_CHARS = 1_200;
const LONG_REPLY_LINES = 14;

/** A reply long enough that the card shows its start and a "show more" toggle. */
export function isLongBotMentionReply(text: string): boolean {
  return text.length > LONG_REPLY_CHARS || text.split("\n").length > LONG_REPLY_LINES;
}

/** The next attempt for a failed mention, or null when it can't be retried. */
export function botMentionRetryInput(mention: BotMention): RetryBotMentionInput | null {
  if (mention.status !== "failed" || mention.errorCode === "bot_deleted") return null;
  return { mentionId: mention.id, attempt: mention.attempt + 1 };
}

/** A bot mention shown as its own row in a thread feed. */
export interface BotMentionFeedEntry {
  readonly type: "bot-mention";
  readonly id: string;
  readonly createdAt: string;
  readonly mention: BotMention;
}

/** Places bot mentions among a thread feed's entries, after the message each was sent below. */
export function mergeBotMentionsIntoFeed<
  Entry extends {
    readonly type: string;
    readonly createdAt: string;
    readonly message?: { readonly id: string };
  },
>(
  entries: ReadonlyArray<Entry>,
  mentions: ReadonlyArray<BotMention>,
): Array<Entry | BotMentionFeedEntry> {
  return mergeBotMentionsIntoTimeline({
    entries,
    mentions,
    messageIdOf: (entry) => (entry.type === "message" ? (entry.message?.id ?? null) : null),
    createdAtOf: (entry) => entry.createdAt,
    place: (mention): BotMentionFeedEntry => ({
      type: "bot-mention",
      id: `bot-mention:${mention.id}`,
      createdAt: mention.createdAt,
      mention,
    }),
  });
}
