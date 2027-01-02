import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";

import { runOutcome } from "../../orchestration-v2/RestartBackgroundNote.ts";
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
  readonly readLaunchRun?: (
    target: ThreadId,
    message: MessageId,
    caller: ThreadId,
  ) => Effect.Effect<OrchestrationV2Run | null>;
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

export function terminalRunOutcome(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork" | "permissionDenied">,
): "completed" | "failed" | "cancelled" | null {
  const effective = runOutcome(run);
  if (effective === "completed" && run.permissionDenied === true) return "failed";
  return terminalOutcome(effective);
}

export const handleBotTodoSyncEvent = Effect.fn("BotTodoSyncReactor.handleEvent")(function* (
  deps: BotTodoSyncDeps,
  event: OrchestrationV2DomainEvent,
) {
  if (event.type === "run.updated") {
    const run = event.payload;
    const outcome = terminalRunOutcome(run);
    if (outcome === null || run.completedAt === null || run.id === undefined) return;
    const targets = yield* deps.todos.runTargets(event.threadId, run.id, run.userMessageId);
    const seenLaunches = targets.length > 1 ? new Set<string>() : undefined;
    for (const target of targets) {
      if (target.kind === "delivery") {
        if (outcome !== "completed" || deps.readDelivery === undefined) continue;
        const delivery = yield* deps.readDelivery(event.threadId, run.id);
        if (delivery !== null) yield* deps.todos.recordDelivery(delivery.run, delivery.message);
      } else {
        if (seenLaunches !== undefined) {
          const key = `${target.bot_id.length}:${target.bot_id}${target.origin_thread_id}`;
          if (seenLaunches.has(key)) continue;
          seenLaunches.add(key);
        }
        yield* deps.todos.syncLinkedTaskOutcome({
          botId: target.bot_id,
          originThreadId: target.origin_thread_id,
          linkedTaskId: `thread:${event.threadId}`,
          outcome,
          readBack: false,
          sourceRunId: run.id,
          sourceSequence: DateTime.toEpochMillis(run.completedAt),
        });
      }
    }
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
    readBack: false,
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
  indexedSubagents: Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>> = new Map(),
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
        resolvedRunId?: string | null,
      ) =>
        deps.todos.syncLinkedTaskOutcome({
          botId: scope.botId,
          originThreadId: scope.originThreadId,
          linkedTaskId: id,
          sourceRunId: link.source_run_id ?? resolvedRunId ?? undefined,
          sourceSequence: sequence,
          readBack: false,
          outcome,
          summary,
        });
      const confirmAttached = (resolvedRunId: string | null) =>
        link.attached === 0
          ? deps.todos.confirmAttachedDispatch(
              {
                ...scope,
                criterionId: link.criterion_id,
                dispatchKey: link.dispatch_key,
              },
              id,
              resolvedRunId,
            )
          : Effect.void;
      if (id.startsWith("delegate:")) {
        const subagents =
          indexedSubagents.get(scope.originThreadId) ??
          (yield* deps.getSubagents(scope.originThreadId));
        indexedSubagents.set(scope.originThreadId, subagents);
        const child = subagents.find(
          (entry) =>
            entry.id === id.slice("delegate:".length) &&
            (link.source_run_id === null || entry.runId === link.source_run_id),
        );
        if (child !== undefined) {
          yield* confirmAttached(child.runId ?? null);
          const outcome = terminalOutcome(child.status);
          if (outcome !== null) {
            yield* sync(
              outcome,
              child.result,
              DateTime.toEpochMillis(child.updatedAt),
              child.runId,
            );
          }
        }
      } else if (id.startsWith("thread:")) {
        const threadId = ThreadId.make(id.slice("thread:".length));
        const run =
          link.source_run_id !== null && deps.readLinkedRun !== undefined
            ? yield* deps.readLinkedRun(threadId, RunId.make(link.source_run_id))
            : link.source_message_id !== null && deps.readLaunchRun !== undefined
              ? yield* deps.readLaunchRun(
                  threadId,
                  MessageId.make(link.source_message_id),
                  scope.originThreadId,
                )
              : null;
        if (run !== null) {
          yield* confirmAttached(run.id);
          const outcome = terminalRunOutcome(run);
          if (run.completedAt != null && outcome !== null) {
            yield* sync(outcome, null, DateTime.toEpochMillis(run.completedAt), run.id);
          }
        }
      } else if (id.startsWith("mail:")) {
        const [row] = yield* deps.sql<{
          run_id: string;
          report_json: string | null;
          failure_class: string | null;
        }>`
          SELECT d.run_id, d.report_json, d.failure_class FROM delegated_tasks d
          LEFT JOIN delegated_task_senders s ON s.bot_id = d.from_bot_id
          WHERE d.from_bot_id = ${scope.botId} AND d.id = ${id.slice("mail:".length)}
            AND d.generation = COALESCE(s.generation, 0)
            AND (${link.source_run_id} IS NULL OR d.run_id = ${link.source_run_id})
          LIMIT 1
        `.pipe(Effect.orDie);
        if (row !== undefined) {
          yield* confirmAttached(row.run_id);
          if (row.report_json !== null) {
            const report = decodeReport(row.report_json);
            if (Option.isSome(report)) {
              yield* sync(
                row.failure_class === "quality_rejected" || report.value.gateVerdict === "block"
                  ? "failed"
                  : report.value.status,
                report.value.summary,
                undefined,
                row.run_id,
              );
            }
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

export const readBotTodoDelivery = Effect.fn("BotTodoSyncReactor.readDelivery")(function* (
  threads: Pick<
    Effect.Success<typeof ThreadManagementService.ThreadManagementService>,
    "getThreadRecords"
  >,
  threadId: ThreadId,
  runId: RunId,
) {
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
  if (
    run?.completedAt == null ||
    message === undefined ||
    records?.thread.archivedAt != null ||
    records?.thread.deletedAt != null
  )
    return null;
  const latest = yield* threads
    .getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
    })
    .pipe(Effect.orElseSucceed(() => null));
  const input = latest?.messages.findLast(
    (entry) => entry.runId !== null && entry.createdBy === "user",
  );
  if (
    latest === null ||
    (input !== undefined &&
      DateTime.toEpochMillis(input.createdAt) > DateTime.toEpochMillis(run.completedAt))
  )
    return null;
  return { run, message };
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
      readLaunchRun: Effect.fn("BotTodoSyncReactor.readLaunchRun")(
        function* (threadId, messageId, caller) {
          const records = yield* threads
            .getThreadRecords(threadId, ["runs"], {
              runForMessageId: messageId,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (
            records?.thread.launchedFrom?.threadId !== caller ||
            records.thread.launchedFrom.environmentId !== undefined
          )
            return null;
          return records.runs[0] ?? null;
        },
      ),
      readLinkedRun: (threadId, runId) =>
        threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
          Effect.map((records) => records.runs[0] ?? null),
          Effect.orElseSucceed(() => null),
        ),
      readDelivery: (threadId, runId) => readBotTodoDelivery(threads, threadId, runId),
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
    const changes = yield* BotDatabase.BotUserTodoChanges;
    yield* forkParked(
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes.recoveryWake);
          const cycle = Effect.gen(function* () {
            const next = yield* todos.nextRecoveryWake();
            const delay = Option.getOrElse(next, () => 45 * 60 * 1_000);
            if (delay > 0) {
              yield* PubSub.take(subscription).pipe(Effect.timeoutOption(delay));
              return;
            }
            yield* todos.expireAcceptance();
            const subagentReads = new Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>();
            for (let page = 0; page < 10; page++) {
              if ((yield* recoverBotOutcomes(deps, subagentReads)) < 50) break;
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("BotTodoSyncReactor recovery failed", { cause }).pipe(
                Effect.andThen(Effect.sleep("5 seconds")),
              ),
            ),
          );
          return yield* Effect.forever(cycle);
        }),
      ),
    );
  }),
).pipe(Layer.provide(BotDatabase.layer));
