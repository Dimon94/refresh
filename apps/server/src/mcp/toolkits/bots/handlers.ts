import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_TODO_COMPLETE_MCP_TOOL,
  BOT_TODO_LIST_MCP_TOOL,
  BOT_TODO_UPSERT_MCP_TOOL,
  BotGroupId,
  type BotId,
  BotRunTrigger,
  GLOBAL_STRUCTURED_MEMORY_SCOPE,
  TaskReport,
  botStructuredMemoryScope,
  parseBotGroupThreadId,
  isBotGroupThread,
  isBotConversationThread,
  BotNotImplementedError,
  type BotUserTodo,
  type BotTodoCompleteMcpInput,
  type BotTodoListMcpInput,
  type BotTodoUpsertMcpInput,
  type BotValidationError,
  REFRESH_BOTS_MCP_TOOL,
  type RefreshBotsRequest,
} from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { isLockedMemoryError, memory, wakeScope } from "../../../bots/memory/BotMemory.ts";
import { makeStructuredMemory } from "../../../bots/memory/StructuredMemoryService.ts";
import { makeBotUserTodos } from "../../../bots/todos/BotUserTodosService.ts";
import { terminalRunOutcome } from "../../../bots/todos/BotTodoSyncReactor.ts";
import { ServerConfig } from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { botHomeDirectory } from "../../../project/ManagedProjectFolders.ts";
import { BotDatabase, BotUserTodoChanges } from "../../../bots/BotDatabase.ts";
import * as TopicBusLive from "../../../bots/bus/TopicBus.ts";
import * as BotServices from "../../../bots/contract/services.ts";
import * as Desk from "../../../bots/desk/BuiltInDesk.ts";
import { listInbox } from "../../../bots/desk/inbox.ts";
import { readDelegatedTaskChain } from "../../../bots/mail/BotMail.ts";
import * as BotProbe from "../../../bots/run/BotProbe.ts";
import type { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotsToolkit } from "./tools.ts";

const decodeWake = Schema.decodeEffect(Schema.fromJsonString(BotRunTrigger));
const unavailable = (_request: RefreshBotsRequest) => Effect.fail(BotNotImplementedError.stub);

const jsonResult = Schema.decodeUnknownEffect(Schema.Json);

const result = (value: unknown) =>
  jsonResult(value).pipe(
    Effect.orDie,
    Effect.map((result) => ({ result })),
  );

const missingRun = () =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: "The Bot Run was not found." });

const commitment = Effect.fn("mcp.refreshBots.commitment")(function* (
  request: Extract<
    RefreshBotsRequest,
    { action: "promise" | "fulfill" | "cancel" | "commitments" }
  >,
) {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (!thread) return yield* missingRun();
  const runs = yield* BotServices.BotRunService;
  if (request.action === "promise" && request.topic === "deadline" && request.botId !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A deadline wake does not take a source Bot.",
    });
  const operation: Effect.Effect<unknown, BotValidationError> =
    request.action === "promise"
      ? runs.promise(
          thread.threadId,
          request.text,
          request.topic === "deadline"
            ? { kind: "deadline" }
            : {
                kind: "topic",
                topic: request.topic,
                ...(request.botId === undefined ? {} : { sourceBotId: request.botId }),
              },
          request.executionThreadId,
        )
      : request.action === "commitments"
        ? runs.listCommitments(thread.threadId, request.input)
        : runs.settleCommitment(
            thread.threadId,
            request.input,
            request.action === "fulfill"
              ? { kind: "fulfilled", evidence: request.text }
              : { kind: "cancelled", reason: request.text },
          );
  return yield* operation.pipe(
    Effect.catchTags({
      BotValidationError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    }),
    Effect.flatMap(result),
  );
});

const dispatchWrite = Effect.fn("mcp.refreshBots.dispatchWrite")(function* (
  request: RefreshBotsRequest,
) {
  if (request.action !== "emit") return yield* unavailable(request);

  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bus = yield* BotServices.TopicBus;
  const source = yield* TopicBusLive.resolveEmitSource({
    ...request,
    ...(scope.thread === undefined ? {} : { callerThreadId: scope.thread.threadId }),
  }).pipe(
    Effect.catchTags({
      BotRunNotFoundError: missingRun,
    }),
  );
  const receipt = yield* bus.emit(source, request).pipe(
    Effect.catchTags({
      TopicNotAllowedError: () =>
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This source cannot emit to the topic.",
        }),
      PayloadInvalidError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      BotRunEndedError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    }),
  );
  return { result: yield* jsonResult(receipt).pipe(Effect.orDie) };
});

