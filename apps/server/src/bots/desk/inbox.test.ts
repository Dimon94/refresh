import { BotId, BotRunId, type InboxItem, type MessageSource } from "@t3tools/contracts/bots";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { botHomeDirectory } from "../../project/ManagedProjectFolders.ts";
import { BotBoardChanges, BotDatabase, layer as botDatabaseLayer } from "../BotDatabase.ts";
import {
  BotRunService,
  BuiltInDesk,
  TopicBus,
  builtInDeskLayer,
  topicBusLayer,
} from "../contract/services.ts";
import { CanReadInboxSourceThread, listInbox } from "./inbox.ts";

const inbox = "refresh.inbox";
const decidedTopic = "refresh.inbox.decided";
const page = { limit: 10 };
const botId = BotId.make("inbox-bot");
const runId = BotRunId.make("inbox-run");
const runThread = ThreadId.make("run-conversation");
const chatThread = ThreadId.make("chat-conversation");
const deletedThread = ThreadId.make("deleted-conversation");
const trigger = () => vi.fn(() => Effect.die("An Inbox action triggered a Bot."));

const withInbox = <A, E, R>(body: Effect.Effect<A, E, R>, triggerRun: ReturnType<typeof trigger>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "dd787-inbox-test-" });
    const services = Layer.mergeAll(
      builtInDeskLayer,
      topicBusLayer,
      Layer.mock(BotRunService)({ trigger: triggerRun }),
    ).pipe(
      Layer.provide(
        Layer.mock(ThreadManagementService)({
          getThreadTitles: (ids) =>
            Effect.succeed(
              Object.fromEntries(
                ids.filter((id) => id === runThread || id === chatThread).map((id) => [id, id]),
              ),
            ),
        }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(dir, dir)),
    );
    return yield* body.pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

function publish(
  bus: TopicBus["Service"],
  title: string,
  source: MessageSource = { kind: "user" },
  detail = "Details",
) {
  return bus
    .emit(source, {
      topic: inbox,
      payload: { title, detail, basis: "Reviewed evidence", proposedAction: "Proceed" },
    })
    .pipe(Effect.map(({ message }) => message));
}

const seedSourceRun = Effect.fnUntraced(function* () {
  const sql = yield* BotDatabase;
  yield* sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
      credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
    VALUES (${botId}, 'Fixture', '{}', ${ProjectId.make("inbox-fixture")}, '{}', '[]',
      '["refresh.inbox"]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
  `;
  yield* sql`
    INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
    VALUES (${runId}, ${botId}, '{"kind":"manual","by":"user"}', ${runThread},
      '2026-12-09T00:00:00.000Z', 'running')
  `;
});

const otherBotId = BotId.make("other-inbox-bot");
const otherThread = ThreadId.make("other-conversation");
const linkedBotId = BotId.make("linked-inbox-bot");
const linkedThread = ThreadId.make("linked-conversation");

const seedBot = Effect.fnUntraced(function* (
  id: BotId,
  name: string,
  conversationThreadId: ThreadId | null,
) {
  const sql = yield* BotDatabase;
  yield* sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, conversation_thread_id,
      model_selection_json, credential_refs_json, allowed_topics_json, source_json, status,
      created_by_json)
    VALUES (${id}, ${name}, '{}', ${ProjectId.make("inbox-fixture")}, ${conversationThreadId},
      '{}', '[]', '["refresh.inbox"]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
  `;
});

it.effect(
  "S14/S5 commits adoption and preset rejection once, publishes notices, and updates the pending count",
  () => {
    const triggerRun = trigger();
    return withInbox(
      Effect.gen(function* () {
        const desk = yield* BuiltInDesk;
        const bus = yield* TopicBus;
        const sql = yield* BotDatabase;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir } = yield* ServerConfig.ServerConfig;
        yield* seedSourceRun();
        const home = botHomeDirectory(baseDir, botId, path);
        yield* fs.makeDirectory(home, { recursive: true });
        const memory = path.join(home, "MEMORY.md");
        yield* fs.writeFileString(memory, "Existing bot memory\r\n");
        const memoryBefore = yield* fs.readFile(memory);

        const first = yield* publish(bus, "Release", { kind: "user" }, "x".repeat(65_440));
        const second = yield* publish(bus, "Renew", { kind: "bot_run", botId, botRunId: runId });
        expect(
          yield* Effect.flip(publish(bus, "Too large", { kind: "user" }, "x".repeat(65_537))),
        ).toMatchObject({ _tag: "PayloadInvalidError" });
        expect(yield* desk.listInbox("pending", page)).toEqual([
          { message: second, decision: null, proposerName: "Fixture" },
          { message: first, decision: null },
        ]);
        expect(yield* desk.listInbox("pending", { beforeSeq: second.seq, limit: 1 })).toEqual([
          { message: first, decision: null },
        ]);

        const subscriber = yield* bus.subscribe(decidedTopic).pipe(
          Stream.take(2),
          Stream.tap((notice) =>
            desk
              .listInbox("decided", page)
              .pipe(
                Effect.tap((history) =>
                  Effect.sync(() =>
                    expect(history).toContainEqual(
                      expect.objectContaining(notice.payload as Record<string, unknown>),
                    ),
                  ),
                ),
              ),
          ),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const counts = yield* Queue.unbounded<number>();
        yield* desk.pendingInboxCount().pipe(
          Stream.runForEach((count) => Queue.offer(counts, count)),
          Effect.forkChild({ startImmediately: true }),
        );
        expect(yield* Queue.take(counts)).toBe(2);

        const aborted = yield* Effect.flip(
          sql.withTransaction(
            desk.decide(first.id, { kind: "adopted" }).pipe(Effect.andThen(Effect.fail("abort"))),
          ),
        );
        expect(aborted).toBe("abort");
        expect(yield* bus.read(decidedTopic, page)).toEqual([]);
        expect(yield* desk.listInbox("decided", page)).toEqual([]);

        const adopted = yield* desk.decide(first.id, { kind: "adopted" });
        expect(adopted).toEqual({
          message: first,
          decision: { kind: "adopted", at: "1970-01-01T00:00:00.000Z" },
        });
        expect(yield* Queue.take(counts)).toBe(1);
        expect(
          yield* Effect.flip(desk.decide(second.id, { kind: "rejected", reason: " \n " })),
        ).toMatchObject({ _tag: "ReasonRequiredError", messageId: second.id });
        expect(yield* desk.listInbox("pending", page)).toEqual([
          { message: second, decision: null, proposerName: "Fixture" },
        ]);
        const rejected = yield* desk.decide(second.id, {
          kind: "rejected",
          reason: " \n ",
          reasonCode: "wrong_timing",
        });
        expect(rejected).toEqual({
          message: second,
          decision: {
            kind: "rejected",
            at: "1970-01-01T00:00:00.000Z",
            reason: "Not right now",
            reasonCode: "wrong_timing",
          },
        });
        expect(
          yield* sql`
          SELECT reason, reason_code FROM desk_decisions WHERE message_id = ${second.id}
        `,
        ).toEqual([{ reason: "Not right now", reason_code: "wrong_timing" }]);
        expect(yield* Queue.take(counts)).toBe(0);
        expect(
          yield* Effect.flip(
            desk.decide(second.id, { kind: "rejected", reason: "", reasonCode: "other" }),
          ),
        ).toMatchObject({
          _tag: "AlreadyDecidedError",
          messageId: second.id,
        });

        const received = yield* Fiber.join(subscriber);
        expect(received).toMatchObject([
          { source: { kind: "host" }, topic: decidedTopic, dedupeKey: first.id, payload: adopted },
          {
            source: { kind: "host" },
            topic: decidedTopic,
            dedupeKey: second.id,
            payload: rejected,
          },
        ]);
        expect(yield* bus.read(decidedTopic, page)).toEqual(received);
        expect(yield* desk.listInbox("pending", page)).toEqual([]);
        expect(yield* desk.listInbox("decided", page)).toEqual([
          { ...rejected, proposerName: "Fixture" },
          adopted,
        ]);
        expect(yield* fs.readFile(memory)).toEqual(memoryBefore);
        expect(yield* sql`SELECT id FROM bot_runs`).toEqual([{ id: runId }]);
        expect(triggerRun).not.toHaveBeenCalled();
      }),
      triggerRun,
    );
  },
);

it.effect("S5 keeps trimmed explanations for preset and other rejection codes", () =>
  withInbox(
    Effect.gen(function* () {
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const preset = yield* publish(bus, "Preset");
      const other = yield* publish(bus, "Other");
      expect(
        yield* Effect.flip(
          desk.decide(other.id, { kind: "rejected", reasonCode: "other", reason: " \n " }),
        ),
      ).toMatchObject({ _tag: "ReasonRequiredError", messageId: other.id });

      const rejectedPreset = yield* desk.decide(preset.id, {
        kind: "rejected",
        reasonCode: "risk_too_high",
        reason: "  Over this quarter's budget  ",
      });
      const rejectedOther = yield* desk.decide(other.id, {
        kind: "rejected",
        reasonCode: "other",
        reason: "  Already handled  ",
      });
      expect(rejectedPreset.decision).toMatchObject({
        kind: "rejected",
        reasonCode: "risk_too_high",
        reason: "Over this quarter's budget",
      });
      expect(rejectedOther.decision).toMatchObject({
        kind: "rejected",
        reasonCode: "other",
        reason: "Already handled",
      });
      expect(yield* desk.listInbox("decided", page)).toEqual([rejectedOther, rejectedPreset]);
    }),
    trigger(),
  ),
);

it.effect("S5 migrates old decisions on database startup and can reopen them again", () =>
  withInbox(
    Effect.gen(function* () {
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const sql = yield* BotDatabase;
      const legacy = yield* publish(bus, "Legacy decision");
      const item = yield* desk.decide(legacy.id, {
        kind: "rejected",
        reason: " Legacy explanation ",
      });
      expect(item.decision).toEqual({
        kind: "rejected",
        at: "1970-01-01T00:00:00.000Z",
        reason: "Legacy explanation",
      });
      const columns = yield* sql<{ name: string }>`PRAGMA table_info(desk_decisions)`;
      if (columns.some(({ name }) => name === "reason_code")) {
        yield* sql`ALTER TABLE desk_decisions DROP COLUMN reason_code`;
      }

      const readMigrated = Effect.gen(function* () {
        const reopened = yield* BotDatabase;
        const columns = yield* reopened<{ name: string }>`PRAGMA table_info(desk_decisions)`;
        expect(columns.filter(({ name }) => name === "reason_code")).toHaveLength(1);
        expect(yield* listInbox("decided", page)).toEqual([item]);
      }).pipe(Effect.provide(botDatabaseLayer, { local: true }));

      yield* readMigrated;
      yield* readMigrated;
    }),
    trigger(),
  ),
);

it.effect(
  "S22 resolves recorded sources without decisions and can still adopt when the source is deleted",
  () => {
    const triggerRun = trigger();
    return withInbox(
      Effect.gen(function* () {
        const bus = yield* TopicBus;
        const desk = yield* BuiltInDesk;
        yield* seedSourceRun();
        const fromRun = yield* publish(
          bus,
          "Run item",
          { kind: "bot_run", botId, botRunId: runId },
          "Read https://example.test/other-thread",
        );
        const fromChat = yield* publish(bus, "Chat item", { kind: "thread", threadId: chatThread });
        const fromDeleted = yield* publish(bus, "Deleted item", {
          kind: "thread",
          threadId: deletedThread,
        });
        const snapshot = yield* desk.listInbox("pending", page);
        expect(yield* Stream.runHead(desk.pendingInboxCount())).toEqual(Option.some(3));

        expect(yield* desk.sourceOf(fromRun.id)).toEqual({ kind: "thread", threadId: runThread });
        expect(yield* desk.sourceOf(fromChat.id)).toEqual({ kind: "thread", threadId: chatThread });
        expect(yield* desk.sourceOf(fromDeleted.id)).toEqual({ kind: "deleted" });
        expect(
          yield* desk
            .sourceOf(fromRun.id)
            .pipe(Effect.provideService(CanReadInboxSourceThread, false)),
        ).toEqual({ kind: "forbidden" });
        expect(yield* desk.listInbox("pending", page)).toEqual(snapshot);
        expect(yield* desk.listInbox("decided", page)).toEqual([]);
        expect(yield* Stream.runHead(desk.pendingInboxCount())).toEqual(Option.some(3));
        expect(yield* bus.read(decidedTopic, page)).toEqual([]);

        expect(yield* desk.decide(fromDeleted.id, { kind: "adopted" })).toMatchObject({
          message: fromDeleted,
          decision: { kind: "adopted" },
        });
        expect(yield* Stream.runHead(desk.pendingInboxCount())).toEqual(Option.some(2));
        expect(triggerRun).not.toHaveBeenCalled();
      }),
      triggerRun,
    );
  },
);
it.effect("S5 records dismissals without a reason and notifies subscribers", () => {
  const triggerRun = trigger();
  return withInbox(
    Effect.gen(function* () {
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const sql = yield* BotDatabase;
      const item = yield* publish(bus, "Noise");
      const dismissed = yield* desk.decide(item.id, { kind: "dismissed" });
      expect(dismissed).toEqual({
        message: item,
        decision: { kind: "dismissed", at: "1970-01-01T00:00:00.000Z" },
      });
      expect(yield* sql`SELECT kind, reason, reason_code FROM desk_decisions`).toEqual([
        { kind: "dismissed", reason: null, reason_code: null },
      ]);
      expect(yield* desk.listInbox("pending", page)).toEqual([]);
      expect(yield* desk.listInbox("decided", page)).toEqual([dismissed]);
      expect(yield* Effect.flip(desk.decide(item.id, { kind: "adopted" }))).toMatchObject({
        _tag: "AlreadyDecidedError",
        messageId: item.id,
      });
      expect(yield* bus.read(decidedTopic, page)).toMatchObject([
        { source: { kind: "host" }, dedupeKey: item.id, payload: dismissed },
      ]);
      expect(triggerRun).not.toHaveBeenCalled();
    }),
    triggerRun,
  );
});

it.effect(
  "S5 supersedes only the publisher's own pending Inbox items and notifies each dismissal",
  () => {
    const triggerRun = trigger();
    return withInbox(
      Effect.gen(function* () {
        const desk = yield* BuiltInDesk;
        const bus = yield* TopicBus;
        const sql = yield* BotDatabase;
        const plugin = { kind: "plugin", pluginId: "venture-os" } as const;
        const otherPlugin = { kind: "plugin", pluginId: "other-plugin" } as const;

        const staleOne = yield* bus
          .emit(plugin, {
            topic: inbox,
            dedupeKey: "vos.domain_launch:launch-1:purchase",
            payload: { title: "First", detail: "d", basis: "b", proposedAction: "p" },
          })
          .pipe(Effect.map(({ message }) => message));
        const staleTwo = yield* bus
          .emit(plugin, {
            topic: inbox,
            dedupeKey: "vos.domain_launch:launch-2:purchase",
            payload: { title: "Second", detail: "d", basis: "b", proposedAction: "p" },
          })
          .pipe(Effect.map(({ message }) => message));
        const foreign = yield* bus
          .emit(otherPlugin, {
            topic: inbox,
            dedupeKey: "vos.domain_launch:launch-foreign:purchase",
            payload: { title: "Foreign", detail: "d", basis: "b", proposedAction: "p" },
          })
          .pipe(Effect.map(({ message }) => message));
        const alreadyDecided = yield* bus
          .emit(plugin, {
            topic: inbox,
            dedupeKey: "vos.domain_launch:launch-decided:purchase",
            payload: { title: "Decided", detail: "d", basis: "b", proposedAction: "p" },
          })
          .pipe(Effect.map(({ message }) => message));
        yield* desk.decide(alreadyDecided.id, { kind: "adopted" });
        expect(
          yield* Effect.flip(
            bus.emit(plugin, {
              topic: "refresh.activity",
              supersede: ["x"],
              payload: { summary: "s", detail: "d", basis: "b" },
            }),
          ),
        ).toMatchObject({ _tag: "PayloadInvalidError" });

        const subscriber = yield* bus
          .subscribe(decidedTopic)
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        const replacement = yield* bus.emit(plugin, {
          topic: inbox,
          dedupeKey: "vos.domain_launch:launch-3:purchase",
          supersede: ["vos.domain_launch:"],
          payload: { title: "Replacement", detail: "d", basis: "b", proposedAction: "p" },
        });
        expect(replacement.duplicate).toBe(false);

        const decisions = yield* sql<{ message_id: string; kind: string }>`
          SELECT message_id, kind FROM desk_decisions ORDER BY message_id
        `;

        expect(new Set(decisions.map(({ message_id }) => message_id))).toEqual(
          new Set([staleOne.id, staleTwo.id, alreadyDecided.id]),
        );
        expect(new Set(decisions.map(({ kind }) => kind))).toEqual(
          new Set(["dismissed", "adopted"]),
        );

        const received = yield* Fiber.join(subscriber);
        const supersededIds = new Set(
          received
            .map(
              (notice) => notice.payload as { message: { id: string }; decision: { kind: string } },
            )
            .filter((payload) => payload.decision?.kind === "dismissed")
            .map((payload) => payload.message.id),
        );
        expect(supersededIds).toEqual(new Set([staleOne.id, staleTwo.id]));

        const pending = yield* desk.listInbox("pending", page);
        expect(pending.map(({ message }) => message.id)).toEqual([
          replacement.message.id,
          foreign.id,
        ]);
        const decided = yield* desk.listInbox("decided", page);
        expect(
          decided
            .filter(({ decision }) => decision?.kind === "dismissed")
            .map(({ message }) => message.id)
            .sort(),
        ).toEqual([staleOne.id, staleTwo.id].sort());
        expect(triggerRun).not.toHaveBeenCalled();
      }),
      triggerRun,
    );
  },
);

it.effect("S5 rebuilds pre-dismissal decision tables and keeps their rows", () =>
  withInbox(
    Effect.gen(function* () {
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const sql = yield* BotDatabase;
      const legacy = yield* publish(bus, "Legacy decision");
      yield* desk.decide(legacy.id, { kind: "adopted" });
      yield* sql`ALTER TABLE desk_decisions RENAME TO desk_decisions_rebuilt`;
      yield* sql`
        CREATE TABLE desk_decisions (
          message_id TEXT PRIMARY KEY NOT NULL REFERENCES topic_messages(id),
          kind TEXT NOT NULL CHECK (kind IN ('undone', 'adopted', 'rejected')),
          at TEXT NOT NULL,
          reason TEXT,
          reason_code TEXT,
          CHECK (
            (kind = 'rejected' AND reason IS NOT NULL AND length(trim(reason)) > 0)
            OR (kind <> 'rejected' AND reason IS NULL)
          )
        )
      `;
      yield* sql`
        INSERT INTO desk_decisions (message_id, kind, at, reason, reason_code)
        SELECT message_id, kind, at, reason, reason_code FROM desk_decisions_rebuilt
      `;
      yield* sql`DROP TABLE desk_decisions_rebuilt`;

      const readMigrated = Effect.gen(function* () {
        const reopened = yield* BotDatabase;
        const [schema] = yield* reopened<{ sql: string }>`
          SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'desk_decisions'
        `;
        expect(schema!.sql).toContain("'dismissed'");
        expect(yield* listInbox("decided", page)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              message: expect.objectContaining({ id: legacy.id }),
              decision: expect.objectContaining({ kind: "adopted" }),
            }),
          ]),
        );
      }).pipe(Effect.provide(botDatabaseLayer, { local: true }));

      yield* readMigrated;
      yield* readMigrated;
      const fresh = yield* publish(bus, "Fresh noise");
      expect(yield* desk.decide(fresh.id, { kind: "dismissed" })).toMatchObject({
        decision: { kind: "dismissed" },
      });
    }),
    trigger(),
  ),
);

