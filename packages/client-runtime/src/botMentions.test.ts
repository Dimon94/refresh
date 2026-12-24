import { describe, expect, it } from "vite-plus/test";

import type { BotMention } from "@t3tools/contracts/bots";

import {
  botMentionRetryInput,
  mentionableBots,
  mergeBotMentionsIntoTimeline,
  parseLeadingBotSummon,
  rankComposerBotMentions,
} from "./botMentions.ts";

const bot = (name: string, status = "enabled") => ({ id: name, name, status });

describe("parseLeadingBotSummon", () => {
  const bots = [bot("Review"), bot("Review Bot"), bot("小助手")];

  it.each([
    ["@review check this", "Review", "check this"],
    ["  @Review Bot check this", "Review Bot", "check this"],
    ["@Review Bot", "Review Bot", ""],
    ["@小助手 看一下\n第二行", "小助手", "看一下\n第二行"],
  ])("reads %j", (text, name, instruction) => {
    expect(parseLeadingBotSummon(text, bots)).toEqual({
      bot: expect.objectContaining({ name }),
      instruction,
    });
  });

  it.each(["ask @Review to check", "@reviewer check", "@Review/file.ts check", "Review check"])(
    "leaves %j for the thread's agent",
    (text) => expect(parseLeadingBotSummon(text, bots)).toBeNull(),
  );
});

it("offers turned-on bots except the conversation's own, best name match first", () => {
  const bots = mentionableBots(
    [bot("Self"), bot("Off Ops", "disabled"), bot("DevOps"), bot("My Ops"), bot("Ops")],
    "Self",
  );
  expect(rankComposerBotMentions(bots, "ops").map(({ name }) => name)).toEqual([
    "Ops",
    "My Ops",
    "DevOps",
  ]);
});

it("keeps a mention after its message and work already shown, but before later replies", () => {
  const entry = (id: string, second: number) => ({ id, createdAt: `2026-01-01T00:00:0${second}Z` });
  const mention = (id: string, afterMessageId: string | null, second: number) => ({
    ...entry(id, second),
    afterMessageId,
  });
  const merged = mergeBotMentionsIntoTimeline({
    entries: [entry("m1", 1), entry("work", 2), entry("m2", 5)],
    mentions: [
      mention("later", "m2", 4),
      mention("second", "m1", 3),
      mention("missing", "gone", 0),
    ],
    messageIdOf: ({ id }) => id,
    createdAtOf: ({ createdAt }) => createdAt,
    place: ({ id }) => ({ id: `@${id}` }),
  });
  expect(merged.map(({ id }) => id)).toEqual(["@missing", "m1", "work", "@second", "m2", "@later"]);
});

it("retries a failed mention with the next attempt, unless its bot is gone", () => {
  const failed = (errorCode: BotMention["errorCode"]) =>
    ({ id: "mention", status: "failed", attempt: 2, errorCode }) as unknown as BotMention;
  expect(botMentionRetryInput(failed("usage_limit"))).toEqual({ mentionId: "mention", attempt: 3 });
  expect(botMentionRetryInput(failed("bot_deleted"))).toBeNull();
  expect(botMentionRetryInput({ ...failed(null), status: "completed" })).toBeNull();
});
