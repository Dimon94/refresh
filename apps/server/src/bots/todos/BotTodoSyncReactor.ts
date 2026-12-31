import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { parseBotConversationThreadId, TaskReport } from "@t3tools/contracts/bots";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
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
import { BotUserTodosService, type makeBotUserTodos } from "./BotUserTodosService.ts";

export interface BotTodoSyncDeps {
  readonly sql: SqlClient.SqlClient;
  readonly todos: ReturnType<typeof makeBotUserTodos>;
  readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
  readonly getSubagents: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>>;
  readonly readDelivery?: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<{
    readonly run: OrchestrationV2Run;
    readonly message: OrchestrationV2ConversationMessage;
  } | null>;
  readonly readLinkedRun?: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2Run | null>;
}

const terminalOutcome = (status: string) => {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
    case "stopped":
      return "cancelled";
    default:
      return null;
  }
};

export const handleBotTodoSyncEvent = Effect.fn("BotTodoSyncReactor.handleEvent")(function* (
  deps: BotTodoSyncDeps,
  event: OrchestrationV2DomainEvent,
) {
  if (
    event.type === "run.updated" &&
    event.payload.status === "completed" &&
    event.payload.completedAt !== null &&
    deps.readDelivery !== undefined &&
    (yield* deps.todos.pendingRun(event.payload.id))
  ) {
    const delivery = yield* deps.readDelivery(event.threadId, event.payload.id);
    if (delivery !== null) yield* deps.todos.recordDelivery(delivery.run, delivery.message);
    return;
  }
  if (event.type !== "subagent.updated") return;
  const conversation = parseBotConversationThreadId(event.threadId);
  if (conversation === null || event.payload.threadId !== event.threadId) return;
  const outcome = terminalOutcome(event.payload.status);
  if (outcome === null) return;
  yield* deps.todos.syncLinkedTaskOutcome({
    botId: conversation.botId,
    originThreadId: event.threadId,
    linkedTaskId: `delegate:${event.payload.id}`,
    outcome,
    sourceRunId: event.payload.runId ?? undefined,
    sourceSequence: DateTime.toEpochMillis(event.payload.updatedAt),
    summary:
      event.payload.result ??
      (outcome === "completed"
        ? "Delegated subagent finished, awaiting Bot verification"
        : `Delegated subagent ${outcome}`),
  });
});

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(TaskReport));

export const recoverBotOutcomes = Effect.fn("BotTodoSyncReactor.recover")(function* (
  deps: BotTodoSyncDeps,
) {
  const scopes = yield* deps.todos.claimDue();
  for (const scope of scopes) {
    const details = yield* deps.todos.getAcceptance(scope);
    if (details === null) continue;
    for (const link of details.links) {
      const id = link.linked_task_id;
      if (link.active !== 1 || id === null || link.outcome !== null) continue;
      const sync = (
        outcome: "completed" | "failed" | "needs_input" | "cancelled",
        summary?: string | null,
        sequence?: number,
      ) =>
        deps.todos.syncLinkedTaskOutcome({
          botId: scope.botId,
          originThreadId: scope.originThreadId,
          linkedTaskId: id,
          sourceRunId: link.source_run_id ?? undefined,
          sourceSequence: sequence,
          outcome,
          summary,
        });
      if (id.startsWith("delegate:")) {
        const subagents = yield* deps.getSubagents(scope.originThreadId);
        const child = subagents.find(
          (entry) =>
            entry.id === id.slice("delegate:".length) &&
            (link.source_run_id === null || entry.runId === link.source_run_id),
        );
        const outcome = child === undefined ? null : terminalOutcome(child.status);
        if (child !== undefined && outcome !== null) {
          yield* sync(outcome, child.result, DateTime.toEpochMillis(child.updatedAt));
        }
      } else if (
        id.startsWith("thread:") &&
        link.source_run_id !== null &&
        deps.readLinkedRun !== undefined
      ) {
        const run = yield* deps.readLinkedRun(
          ThreadId.make(id.slice("thread:".length)),
          RunId.make(link.source_run_id),
        );
        const outcome = run === null ? null : terminalOutcome(run.status);
        if (run?.completedAt != null && outcome !== null)
          yield* sync(outcome, null, DateTime.toEpochMillis(run.completedAt));
      } else if (id.startsWith("mail:")) {
        const [row] = yield* deps.sql<{ report_json: string; failure_class: string | null }>`
          SELECT d.report_json, d.failure_class FROM delegated_tasks d
          LEFT JOIN delegated_task_senders s ON s.bot_id = d.from_bot_id
          WHERE d.from_bot_id = ${scope.botId} AND d.id = ${id.slice("mail:".length)}
            AND d.generation = COALESCE(s.generation, 0) AND d.run_id = ${link.source_run_id}
            AND d.report_json IS NOT NULL
        `.pipe(Effect.orDie);
        if (row !== undefined) {
          const report = decodeReport(row.report_json);
          if (Option.isSome(report)) {
            yield* sync(
              row.failure_class === "quality_rejected" || report.value.gateVerdict === "block"
                ? "failed"
                : report.value.status,
              report.value.summary,
            );
          }
        }
      }
    }
    if (scope.finishRunId !== null && deps.readDelivery !== undefined) {
      const delivery = yield* deps.readDelivery(scope.originThreadId, scope.finishRunId);
      if (delivery !== null) yield* deps.todos.recordDelivery(delivery.run, delivery.message);
    }
    yield* deps.todos.finishRecoveryCheck(scope);
  }
  return scopes.length;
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
        threads.getThreadRecords(threadId, ["subagents"]).pipe(
          Effect.map((projection) => projection.subagents),
          Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2Subagent>),
        ),
      readLinkedRun: (threadId, runId) =>
        threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
          Effect.map((records) => records.runs[0] ?? null),
          Effect.orElseSucceed(() => null),
        ),
      readDelivery: Effect.fn("BotTodoSyncReactor.readDelivery")(function* (threadId, runId) {
        const records = yield* threads
          .getThreadRecords(threadId, ["runs", "messages"], {
            runIds: [runId],
            messageRunIds: [runId],
            messageRoles: ["assistant"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        const run = records?.runs[0];
        const message = records?.messages.findLast(
          (entry) => !entry.streaming && entry.text.trim() !== "",
        );
        if (run?.completedAt == null || message === undefined) return null;
        const latest = yield* threads
          .getThreadRecords(threadId, ["messages"], {
            messageRoles: ["user"],
            recentMessageLimit: 1,
          })
          .pipe(Effect.orElseSucceed(() => null));
        const input = latest?.messages.at(-1);
        if (
          latest === null ||
          (input?.createdBy === "user" &&
            DateTime.toEpochMillis(input.createdAt) > DateTime.toEpochMillis(run.completedAt))
        )
          return null;
        return { run, message };
      }),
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
    yield* forkParked(
      Effect.forever(
        Effect.gen(function* () {
          for (let page = 0; page < 10; page++) {
            if ((yield* recoverBotOutcomes(deps)) < 50) break;
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("BotTodoSyncReactor recovery failed", { cause }),
          ),
          Effect.andThen(Effect.sleep("5 seconds")),
        ),
      ),
    );
  }),
).pipe(Layer.provide(BotDatabase.layer));
