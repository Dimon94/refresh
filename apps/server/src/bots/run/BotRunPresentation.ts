import { runMessageId, type BotRunId, type BotRunTrigger } from "@t3tools/contracts/bots";
import type { ThreadId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  BotRunSummary,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { BotDatabase } from "../BotDatabase.ts";

const fallbackTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

function opening(kind: BotRunTrigger["kind"], startedAt: string, count: number) {
  const summary: BotRunSummary = {
    kind: kind === "manual" || kind === "schedule" ? kind : "background",
    startedAt,
    count,
  };
  const name =
    kind === "manual" ? "Manual run" : kind === "schedule" ? "Scheduled run" : "Background run";
  const time = fallbackTime.format(DateTime.toEpochMillis(DateTime.makeUnsafe(startedAt)));
  return { summary, label: `${name}${count > 1 ? ` (×${count})` : ""} · ${time}` };
}

// The Bot and orchestration databases commit separately. Only a matching server-created
// opening in both stores can replace historical text. No raw prompt is cached or rewritten.
const openings = new Map<
  string,
  { messageId: MessageId; label: string; summary: BotRunSummary; generatedTitle: string | null }
>();

export const registerBotRunOpening = Effect.fn("registerBotRunOpening")(function* (
  scope: Scope.Scope,
  threadId: ThreadId,
  messageId: MessageId,
  kind: BotRunTrigger["kind"],
  startedAt: string,
  count: number,
) {
  const info = opening(kind, startedAt, count);
  const row = { messageId, ...info, generatedTitle: info.label };
  openings.set(threadId, row);
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      if (openings.get(threadId) === row) openings.delete(threadId);
    }),
  );
  return row.label;
});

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
  }));
  const rows = yield* sql<{
    threadId: ThreadId;
    messageId: MessageId;
    idx: number;
    generatedTitle: string | null;
  }>`
    SELECT t.thread_id AS threadId, m.message_id AS messageId, b.key AS idx,
      CASE WHEN coalesce(json_extract(t.payload_json, '$.titleRenamed'), 0) = 0 THEN t.title END AS generatedTitle
    FROM json_each(${encodeBindings(bindings)}) b
    JOIN orchestration_v2_projection_threads t ON t.thread_id = json_extract(b.value, '$.threadId')
    JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id AND r.ordinal = 1
    JOIN orchestration_v2_projection_messages m ON m.thread_id = t.thread_id AND m.run_id = r.run_id
      AND m.message_id = json_extract(r.payload_json, '$.userMessageId')
    WHERE m.message_id = json_extract(b.value, '$.messageId') AND m.role = 'user'
      AND json_extract(m.payload_json, '$.createdBy') = 'system'
      AND json_extract(m.payload_json, '$.creationSource') = 'server'
  `;
  const restored = rows.map(({ idx, ...row }) => {
    const run = runs[idx]!;
    return { ...row, ...opening(run.kind, run.started_at, run.coalesced_count) };
  });
  for (const row of restored) openings.set(row.threadId, row);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const row of restored)
        if (openings.get(row.threadId) === row) openings.delete(row.threadId);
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

export function publicShellTitle(thread: OrchestrationV2AppThread) {
  const run = openings.get(thread.id);
  if (!run) return { title: thread.title };
  return thread.titleRenamed !== true && run.generatedTitle === thread.title
    ? { title: run.label, botRunTitle: run.summary }
    : { title: thread.title, botRunTitle: null };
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
  const run = openings.get(item.threadId);
  return run && run.messageId === item.messageId
    ? { ...item, text: run.label, botRun: run.summary }
    : item;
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
