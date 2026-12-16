import { BotId, botConversationThreadId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isEmptyBotConversationThread,
  resolveBotActiveThreadId,
  type BotConversationShellSummary,
} from "./bots.ts";

const botId = BotId.make("weekly-bot");
const conv1 = botConversationThreadId(botId, 1);
const conv2 = botConversationThreadId(botId, 2);

const makeShell = (
  overrides: Partial<BotConversationShellSummary> = {},
): BotConversationShellSummary => ({
  id: conv1,
  deletedAt: null,
  archivedAt: null,
  settledOverride: null,
  itemCount: 0,
  visibleItemCount: 0,
  latestUserMessageAt: null,
  latestRun: null,
  ...overrides,
});

describe("bot lazy materialization helpers", () => {
  it("flags only 0-message bot-conversation threads as empty", () => {
    expect(isEmptyBotConversationThread(makeShell())).toBe(true);
    expect(isEmptyBotConversationThread(makeShell({ id: ThreadId.make("regular-thread") }))).toBe(
      false,
    );
    expect(isEmptyBotConversationThread(makeShell({ itemCount: 1 }))).toBe(false);
    expect(isEmptyBotConversationThread(makeShell({ visibleItemCount: 1 }))).toBe(false);
    expect(
      isEmptyBotConversationThread(makeShell({ latestUserMessageAt: "2026-12-16T00:00:00.000Z" })),
    ).toBe(false);
  });

  it("resolves active thread only when present, open, and non-empty", () => {
    expect(resolveBotActiveThreadId({ conversationThreadId: null }, [makeShell()])).toBeNull();
    expect(resolveBotActiveThreadId({ conversationThreadId: conv1 }, [])).toBeNull();
    expect(resolveBotActiveThreadId({ conversationThreadId: conv1 }, [makeShell()])).toBeNull();
    expect(
      resolveBotActiveThreadId({ conversationThreadId: conv1 }, [
        makeShell({ itemCount: 2, settledOverride: "settled" }),
      ]),
    ).toBeNull();
    expect(
      resolveBotActiveThreadId({ conversationThreadId: conv1 }, [
        makeShell({ itemCount: 2, deletedAt: "2026-12-16T00:00:00.000Z" }),
      ]),
    ).toBeNull();
    expect(
      resolveBotActiveThreadId({ conversationThreadId: conv2 }, [
        makeShell({ id: conv1, itemCount: 2 }),
        makeShell({ id: conv2, itemCount: 2 }),
      ]),
    ).toBe(conv2);
  });
});