const runReceipt = Effect.fn("mcp.refreshBots.runReceipt")(function* (request: RefreshBotsRequest) {
  if (
    request.action !== "runStart" &&
    request.action !== "runFinish" &&
    request.action !== "run_yield"
  ) {
    return yield* unavailable(request);
  }
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const source = yield* TopicBusLive.resolveEmitSource({
    ...(request.runId === undefined ? {} : { runId: request.runId }),
    ...(thread === undefined ? {} : { callerThreadId: thread.threadId }),
  }).pipe(Effect.catchTags({ BotRunNotFoundError: missingRun }));
  if (source.kind !== "bot_run") return yield* missingRun();
  const runs = yield* BotServices.BotRunService;
  const id = source.botRunId;
  const receipt =
    request.action === "runStart"
      ? runs.start(id)
      : request.action === "run_yield"
        ? runs.yieldRun(id, request.summary, {
            ...(request.artifacts === undefined ? {} : { artifacts: request.artifacts }),
            ...(request.gateVerdict === undefined ? {} : { gateVerdict: request.gateVerdict }),
          })
        : runs
            .finish(id, request.summary, {
              ...(request.quiet === undefined ? {} : { quiet: request.quiet }),
              ...(request.handoff === undefined ? {} : { handoff: request.handoff }),
              ...(request.status === undefined &&
              request.gateVerdict === undefined &&
              request.handoff === undefined
                ? {}
                : {
                    report: {
                      status: request.status ?? "completed",
                      ...(request.gateVerdict === undefined
                        ? {}
                        : { gateVerdict: request.gateVerdict }),
                      ...(request.handoff === undefined ? {} : { handoff: request.handoff }),
                      artifacts: request.artifacts ?? [],
                      questions: request.questions ?? [],
                    },
                  }),
            })
            .pipe(Effect.as({}));
  return yield* receipt.pipe(
    Effect.catchTags({
      BotRunNotFoundError: missingRun,
      BotRunEndedError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    }),
    Effect.flatMap(result),
  );
});

const trigger = Effect.fn("mcp.refreshBots.trigger")(function* (request: RefreshBotsRequest) {
  if (request.action !== "trigger") return yield* unavailable(request);
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const runs = yield* BotServices.BotRunService;
  return yield* runs
    .trigger(
      request.botId,
      thread === undefined
        ? { kind: "manual", by: "user" }
        : { kind: "agent", threadId: thread.threadId },
      request.input,
    )
    .pipe(
      Effect.catchTags({
        BotNotFoundError: () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The Bot was not found.",
          }),
        BotBusyError: (error) =>
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        BotCircuitBreakerError: (error) =>
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      }),
      Effect.flatMap(result),
    );
});

const changeWakeLimit = Effect.fn("mcp.refreshBots.changeWakeLimit")(function* (
  request: Extract<RefreshBotsRequest, { action: "setMaxRunsPerHour" | "resetWakeBreaker" }>,
) {
  const registry = yield* BotServices.BotRegistry;
  const runs = yield* BotServices.BotRunService;
  const change =
    request.action === "setMaxRunsPerHour"
      ? registry.update(request.botId, { maxRunsPerHour: request.maxRunsPerHour })
      : runs.resetWakeBreaker(request.botId).pipe(Effect.andThen(registry.get(request.botId)));
  return yield* change.pipe(
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: error._tag === "BotNotFoundError" ? "The Bot was not found." : error.message,
        }),
    ),
    Effect.flatMap(result),
  );
});

const changeSchedule = Effect.fn("mcp.refreshBots.changeSchedule")(function* (
  request: Extract<
    RefreshBotsRequest,
    { action: "setScheduleEnabled" | "addSchedule" | "removeSchedule" | "clearScheduleGate" }
  >,
) {
  const registry = yield* BotServices.BotRegistry;
  const change =
    request.action === "setScheduleEnabled"
      ? registry.setScheduleEnabled(request.botId, request.scheduleId, request.enabled)
      : request.action === "addSchedule"
        ? registry.addSchedule(request.botId, {
            cron: request.cron,
            prompt: request.prompt,
            enabled: request.enabled,
            ...(request.skipIfRunning === undefined
              ? {}
              : { skipIfRunning: request.skipIfRunning }),
          })
        : request.action === "clearScheduleGate"
          ? registry.clearScheduleGate(request.botId, request.scheduleId)
          : registry.removeSchedule(request.botId, request.scheduleId);
  return yield* change.pipe(
    Effect.catchTags({
      BotNotFoundError: () =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The Bot was not found.",
        }),
      BotValidationError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    }),
    Effect.flatMap(result),
  );
});