it.effect(
  "listInboxForThread matches bot runs, thread sources, routed plugins, and board links",
  () =>
    withInbox(
      Effect.gen(function* () {
        const desk = yield* BuiltInDesk;
        const bus = yield* TopicBus;
        const sql = yield* BotDatabase;
        yield* seedSourceRun();
        yield* sql`UPDATE bots SET conversation_thread_id = ${runThread} WHERE id = ${botId}`;
        yield* seedBot(otherBotId, "Other", otherThread);

        const fromRun = yield* publish(bus, "Run item", {
          kind: "bot_run",
          botId,
          botRunId: runId,
        });
        const fromThread = yield* publish(bus, "Thread item", {
          kind: "thread",
          threadId: runThread,
        });
        const anchored = yield* bus
          .emit(
            { kind: "plugin", pluginId: "venture-os" },
            {
              topic: inbox,
              payload: {
                title: "Anchored",
                detail: "Details",
                basis: "Reviewed evidence",
                proposedAction: "Proceed",
                anchorThreadId: runThread,
              },
            },
          )
          .pipe(Effect.map(({ message }) => message));
        const targeted = yield* bus
          .emit(
            { kind: "plugin", pluginId: "venture-os" },
            {
              topic: inbox,
              payload: {
                title: "Targeted",
                detail: "Details",
                basis: "Reviewed evidence",
                proposedAction: "Proceed",
                targetBotId: otherBotId,
              },
            },
          )
          .pipe(Effect.map(({ message }) => message));
        const linked = yield* publish(bus, "Linked", { kind: "plugin", pluginId: "venture-os" });
        yield* sql`
          INSERT INTO bot_board_items
            (id, bot_id, title, linked_inbox_id, created_at, updated_at)
          VALUES
            ('linked-inbox-item', ${otherBotId}, 'Linked inbox', ${linked.id},
              '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
        `;

        expect(
          (yield* desk.listInboxForThread(runThread)).map(({ message }) => message.id),
        ).toEqual([fromRun.id, fromThread.id, anchored.id]);
        expect(
          (yield* desk.listInboxForThread(otherThread)).map(({ message }) => message.id),
        ).toEqual([targeted.id, linked.id]);
      }),
      trigger(),
    ),
);

