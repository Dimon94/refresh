import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { BotId, BotMentionId, type BotMention } from "@t3tools/contracts/bots";
import { type MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as BotDatabase from "../BotDatabase.ts";
import type { BotConversations } from "../contract/services.ts";
import { make, mentionDmMessageId } from "./BotMentions.ts";

const bot = BotId.make("helper");
const origin = ThreadId.make("origin-thread");
const dm = ThreadId.make("helper-dm");
const projectId = ProjectId.make("project");
const avatar = '{"shape":"blob","color":"teal","eyes":"dot"}';

interface FakeMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly runId: RunId | null;
}

/** A bot DM whose runs complete with a reply, or fail, as the test decides. */
function makeWorld() {
  const dmMessages: FakeMessage[] = [];
  const runs: Array<{ id: RunId; userMessageId: string }> = [];
  const accepted = new Set<string>();
  const opened: string[] = [];
  let failRuns = false;

  const deliverToDm = (messageId: string) => {
    accepted.add(messageId);
    const runId = RunId.make(`run:${messageId}`);
    dmMessages.push({ id: messageId, role: "user", text: "prompt", runId: null });
    runs.push({ id: runId, userMessageId: messageId });
    if (!failRuns) {
      dmMessages.push({ id: `reply:${messageId}`, role: "assistant", text: "On it.", runId });
    }
  };

  const projection = (threadId: ThreadId) =>
    Effect.succeed({
      thread: { projectId, title: threadId, deletedAt: null },
      messages:
        threadId === origin
          ? [{ id: "origin-1", role: "user", text: "Ship the release notes.", runId: null }]
          : [...dmMessages],
      runs: threadId === origin ? [] : [...runs],
    });

  const threads = {
    getThreadProjection: projection,
    hasAcceptedReceipt: (commandId: string) => Effect.succeed(accepted.has(commandId)),
    waitForThread: (input: { readonly runId: RunId }) =>
      Effect.succeed({
        threadId: dm,
        run: { id: input.runId, status: failRuns ? "failed" : "completed" },
        timedOut: false,
      }),
    getThreadShell: () =>
      Effect.succeed({ lastError: "provider crashed", usageLimitResetAt: null }),
  } as unknown as ThreadManagementService["Service"];

  const conversations = {
    open: (_botId: BotId, message: { readonly messageId: MessageId }) =>
      Effect.sync(() => {
        opened.push(message.messageId);
        deliverToDm(message.messageId);
        return { threadId: dm };
      }),
  } as unknown as BotConversations["Service"];

  return {
    threads,
    conversations,
    opened,
    deliverToDm,
    setFailRuns: (fail: boolean) => {
      failRuns = fail;
    },
  };
}

const withDatabase = <A, E>(
  body: Effect.Effect<A, E, BotDatabase.BotDatabase | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-mentions-test-" });
    const database = BotDatabase.layer.pipe(
      Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, { prefix: "t3-bot-mentions-" })),
    );
    return yield* body.pipe(Effect.provide(database));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const seedBot = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, conversation_thread_id,
      model_selection_json, credential_refs_json, allowed_topics_json, source_json, status,
      created_by_json)
    VALUES (${bot}, 'Helper', ${avatar}, 'home', ${dm},
      '{}', '[]', '[]', '{}', 'enabled', '{}')
  `;
  yield* sql`
    INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
    VALUES (${bot}, ${dm}, 'conversation', '2026-12-23T00:00:00.000Z')
  `;
});

const settled = (
  service: Effect.Success<ReturnType<typeof make>>,
  mentionId: string,
  attempt = 1,
): Effect.Effect<BotMention> =>
  service.subscribeThread(origin).pipe(
    Stream.map((mentions) => mentions.find(({ id }) => id === mentionId)),
    Stream.filter(
      (mention): mention is BotMention =>
        mention?.attempt === attempt &&
        (mention.status === "completed" || mention.status === "failed"),
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

describe("BotMentions", () => {
  it.effect("delivers a repeated mention once and replies in the origin thread", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* seedBot;
        const world = makeWorld();
        const service = yield* make(world.conversations).pipe(
          Effect.provideService(ThreadManagementService, world.threads),
        );
        const mentionId = BotMentionId.make("mention-1");
        const input = { mentionId, botId: bot, originThreadId: origin, instruction: " Summarize " };
        yield* Effect.all([service.summon(input), service.summon(input)], {
          concurrency: "unbounded",
        });
        const mention = yield* settled(service, mentionId);

        expect(mention).toMatchObject({
          status: "completed",
          replyText: "On it.",
          instruction: "Summarize",
          dmThreadId: dm,
          contextMessageCount: 1,
        });
        expect(world.opened).toEqual([mentionDmMessageId(mentionId, 1)]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("runs a repeated retry of the same attempt once", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* seedBot;
        const world = makeWorld();
        world.setFailRuns(true);
        const service = yield* make(world.conversations).pipe(
          Effect.provideService(ThreadManagementService, world.threads),
        );
        const mentionId = BotMentionId.make("mention-2");
        yield* service.summon({ mentionId, botId: bot, originThreadId: origin, instruction: "Go" });
        expect(yield* settled(service, mentionId)).toMatchObject({
          status: "failed",
          errorCode: "unknown",
          attempt: 1,
        });

        world.setFailRuns(false);
        const retry = { mentionId, attempt: 2 };
        yield* Effect.all([service.retry(retry), service.retry(retry)], {
          concurrency: "unbounded",
        });
        expect(yield* settled(service, mentionId, 2)).toMatchObject({
          status: "completed",
          attempt: 2,
        });
        yield* service.retry(retry);

        expect(world.opened).toEqual([
          mentionDmMessageId(mentionId, 1),
          mentionDmMessageId(mentionId, 2),
        ]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("finishes a mention after a restart without sending it to the bot again", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* seedBot;
        const sql = yield* BotDatabase.BotDatabase;
        const mentionId = BotMentionId.make("mention-3");
        const dmMessageId = mentionDmMessageId(mentionId, 1);
        // The server stopped after the DM accepted the prompt but before the mention recorded it.
        yield* sql`
          INSERT INTO bot_mentions (id, origin_thread_id, after_message_id, bot_id, bot_name,
            bot_avatar_json, instruction, prompt, context_message_count, context_truncated,
            status, attempt, dm_message_id, created_at)
          VALUES (${mentionId}, ${origin}, 'origin-1', ${bot}, 'Helper', ${avatar}, 'Go', 'prompt',
            1, 0, 'queued', 1, ${dmMessageId}, '2026-12-23T00:00:00.000Z')
        `;
        const world = makeWorld();
        world.deliverToDm(dmMessageId);

        const service = yield* make(world.conversations).pipe(
          Effect.provideService(ThreadManagementService, world.threads),
        );
        yield* service.reconcile();

        expect(yield* settled(service, mentionId)).toMatchObject({
          status: "completed",
          replyText: "On it.",
          dmThreadId: dm,
        });
        expect(world.opened).toEqual([]);
      }).pipe(Effect.scoped),
    ),
  );
});
