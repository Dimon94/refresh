import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotId } from "@t3tools/contracts/bots";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BotDatabase from "../BotDatabase.ts";
import { BotLiveAwarenessSnapshot, type BotAwarenessCursor } from "./types.ts";

const snapshotJsonCodec = Schema.fromJsonString(BotLiveAwarenessSnapshot);
const encodeSnapshot = Schema.encodeSync(snapshotJsonCodec);
const decodeSnapshot = Schema.decodeUnknownOption(snapshotJsonCodec);

interface CursorRow {
  readonly thread_id: ThreadId;
  readonly bot_id: BotId;
  readonly provider_thread_id: string | null;
  readonly last_compaction_item_id: string | null;
  readonly snapshot_json: string;
  readonly last_event_at: string;
  readonly updated_at: string;
}

export class BotAwarenessStore extends Context.Service<
  BotAwarenessStore,
  {
    readonly readCursor: (threadId: ThreadId) => Effect.Effect<BotAwarenessCursor | null>;
    readonly saveCursor: (cursor: BotAwarenessCursor) => Effect.Effect<void>;
    readonly clearCursor: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/bots/awareness/BotAwarenessStore") {}

const make = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;

  // Idempotent table init lives here so Wave 1 stays isolated from BotDatabase.ts.
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_awareness_cursors (
      thread_id TEXT PRIMARY KEY NOT NULL,
      bot_id TEXT NOT NULL,
      provider_thread_id TEXT,
      last_compaction_item_id TEXT,
      snapshot_json TEXT NOT NULL,
      last_event_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);

  const readCursor = Effect.fn("BotAwarenessStore.readCursor")(function* (threadId: ThreadId) {
    const [row] = yield* sql<CursorRow>`
      SELECT
        thread_id,
        bot_id,
        provider_thread_id,
        last_compaction_item_id,
        snapshot_json,
        last_event_at,
        updated_at
      FROM bot_awareness_cursors
      WHERE thread_id = ${threadId}
    `.pipe(Effect.orDie);
    if (row === undefined) return null;
    const decoded = decodeSnapshot(row.snapshot_json);
    if (Option.isNone(decoded)) return null;
    return {
      threadId: row.thread_id,
      botId: row.bot_id,
      providerThreadId: row.provider_thread_id,
      lastCompactionItemId: row.last_compaction_item_id,
      snapshot: decoded.value,
      lastEventAt: row.last_event_at,
      updatedAt: row.updated_at,
    } satisfies BotAwarenessCursor;
  });

  const saveCursor = Effect.fn("BotAwarenessStore.saveCursor")(function* (
    cursor: BotAwarenessCursor,
  ) {
    const snapshotJson = encodeSnapshot(cursor.snapshot);
    yield* sql`
      INSERT INTO bot_awareness_cursors (
        thread_id,
        bot_id,
        provider_thread_id,
        last_compaction_item_id,
        snapshot_json,
        last_event_at,
        updated_at
      )
      VALUES (
        ${cursor.threadId},
        ${cursor.botId},
        ${cursor.providerThreadId},
        ${cursor.lastCompactionItemId},
        ${snapshotJson},
        ${cursor.lastEventAt},
        ${cursor.updatedAt}
      )
      ON CONFLICT(thread_id) DO UPDATE SET
        bot_id = excluded.bot_id,
        provider_thread_id = excluded.provider_thread_id,
        last_compaction_item_id = excluded.last_compaction_item_id,
        snapshot_json = excluded.snapshot_json,
        last_event_at = excluded.last_event_at,
        updated_at = excluded.updated_at
    `.pipe(Effect.orDie);
  });

  const clearCursor = Effect.fn("BotAwarenessStore.clearCursor")(function* (threadId: ThreadId) {
    yield* sql`DELETE FROM bot_awareness_cursors WHERE thread_id = ${threadId}`.pipe(Effect.orDie);
  });

  return BotAwarenessStore.of({
    readCursor,
    saveCursor,
    clearCursor,
  });
});

export const layer = Layer.effect(BotAwarenessStore, make);
