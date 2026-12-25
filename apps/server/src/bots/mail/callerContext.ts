import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BotValidationError,
  type BotId,
  type BotRunId,
  type DelegatedTaskReplyTo,
} from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export interface DerivedBotCaller {
  readonly fromBotId: BotId;
  readonly replyTo: DelegatedTaskReplyTo;
}

export const deriveBotCaller = Effect.fn("BotCaller.derive")(function* (
  sql: SqlClient.SqlClient,
  callerThreadId: ThreadId,
  notFoundMessage = "Delegated tasks can only be sent from a Bot conversation, run or group.",
) {
  const [turn] = yield* sql<{ bot_id: BotId; group_id: string }>`
    SELECT bot_id, group_id FROM bot_group_turns
    WHERE status = 'running' AND thread_id = ${callerThreadId} LIMIT 1
  `.pipe(Effect.orDie);
  if (turn !== undefined)
    return {
      fromBotId: turn.bot_id,
      replyTo: { kind: "group", groupId: turn.group_id } as const,
    } satisfies DerivedBotCaller;
  const [member] = yield* sql<{ bot_id: BotId; group_id: string }>`
    SELECT bot_id, group_id FROM bot_group_members
    WHERE thread_id = ${callerThreadId} LIMIT 1
  `.pipe(Effect.orDie);
  if (member !== undefined)
    return {
      fromBotId: member.bot_id,
      replyTo: { kind: "group", groupId: member.group_id } as const,
    } satisfies DerivedBotCaller;
  const [run] = yield* sql<{ bot_id: BotId; id: BotRunId }>`
    SELECT bot_id, id FROM bot_runs WHERE thread_id = ${callerThreadId} LIMIT 1
  `.pipe(Effect.orDie);
  if (run !== undefined)
    return {
      fromBotId: run.bot_id,
      replyTo: { kind: "run", runId: run.id } as const,
    } satisfies DerivedBotCaller;
  const [bot] = yield* sql<{ id: BotId }>`
    SELECT id FROM bots WHERE conversation_thread_id = ${callerThreadId} LIMIT 1
  `.pipe(Effect.orDie);
  if (bot !== undefined)
    return {
      fromBotId: bot.id,
      replyTo: { kind: "thread", threadId: callerThreadId } as const,
    } satisfies DerivedBotCaller;
  const [link] = yield* sql<{ bot_id: BotId }>`
    SELECT bot_id FROM bot_thread_links
    WHERE thread_id = ${callerThreadId} AND relation = 'conversation' LIMIT 1
  `.pipe(Effect.orDie);
  if (link !== undefined)
    return {
      fromBotId: link.bot_id,
      replyTo: { kind: "thread", threadId: callerThreadId } as const,
    } satisfies DerivedBotCaller;
  return yield* new BotValidationError({ message: notFoundMessage });
});

export const resolveRunningDelegatedTaskLineage = Effect.fn(
  "BotCaller.resolveRunningDelegatedTaskLineage",
)(function* (sql: SqlClient.SqlClient, botId: BotId, callerThreadId: ThreadId, taskId: string) {
  const [parent] = yield* sql<{ id: string; root_task_id: string | null }>`
    SELECT t.id, t.root_task_id FROM bot_runs r
    JOIN delegated_tasks t ON t.id = json_extract(r.trigger_json, '$.mailId')
    WHERE r.thread_id = ${callerThreadId} AND r.bot_id = ${botId}
      AND r.status = 'running' AND t.to_bot_id = ${botId}
    ORDER BY r.started_at DESC, r.id DESC LIMIT 1
  `.pipe(Effect.orDie);
  return parent === undefined
    ? { parentTaskId: null, rootTaskId: taskId }
    : { parentTaskId: parent.id, rootTaskId: parent.root_task_id ?? parent.id };
});