it.effect("listInboxForThread excludes unrouted plugin items from bot conversations", () =>
  withInbox(
    Effect.gen(function* () {
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const sql = yield* BotDatabase;
      yield* seedSourceRun();
      yield* sql`UPDATE bots SET conversation_thread_id = ${runThread} WHERE id = ${botId}`;
      yield* seedBot(otherBotId, "Other", otherThread);
      const unrouted = yield* publish(bus, "Unrouted", {
        kind: "plugin",
        pluginId: "venture-os",
      });

      expect(yield* desk.listInboxForThread(runThread)).toEqual([]);
      expect(yield* desk.listInboxForThread(otherThread)).toEqual([]);
      const pending = yield* desk.listInbox("pending", page);
      expect(pending.map(({ message }) => message.id)).toEqual([unrouted.id]);
    }),
    trigger(),
  ),
);

it.effect("listInbox projects proposer names for bot runs, threads, links, and host runs", () =>
  withInbox(
    Effect.gen(function* () {
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const sql = yield* BotDatabase;
      yield* seedSourceRun();
      yield* sql`UPDATE bots SET conversation_thread_id = ${runThread} WHERE id = ${botId}`;
      yield* seedBot(otherBotId, "Other Bot", otherThread);
      yield* seedBot(linkedBotId, "Linked Bot", null);
      yield* sql`
        INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
        VALUES (${linkedBotId}, ${linkedThread}, 'conversation', '2026-12-09T00:00:00.000Z')
      `;

      const fromRun = yield* publish(bus, "Run", { kind: "bot_run", botId, botRunId: runId });
      const fromThread = yield* publish(bus, "Thread", {
        kind: "thread",
        threadId: runThread,
      });
      const fromLink = yield* publish(bus, "Link", {
        kind: "thread",
        threadId: linkedThread,
      });
      const fromHost = yield* bus
        .emit(
          { kind: "host", run: { botId: otherBotId, runId } },
          {
            topic: inbox,
            payload: {
              title: "Host",
              detail: "Details",
              basis: "Reviewed evidence",
              proposedAction: "Proceed",
            },
          },
        )
        .pipe(Effect.map(({ message }) => message));
      const fromPlugin = yield* publish(bus, "Plugin", {
        kind: "plugin",
        pluginId: "venture-os",
      });

      const byId = new Map(
        (yield* desk.listInbox("pending", page)).map((item) => [item.message.id, item]),
      );
      expect(byId.get(fromRun.id)?.proposerName).toBe("Fixture");
      expect(byId.get(fromThread.id)?.proposerName).toBe("Fixture");
      expect(byId.get(fromLink.id)?.proposerName).toBe("Linked Bot");
      expect(byId.get(fromHost.id)?.proposerName).toBe("Other Bot");
      expect(Object.hasOwn(byId.get(fromPlugin.id)!, "proposerName")).toBe(false);
    }),
    trigger(),
  ),
);

