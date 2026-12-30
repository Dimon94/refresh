import { describe, expect, it } from "vite-plus/test";

import {
  AlreadyDecidedError,
  BotId,
  BotRunId,
  type InboxItem,
  type MessageSource,
} from "@t3tools/contracts/bots";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  INBOX_PRESET_DEFAULT_REASONS,
  isAlreadyDecidedRpcError,
  isInboxDecisionInputValid,
  mergeInboxCardsIntoTimeline,
  parseInboxCardPayload,
} from "./inboxCards.ts";

const basePayload = {
  title: "Approve release",
  detail: "The release is ready.",
  basis: "Tests passed.",
  proposedAction: "Publish the release.",
};

function makeItem(input: {
  readonly id?: string;
  readonly seq?: number;
  readonly source?: MessageSource;
  readonly payload?: unknown;
  readonly createdAt?: string;
  readonly decision?: InboxItem["decision"];
  readonly dedupeKey?: string;
  readonly proposerName?: string;
}): InboxItem {
  const id = input.id ?? "message-1";
  return {
    message: {
      id,
      seq: input.seq ?? 1,
      topic: "refresh.inbox",
      source: input.source ?? { kind: "user" },
      dedupeKey: input.dedupeKey ?? `dedupe:${id}`,
      payload: "payload" in input ? input.payload : basePayload,
      createdAt: input.createdAt ?? "2026-01-01T00:00:01Z",
    },
    decision: input.decision ?? null,
    ...(input.proposerName === undefined ? {} : { proposerName: input.proposerName }),
  };
}

describe("parseInboxCardPayload", () => {
  it("parses a bot run card and derives its proposer and target from the source", () => {
    const botId = BotId.make("bot-runner");
    const item = makeItem({
      id: "inbox-1",
      source: { kind: "bot_run", botId, botRunId: BotRunId.make("run-1") },
      payload: basePayload,
      createdAt: "2026-01-01T00:00:01Z",
      proposerName: "Runner",
    });
    expect(parseInboxCardPayload(item)).toEqual({
      messageId: "inbox-1",
      title: "Approve release",
      detail: "The release is ready.",
      basis: "Tests passed.",
      proposedAction: "Publish the release.",
      tried: null,
      diagnostic: null,
      anchorThreadId: null,
      targetBotId: botId,
      proposerBotId: botId,
      proposerName: "Runner",
      sourcePluginId: null,
      createdAt: "2026-01-01T00:00:01Z",
    });
  });

  it("anchors a thread card to the source thread", () => {
    const threadId = ThreadId.make("thread-1");
    const item = makeItem({
      source: { kind: "thread", threadId },
      payload: basePayload,
    });
    expect(parseInboxCardPayload(item)).toMatchObject({
      anchorThreadId: threadId,
      targetBotId: null,
      proposerBotId: null,
      proposerName: null,
      sourcePluginId: null,
      tried: null,
      diagnostic: null,
    });
  });

  it("reads plugin source and optional card fields", () => {
    const targetBotId = BotId.make("bot-target");
    const anchorThreadId = ThreadId.make("thread-anchor");
    const item = makeItem({
      source: { kind: "plugin", pluginId: "acme.plugin" },
      payload: {
        ...basePayload,
        tried: "Retried the deploy.",
        diagnostic: "Missing credential.",
        anchorThreadId,
        targetBotId,
      },
    });
    expect(parseInboxCardPayload(item)).toMatchObject({
      tried: "Retried the deploy.",
      diagnostic: "Missing credential.",
      anchorThreadId,
      targetBotId,
      sourcePluginId: "acme.plugin",
    });
  });

  it("returns null for an invalid payload", () => {
    expect(parseInboxCardPayload(makeItem({ payload: { title: "Only a title" } }))).toBeNull();
    expect(parseInboxCardPayload(makeItem({ payload: null }))).toBeNull();
  });
});

describe("isInboxDecisionInputValid", () => {
  it("accepts adopt and dismiss decisions", () => {
    expect(isInboxDecisionInputValid({ kind: "adopted" })).toBe(true);
    expect(isInboxDecisionInputValid({ kind: "dismissed" })).toBe(true);
  });

  it("accepts preset rejections even without a custom reason", () => {
    for (const reasonCode of [
      "wrong_timing",
      "insufficient_basis",
      "risk_too_high",
      "out_of_scope",
    ] as const) {
      expect(isInboxDecisionInputValid({ kind: "rejected", reasonCode, reason: "" })).toBe(true);
      expect(INBOX_PRESET_DEFAULT_REASONS[reasonCode]).toBeTruthy();
    }
  });

  it("requires a non-empty trimmed reason for other or custom rejections", () => {
    expect(
      isInboxDecisionInputValid({ kind: "rejected", reasonCode: "other", reason: "   " }),
    ).toBe(false);
    expect(isInboxDecisionInputValid({ kind: "rejected", reasonCode: "other", reason: "" })).toBe(
      false,
    );
    expect(
      isInboxDecisionInputValid({ kind: "rejected", reasonCode: "other", reason: "Wait for QA" }),
    ).toBe(true);
    expect(isInboxDecisionInputValid({ kind: "rejected", reason: "   " })).toBe(false);
    expect(isInboxDecisionInputValid({ kind: "rejected", reason: "Custom reason" })).toBe(true);
  });
});

