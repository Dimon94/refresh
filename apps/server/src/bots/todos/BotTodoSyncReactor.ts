import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { parseBotConversationThreadId, type BotUserTodo } from "@t3tools/contracts/bots";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as BotDatabase from "../BotDatabase.ts";
import {
  BotUserTodosService,
  clampOutcomeSummary,
  type makeBotUserTodos,
} from "./BotUserTodosService.ts";

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);

export interface BotTodoSyncDeps {
  readonly sql: SqlClient.SqlClient;
  readonly todos: ReturnType<typeof makeBotUserTodos>;
  readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
  readonly getSubagents: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>>;
}

const mapTerminalSubagentOutcome = (
  status: OrchestrationV2Subagent["status"],
): "completed" | "failed" | "cancelled" | null => {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
    default:
      return null;
  }
};

const PENDING_VERIFICATION_MARKERS = new Set([
  "Work session finished, awaiting Bot verification",
  "Delegated subagent finished, awaiting Bot verification",
  "Delegated work finished, awaiting Bot verification",
]);

const resolveAutoCompleteSummary = (
  existingSummary: string | null,
  linkedSummary: string | null,
): string => {
  if (existingSummary !== null && !PENDING_VERIFICATION_MARKERS.has(existingSummary)) {
    return existingSummary;
  }
  return linkedSummary ?? "Completed delegated work";
};

const isBeforeOrAt = (candidateMs: number | null, referenceMs: number): boolean =>
  candidateMs !== null && Number.isFinite(candidateMs) && candidateMs <= referenceMs;

const checkLinkedTaskCompletedBefore = Effect.fn("BotTodoSyncReactor.checkLinkedTaskCompleted")(
  function* (
    deps: BotTodoSyncDeps,
    conversationThreadId: ThreadId,
    todo: BotUserTodo,
    runCompletedMs: number,
  ): Effect.fn.Return<{ readonly completed: boolean; readonly summary: string | null }> {
    const linked = todo.linkedTaskId;
    if (linked === null) return { completed: false, summary: null };

    if (linked.startsWith("mail:")) {
      const mailId = linked.slice("mail:".length);
      const [row] = yield* deps.sql<{
        readonly state: string;
        readonly receipt_status: string | null;
        readonly receipt_summary: string | null;
        readonly completed_at: string | null;
      }>`
        SELECT state, receipt_status, receipt_summary, completed_at
        FROM delegated_tasks
        WHERE id = ${mailId} AND from_bot_id = ${todo.botId}
        LIMIT 1
      `.pipe(Effect.orDie);
      if (row === undefined) return { completed: false, summary: null };
      const completedMs = row.completed_at === null ? null : Date.parse(row.completed_at);
      const isCompleted =
        (row.state === "delivered" || row.state === "closed") &&
        (row.receipt_status === "succeeded" || row.receipt_status === "completed") &&
        isBeforeOrAt(completedMs, runCompletedMs);
      return {
        completed: isCompleted,
        summary: clampOutcomeSummary(row.receipt_summary),
      };
    }

    if (linked.startsWith("thread:")) {
      const rawId = linked.slice("thread:".length);
      const targetId = decodeThreadId(rawId);
      if (Option.isNone(targetId)) return { completed: false, summary: null };
      const shell = yield* deps
        .getThreadShell(targetId.value)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.activeRunId !== null) return { completed: false, summary: null };
      const completedAt = shell.latestRunCompletedAt ?? shell.updatedAt;
      const completedMs = DateTime.toEpochMillis(completedAt);
      return {
        completed: shell.status === "completed" && isBeforeOrAt(completedMs, runCompletedMs),
        summary: clampOutcomeSummary(shell.title),
      };
    }

    if (linked.startsWith("delegate:")) {
      const taskId = linked.slice("delegate:".length);
      const subagents = yield* deps
        .getSubagents(conversationThreadId)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2Subagent>));
      const matched = subagents.find((entry) => entry.id === taskId);
      if (matched === undefined || matched.status !== "completed") {
        return { completed: false, summary: null };
      }
      const completedAt = matched.completedAt ?? matched.updatedAt;
      const completedMs = DateTime.toEpochMillis(completedAt);
      return {
        completed: isBeforeOrAt(completedMs, runCompletedMs),
        summary: clampOutcomeSummary(matched.result),
      };
    }

    return { completed: false, summary: null };
  },
);

export const handleBotTodoSyncEvent = Effect.fn("BotTodoSyncReactor.handleEvent")(function* (
  deps: BotTodoSyncDeps,
  event: OrchestrationV2DomainEvent,
) {
  const conversation = parseBotConversationThreadId(event.threadId);
  if (conversation === null) return;

  if (event.type === "subagent.updated") {
    const outcome = mapTerminalSubagentOutcome(event.payload.status);
    if (outcome === null) return;
    yield* deps.todos
      .syncLinkedTaskOutcome({
        botId: conversation.botId,
        linkedTaskId: `delegate:${event.payload.id}`,
        outcome,
        summary:
          event.payload.result ??
          (outcome === "completed"
            ? "Delegated subagent finished, awaiting Bot verification"
            : `Delegated subagent ${outcome}`),
      })
      .pipe(Effect.ignoreCause({ log: true }));
    return;
  }

  if (event.type === "run.updated") {
    const run = event.payload;
    if (run.status !== "completed" || run.completedAt === null) return;
    const openLinked = yield* deps.todos.listOpenLinkedForThread(
      conversation.botId,
      event.threadId,
    );
    if (openLinked.length === 0) return;
    const runCompletedMs = DateTime.toEpochMillis(run.completedAt);
    for (const todo of openLinked) {
      if (todo.status !== "in_progress") continue;
      const check = yield* checkLinkedTaskCompletedBefore(
        deps,
        event.threadId,
        todo,
        runCompletedMs,
      );
      if (!check.completed) continue;
      const summary = resolveAutoCompleteSummary(todo.resultSummary, check.summary);
      yield* deps.todos
        .complete({
          botId: conversation.botId,
          id: todo.id,
          completedBy: "bot",
          resultSummary: summary,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
  }
});

export const botTodoSyncReactorLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const threadsOpt = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
    if (Option.isNone(threadsOpt)) return;
    const sql = yield* BotDatabase.BotDatabase;
    const todos = yield* BotUserTodosService;
    const threads = threadsOpt.value;
    const deps: BotTodoSyncDeps = {
      sql,
      todos,
      getThreadShell: (threadId) =>
        threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
      getSubagents: (threadId) =>
        threads.getThreadProjection(threadId).pipe(
          Effect.map((projection) => projection?.subagents ?? []),
          Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2Subagent>),
        ),
    };
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        handleBotTodoSyncEvent(deps, event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("BotTodoSyncReactor event sync failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BotTodoSyncReactor stream failed", { cause }),
        ),
      ),
    );
  }),
).pipe(Layer.provide(BotDatabase.layer));
