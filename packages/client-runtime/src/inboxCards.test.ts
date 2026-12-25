import { BotId, BotRunId, type InboxItem } from "@t3tools/contracts/bots";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  isAlreadyDecidedRpcError,
  isInboxDecisionInputValid,
  mergeInboxCardsIntoTimeline,
  parseInboxCardPayload,
} from "./inboxCards.ts";

const makeInboxItem = (overrides: {
  readonly id: string;
  readonly seq: number;
  readonly createdAt: string;
  readonly payload: Record<string, unknown>;
}): InboxItem => ({
  message: {
    id: overrides.id,
    seq: overrides.seq,
    topic: "refresh.inbox",
    source: { kind: "thread", threadId: ThreadId.make("bot-conversation:bot-1:1") },
    dedupeKey: overrides.id,
    payload: overrides.payload,
    createdAt: overrides.createdAt,
  },
  decision: null,
});

describe("inboxCards shared logic", () => {
  it("distinguishes task-linked cards from standalone escalations", () => {
    const taskItem = makeInboxItem({
      id: "msg-task",
      seq: 1,
      createdAt: "2026-12-25T00:00:01.000Z",
      payload: {
        title: "Delay migration?",
        detail: "Locks orders table",
        basis: "Dry-run 4 min",
        proposedAction: "Run at 23:00",
        task: {
          taskId: "task-1",
          rootTaskId: "task-1",
          executorBotId: BotId.make("release-bot"),
          executorName: "Release Bot",
          executorThreadId: ThreadId.make("exec-thread"),
          executorRunId: BotRunId.make("run-1"),
          questions: ["Delay migration?"],
        },
      },
    });
    const escalationItem = makeInboxItem({
      id: "msg-esc",
      seq: 2,
      createdAt: "2026-12-25T00:00:02.000Z",
      payload: {
        title: "Renew cert?",
        detail: "Expires in 3 days",
        basis: "ACME NXDOMAIN",
        proposedAction: "Renew now",
        proposerBotId: BotId.make("ops-bot"),
        proposerName: "Ops Bot",
      },
    });

    const parsedTask = parseInboxCardPayload(taskItem);
    const parsedEsc = parseInboxCardPayload(escalationItem);
    expect(parsedTask?.consequenceKind).toBe("task");
    expect(parsedTask?.proposerName).toBe("Release Bot");
    expect(parsedEsc?.consequenceKind).toBe("escalation");
    expect(parsedEsc?.proposerName).toBe("Ops Bot");
  });

  it("validates rejection reasons and recognizes AlreadyDecidedError", () => {
    expect(isInboxDecisionInputValid({ kind: "adopted" })).toBe(true);
    expect(isInboxDecisionInputValid({ kind: "dismissed" })).toBe(true);
    expect(isInboxDecisionInputValid({ kind: "rejected", reason: "  " })).toBe(false);
    expect(isInboxDecisionInputValid({ kind: "rejected", reason: "", reasonCode: "other" })).toBe(
      false,
    );
    expect(
      isInboxDecisionInputValid({ kind: "rejected", reason: "", reasonCode: "wrong_timing" }),
    ).toBe(true);
    expect(isInboxDecisionInputValid({ kind: "rejected", reason: "Wait until 20:00" })).toBe(true);
    expect(isAlreadyDecidedRpcError({ _tag: "AlreadyDecidedError", messageId: "m1" })).toBe(true);
    expect(isAlreadyDecidedRpcError(new Error("network"))).toBe(false);
  });

  it("merges each inbox card once, anchoring task cards after their receipt message", () => {
    const taskCard = makeInboxItem({
      id: "inbox-task-1",
      seq: 2,
      createdAt: "2026-12-25T00:00:05.000Z",
      payload: {
        title: "Approve migration?",
        detail: "Detail",
        basis: "Basis",
        proposedAction: "Delay",
        task: {
          taskId: "task-42",
          rootTaskId: "task-42",
          executorBotId: BotId.make("exec-bot"),
          executorThreadId: null,
          executorRunId: BotRunId.make("run-42"),
          questions: ["Approve migration?"],
        },
      },
    });
    const standalone = makeInboxItem({
      id: "inbox-esc-1",
      seq: 1,
      createdAt: "2026-12-25T00:00:02.000Z",
      payload: {
        title: "Cert renewal",
        detail: "Detail",
        basis: "Basis",
        proposedAction: "Renew",
      },
    });

    const entries = [
      { id: "m1", createdAt: "2026-12-25T00:00:01.000Z" },
      { id: "bot-mail:task-42", createdAt: "2026-12-25T00:00:03.000Z" },
      { id: "m3", createdAt: "2026-12-25T00:00:06.000Z" },
    ];

    const merged = mergeInboxCardsIntoTimeline({
      entries,
      items: [taskCard, taskCard, standalone],
      messageIdOf: (entry) => entry.id,
      createdAtOf: (entry) => entry.createdAt,
      place: (item) => ({ id: `card:${item.message.id}`, createdAt: item.message.createdAt }),
    });

    expect(merged.map((row) => row.id)).toEqual([
      "m1",
      "card:inbox-esc-1",
      "bot-mail:task-42",
      "card:inbox-task-1",
      "m3",
    ]);
  });
});