describe("isAlreadyDecidedRpcError", () => {
  it("recognizes tagged and wrapped AlreadyDecidedError values", () => {
    expect(isAlreadyDecidedRpcError(new AlreadyDecidedError({ messageId: "message-1" }))).toBe(
      true,
    );
    expect(isAlreadyDecidedRpcError({ _tag: "AlreadyDecidedError", messageId: "message-1" })).toBe(
      true,
    );
    expect(isAlreadyDecidedRpcError({ name: "AlreadyDecidedError" })).toBe(true);
    expect(isAlreadyDecidedRpcError({ cause: { _tag: "AlreadyDecidedError" } })).toBe(true);
  });

  it("rejects unrelated errors", () => {
    expect(isAlreadyDecidedRpcError({ _tag: "ReasonRequiredError", messageId: "message-1" })).toBe(
      false,
    );
    expect(isAlreadyDecidedRpcError(new Error("boom"))).toBe(false);
    expect(isAlreadyDecidedRpcError(null)).toBe(false);
    expect(isAlreadyDecidedRpcError(undefined)).toBe(false);
  });
});

describe("mergeInboxCardsIntoTimeline", () => {
  const entry = (id: string, second: number) => ({
    id,
    createdAt: `2026-01-01T00:00:0${second}Z`,
  });
  const card = (id: string, seq: number, second: number) =>
    makeItem({ id, seq, createdAt: `2026-01-01T00:00:0${second}Z` });
  const place = (item: InboxItem) => ({ id: `inbox:${item.message.id}` });

  it("interleaves cards chronologically among entries", () => {
    const merged = mergeInboxCardsIntoTimeline({
      entries: [entry("m1", 1), entry("m2", 5)],
      items: [card("later", 2, 4), card("first", 1, 2)],
      createdAtOf: ({ createdAt }) => createdAt,
      place,
    });
    expect(merged.map(({ id }) => id)).toEqual(["m1", "inbox:first", "inbox:later", "m2"]);
  });

  it("deduplicates cards by message id, filters invalid payloads, and orders ties by seq", () => {
    const merged = mergeInboxCardsIntoTimeline({
      entries: [entry("m1", 1)],
      items: [
        card("b", 2, 2),
        makeItem({
          id: "bad",
          payload: { title: "missing fields" },
          createdAt: "2026-01-01T00:00:02Z",
        }),
        card("a", 1, 2),
        card("a", 1, 2),
      ],
      createdAtOf: ({ createdAt }) => createdAt,
      place,
    });
    expect(merged.map(({ id }) => id)).toEqual(["m1", "inbox:a", "inbox:b"]);
  });

  it("folds decided retries under the newest card but keeps pending and unrelated cards", () => {
    const plugin = { kind: "plugin", pluginId: "ops" } as const;
    const adopted = { kind: "adopted", at: "2026-01-01T00:00:09Z" } as const;
    const retry = (
      id: string,
      seq: number,
      decision: InboxItem["decision"],
      source: MessageSource,
    ) => makeItem({ id, seq, decision, source, dedupeKey: `deploy:site:${seq}` });
    const merged = mergeInboxCardsIntoTimeline({
      entries: [],
      items: [
        retry("r1", 1, adopted, plugin),
        retry("r2", 2, null, plugin),
        retry("r3", 3, adopted, plugin),
        retry("r4", 4, null, plugin),
        retry("pr5", 5, adopted, { kind: "user" }),
        retry("pr6", 6, adopted, { kind: "user" }),
      ],
      createdAtOf: () => "",
      place: (item, earlier) => [item.message.id, earlier.map(({ message }) => message.id)],
    });
    expect(merged).toEqual([
      ["r2", []],
      ["r4", ["r1", "r3"]],
      ["pr5", []],
      ["pr6", []],
    ]);
  });

  it("returns entries unchanged when there are no items", () => {
    const entries = [entry("m1", 1), entry("m2", 2)];
    const merged = mergeInboxCardsIntoTimeline({
      entries,
      items: [],
      createdAtOf: ({ createdAt }) => createdAt,
      place,
    });
    expect(merged).toEqual(entries);
  });
});