export const layer = McpToolAccess.toLayer(
  BotsToolkit,
  Effect.gen(function* () {
    const services = yield* Effect.context<
      | BotServices.BotRegistry
      | BotServices.BotGroups
      | BotServices.BotRunService
      | BotServices.TopicBus
      | BotDatabase
      | ManagedProjectFolders
      | FileSystem.FileSystem
      | Path.Path
    >();
    const boardServiceOpt = yield* Effect.serviceOption(BotServices.BotBoardService);
    const config = yield* Effect.serviceOption(ServerConfig);
    const path = yield* Path.Path;
    const db = yield* BotDatabase;
    const random = yield* SecureRandom.SecureRandom;
    const todoChanges = yield* Effect.serviceOption(BotUserTodoChanges);
    const structuredMemory = makeStructuredMemory(db, random);
    const userTodos = makeBotUserTodos(
      db,
      random,
      todoChanges._tag === "Some" ? todoChanges.value : undefined,
    );
    const groups = yield* BotServices.BotGroups;
    const guard = yield* BotServices.BotThreadGuard;
    const mapValidationError = (error: BotValidationError) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    const resolveTodoCaller = Effect.fn("mcp.botTodos.resolveCaller")(function* () {
      const { thread, client } = yield* McpInvocationContext.McpInvocationContext;
      if (thread === undefined || client !== undefined || thread.subagent === true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Outcome tools require the owning Bot conversation.",
        });
      }
      const group = parseBotGroupThreadId(thread.threadId);
      const botId = group?.botId ?? (yield* guard.actingBot(thread.threadId));
      if (botId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Outcome tools require the owning Bot conversation.",
        });
      }
      return { botId, threadId: thread.threadId };
    });
    const currentOutcomeRun = Effect.fn("mcp.botTodos.currentRun")(function* (threadId: ThreadId) {
      const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
      if (Option.isNone(threads)) return undefined;
      const shell = yield* threads.value
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell?.activeRunId == null) return undefined;
      const records = yield* threads.value
        .getThreadRecords(threadId, ["runs"], { runIds: [shell.activeRunId] })
        .pipe(Effect.orElseSucceed(() => null));
      return records?.runs[0];
    });
    const readWorkspaceHead = Effect.fn("mcp.botTodos.workspaceHead")(function* (
      threadId: ThreadId,
    ) {
      const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
      const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
      const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
      if (Option.isNone(threads) || Option.isNone(projects) || Option.isNone(git)) return undefined;
      const root = yield* threadWorkspaceRoot(threadId).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads.value),
        Effect.provideService(ProjectService.ProjectService, projects.value),
      );
      if (root === undefined) return undefined;
      const commit = yield* git.value.resolveCommit({ cwd: root, revision: "HEAD" }).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.timeoutOption("2 seconds"),
      );
      return Option.getOrUndefined(commit)?.commitSha;
    });
    const decodeTaskReport = Schema.decodeUnknownOption(Schema.fromJsonString(TaskReport));
    const readDelegatedArtifact = Effect.fn("mcp.botTodos.readDelegatedArtifact")(function* (
      caller: { readonly botId: BotId; readonly threadId: ThreadId },
      link: {
        readonly linkedTaskId: string;
        readonly sourceRunId: string | null;
        readonly sourceMessageId: string | null;
      },
    ) {
      const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
      if (link.linkedTaskId.startsWith("thread:")) {
        if (Option.isNone(threads)) return null;
        const childThreadId = ThreadId.make(link.linkedTaskId.slice("thread:".length));
        const runRecords =
          link.sourceRunId !== null
            ? yield* threads.value
                .getThreadRecords(childThreadId, ["runs", "messages"], {
                  runIds: [RunId.make(link.sourceRunId)],
                  messageRunIds: [RunId.make(link.sourceRunId)],
                  messageRoles: ["assistant"],
                })
                .pipe(Effect.orElseSucceed(() => null))
            : link.sourceMessageId !== null
              ? yield* threads.value
                  .getThreadRecords(childThreadId, ["runs", "messages"], {
                    runForMessageId: MessageId.make(link.sourceMessageId),
                    messageRoles: ["assistant"],
                  })
                  .pipe(Effect.orElseSucceed(() => null))
              : null;
        if (
          runRecords === null ||
          runRecords.thread.deletedAt !== null ||
          runRecords.thread.launchedFrom?.threadId !== caller.threadId ||
          runRecords.thread.launchedFrom.environmentId !== undefined
        ) {
          return null;
        }
        const run = runRecords.runs[0];
        if (
          run === undefined ||
          run.completedAt === null ||
          terminalRunOutcome(run) !== "completed"
        )
          return null;
        const message = runRecords.messages.findLast(
          (entry) => entry.runId === run.id && !entry.streaming && entry.text.trim() !== "",
        );
        if (message === undefined) return null;
        return {
          evidenceId: `delegated-readback:thread:${childThreadId}:${run.id}:${message.id}`,
          sourceVersion: `thread:${childThreadId}:${run.id}:${message.id}`,
          method: "delegated_thread_readback",
        };
      }
      if (link.linkedTaskId.startsWith("delegate:")) {
        if (Option.isNone(threads)) return null;
        const taskId = link.linkedTaskId.slice("delegate:".length);
        const parentRecords = yield* threads.value
          .getThreadRecords(caller.threadId, ["subagents"])
          .pipe(Effect.orElseSucceed(() => null));
        const subagent = parentRecords?.subagents.find(
          (entry) =>
            entry.id === taskId &&
            entry.threadId === caller.threadId &&
            (link.sourceRunId === null || entry.runId === link.sourceRunId),
        );
        if (subagent === undefined || subagent.status !== "completed") return null;
        let hasDeliverable = Boolean(subagent.result?.trim());
        let deliverableVersion = DateTime.formatIso(subagent.updatedAt);
        if (!hasDeliverable && subagent.childThreadId !== null) {
          const childRecords = yield* threads.value
            .getThreadRecords(subagent.childThreadId, ["messages"], {
              messageRoles: ["assistant"],
            })
            .pipe(Effect.orElseSucceed(() => null));
          const childMessage = childRecords?.messages.findLast(
            (entry) => !entry.streaming && entry.text.trim() !== "",
          );
          if (childMessage !== undefined) {
            hasDeliverable = true;
            deliverableVersion = childMessage.id;
          }
        }
        if (!hasDeliverable) return null;
        return {
          evidenceId: `delegated-readback:delegate:${taskId}:${subagent.runId ?? ""}:${deliverableVersion}`,
          sourceVersion: `delegate:${taskId}:${subagent.runId ?? ""}:${deliverableVersion}`,
          method: "delegated_subagent_readback",
        };
      }
      if (link.linkedTaskId.startsWith("mail:")) {
        const mailId = link.linkedTaskId.slice("mail:".length);
        const [row] = yield* db<{
          run_id: string;
          report_json: string | null;
          failure_class: string | null;
        }>`
          SELECT d.run_id, d.report_json, d.failure_class FROM delegated_tasks d
          LEFT JOIN delegated_task_senders s ON s.bot_id = d.from_bot_id
          WHERE d.from_bot_id = ${caller.botId} AND d.id = ${mailId}
            AND d.generation = COALESCE(s.generation, 0)
            AND (${link.sourceRunId} IS NULL OR d.run_id = ${link.sourceRunId})
            AND d.report_json IS NOT NULL
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        if (
          row === undefined ||
          row.report_json === null ||
          row.failure_class === "quality_rejected"
        )
          return null;
        const report = decodeTaskReport(row.report_json);
        if (
          Option.isNone(report) ||
          report.value.status !== "completed" ||
          report.value.gateVerdict === "block" ||
          report.value.summary.trim() === ""
        ) {
          return null;
        }
        return {
          evidenceId: `delegated-readback:mail:${mailId}:${row.run_id}`,
          sourceVersion: `mail:${mailId}:${row.run_id}`,
          method: "delegated_mail_readback",
        };
      }
      return null;
    });
    const completeTodo = Effect.fn("mcp.botTodos.complete")(function* (
      caller: { readonly botId: BotId; readonly threadId: ThreadId },
      request: BotTodoCompleteMcpInput & { readonly completedBy?: "bot" | "user" },
    ) {
      const run = yield* currentOutcomeRun(caller.threadId);
      const scope = {
        id: request.id,
        botId: caller.botId,
        originThreadId: caller.threadId,
        scopeRevision: request.scopeRevision ?? 1,
      };
      if (run !== undefined && request.completedBy !== "user") {
        yield* userTodos
          .verifyWorkspaceHead(scope, run.id, readWorkspaceHead(caller.threadId))
          .pipe(Effect.mapError(mapValidationError));
        yield* userTodos
          .verifyDelegatedReadback(scope, (link) => readDelegatedArtifact(caller, link))
          .pipe(Effect.mapError(mapValidationError));
      }
      return yield* userTodos
        .complete({ ...request, ...scope, run })
        .pipe(Effect.mapError(mapValidationError), Effect.flatMap(result));
    });
    const registeredOutcome = (todo: BotUserTodo) =>
      result({
        ...todo,
        nextSteps:
          todo.scopeReady === true
            ? "Use this id, scopeRevision, criterionId and a stable request key when dispatching. Read each required result before requesting completion. The host closes after the final reply is saved."
            : "Register required and optional criteria and mark scopeReady before delegating. For a direct text-only result, give selfCheckExcerpt from the final reply when requesting completion.",
      });
    const readTodos = Effect.fn("mcp.botTodos.read")(function* (
      caller: { readonly botId: BotId; readonly threadId: ThreadId },
      request: BotTodoListMcpInput,
    ) {
      const records = yield* userTodos
        .list({ ...request, botId: caller.botId, originThreadId: caller.threadId })
        .pipe(Effect.mapError(mapValidationError));
      if (request.id === undefined || records[0]?.scopeRevision === undefined)
        return yield* result(records);
      const details = yield* userTodos.getAcceptance({
        id: request.id,
        botId: caller.botId,
        originThreadId: caller.threadId,
        scopeRevision: records[0].scopeRevision,
      });
      return yield* result(records.map((record) => ({ ...record, acceptanceDetails: details })));
    });
    const restricted = Effect.fn("mcp.refreshBots.restricted")(function* (
      request: RefreshBotsRequest,
    ) {
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      const denied = new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Coordinator access denied.",
      });
      switch (request.action) {
        case "todo_list":
        case "todo_upsert":
        case "todo_complete": {
          const caller = yield* resolveTodoCaller();
          if (request.botId !== undefined && request.botId !== caller.botId) return yield* denied;
          switch (request.action) {
            case "todo_list":
              return yield* readTodos(caller, request);
            case "todo_upsert": {
              const run = yield* currentOutcomeRun(caller.threadId);
              const {
                action: _action,
                originThreadId: _originThreadId,
                originMessageId: _originMessageId,
                linkedTaskId: _linkedTaskId,
                linkedRunId: _linkedRunId,
                ...params
              } = request;
              return yield* userTodos
                .upsert({
                  ...params,
                  botId: caller.botId,
                  callerThreadId: caller.threadId,
                  callerMessageId: run?.userMessageId,
                })
                .pipe(Effect.mapError(mapValidationError), Effect.flatMap(registeredOutcome));
            }
            case "todo_complete":
              return yield* completeTodo(caller, request);
          }
        }
        case "memory_list":
        case "memory_search":
        case "memory_confirm":
        case "memory_supersede":
        case "memory_revoke": {
          const group = thread ? parseBotGroupThreadId(thread.threadId) : null;
          const actingBotId =
            group?.botId ?? (thread ? yield* guard.actingBot(thread.threadId) : null);
          const isWrite =
            request.action === "memory_confirm" ||
            request.action === "memory_supersede" ||
            request.action === "memory_revoke";
          if (actingBotId !== null) {
            if (isWrite && thread) {
              const [run] = yield* db<{ trigger_json: string; status: string }>`
                SELECT trigger_json, status FROM bot_runs
                WHERE thread_id = ${thread.threadId} AND bot_id = ${actingBotId}
              `.pipe(Effect.orDie);
              if (run && run.status !== "running") return yield* denied;
              const runTrigger = run
                ? yield* decodeWake(run.trigger_json).pipe(Effect.mapError(() => denied))
                : undefined;
              if (
                runTrigger !== undefined &&
                (runTrigger.kind === "schedule" ||
                  runTrigger.kind === "topic" ||
                  runTrigger.kind === "webhook")
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message: "Background runs cannot write to long-term memory.",
                });
              }
            }
            const ownScope = botStructuredMemoryScope(actingBotId);
            if (
              request.scope !== undefined &&
              request.scope !== GLOBAL_STRUCTURED_MEMORY_SCOPE &&
              request.scope !== ownScope
            ) {
              return yield* denied;
            }
            if (
              "botId" in request &&
              request.botId !== undefined &&
              request.botId !== actingBotId
            ) {
              return yield* denied;
            }
          }
          switch (request.action) {
            case "memory_list": {
              const { action: _action, ...params } = request;
              const effective =
                actingBotId !== null && params.scope === undefined && params.botId === undefined
                  ? { ...params, botId: actingBotId }
                  : params;
              return yield* structuredMemory
                .list(effective)
                .pipe(Effect.mapError(mapValidationError), Effect.flatMap(result));
            }
            case "memory_search": {
              const { action: _action, ...params } = request;
              const effective =
                actingBotId !== null && params.scope === undefined && params.botId === undefined
                  ? { ...params, botId: actingBotId }
                  : params;
              return yield* structuredMemory
                .search(effective)
                .pipe(Effect.mapError(mapValidationError), Effect.flatMap(result));
            }
            case "memory_confirm": {
              const { action: _action, ...params } = request;
              return yield* structuredMemory
                .confirm({
                  ...params,
                  ...(params.source === undefined && thread !== undefined
                    ? { source: thread.threadId }
                    : {}),
                })
                .pipe(Effect.mapError(mapValidationError), Effect.flatMap(result));
            }
            case "memory_supersede": {
              const { action: _action, ...params } = request;
              return yield* structuredMemory
                .supersede({
                  ...params,
                  ...(params.source === undefined && thread !== undefined
                    ? { source: thread.threadId }
                    : {}),
                })
                .pipe(Effect.mapError(mapValidationError), Effect.flatMap(result));
            }
            case "memory_revoke": {
              const { action: _action, ...params } = request;
              return yield* structuredMemory
                .revoke({
                  ...params,
                  ...(params.source === undefined && thread !== undefined
                    ? { source: thread.threadId }
                    : {}),
                })
                .pipe(Effect.mapError(mapValidationError), Effect.flatMap(result));
            }
          }
        }
        case "wake_queue_status": {
          return yield* BotServices.BotRunService.use((runs) =>
            runs.getWakeQueueStatus(request.botId).pipe(Effect.flatMap(result)),
          ).pipe(Effect.provide(services));
        }
        case "bot_recall":
        case "propose_inference":
        case "propose_observation": {
          if (!thread || config._tag === "None") return yield* denied;
          const group = parseBotGroupThreadId(thread.threadId);
          const id = group?.botId ?? (yield* guard.actingBot(thread.threadId));
          if (!id || !/^[-a-zA-Z0-9_]+$/.test(id)) return yield* denied;
          const [active] =
            yield* db`SELECT id FROM bots WHERE id=${id} AND status <> 'deleted'`.pipe(
              Effect.orDie,
            );
          if (!active) return yield* denied;
          if (group) {
            const [member] =
              yield* db`SELECT 1 FROM bot_group_members WHERE group_id=${group.groupId} AND bot_id=${id} AND thread_id=${thread.threadId}`.pipe(
                Effect.orDie,
              );
            if (!member) return yield* denied;
          }
          const [run] = yield* db<{
            trigger_json: string;
            status: string;
          }>`SELECT trigger_json,status FROM bot_runs WHERE thread_id=${thread.threadId} AND bot_id=${id}`.pipe(
            Effect.orDie,
          );
          if (run && run.status !== "running") return yield* denied;
          const runTrigger = run
            ? yield* decodeWake(run.trigger_json).pipe(Effect.mapError(() => denied))
            : undefined;
          if (
            request.action !== "bot_recall" &&
            runTrigger !== undefined &&
            (runTrigger.kind === "schedule" ||
              runTrigger.kind === "topic" ||
              runTrigger.kind === "webhook")
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Background runs cannot write to long-term memory.",
            });
          }
          const scope = group
            ? "group:" + group.groupId
            : runTrigger
              ? wakeScope(runTrigger)
              : "private";
          return yield* memory(
            botHomeDirectory(config.value.baseDir, id, path),
            request.action === "bot_recall"
              ? { action: request.action, query: request.text, scope }
              : {
                  action: "bot_propose",
                  origin: request.action === "propose_inference" ? "inferred" : "execution",
                  text: request.text,
                  source: thread.threadId,
                  scope,
                },
          ).pipe(
            Effect.mapError((error) =>
              isLockedMemoryError(error.cause)
                ? new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: error.cause.message,
                  })
                : denied,
            ),
            Effect.flatMap(result),
          );
        }
        case "board_list":
        case "board_create":
        case "board_claim":
        case "board_update":
        case "board_block":
        case "board_unblock":
        case "board_complete":
        case "board_archive":
        case "board_restore": {
          if (Option.isNone(boardServiceOpt)) {
            return yield* BotNotImplementedError.stub;
          }
          const boardService = boardServiceOpt.value;
          if (!thread) return yield* denied;
          const group = parseBotGroupThreadId(thread.threadId);
          const actingBotId = group?.botId ?? (yield* guard.actingBot(thread.threadId));
          if (actingBotId === null) return yield* denied;
          const mapBoardError = (error: { readonly _tag: string; readonly message?: string }) =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                error._tag === "BotNotFoundError"
                  ? "The Bot was not found."
                  : (error.message ?? "Board operation failed."),
            });
          switch (request.action) {
            case "board_list": {
              const { action: _action, ...filter } = request;
              return yield* boardService
                .list(actingBotId, filter)
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_create": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .create({ ...fields, botId: actingBotId }, "bot")
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_claim": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .claim({ ...fields, botId: actingBotId, actor: "bot" })
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_update": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .update({ ...fields, botId: actingBotId })
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_block": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .block({ ...fields, botId: actingBotId })
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_unblock": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .unblock({ ...fields, botId: actingBotId })
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_complete": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .complete({ ...fields, botId: actingBotId, actor: "bot" })
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_archive": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .archive({ ...fields, botId: actingBotId })
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
            case "board_restore": {
              const { action: _action, ...fields } = request;
              return yield* boardService
                .restore({ ...fields, botId: actingBotId })
                .pipe(Effect.mapError(mapBoardError), Effect.flatMap(result));
            }
          }
        }
        case "task_chain": {
          const targetId = request.rootTaskId ?? request.taskId;
          if (targetId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Pass rootTaskId or taskId to read a task chain.",
            });
          }
          return yield* readDelegatedTaskChain(db, targetId).pipe(Effect.flatMap(result));
        }
        case "list_bots":
        case "list_runs":
        case "trigger_bot":
        case "repair_stuck_run":
          if (!thread) return yield* denied;
          return yield* groups.control(thread.threadId, request).pipe(
            Effect.mapError((error) =>
              error._tag === "BotBusyError"
                ? new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Bot busy or relay unavailable.",
                  })
                : denied,
            ),
            Effect.flatMap(result),
          );
        default:
          if (
            thread &&
            (isBotGroupThread(thread.threadId) ||
              isBotConversationThread(thread.threadId) ||
              (yield* guard.actingBot(thread.threadId)) !== null)
          )
            return yield* denied;
          return yield* legacy(request);
      }
    });
    const legacy = (request: RefreshBotsRequest) => {
      switch (request.action) {
        case "list":
          return BotServices.BotRegistry.use((registry) =>
            registry.list().pipe(Effect.flatMap(result)),
          ).pipe(Effect.provide(services));
        case "listActivity":
          return Desk.make.pipe(
            Effect.flatMap((desk) =>
              desk.listActivity(request.filter, {
                ...request.page,
                limit: Math.min(100, request.page.limit),
              }),
            ),
            Effect.flatMap(result),
            Effect.provide(services),
          );
        case "listInbox":
          return listInbox(request.state, request.page).pipe(
            Effect.flatMap(result),
            Effect.provide(services),
          );
        case "listGroups":
          return Effect.flatMap(BotServices.BotGroups, (groups) => groups.list()).pipe(
            Effect.flatMap(result),
            Effect.provide(services),
          );
        case "probe":
          return BotProbe.run(request.timeoutMinutes).pipe(
            Effect.flatMap(result),
            Effect.provide(services),
          );
        case "setPinned":
          return BotServices.BotRegistry.use((registry) =>
            registry.update(request.botId, { pinned: request.pinned }).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message:
                      error._tag === "BotNotFoundError" ? "The Bot was not found." : error.message,
                  }),
              ),
              Effect.flatMap(result),
            ),
          ).pipe(Effect.provide(services));
        case "setScheduleEnabled":
        case "addSchedule":
        case "removeSchedule":
        case "clearScheduleGate":
          return changeSchedule(request).pipe(Effect.provide(services));
        case "setMaxRunsPerHour":
        case "resetWakeBreaker":
          return changeWakeLimit(request).pipe(Effect.provide(services));
        case "createGroup":
          return Effect.flatMap(BotServices.BotGroups, (groups) =>
            groups.create({
              name: request.name,
              memberBotIds: request.memberBotIds,
            }),
          ).pipe(
            Effect.flatMap(result),
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: String(cause),
                }),
            ),
            Effect.provide(services),
          );
        case "sendGroupMessage":
          return Effect.flatMap(BotServices.BotGroups, (groups) =>
            groups.sendMessage({
              groupId: BotGroupId.make(request.groupId),
              text: request.text,
              ...(request.mentionBotIds !== undefined
                ? { mentionBotIds: request.mentionBotIds }
                : {}),
            }),
          ).pipe(
            Effect.flatMap(result),
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: String(cause),
                }),
            ),
            Effect.provide(services),
          );
        default:
          return trigger(request).pipe(Effect.provide(services));
      }
    };
    return {
      [BOT_TODO_UPSERT_MCP_TOOL]: McpToolAccess.writes((request: BotTodoUpsertMcpInput) =>
        Effect.gen(function* () {
          const caller = yield* resolveTodoCaller();
          const run = yield* currentOutcomeRun(caller.threadId);
          return yield* userTodos
            .upsert({
              ...request,
              botId: caller.botId,
              callerThreadId: caller.threadId,
              callerMessageId: run?.userMessageId,
            })
            .pipe(Effect.mapError(mapValidationError), Effect.flatMap(registeredOutcome));
        }),
      ),
      [BOT_TODO_COMPLETE_MCP_TOOL]: McpToolAccess.writes((request: BotTodoCompleteMcpInput) =>
        Effect.flatMap(resolveTodoCaller(), (caller) => completeTodo(caller, request)),
      ),
      [BOT_TODO_LIST_MCP_TOOL]: McpToolAccess.reads((request: BotTodoListMcpInput) =>
        Effect.flatMap(resolveTodoCaller(), (caller) => readTodos(caller, request)),
      ),
      [REFRESH_BOTS_MCP_TOOL]: McpToolAccess.either(
        ({ action }) =>
          action === "bot_recall" ||
          action === "memory_list" ||
          action === "memory_search" ||
          action === "todo_list" ||
          action === "wake_queue_status" ||
          action === "list_bots" ||
          action === "list_runs" ||
          action === "list" ||
          action === "listActivity" ||
          action === "listInbox" ||
          action === "listGroups" ||
          action === "commitments" ||
          action === "task_chain" ||
          action === "board_list",
        McpToolAccess.reads((request: RefreshBotsRequest) =>
          request.action === "commitments"
            ? commitment(request).pipe(Effect.provide(services))
            : restricted(request),
        ),
        McpToolAccess.either(
          ({ action }) =>
            action === "propose_inference" ||
            action === "propose_observation" ||
            action === "memory_confirm" ||
            action === "memory_supersede" ||
            action === "memory_revoke" ||
            action === "todo_upsert" ||
            action === "todo_complete" ||
            action === "board_create" ||
            action === "board_claim" ||
            action === "board_update" ||
            action === "board_block" ||
            action === "board_unblock" ||
            action === "board_complete" ||
            action === "board_archive" ||
            action === "board_restore" ||
            action === "emit" ||
            action === "runStart" ||
            action === "run_yield" ||
            action === "runFinish" ||
            action === "promise" ||
            action === "fulfill" ||
            action === "cancel",
          McpToolAccess.writes((request: RefreshBotsRequest) => {
            switch (request.action) {
              case "propose_inference":
              case "propose_observation":
              case "memory_confirm":
              case "memory_supersede":
              case "memory_revoke":
              case "todo_upsert":
              case "todo_complete":
              case "board_create":
              case "board_claim":
              case "board_update":
              case "board_block":
              case "board_unblock":
              case "board_complete":
              case "board_archive":
              case "board_restore":
                return restricted(request);
              case "emit":
                return dispatchWrite(request).pipe(Effect.provide(services));
              case "promise":
              case "fulfill":
              case "cancel":
                return commitment(request).pipe(Effect.provide(services));
              default:
                return runReceipt(request).pipe(Effect.provide(services));
            }
          }),
          McpToolAccess.either(
            ({ action }) => action === "trigger_bot" || action === "repair_stuck_run",
            McpToolAccess.writesWithCapability(restricted),
            McpToolAccess.writesOwnerWork("operate Refresh Bots", restricted),
          ),
        ),
      ),
    };
  }),
);
