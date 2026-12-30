import {
  AlreadyDecidedError,
  InboxPayload,
  type BotId,
  type DecideInboxInput,
  type InboxItem,
  type InboxRejectionCode,
} from "@t3tools/contracts/bots";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const isInboxPayload = Schema.is(InboxPayload);
const isAlreadyDecided = Schema.is(AlreadyDecidedError);

export const INBOX_PRESET_DEFAULT_REASONS: Partial<Record<InboxRejectionCode, string>> = {
  wrong_timing: "Not right now",
  insufficient_basis: "Insufficient basis",
  risk_too_high: "Risk or cost too high",
  out_of_scope: "Out of scope",
};

export interface InboxCardModel {
  readonly messageId: string;
  readonly title: string;
  readonly detail: string;
  readonly basis: string;
  readonly proposedAction: string;
  readonly tried: string | null;
  readonly diagnostic: string | null;
  readonly anchorThreadId: ThreadId | null;
  readonly targetBotId: BotId | null;
  readonly proposerBotId: BotId | null;
  readonly proposerName: string | null;
  readonly sourcePluginId: string | null;
  readonly createdAt: string;
}

export function parseInboxCardPayload(item: InboxItem): InboxCardModel | null {
  const payload = item.message.payload;
  if (!isInboxPayload(payload)) return null;
  const { source, id, createdAt } = item.message;
  return {
    messageId: id,
    title: payload.title,
    detail: payload.detail,
    basis: payload.basis,
    proposedAction: payload.proposedAction,
    tried: payload.tried ?? null,
    diagnostic: payload.diagnostic ?? null,
    anchorThreadId: payload.anchorThreadId ?? (source.kind === "thread" ? source.threadId : null),
    targetBotId: payload.targetBotId ?? (source.kind === "bot_run" ? source.botId : null),
    proposerBotId: payload.proposerBotId ?? (source.kind === "bot_run" ? source.botId : null),
    proposerName: item.proposerName ?? payload.proposerName ?? null,
    sourcePluginId: source.kind === "plugin" ? source.pluginId : null,
    createdAt,
  };
}

export function isInboxDecisionInputValid(decision: DecideInboxInput): boolean {
  if (decision.kind !== "rejected") return true;
  if (decision.reasonCode !== undefined && decision.reasonCode !== "other") return true;
  return decision.reason.trim().length > 0;
}

export function isAlreadyDecidedRpcError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (isAlreadyDecided(current)) return true;
    const record = current as {
      readonly _tag?: unknown;
      readonly name?: unknown;
      readonly cause?: unknown;
    };
    if (record._tag === "AlreadyDecidedError" || record.name === "AlreadyDecidedError") return true;
    current = record.cause;
  }
  return false;
}

// A plugin that retries one matter ends each card's dedupeKey with ":<attempt>". Other sources
// use trailing numbers for identifiers such as PR numbers, so only plugin cards group.
function retrySeriesKey({ message }: InboxItem): string | null {
  if (message.source.kind !== "plugin") return null;
  const series = /^(.+):\d+$/.exec(message.dedupeKey)?.[1];
  return series === undefined ? null : JSON.stringify([message.source.pluginId, series]);
}

/** Folds decided cards under the newest card of their retry series. Expects ascending seq. */
function foldRetrySeries(cards: ReadonlyArray<InboxItem>) {
  const newest = new Map<string, InboxItem>();
  for (const item of cards) {
    const key = retrySeriesKey(item);
    if (key !== null) newest.set(key, item);
  }
  const earlierByCard = new Map<InboxItem, InboxItem[]>();
  const visible = cards.filter((item) => {
    const key = retrySeriesKey(item);
    const head = key === null ? undefined : newest.get(key);
    if (head === undefined || head === item || item.decision === null) return true;
    const earlier = earlierByCard.get(head);
    if (earlier) earlier.push(item);
    else earlierByCard.set(head, [item]);
    return false;
  });
  return { visible, earlierByCard };
}

export function mergeInboxCardsIntoTimeline<Entry, Placed>(input: {
  readonly entries: ReadonlyArray<Entry>;
  readonly items: ReadonlyArray<InboxItem>;
  readonly createdAtOf: (entry: Entry) => string;
  readonly place: (item: InboxItem, earlier: ReadonlyArray<InboxItem>) => Placed;
}): Array<Entry | Placed> {
  const { entries, items, createdAtOf, place } = input;
  if (items.length === 0) return [...entries];
  const seen = new Set<string>();
  const cards: InboxItem[] = [];
  for (const item of items) {
    if (!isInboxPayload(item.message.payload)) continue;
    if (seen.has(item.message.id)) continue;
    seen.add(item.message.id);
    cards.push(item);
  }
  if (cards.length === 0) return [...entries];
  cards.sort((left, right) => left.message.seq - right.message.seq);
  const { visible, earlierByCard } = foldRetrySeries(cards);
  const cardsBeforeIndex = new Map<number, InboxItem[]>();
  for (const item of visible) {
    const createdAt = Date.parse(item.message.createdAt);
    let index = 0;
    while (index < entries.length && Date.parse(createdAtOf(entries[index]!)) <= createdAt) {
      index += 1;
    }
    const placed = cardsBeforeIndex.get(index);
    if (placed) placed.push(item);
    else cardsBeforeIndex.set(index, [item]);
  }
  const merged: Array<Entry | Placed> = [];
  for (let index = 0; index <= entries.length; index += 1) {
    for (const item of cardsBeforeIndex.get(index) ?? []) {
      merged.push(place(item, earlierByCard.get(item) ?? []));
    }
    if (index < entries.length) merged.push(entries[index]!);
  }
  return merged;
}
