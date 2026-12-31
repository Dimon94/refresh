import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { BotDatabase, layer } from "../BotDatabase.ts";
import { runTopicTriggers } from "./topicTriggers.ts";

it.effect("loads payloads only for Topic events ready for delivery", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* Effect.gen(function* () {
      const sql = yield* BotDatabase;
      const now = Date.parse("2026-01-01T00:00:00.000Z");
      yield* TestClock.setTime(now);
      yield* sql`
        INSERT INTO bots(id,name,avatar_json,home_project_id,model_selection_json,
          credential_refs_json,allowed_topics_json,source_json,status,created_by_json)
        VALUES ('waiting','Listener','{}','project','{}','[]','[]','{}','enabled','{}'),
          ('ready','Listener','{}','project','{}','[]','[]','{}','enabled','{}')
      `;
      yield* sql`
        INSERT INTO topic_messages (id,topic,source_key,source_json,dedupe_key,payload_json,created_at)
        VALUES ('first','test.first','user','{"kind":"user"}','first','{"n":1}','2026-01-01'),
          ('second','test.second','user','{"kind":"user"}','second','{"n":2}','2026-01-01'),
          ('third','test.third','user','{"kind":"user"}','third','{"n":3}','2026-01-01')
      `;
      yield* sql`
        INSERT INTO bot_runs(id,bot_id,trigger_json,started_at,status)
        VALUES ('topic-run','waiting','{"kind":"topic"}','2025-12-31T23:59:50.000Z','succeeded')
      `;
      yield* sql`
        INSERT INTO bot_topic_pending(bot_id,seq,due)
        VALUES ('waiting',1,${now}), ('ready',2,${now}), ('waiting',3,${now + 25_000})
      `;

      const loaded: string[] = [];
      let scans = 0;
      const traced = new Proxy(sql, {
        apply(target, _, [strings, ...values]) {
          const statement = target<{ readonly payload_json?: string | null }>(strings, ...values);
          if (!/^\s*(SELECT|WITH)\b/.test(strings[0])) {
            return statement;
          }
          return Effect.tap(statement, (rows) =>
            Effect.sync(() => {
              if (strings[0].includes("SELECT MAX(seq) AS seq FROM (")) scans++;
              for (const row of rows) {
                if (typeof row.payload_json === "string") loaded.push(row.payload_json);
              }
            }),
          );
        },
      });
      const delivered = yield* Queue.unbounded<readonly [string, string, string]>();
      yield* runTopicTriggers(
        traced,
        Stream.empty,
        Effect.fnUntraced(function* (event) {
          yield* sql`DELETE FROM bot_topic_pending WHERE bot_id=${event.bot_id} AND seq=${event.seq}`.pipe(
            Effect.orDie,
          );
          yield* Queue.offer(delivered, [event.bot_id, event.id, event.payload_json]);
        }),
      ).pipe(Effect.forkScoped);

      expect(yield* Queue.take(delivered)).toEqual(["ready", "second", '{"n":2}']);
      yield* TestClock.adjust("19999 millis");
      expect(loaded).toEqual(['{"n":2}']);
      yield* sql`UPDATE bots SET name='Renamed' WHERE id='waiting'`;
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.take(delivered)).toEqual(["waiting", "first", '{"n":1}']);
      yield* TestClock.adjust("4999 millis");
      expect(loaded).toEqual(['{"n":2}', '{"n":1}']);
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.take(delivered)).toEqual(["waiting", "third", '{"n":3}']);
      expect(loaded).toEqual(['{"n":2}', '{"n":1}', '{"n":3}']);
      expect(scans).toBe(1);
    }).pipe(Effect.provide(layer.pipe(Layer.provide(ServerConfig.layerTest(home, home)))));
  }).pipe(Effect.provide(NodeServices.layer)),
);
