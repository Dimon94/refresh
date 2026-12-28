import {
  AlreadyDecidedError,
  InboxPayload,
  type BotId,
  type DecideInboxInput,
  type InboxItem,
  type InboxRejectionCode,
  type InboxTaskContext,
} from "@t3tools/contracts/bots";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const isInboxPayload = Schema.is(InboxPayload);
const isAlreadyDecided = Schema.is(AlreadyDecidedError);

export type InboxConsequenceKind = "task" | "escalation";

export interface InboxCardModel {
  readonly messageId: string;
  readonly title: string;
  readonly detail: string;
  readonly basis: string;
  readonly proposedAction: string;
  readonly tried: string | null;
  readonly diagnostic: string | null;
  readonly anchorThreadId: ThreadId | null;
  readonly proposerBotId: BotId | null;
  readonly proposerName: string | null;
  readonly task: InboxTaskContext | null;
  readonly consequenceKind: InboxConsequenceKind;
  readonly createdAt: string;
}

export const INBOX_PRESET_DEFAULT_REASONS: Partial<Record<InboxRejectionCode, string>> = {
  wrong_timing: "Not right now",
  insufficient_basis: "Insufficient basis",
  risk_too_high: "Risk or cost too high",
  out_of_scope: "Out of scope",
};

export function parseInboxCardPayload(item: InboxItem): InboxCardModel | null {
  const payload = item.message.payload;
  if (!isInboxPayload(payload)) return null;
  const sourceBotId =
    payload.task?.executorBotId ??
    payload.proposerBotId ??
    (item.message.source.kind === "bot_run" ? item.message.source.botId : null);
  const proposerName =
    payload.task?.executorName ?? payload.proposerName ?? item.proposerName ?? null;
  const anchorThreadId =
    payload.anchorThreadId ??
    (item.message.source.kind === "thread" ? item.message.source.threadId : null);
  return {
    messageId: item.message.id,
    title: payload.title,
    detail: payload.detail,
    basis: payload.basis,
    proposedAction: payload.proposedAction,
    tried: payload.tried?.trim() ? payload.tried.trim() : null,
    diagnostic: payload.diagnostic?.trim() ? payload.diagnostic.trim() : null,
    anchorThreadId,
    proposerBotId: sourceBotId,
    proposerName,
    task: payload.task ?? null,
    consequenceKind: payload.task !== undefined ? "task" : "escalation",
    createdAt: item.message.createdAt,
  };
}

export function isInboxDecisionInputValid(decision: DecideInboxInput): boolean {
  if (decision.kind !== "rejected") return true;
  if (decision.reason.trim().length > 0) return true;
  return decision.reasonCode !== undefined && decision.reasonCode !== "other";
}

export function isAlreadyDecidedRpcError(error: unknown): boolean {
  if (isAlreadyDecided(error)) return true;
  if (typeof error === "object" && error !== null && "_tag" in error) {
    return (error as { _tag?: unknown })._tag === "AlreadyDecidedError";
  }
  return false;
}

/**
 * Merges thread-anchored Inbox cards into timeline entries at most once per messageId.
 * A task-linked card anchors directly after its matching `bot-mail:<taskId>` message
 * when present, otherwise chronologically by `createdAt`.
 */
export function mergeInboxCardsIntoTimeline<TEntry, TOutput>(input: {
  readonly entries: ReadonlyArray<TEntry>;
  readonly items: ReadonlyArray<InboxItem>;
  readonly messageIdOf: (entry: TEntry) => string | null;
  readonly createdAtOf: (entry: TEntry) => string;
  readonly place: (item: InboxItem) => TOutput;
}): ReadonlyArray<TEntry | TOutput> {
  if (input.items.length === 0) return input.entries;
  const seen = new Set<string>();
  const uniqueItems: Array<InboxItem> = [];
  for (const item of input.items) {
    if (seen.has(item.message.id)) continue;
    if (!isInboxPayload(item.message.payload)) continue;
    seen.add(item.message.id);
    uniqueItems.push(item);
  }
  if (uniqueItems.length === 0) return input.entries;

  const afterMessage = new Map<string, Array<InboxItem>>();
  const byTime: Array<InboxItem> = [];

  const messageIds = new Set<string>();
  for (const entry of input.entries) {
    const id = input.messageIdOf(entry);
    if (id !== null) messageIds.add(id);
  }

  for (const item of uniqueItems) {
    const payload = item.message.payload as InboxPayload;
    const receiptMessageId = payload.task ? `bot-mail:${payload.task.taskId}` : null;
    if (receiptMessageId !== null && messageIds.has(receiptMessageId)) {
      const bucket = afterMessage.get(receiptMessageId);
      if (bucket) bucket.push(item);
      else afterMessage.set(receiptMessageId, [item]);
    } else {
      byTime.push(item);
    }
  }

  byTime.sort((a, b) => a.message.seq - b.message.seq);
  const result: Array<TEntry | TOutput> = [];
  let timeIndex = 0;

  for (const entry of input.entries) {
    const entryCreatedAt = input.createdAtOf(entry);
    while (timeIndex < byTime.length && byTime[timeIndex]!.message.createdAt <= entryCreatedAt) {
      result.push(input.place(byTime[timeIndex]!));
      timeIndex += 1;
    }
    result.push(entry);
    const id = input.messageIdOf(entry);
    if (id !== null) {
      const anchored = afterMessage.get(id);
      if (anchored) {
        for (const item of anchored) result.push(input.place(item));
      }
    }
  }

  while (timeIndex < byTime.length) {
    result.push(input.place(byTime[timeIndex]!));
    timeIndex += 1;
  }

  return result;
}