it.effect("subscribeThreadInbox emits initial and live updates through decisions", () =>
  withInbox(
    Effect.gen(function* () {
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const updates = yield* Queue.unbounded<readonly InboxItem[]>();
      const fiber = yield* desk.subscribeThreadInbox(runThread).pipe(
        Stream.runForEach((items) => Queue.offer(updates, items)),
        Effect.forkChild({ startImmediately: true }),
      );

      expect(yield* Queue.take(updates)).toEqual([]);
      yield* Effect.yieldNow;
      const item = yield* publish(bus, "Live", { kind: "thread", threadId: runThread });
      expect(yield* Queue.take(updates)).toMatchObject([
        { message: { id: item.id }, decision: null },
      ]);

      yield* desk.decide(item.id, { kind: "adopted" });
      expect(yield* Queue.take(updates)).toMatchObject([
        { message: { id: item.id }, decision: { kind: "adopted" } },
      ]);
      yield* Fiber.interrupt(fiber);
    }),
    trigger(),
  ),
);

it.effect(
  "subscribeThreadInbox emits late board links to an inbox message",
  () =>
    withInbox(
      Effect.gen(function* () {
        const desk = yield* BuiltInDesk;
        const bus = yield* TopicBus;
        const sql = yield* BotDatabase;
        const boardChanges = yield* BotBoardChanges;
        yield* seedBot(botId, "Fixture", runThread);
        const updates = yield* Queue.unbounded<readonly InboxItem[]>();
        const fiber = yield* desk.subscribeThreadInbox(runThread).pipe(
          Stream.runForEach((items) => Queue.offer(updates, items)),
          Effect.forkChild({ startImmediately: true }),
        );

        expect(yield* Queue.take(updates)).toEqual([]);
        const item = yield* publish(bus, "Late linked", {
          kind: "plugin",
          pluginId: "venture-os",
        });
        expect(yield* Queue.take(updates)).toEqual([]);
        yield* sql`
          INSERT INTO bot_board_items
            (id, bot_id, title, linked_inbox_id, created_at, updated_at)
          VALUES
            ('late-linked-inbox-item', ${botId}, 'Late linked inbox', ${item.id},
              '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
        `;
        yield* PubSub.publish(boardChanges, botId);
        expect(yield* Queue.take(updates)).toMatchObject([
          { message: { id: item.id }, decision: null },
        ]);
        yield* Fiber.interrupt(fiber);
      }),
      trigger(),
    ),
);

