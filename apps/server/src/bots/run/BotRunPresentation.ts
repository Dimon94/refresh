import { runMessageId, type BotRunId, type BotRunTrigger } from "@t3tools/contracts/bots";
import type { ThreadId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { BotDatabase } from "../BotDatabase.ts";

export function botRunLabel(trigger: Pick<BotRunTrigger, "kind">, startedAt: string, count = 1) {
  const name =
    trigger.kind === "manual"
      ? "Manual run"
      : trigger.kind === "schedule"
        ? "Scheduled run"
        : "Background run";
  return `${name}${count > 1 ? ` (×${count})` : ""} · ${startedAt.slice(0, 16).replace("T", " ")} UTC`;
}

// The Bot and orchestration databases commit separately. Only a matching server-created
// opening in both stores can replace historical text. No raw prompt is cached or rewritten.
const openings = new Map<
  string,
  { messageId: MessageId; label: string; generatedTitle: string | null }
>();

const encodeBindings = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface OpeningBinding {
  id: BotRunId;
  thread_id: ThreadId;
  kind: BotRunTrigger["kind"];
  started_at: string;
  coalesced_count: number;
}

export const restoreBotRunOpenings = Effect.fn("restoreBotRunOpenings")(function* (
  runs: readonly OpeningBinding[],
) {
  if (!runs.length) return;
  const sql = yield* SqlClient.SqlClient;
  const bindings = runs.map((run) => ({
    threadId: run.thread_id,
    messageId: runMessageId(run.id),
    label: botRunLabel(run, run.started_at, run.coalesced_count),
  }));
  const rows = yield* sql<{
    threadId: ThreadId;
    messageId: MessageId;
    label: string;
    generatedTitle: string | null;
  }>`
    SELECT t.thread_id AS threadId, m.message_id AS messageId, json_extract(b.value, '$.label') AS label,
      CASE WHEN json_extract(t.payload_json, '$.titleRenamed') = 0 THEN t.title END AS generatedTitle
    FROM json_each(${encodeBindings(bindings)}) b
    JOIN orchestration_v2_projection_threads t ON t.thread_id = json_extract(b.value, '$.threadId')
    JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id AND r.ordinal = 1
    JOIN orchestration_v2_projection_messages m ON m.thread_id = t.thread_id AND m.run_id = r.run_id
      AND m.message_id = json_extract(r.payload_json, '$.userMessageId')
    WHERE m.message_id = json_extract(b.value, '$.messageId') AND m.role = 'user'
      AND json_extract(m.payload_json, '$.createdBy') = 'system'
      AND json_extract(m.payload_json, '$.creationSource') = 'server'
      AND json_extract(m.payload_json, '$.text') <> json_extract(b.value, '$.label')
  `;
  for (const row of rows) openings.set(row.threadId, row);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const row of rows) if (openings.get(row.threadId) === row) openings.delete(row.threadId);
    }),
  );
});

export function hasHistoricalBotOpening(threadId: string) {
  return openings.has(threadId);
}

export function publicThreadTitle(threadId: string, title: string) {
  const run = openings.get(threadId);
  return run && run.generatedTitle === title ? run.label : title;
}

export function publicThread(thread: OrchestrationV2AppThread) {
  const title =
    thread.titleRenamed === true ? thread.title : publicThreadTitle(thread.id, thread.title);
  return title === thread.title ? thread : { ...thread, title };
}

export function publicMessageText(threadId: string, messageId: string, text: string) {
  const run = openings.get(threadId);
  return run && run.messageId === messageId ? run.label : text;
}

export function publicMessage(message: OrchestrationV2ConversationMessage) {
  const text = publicMessageText(message.threadId, message.id, message.text);
  return text === message.text ? message : { ...message, text };
}

export function publicTurnItem(item: OrchestrationV2TurnItem) {
  if (item.type !== "user_message") return item;
  const text = publicMessageText(item.threadId, item.messageId, item.text);
  return text === item.text ? item : { ...item, text };
}

export const botRunPresentationLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const bots = yield* BotDatabase;
    const runs = yield* bots<OpeningBinding>`
    SELECT id, thread_id, json_extract(trigger_json, '$.kind') AS kind, started_at, coalesced_count
    FROM bot_runs WHERE thread_id IS NOT NULL
  `;
    yield* restoreBotRunOpenings(runs);
  }).pipe(Effect.orDie),
);