it.effect("TopicBus guards host-only proposer fields and routed inbox fields", () =>
  withInbox(
    Effect.gen(function* () {
      const bus = yield* TopicBus;
      yield* seedSourceRun();
      const base = {
        title: "Guarded",
        detail: "Details",
        basis: "Reviewed evidence",
        proposedAction: "Proceed",
      };
      const nonHostSources: readonly MessageSource[] = [
        { kind: "plugin", pluginId: "venture-os" },
        { kind: "thread", threadId: runThread },
        { kind: "bot_run", botId, botRunId: runId },
        { kind: "user" },
      ];

      for (const payload of [
        { ...base, proposerBotId: botId },
        { ...base, proposerName: "Fixture" },
      ]) {
        for (const source of nonHostSources) {
          expect(yield* Effect.flip(bus.emit(source, { topic: inbox, payload }))).toMatchObject({
            _tag: "PayloadInvalidError",
          });
        }
      }

      const routedNonPluginSources: readonly MessageSource[] = [
        { kind: "thread", threadId: runThread },
        { kind: "bot_run", botId, botRunId: runId },
        { kind: "user" },
      ];
      for (const payload of [
        { ...base, targetBotId: botId },
        { ...base, anchorThreadId: runThread },
      ]) {
        for (const source of routedNonPluginSources) {
          expect(yield* Effect.flip(bus.emit(source, { topic: inbox, payload }))).toMatchObject({
            _tag: "PayloadInvalidError",
          });
        }
        const pluginResult = yield* bus.emit(
          { kind: "plugin", pluginId: "venture-os" },
          { topic: inbox, payload },
        );
        expect(pluginResult.duplicate).toBe(false);
        expect(pluginResult.message.payload).toMatchObject(payload);
        const hostResult = yield* bus.emit({ kind: "host" }, { topic: inbox, payload });
        expect(hostResult.duplicate).toBe(false);
        expect(hostResult.message.payload).toMatchObject(payload);
      }

      const hostResult = yield* bus.emit(
        { kind: "host" },
        { topic: inbox, payload: { ...base, proposerBotId: botId, proposerName: "Fixture" } },
      );
      expect(hostResult.duplicate).toBe(false);
    }),
    trigger(),
  ),
);
