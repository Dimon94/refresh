import { makeProactiveCheckIn } from "./proactiveCheckIn.ts";
import { runPool, decodeAttempts } from "./modelPools.ts";
import { registerBotRunOpening } from "./BotRunPresentation.ts";
import {
  Bot,
  BotFailureClass,
  BotGateVerdict,
  BotModelPools,
  BotAutoApprovedTools,
  BotBusyError,
  BotCircuitBreakerError,
  type BotValidationError,
  BotNotFoundError,
  BotRunEndedError,
  BotRunHandoff,
  BotRunId,
  BotRunNotFoundError,
  BotRunTrigger,
  BotScheduleResult,
  DEFAULT_BOT_RUNTIME_MODE,
  RunStartReceipt,
  runMessageId,
  TemplateVersion,
  isBotProviderDriver,
  type BotId,
  type BotRun,
  type BotRunNotificationDisposition,
  type BotRunOutcome,
  type BotRunPage,
  type BotWakeBlockReason,
  type BotWakeQueueStatus,
} from "@t3tools/contracts/bots";
import {
  ScheduledTaskId,
  CommandId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ThreadId,
  TurnItemId,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { type TaskReportArtifact, TaskReportStatus } from "@t3tools/contracts/bots";
import { type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { DEFAULT_BOT_NOTIFICATION_SETTINGS } from "@t3tools/contracts/settings";
import { resolveBotNotificationPolicy } from "@t3tools/shared/botNotifications";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { LAUNCH_NOTICE_MESSAGE_PREFIX } from "../../mcp/launchNoticeMessage.ts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import * as ServerActivation from "../../serverActivation.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import {
  ThreadManagementService,
  isTerminalRunStatus,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { BotDatabase, BotScheduleResults, BotThreadLinkChanges } from "../BotDatabase.ts";
import { syncBotHome } from "../home/BotHomeFiles.ts";
import { cooldownMs, runTopicTriggers } from "./topicTriggers.ts";
import { runInboxDecisionWakes } from "../desk/inboxDecisionWake.ts";
import * as Wakes from "./wakeQueue.ts";
import * as BotCommitments from "../commitments/BotCommitments.ts";
import {
  TopicBus,
  BotConversations,
  BotRegistry,
  TemplateLoader,
  ensureBotHomeProject,
  lastAssistantTextFor,
} from "../contract/services.ts";
import { makeWakeEvaluator, type GateState } from "../../scheduledTasks/scheduleWake.ts";
import {
  ScheduledTaskService,
  type BotScheduleRunInput,
} from "../../scheduledTasks/ScheduledTaskService.ts";
import { markBotRunThreadClosed, registerBotRunThread } from "./botRunEnv.ts";
import {
  classifyBotFailure,
  formatFailureSummaryWithClass,
  parseBotFailureClass,
} from "../failureTaxonomy.ts";

const FINISH_GRACE_MS = 5_000;
const DELEGATED_TASK_FINISH_GRACE_MS = 3_000;
const RUN_TIMEOUT_MS = 60 * 60_000;
const CONSECUTIVE_FAILURE_ALERT_THRESHOLD = 2;
const CONVERSATION_WAKE_THROTTLE_MS = 15 * 60_000;
const WAKE_SOURCE_RUN_MARKER = "sourceRunId=";
const NO_REPLY_TOKEN = "[NO_REPLY]";
const isNoReplyText = (text: string | undefined) => text?.trim() === NO_REPLY_TOKEN;
const isFailureRunStatus = (status: BotRunOutcome["status"]) =>
  status === "errored" || status === "timed_out" || status === "silent_failure";
const isAutonomousTrigger = (trigger: BotRunTrigger) =>
  trigger.kind === "schedule" || trigger.kind === "topic" || trigger.kind === "webhook";
const toolsCodec = Schema.fromJsonString(BotAutoApprovedTools);
const decodeTools = Schema.decodeUnknownSync(toolsCodec);
const triggerCodec = Schema.fromJsonString(BotRunTrigger);
const decodeLegacyResult = Schema.decodeUnknownOption(Schema.fromJsonString(BotScheduleResult));
const isBotNotFoundError = Schema.is(BotNotFoundError);
const versionCodec = Schema.fromJsonString(Schema.NullOr(TemplateVersion));
const receiptCodec = Schema.fromJsonString(RunStartReceipt);
const encodeTrigger = Schema.encodeSync(triggerCodec);
const encodeVersion = Schema.encodeSync(versionCodec);
const encodeReceipt = Schema.encodeSync(receiptCodec);
const encodeProbeCheckpoint = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({ probeId: Schema.String, revision: Schema.String, prompt: Schema.String }),
  ),
);
const decodeTrigger = Schema.decodeSync(triggerCodec);
const decodeVersion = Schema.decodeSync(versionCodec);
const decodeReceipt = Schema.decodeSync(receiptCodec);
const decodeBot = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Bot.fields.name,
    source_json: Schema.fromJsonString(Bot.fields.source),
    auto_approved_tools_json: toolsCodec,
    model_pools_json: Schema.NullOr(Schema.fromJsonString(BotModelPools)),
    model_selection_json: Schema.fromJsonString(Bot.fields.modelSelection),
    credential_refs_json: Schema.fromJsonString(Bot.fields.credentialRefs),
    allowed_topics_json: Schema.fromJsonString(Bot.fields.allowedTopics),
    runtime_mode: Schema.NullOr(RuntimeMode),
    manual_prompt: Schema.NullOr(Schema.String),
  }),
);

type FinishReport = {
  readonly status: TaskReportStatus;
  readonly gateVerdict?: BotGateVerdict;
  readonly handoff?: BotRunHandoff;
  readonly artifacts: ReadonlyArray<TaskReportArtifact>;
  readonly questions: ReadonlyArray<string>;
};

const encodeFinishReport = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeReportStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: TaskReportStatus,
      gateVerdict: Schema.optionalKey(BotGateVerdict),
      handoff: Schema.optionalKey(BotRunHandoff),
    }),
  ),
);

function conversationWakeSourceKey(botId: BotId, trigger: BotRunTrigger): string {
  switch (trigger.kind) {
    case "schedule":
      return `${botId}:schedule:${trigger.scheduleId}`;
    case "webhook":
      return `${botId}:webhook:${trigger.taskId}`;
    case "topic":
      return `${botId}:topic:${trigger.topic}`;
    case "plugin":
      return `${botId}:plugin:${trigger.pluginId}`;
    case "agent":
      return `${botId}:agent:${trigger.commitmentId ?? trigger.mailId ?? trigger.threadId}`;
    case "manual":
      return `${botId}:manual`;
  }
}

function triggerLabelForWake(trigger: BotRunTrigger): string {
  switch (trigger.kind) {
    case "schedule":
      return `schedule:${trigger.scheduleId}`;
    case "webhook":
      return `webhook:${trigger.taskId}`;
    case "topic":
      return `topic:${trigger.topic}`;
    case "plugin":
      return `plugin:${trigger.pluginId}`;
    case "agent":
      return trigger.commitmentId
        ? `commitment:${trigger.commitmentId}`
        : trigger.mailId
          ? `delegated:${trigger.mailId}`
          : "agent";
    case "manual":
      return "manual";
  }
}

function shouldWakeConversationForRun(
  row: Pick<RunRow, "status" | "quiet" | "finish_report_json" | "input">,
  trigger: BotRunTrigger,
): boolean {
  if (row.quiet === 1) return false;
  if (row.input?.includes(WAKE_SOURCE_RUN_MARKER)) return false;
  // Cross-Bot delegated tasks already deliver a TaskReport through BotMail.
  if (trigger.kind === "agent" && trigger.mailId !== undefined) return false;
  const report = Option.getOrUndefined(decodeReportStatus(row.finish_report_json));
  if (report?.handoff === "summary") return false;
  if (report?.handoff === "wake_conversation") return true;
  if (report?.status === "needs_input") return true;
  if (report?.gateVerdict === "block") return true;
  if (row.status === "errored" || row.status === "timed_out") return true;
  if (trigger.kind === "schedule" && report?.status === "failed") return true;
  return false;
}

interface RunRow {
  readonly model_attempts_json: string | null;
  readonly id: BotRunId;
  readonly bot_id: BotId;
  readonly trigger_json: string;
  readonly input: string | null;
  readonly thread_id: ThreadId | null;
  readonly template_version_json: string | null;
  readonly start_receipt_json: string | null;
  readonly started_at: string;
  readonly start_received_at: string | null;
  readonly finish_received_at: string | null;
  readonly finish_summary: string | null;
  readonly finish_report_json: string | null;
  readonly yield_received_at?: string | null;
  readonly yield_summary?: string | null;
  readonly yield_report_json?: string | null;
  readonly finish_deadline_ms: number | null;
  readonly ended_at: string | null;
  readonly status: BotRunOutcome["status"];
  readonly error_reason: string | null;
  readonly failure_class?: string | null;
  readonly output_count: number;
  readonly coalesced_count: number;
  readonly quiet?: number | null;
  readonly notification_disposition?: BotRunNotificationDisposition | null;
}

function toRun(row: RunRow): BotRun {
  const outcome: BotRunOutcome =
    row.status === "succeeded"
      ? { status: row.status, summary: row.finish_summary! }
      : row.status === "errored" ||
          row.status === "skipped_precheck" ||
          row.status === "skipped_gate"
        ? { status: row.status, reason: row.error_reason! }
        : { status: row.status };
  const failureClass = parseBotFailureClass(row.failure_class);
  return {
    id: row.id,
    botId: row.bot_id,
    ...(row.model_attempts_json ? { modelAttempts: decodeAttempts(row.model_attempts_json) } : {}),
    trigger: decodeTrigger(row.trigger_json),
    input: row.input,
    threadId: row.thread_id,
    templateVersion:
      row.template_version_json === null ? null : decodeVersion(row.template_version_json),
    startedAt: row.started_at,
    startReceivedAt: row.start_received_at,
    finishReceivedAt: row.finish_received_at,
    endedAt: row.ended_at,
    outcome,
    ...(failureClass !== null ? { failureClass } : {}),
    ...(row.yield_received_at != null
      ? { yieldedAt: IsoDateTime.make(row.yield_received_at) }
      : {}),
    ...(row.yield_summary != null ? { yieldSummary: row.yield_summary } : {}),
    outputCount: row.output_count,
    ...(row.coalesced_count > 1 ? { coalescedCount: row.coalesced_count } : {}),
    ...(row.quiet === 1 ? { quiet: true } : row.quiet === 0 ? { quiet: false } : {}),
    ...(row.notification_disposition
      ? { notificationDisposition: row.notification_disposition }
      : {}),
  };
}

/** A failed Run, or one that asked something or blocked a gate, keeps its thread open for the user. */
const runThreadIsDone = (row: Pick<RunRow, "status" | "finish_report_json">) => {
  if (row.status === "silent_failure") return true;
  if (row.status !== "succeeded") return false;
  const report = Option.getOrUndefined(decodeReportStatus(row.finish_report_json));
  if (report?.gateVerdict === "block") return false;
  return report === undefined || report.status === "completed";
};

const isoTime = (millis: number) =>
  IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(millis)));

// The two stores commit separately. A retry leaves any already-imported row intact.
const migrateLegacyBotSchedules = Effect.fn("BotRunService.migrateLegacyBotSchedules")(function* (
  sql: SqlClient.SqlClient,
  tasks: ScheduledTaskService["Service"],
) {
  const [legacy] = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_schedules'
  `;
  if (legacy === undefined) return;
  const rows = yield* sql<{
    id: string;
    bot_id: BotId;
    cron: string;
    prompt: string;
    enabled: number;
    next_due_at?: string | null;
    last_due_at?: string | null;
    last_result_json?: string | null;
    checks_json?: string | null;
    gate_delay?: number;
    gate_remaining?: number;
    home_project_id: ProjectId;
  }>`
    SELECT s.*, b.home_project_id FROM bot_schedules s JOIN bots b ON b.id = s.bot_id
    WHERE b.status <> 'deleted'
    ORDER BY s.rowid
  `;
  for (const row of rows) {
    const history = Option.getOrUndefined(decodeLegacyResult(row.last_result_json));
    yield* tasks.upsertBotTask({
      id: ScheduledTaskId.make(row.id),
      botId: row.bot_id,
      projectId: row.home_project_id,
      cron: row.cron,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      checks: null,
      legacy: {
        nextRunAt: row.next_due_at ?? null,
        lastRunAt: row.last_due_at ?? null,
        skippedReason: history?.status === "skipped" ? history.reason : null,
        checksJson: row.checks_json ?? null,
        gateDelay: row.gate_delay ?? 0,
        gateRemaining: row.gate_remaining ?? 0,
      },
    });
  }
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DROP TRIGGER IF EXISTS bots_reset_schedule_due`;
      yield* sql`DROP TABLE bot_schedules`;
    }),
  );
}, Effect.orDie);

export const make = Effect.gen(function* () {
  const commitments = yield* BotCommitments.make;
  const sql = yield* BotDatabase;
  const wake = yield* makeWakeEvaluator;
  const tasks = yield* ScheduledTaskService;
  const registerProbe = wake.registerProbe;
  const scheduleResults = yield* BotScheduleResults;
  const threadLinkChanges = yield* Effect.serviceOption(BotThreadLinkChanges);
  const registry = yield* BotRegistry;
  const bus = yield* TopicBus;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const templates = yield* TemplateLoader;
  const providers = yield* ProviderInstanceRegistry;
  const path = yield* Path.Path;
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const serverEnv = yield* ServerEnvironment.ServerEnvironment;
  const conversations = yield* BotConversations;
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const folders = yield* ManagedProjectFolders;
  const changes = yield* PubSub.unbounded<BotRun>();
  const wakeWindow = yield* Wakes.BotWakeWindow;
  const dispatchSignal = yield* Queue.sliding<void>(1);
  const signalDispatch = Queue.offer(dispatchSignal, undefined).pipe(Effect.asVoid);
  const breakerResets = yield* PubSub.unbounded<void>();
  const registrations = new Map<ThreadId, () => void>();
  const lastConversationWakeAt = new Map<string, number>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const release of registrations.values()) release();
    }),
  );

  const readRow = Effect.fn("BotRunService.readRow")(function* (id: BotRunId) {
    const [row] = yield* sql<RunRow>`SELECT * FROM bot_runs WHERE id = ${id}`.pipe(Effect.orDie);
    return row ?? (yield* new BotRunNotFoundError({ botRunId: id }));
  });

  const withThreadState = Effect.fn("BotRunService.withThreadState")(function* (
    runs: readonly BotRun[],
  ) {
    const ids = runs.flatMap(({ threadId }) => (threadId === null ? [] : [threadId]));
    const titles = ids.length === 0 ? {} : yield* threads.getThreadTitles(ids).pipe(Effect.orDie);
    return runs.map((run): BotRun => ({
      ...run,
      threadState:
        run.threadId === null
          ? "not_started"
          : Object.hasOwn(titles, run.threadId)
            ? "opened"
            : "deleted",
    }));
  });

  const stopTracking = (threadId: ThreadId) => {
    registrations.get(threadId)?.();
    registrations.delete(threadId);
  };

  const persistRunQuiet = Effect.fn("BotRunService.persistRunQuiet")(
    function* (botRunId: BotRunId, threadId: ThreadId) {
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      const orchestrationRun =
        records?.runs.find(({ userMessageId }) => userMessageId === runMessageId(botRunId)) ??
        records?.runs.at(-1);
      if (orchestrationRun === undefined) return;
      const now = yield* DateTime.now;
      const commandId = CommandId.make(`bot-run-quiet:${botRunId}`);
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId, commandId }),
            type: "run.quiet-marked",
            threadId,
            runId: orchestrationRun.id,
            occurredAt: now,
            payload: { runId: orchestrationRun.id },
          },
        ],
      });
    },
    (effect, botRunId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot run quiet persistence failed", { botRunId, cause }),
        ),
      ),
  );

  const runReportText = Effect.fn("BotRunService.runReportText")(function* (row: RunRow) {
    if (row.status === "succeeded") return row.finish_summary?.trim() || undefined;
    if (row.thread_id === null) return undefined;
    if (row.status === "errored") return `Run failed: ${row.error_reason ?? "unknown error"}`;
    if (row.status === "timed_out") return "Run timed out before it finished.";
    if (row.status !== "silent_failure") return undefined;
    const last = lastAssistantTextFor(yield* threads.getThreadProjection(row.thread_id), row.id);
    return last === undefined
      ? "Run ended without a report or a final message."
      : `Run ended without a report. Its last message:\n\n${last}`;
  });

  const postConversationReport = Effect.fn("BotRunService.postConversationReport")(function* (
    conversationThreadId: ThreadId,
    reportId: string,
    text: string,
    senderThreadId: ThreadId | null,
  ) {
    const now = yield* DateTime.now;
    const commandId = CommandId.make(reportId);
    const messageId = MessageId.make(reportId);
    const nodeId = NodeId.make(reportId);
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId: conversationThreadId, commandId }),
          type: "message.updated",
          threadId: conversationThreadId,
          occurredAt: now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: messageId,
            threadId: conversationThreadId,
            runId: null,
            nodeId,
            role: "assistant",
            text,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            ...(senderThreadId === null ? {} : { senderThreadId }),
          },
        },
        // The timeline renders turn items; the message alone would never show.
        {
          id: yield* ids.allocate.event({ threadId: conversationThreadId, commandId }),
          type: "turn-item.updated",
          threadId: conversationThreadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(reportId),
            threadId: conversationThreadId,
            runId: null,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId,
            text,
            streaming: false,
          },
        },
        {
          id: yield* ids.allocate.event({ threadId: conversationThreadId, commandId }),
          type: "thread.result-recorded",
          threadId: conversationThreadId,
          occurredAt: now,
          payload: {
            lastResultAt: now,
          },
        },
      ],
    });
  });

  const postRunReportToConversation = Effect.fn("BotRunService.postRunReportToConversation")(
    function* (row: Pick<RunRow, "id" | "bot_id" | "thread_id">, reportId: string, report: string) {
      const environmentId = yield* serverEnv.getEnvironmentId;
      const { threadId: conversationThreadId } = yield* conversations.open(row.bot_id);
      const runTitle =
        row.thread_id === null
          ? null
          : ((yield* threads
              .getThreadTitles([row.thread_id])
              .pipe(Effect.orElseSucceed(() => ({}) as Record<ThreadId, string>)))[row.thread_id] ??
            null);
      const link =
        row.thread_id === null
          ? null
          : formatThreadLink(
              { environmentId, threadId: row.thread_id },
              runTitle || `Run ${row.id.slice(0, 8)}`,
            );
      const text = link === null ? report : `${report}\n\n${link}`;
      yield* postConversationReport(conversationThreadId, reportId, text, row.thread_id);
    },
  );

  const wakeConversationForRun = Effect.fn("BotRunService.wakeConversationForRun")(function* (
    row: Pick<RunRow, "id" | "bot_id" | "thread_id" | "status" | "trigger_json">,
    trigger: BotRunTrigger,
    report: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const sourceKey = conversationWakeSourceKey(row.bot_id, trigger);
    const previousWakeAt = lastConversationWakeAt.get(sourceKey);
    if (previousWakeAt !== undefined && now - previousWakeAt < CONVERSATION_WAKE_THROTTLE_MS) {
      return false;
    }
    const environmentId = yield* serverEnv.getEnvironmentId;
    const { threadId: conversationThreadId } = yield* conversations.open(row.bot_id);
    const runTitle =
      row.thread_id === null
        ? null
        : ((yield* threads
            .getThreadTitles([row.thread_id])
            .pipe(Effect.orElseSucceed(() => ({}) as Record<ThreadId, string>)))[row.thread_id] ??
          null);
    const link =
      row.thread_id === null
        ? null
        : formatThreadLink(
            { environmentId, threadId: row.thread_id },
            runTitle || `Run ${row.id.slice(0, 8)}`,
          );
    const header = `[Background Run Follow-up · ${triggerLabelForWake(trigger)} · ${row.status} · ${WAKE_SOURCE_RUN_MARKER}${row.id}]`;
    const wakeText = [
      header,
      report,
      ...(link === null ? [] : [link]),
      "Review this background run outcome and take the next appropriate step or brief the owner concisely.",
    ].join("\n\n");
    const dispatched = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`bot-run-wake:${row.id}`),
        threadId: conversationThreadId,
        messageId: MessageId.make(`bot-run-wake:${row.id}`),
        text: wakeText,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "system",
        creationSource: "server",
        ...(row.thread_id === null ? {} : { senderThreadId: row.thread_id }),
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("bot run conversation wake failed, falling back to summary", {
            runId: row.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    if (dispatched) {
      lastConversationWakeAt.set(sourceKey, now);
    }
    return dispatched;
  });

  /** Hands a finished Run to its Bot's conversation, then lets the settlement sweep close it. */
  const closeOut = Effect.fn("BotRunService.closeOut")(
    function* (row: RunRow) {
      const report = row.quiet === 1 ? undefined : yield* runReportText(row);
      if (report !== undefined) {
        const trigger = decodeTrigger(row.trigger_json);
        const woke = shouldWakeConversationForRun(row, trigger)
          ? yield* wakeConversationForRun(row, trigger, report)
          : false;
        if (!woke) {
          yield* postRunReportToConversation(row, `bot-run-report:${row.id}`, report);
        }
      }
      if (row.thread_id !== null && row.ended_at !== null && runThreadIsDone(row)) {
        markBotRunThreadClosed(row.thread_id, Date.parse(row.ended_at));
      }
    },
    (effect, row) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot run closeout failed", { runId: row.id, cause }),
        ),
      ),
  );

  /**
   * A Run that launched threads is woken in its own thread when they end, often after the Run itself
   * did. What it concludes then belongs in the Bot's conversation too.
   */
  const reportFollowUp = Effect.fn("BotRunService.reportFollowUp")(
    function* (run: OrchestrationV2Run) {
      const [row] = yield* sql<RunRow>`SELECT * FROM bot_runs WHERE thread_id = ${run.threadId}`;
      if (row === undefined) return;
      const { messages } = yield* threads.getThreadRecords(run.threadId, ["messages"]);
      const last = messages.findLast(
        (message) => message.role === "assistant" && message.runId === run.id,
      );
      const text =
        run.status === "failed" ? "Follow-up failed; read the thread." : last?.text.trim();
      if (!text) return;
      yield* sql`UPDATE bot_runs SET follow_up_text = ${text} WHERE id = ${row.id}`;
      yield* postRunReportToConversation(row, `bot-run-follow-up:${run.id}`, text);
    },
    (effect, run) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot run follow-up report failed", { threadId: run.threadId, cause }),
        ),
      ),
  );
  const reportedFollowUps = new Set<RunId>();
  const reportFollowUps = Stream.suspend(() => threads.streamReactorEvents("lifecycle")).pipe(
    Stream.runForEach((event) => {
      if (event.type !== "run.updated") return Effect.void;
      const run = event.payload;
      if (
        (run.status !== "completed" && run.status !== "failed") ||
        !run.userMessageId?.startsWith(LAUNCH_NOTICE_MESSAGE_PREFIX) ||
        reportedFollowUps.has(run.id)
      ) {
        return Effect.void;
      }
      // A finished run can be updated again; its result is reported once.
      reportedFollowUps.add(run.id);
      return reportFollowUp(run);
    }),
    Effect.catchCause((cause) => Effect.logWarning("bot run follow-up stream failed", { cause })),
  );

  const publish = (row: RunRow) =>
    sql.afterCommit(
      Effect.gen(function* () {
        if (row.status !== "running" && row.thread_id !== null) stopTracking(row.thread_id);
        yield* PubSub.publish(changes, toRun(row));
        if (row.status === "succeeded" && row.quiet === 1 && row.thread_id !== null) {
          const quietThreadId = row.thread_id;
          yield* persistRunQuiet(row.id, quietThreadId).pipe(
            Effect.andThen(
              threads
                .dispatch({
                  type: "thread.settle",
                  commandId: CommandId.make(`bot-run-quiet-settle:${row.id}`),
                  threadId: quietThreadId,
                })
                .pipe(Effect.ignore),
            ),
            Effect.forkIn(scope),
          );
        }
        if (row.status !== "running") yield* closeOut(row).pipe(Effect.forkIn(scope));
      }),
    );

  const computeNotificationDisposition = Effect.fn("BotRunService.computeNotificationDisposition")(
    function* (
      status: Exclude<BotRunOutcome["status"], "running">,
      quiet: number | null | undefined,
      finishSummary: string | null,
      now: number,
    ): Effect.fn.Return<BotRunNotificationDisposition> {
      if (status === "skipped_precheck" || status === "skipped_gate") return "none";
      if (isFailureRunStatus(status)) return "notified";
      if (quiet === 1) return "quiet";
      if (!finishSummary?.trim()) return "none";
      const settings = Option.isSome(serverSettingsOption)
        ? (yield* serverSettingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null)))
            ?.refresh?.botNotifications
        : undefined;
      const action = resolveBotNotificationPolicy({
        tier: "background_run",
        quiet: false,
        settings: settings ?? DEFAULT_BOT_NOTIFICATION_SETTINGS,
        now,
      });
      return action === "notify" ? "notified" : action === "unread_only" ? "unread_only" : "quiet";
    },
  );

  const end = Effect.fn("BotRunService.end")(
    function* (input: {
      readonly id: BotRunId;
      readonly status: Exclude<BotRunOutcome["status"], "running">;
      readonly now: number;
      readonly reason?: string;
      readonly failureClass?: BotFailureClass;
      readonly clearThread?: boolean;
      readonly inboxAlerted?: boolean;
    }) {
      const [existing] = yield* sql<{
        readonly bot_id: BotId;
        readonly thread_id: ThreadId | null;
        readonly quiet: number | null;
        readonly finish_summary: string | null;
        readonly finish_report_json: string | null;
        readonly failure_class: string | null;
      }>`
        SELECT bot_id, thread_id, quiet, finish_summary, finish_report_json, failure_class
        FROM bot_runs WHERE id = ${input.id} AND status = 'running'
      `.pipe(Effect.orDie);
      if (existing === undefined) return undefined;
      const reportMeta = Option.getOrUndefined(decodeReportStatus(existing.finish_report_json));
      const resolvedFailureClass: BotFailureClass | null =
        input.failureClass ??
        parseBotFailureClass(existing.failure_class) ??
        (reportMeta?.gateVerdict === "block"
          ? "quality_rejected"
          : isFailureRunStatus(input.status)
            ? classifyBotFailure({
                status: input.status,
                reason: input.reason,
                gateVerdict: reportMeta?.gateVerdict,
              })
            : null);
      const disposition = yield* computeNotificationDisposition(
        input.status,
        existing.quiet,
        existing.finish_summary,
        input.now,
      );
      const [row] = yield* sql<RunRow>`
      UPDATE bot_runs SET status = ${input.status}, ended_at = ${isoTime(input.now)},
        error_reason = ${input.reason ?? null},
        failure_class = ${resolvedFailureClass},
        notification_disposition = ${disposition},
        thread_id = CASE WHEN ${input.clearThread ? 1 : 0} = 1 THEN NULL ELSE thread_id END
      WHERE id = ${input.id} AND status = 'running' RETURNING *
    `.pipe(Effect.orDie);
      if (row !== undefined) {
        if (reportMeta?.gateVerdict === "block") {
          const blockSummary = formatFailureSummaryWithClass(
            "quality_rejected",
            existing.finish_summary?.trim() || "Blocked by quality gate",
          );
          yield* sql`
            UPDATE bot_board_items
            SET lane = 'needs_action',
                blocker_kind = 'review_rejected',
                blocker_summary = ${blockSummary},
                updated_at = ${isoTime(input.now)}
            WHERE bot_id = ${existing.bot_id}
              AND lane = 'in_progress'
              AND (
                linked_run_id = ${input.id}
                OR (${existing.thread_id} IS NOT NULL AND linked_thread_id = ${existing.thread_id})
              )
          `.pipe(Effect.orDie);
        }
        const { outcome } = toRun(row);
        if (outcome.status === "running")
          return yield* Effect.die(new Error("Bot Run did not reach a terminal state."));
        if (outcome.status !== "skipped_precheck" && outcome.status !== "skipped_gate") {
          yield* bus.notifyRunEnded({
            botId: row.bot_id,
            runId: row.id,
            outcome,
            endedAt: isoTime(input.now),
          });
        }
        const trigger = decodeTrigger(row.trigger_json);
        if (
          !input.inboxAlerted &&
          isFailureRunStatus(outcome.status) &&
          isAutonomousTrigger(trigger)
        ) {
          const recent = yield* sql<{
            readonly id: BotRunId;
            readonly status: BotRunOutcome["status"];
          }>`
            SELECT id, status FROM bot_runs
            WHERE bot_id = ${row.bot_id}
              AND status IN ('succeeded', 'errored', 'timed_out', 'silent_failure')
            ORDER BY started_at DESC, rowid DESC
            LIMIT ${CONSECUTIVE_FAILURE_ALERT_THRESHOLD + 1}
          `.pipe(Effect.orDie);
          const streakReached =
            recent.length >= CONSECUTIVE_FAILURE_ALERT_THRESHOLD &&
            recent
              .slice(0, CONSECUTIVE_FAILURE_ALERT_THRESHOLD)
              .every((entry) => isFailureRunStatus(entry.status)) &&
            (recent.length === CONSECUTIVE_FAILURE_ALERT_THRESHOLD ||
              !isFailureRunStatus(recent[CONSECUTIVE_FAILURE_ALERT_THRESHOLD]!.status));
          if (streakReached) {
            const [botRow] = yield* sql<{ readonly name: string }>`
              SELECT name FROM bots WHERE id = ${row.bot_id}
            `.pipe(Effect.orDie);
            const botName = botRow?.name ?? row.bot_id;
            const reason =
              outcome.status === "errored" && outcome.reason.trim()
                ? outcome.reason.trim()
                : outcome.status;
            yield* bus
              .emit(
                { kind: "host", run: { botId: row.bot_id, runId: row.id } },
                {
                  topic: "refresh.inbox",
                  dedupeKey: `bot:${row.bot_id}:consecutive-failures:${row.id}`,
                  payload: {
                    title: `${botName} failed ${CONSECUTIVE_FAILURE_ALERT_THRESHOLD} runs in a row`,
                    detail: `Latest outcome: ${outcome.status} (${reason}). Skipped precheck/gate runs are not counted as failures.`,
                    basis: `botId=${row.bot_id} · runId=${row.id}`,
                    proposedAction:
                      "Inspect the recent failed Bot runs, fix the underlying error, or pause the Bot until resolved.",
                  },
                },
              )
              .pipe(Effect.orDie);
          }
        }
        yield* publish(row);
        if (trigger.kind === "schedule") {
          yield* sql.afterCommit(PubSub.publish(scheduleResults, undefined));
        }
      }
      return row;
    },
    (effect) => sql.withTransaction(effect).pipe(Effect.orDie),
  );

  const preserveYieldedRun = Effect.fn("BotRunService.preserveYieldedRun")(function* (
    id: BotRunId,
    now: number,
  ) {
    const [current] = yield* sql<RunRow>`
      SELECT * FROM bot_runs WHERE id = ${id} AND status = 'running'
    `.pipe(Effect.orDie);
    if (
      current === undefined ||
      current.yield_received_at == null ||
      current.yield_summary == null ||
      current.yield_summary.trim().length === 0
    ) {
      return undefined;
    }
    const yieldReport = Option.getOrUndefined(
      decodeReportStatus(current.yield_report_json ?? null),
    );
    const yieldFailureClass =
      yieldReport?.gateVerdict === "block" ? ("quality_rejected" as const) : undefined;
    yield* sql`
      UPDATE bot_runs
      SET finish_received_at = COALESCE(finish_received_at, yield_received_at),
          finish_summary = COALESCE(finish_summary, yield_summary),
          finish_report_json = COALESCE(finish_report_json, yield_report_json)
      WHERE id = ${id} AND status = 'running'
    `.pipe(Effect.orDie);
    return yield* end({
      id,
      status: "succeeded",
      now,
      ...(yieldFailureClass === undefined ? {} : { failureClass: yieldFailureClass }),
    });
  });

  const judgeCompleted = Effect.fn("BotRunService.judgeCompleted")(function* (
    row: RunRow,
    now: number,
  ) {
    const deadline = row.finish_deadline_ms;
    if (deadline === null || row.status !== "running") return row;
    const finishedInTime =
      row.finish_received_at !== null &&
      DateTime.toEpochMillis(DateTime.makeUnsafe(row.finish_received_at)) < deadline;
    if (!finishedInTime && now < deadline) return row;
    if (!finishedInTime) {
      const preserved = yield* preserveYieldedRun(row.id, now);
      if (preserved !== undefined) return preserved;
    }
    if (!finishedInTime && row.thread_id !== null) {
      const projection = yield* threads
        .getThreadRecords(row.thread_id, ["runs", "messages"])
        .pipe(Effect.orElseSucceed(() => null));
      const lastText =
        projection === null ||
        !Array.isArray(projection.runs) ||
        !Array.isArray(projection.messages)
          ? undefined
          : lastAssistantTextFor(projection, row.id);
      if (isNoReplyText(lastText)) {
        yield* sql`
          UPDATE bot_runs SET finish_summary = ${NO_REPLY_TOKEN}, quiet = 1
          WHERE id = ${row.id} AND status = 'running'
        `.pipe(Effect.orDie);
        return (yield* end({ id: row.id, status: "succeeded", now })) ?? row;
      }
      if (lastText !== undefined) {
        yield* sql`
          UPDATE bot_runs SET finish_summary = ${lastText}
          WHERE id = ${row.id} AND status = 'running'
        `.pipe(Effect.orDie);
        return (yield* end({ id: row.id, status: "succeeded", now })) ?? row;
      }
    }
    return (
      (yield* end({
        id: row.id,
        status: finishedInTime ? "succeeded" : "silent_failure",
        now,
      })) ?? row
    );
  });

  const awaitFinish = Effect.fn("BotRunService.awaitFinish")(function* (
    id: BotRunId,
    deadline: number,
  ) {
    yield* Effect.sleep(Duration.millis(Math.max(0, deadline - (yield* Clock.currentTimeMillis))));
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* readRow(id);
          yield* judgeCompleted(row, yield* Clock.currentTimeMillis);
        }),
      )
      .pipe(Effect.orDie);
  });

  const watch = Effect.fn("BotRunService.watch")(
    function* (row: RunRow, projectId: ProjectId, threadId: ThreadId, runId: RunId) {
      const { id } = row;
      const expiresAt = Date.parse(row.started_at) + RUN_TIMEOUT_MS;
      const remaining = expiresAt - (yield* Clock.currentTimeMillis);
      const { run: settled, timedOut } =
        remaining <= 0
          ? { run: null, timedOut: true }
          : yield* threads.waitForThread({ projectId, threadId, runId, timeoutMs: remaining });
      let run = settled;
      if (timedOut) {
        const result = yield* threads.interruptThread({
          projectId,
          threadId,
          runId,
          commandId: CommandId.make(`bot-run:${id}:timeout`),
          followRestart: true,
          reason: "Bot Run reached its 60-minute limit.",
        });
        if (result.type !== "already_terminal") {
          const timeoutNow = yield* Clock.currentTimeMillis;
          const preserved = yield* preserveYieldedRun(id, timeoutNow);
          if (preserved === undefined) {
            yield* end({ id, status: "timed_out", now: timeoutNow });
          }
          return;
        }
        run = result.run;
      }
      const now = yield* Clock.currentTimeMillis;
      if (run?.status !== "completed") {
        const preserved = yield* preserveYieldedRun(id, now);
        if (preserved !== undefined) return;
        const shell = yield* threads.getThreadShell(threadId);
        const status = run !== null && isTerminalRunStatus(run.status) ? run.status : "unavailable";
        yield* end({
          id,
          status: "errored",
          now,
          reason: shell?.lastError ?? `Thread: ${status}`,
        });
        return;
      }

      const trigger = decodeTrigger(row.trigger_json);
      const finishGraceMs =
        trigger.kind === "agent" && trigger.mailId !== undefined
          ? DELEGATED_TASK_FINISH_GRACE_MS
          : FINISH_GRACE_MS;
      const deadline =
        (run.completedAt === null ? now : DateTime.toEpochMillis(run.completedAt)) + finishGraceMs;
      const judged = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [row] = yield* sql<RunRow>`
        UPDATE bot_runs SET finish_deadline_ms = ${deadline}
        WHERE id = ${id} AND status = 'running' RETURNING *
      `;
            return row === undefined ? undefined : yield* judgeCompleted(row, now);
          }),
        )
        .pipe(Effect.orDie);
      if (judged?.status === "running") yield* awaitFinish(id, deadline);
    },
    (effect, row, _projectId, threadId) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const preserved = yield* preserveYieldedRun(row.id, now);
            if (preserved !== undefined) return;
            yield* end({
              id: row.id,
              status: "errored",
              now,
              reason: error.message,
            });
          }),
        ),
        Effect.ensuring(Effect.sync(() => stopTracking(threadId))),
      ),
  );

  const loadBot = Effect.fn("BotRunService.loadBot")(function* (botId: BotId) {
    const [source] = yield* sql`
      SELECT name, source_json, auto_approved_tools_json, model_pools_json, model_selection_json, credential_refs_json, allowed_topics_json,
        runtime_mode, manual_prompt
      FROM bots WHERE id = ${botId} AND status <> 'deleted'
    `.pipe(Effect.orDie);
    if (source === undefined) return undefined;
    const bot = decodeBot(source);
    const loaded =
      bot.source_json.kind === "template"
        ? yield* templates.load(bot.source_json.templateId).pipe(Effect.result)
        : null;
    return {
      bot,
      template: loaded?._tag === "Success" ? loaded.success : null,
      templateFailed: loaded?._tag === "Failure",
    };
  });
  type LoadedBot = NonNullable<Effect.Success<ReturnType<typeof loadBot>>>;

  /** Empty when the Bot already has a running Run. */
  const insertRun = (input: {
    readonly id: BotRunId;
    readonly botId: BotId;
    readonly by: BotRunTrigger;
    readonly input?: string | undefined;
    readonly template: LoadedBot["template"];
    readonly now: number;
    readonly coalescedCount?: number;
    readonly modelAttempts?: string | null;
  }) => sql<RunRow>`
    INSERT INTO bot_runs (id, bot_id, trigger_json, input, template_version_json, started_at, status,
      coalesced_count, model_attempts_json)
    SELECT ${input.id}, id, ${encodeTrigger(input.by)}, ${input.input ?? null},
      ${input.template === null ? null : encodeVersion(input.template.version)}, ${isoTime(input.now)},
      'running', ${input.coalescedCount ?? 1}, ${input.modelAttempts ?? null}
    FROM bots WHERE id = ${input.botId} AND status <> 'deleted'
    ON CONFLICT (bot_id) WHERE status = 'running' DO NOTHING RETURNING *
  `;

  /** Call in the reserving transaction, so the trip and its alert commit together. */
  const breakerOpen = Effect.fn("BotRunService.breakerOpen")(function* (botId: BotId, now: number) {
    const { open, tripped, breaker } = yield* Wakes.checkBreaker(sql, botId, now);
    if (tripped) {
      yield* sql.afterCommit(PubSub.publish(scheduleResults, undefined));
      const [row] = yield* sql<{ readonly name: string }>`
        SELECT name FROM bots WHERE id = ${botId}
      `.pipe(Effect.orDie);
      yield* bus
        .emit(
          { kind: "host" },
          {
            topic: "refresh.inbox",
            dedupeKey: `bot:${botId}:wake-breaker:${now}`,
            payload: {
              title: `${row?.name ?? botId} reached its hourly background run limit`,
              detail: `${breaker.trippedReason} Background wakes are paused. Direct messages still work.`,
              basis: `botId=${botId}`,
              proposedAction:
                "Check what keeps waking this Bot, then reset the breaker in its settings or raise the hourly limit.",
            },
          },
        )
        .pipe(Effect.orDie);
      yield* sql.afterCommit(PubSub.publish(breakerResets, undefined));
    }
    return open;
  });

  /** A Run carrying agent wakes never runs broader than any conversation that sent one. */
  const runtimeModeFor = Effect.fn("BotRunService.runtimeModeFor")(function* (
    configured: RuntimeMode | null,
    triggers: readonly BotRunTrigger[],
  ) {
    const agents = triggers.filter((trigger) => trigger.kind === "agent");
    let mode: RuntimeMode = configured ?? (agents.length > 0 ? DEFAULT_BOT_RUNTIME_MODE : "auto");
    for (const { threadId } of agents) {
      const caller = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      // A missing caller shell caps fail-closed at approval-required rather
      // than letting the run inherit the Bot's potentially broader mode.
      const callerMode = caller?.runtimeMode ?? "approval-required";
      if (runtimeModeRank(mode) > runtimeModeRank(callerMode)) mode = callerMode;
    }
    return mode;
  });

  const launchRun = Effect.fn("BotRunService.launchRun")(function* (request: {
    readonly row: RunRow;
    readonly source: LoadedBot;
    /** Every wake this Run carries; the first one is recorded as its trigger. */
    readonly triggers: readonly [BotRunTrigger, ...BotRunTrigger[]];
  }) {
    const { id, bot_id: botId, input } = request.row;
    const { bot, template, templateFailed } = request.source;
    const by = request.triggers[0];
    let threadId: ThreadId | null = null;
    const failLaunch = Effect.fn("BotRunService.failLaunch")(function* (reason: string) {
      const opened =
        threadId !== null &&
        (yield* threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => shell !== null),
          Effect.orElseSucceed(() => true),
        ));
      if (threadId !== null) stopTracking(threadId);
      yield* end({
        id,
        status: "errored",
        now: yield* Clock.currentTimeMillis,
        reason,
        clearThread: !opened,
      });
    });

    yield* Effect.gen(function* () {
      if (templateFailed) {
        yield* failLaunch("Template 缺失或无效");
        return;
      }
      const spent = request.row.model_attempts_json;
      const pool = bot.model_pools_json
        ? runPool(bot.model_pools_json, providers, sql, id, spent ? decodeAttempts(spent) : [])
        : undefined;
      const selection = pool ? yield* pool.next("run") : bot.model_selection_json;
      if (!selection) return yield* failLaunch("Run model pool exhausted.");
      const driver =
        (yield* providers.getInstance(selection.instanceId))?.driverKind ?? selection.instanceId;
      if (!isBotProviderDriver(selection.instanceId) || !isBotProviderDriver(driver)) {
        yield* failLaunch("这个模型暂不支持 Bot");
        return;
      }

      const home = yield* ensureBotHomeProject(botId, bot.name).pipe(
        Effect.provideService(ManagedProjectFolders, folders),
      );
      const allocated = ThreadId.make(yield* random.uuidV4().pipe(Effect.orDie));
      threadId = allocated;
      const version = template?.version;
      const receipt: RunStartReceipt = {
        botRunId: id,
        homeDir: home.homeDir,
        memoryFile: path.join(home.homeDir, "MEMORY.md"),
        templateDir: template?.dir ?? "",
        templateVersion:
          version === undefined ? "" : version.kind === "git" ? version.sha : version.sha256,
        credentialRefs: bot.credential_refs_json,
        allowedTopics: bot.allowed_topics_json,
        input,
      };
      yield* sql`
        UPDATE bot_runs SET thread_id = ${allocated}, start_receipt_json = ${encodeReceipt(receipt)}
        WHERE id = ${id}
      `.pipe(Effect.orDie);
      if (threadLinkChanges._tag === "Some" && by.kind === "agent" && by.mailId !== undefined) {
        yield* sql.afterCommit(
          PubSub.publish(threadLinkChanges.value, undefined).pipe(Effect.asVoid),
        );
      }
      registrations.set(
        allocated,
        registerBotRunThread(
          allocated,
          id,
          Wakes.isClaimWake(by),
          bot.auto_approved_tools_json,
          by.kind === "agent" ? by.commitmentId : undefined,
        ),
      );

      const messageId = runMessageId(id);
      if (Option.isSome(fs))
        yield* syncBotHome({
          homeDir: home.homeDir,
          name: bot.name,
          soul: template?.soul,
          prompt: template?.prompt ?? bot.manual_prompt ?? undefined,
          templateDir: template?.dir,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs.value),
          Effect.provideService(Path.Path, path),
        );
      const text = yield* registerBotRunOpening(
        scope,
        allocated,
        messageId,
        by.kind,
        request.row.started_at,
        request.row.coalesced_count,
      );
      const launched = yield* launch
        .launch({
          commandId: CommandId.make(`bot-run:${id}`),
          threadId: allocated,
          projectId: home.projectId,
          title: text,
          generateTitle: false,
          modelSelection: selection,
          runtimeMode: yield* runtimeModeFor(bot.runtime_mode, request.triggers),
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { messageId, text, attachments: [] },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.tapError(() => (pool ? pool.finish("failed", "launch_failed") : Effect.void)));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        if (pool) yield* pool.finish("failed", "missing_turn");
        yield* failLaunch("线程已创建，但未开启首轮运行");
        return;
      }
      if (pool) yield* pool.finish("started");
      const row = yield* readRow(id).pipe(Effect.orDie);
      yield* publish(row);
      yield* watch(row, home.projectId, allocated, run.id).pipe(
        Effect.interruptible,
        Effect.forkIn(scope),
      );
    }).pipe(
      Effect.catch((error) => failLaunch(error.message)),
      Effect.onInterrupt(() => failLaunch("线程启动被中断")),
    );
  }, Effect.uninterruptible);

  /**
   * Starts a Run now or fails busy. For callers that need the Run id synchronously; event sources
   * go through requestWake.
   */
  const trigger = Effect.fn("BotRunService.trigger")(function* (
    botId: BotId,
    by: BotRunTrigger,
    input?: string,
    claim?: (id: BotRunId) => Effect.Effect<boolean>,
  ) {
    const source = yield* loadBot(botId);
    if (source === undefined) return yield* new BotNotFoundError({ botId });
    const id = BotRunId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const now = yield* Clock.currentTimeMillis;
    const background = by.kind !== "manual";
    // The breaker verdict leaves the transaction as a value: failing inside would undo the trip.
    const reserved = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (background && (yield* breakerOpen(botId, now))) return "breaker" as const;
          const [row] = yield* insertRun({ id, botId, by, input, template: source.template, now });
          if (row === undefined) return undefined;
          if (claim !== undefined && !(yield* claim(id))) return yield* new BotBusyError({ botId });
          if (background) yield* breakerOpen(botId, now);
          return row;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
    if (reserved === "breaker") {
      const { maxRunsPerHour } = yield* Wakes.readBreaker(sql, botId, now);
      return yield* new BotCircuitBreakerError({ botId, maxRunsPerHour });
    }
    if (reserved === undefined) {
      const [bot] =
        yield* sql`SELECT id FROM bots WHERE id = ${botId} AND status <> 'deleted'`.pipe(
          Effect.orDie,
        );
      return bot === undefined
        ? yield* new BotNotFoundError({ botId })
        : yield* new BotBusyError({ botId });
    }
    yield* launchRun({ row: reserved, source, triggers: [by] });
    return (yield* withThreadState([toRun(yield* readRow(id).pipe(Effect.orDie))]))[0]!;
  }, Effect.uninterruptible);

  const watchedConversationRuns = new Set<RunId>();
  /** True while the user's own conversation with the Bot has a turn running. */
  const heldByConversation = Effect.fn("BotRunService.heldByConversation")(function* (
    botId: BotId,
  ) {
    const [bot] = yield* sql<{ conversation_thread_id: ThreadId | null }>`
      SELECT conversation_thread_id FROM bots WHERE id = ${botId}
    `.pipe(Effect.orDie);
    const threadId = bot?.conversation_thread_id;
    if (!threadId) return false;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const runId = shell?.activeRunId;
    if (!shell || !runId) return false;
    if (watchedConversationRuns.has(runId)) return true;
    watchedConversationRuns.add(runId);
    yield* threads
      .waitForThread({
        projectId: shell.projectId,
        threadId,
        runId,
        timeoutMs: RUN_TIMEOUT_MS,
      })
      .pipe(
        Effect.catch(() => Effect.sleep("5 seconds")),
        Effect.ensuring(Effect.sync(() => watchedConversationRuns.delete(runId))),
        Effect.andThen(signalDispatch),
        Effect.interruptible,
        Effect.forkIn(scope),
      );
    return true;
  });

  const dropInactiveSchedules = Effect.fn("BotRunService.dropInactiveSchedules")(function* (
    runId: BotRunId,
  ) {
    for (const { trigger: by } of yield* Wakes.readBatch(sql, runId)) {
      if (by.kind !== "schedule") continue;
      const active = yield* tasks.find(by.scheduleId as never).pipe(
        Effect.map((task) => task?.enabled === true),
        Effect.orElseSucceed(() => true),
      );
      if (active) continue;
      yield* sql`
        DELETE FROM bot_wake_queue WHERE batch_run_id = ${runId} AND state = 'queued'
          AND json_extract(trigger_json, '$.scheduleId') = ${by.scheduleId}
      `.pipe(Effect.orDie);
      yield* signalDispatch;
    }
  });

  /** Reserves the Run for one due batch and returns its launch, or undefined while it must wait. */
  const reserveBatch = Effect.fn("BotRunService.reserveBatch")(function* (head: Wakes.WakeHead) {
    const { bot_id: botId, batch_run_id: id } = head;
    if (yield* heldByConversation(botId)) return undefined;
    yield* dropInactiveSchedules(id);
    const source = yield* loadBot(botId);
    if (source === undefined) return undefined;
    const now = yield* Clock.currentTimeMillis;
    const reserved = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const wakes = yield* Wakes.readBatch(sql, id);
          const [first, ...rest] = wakes;
          if (first === undefined || (yield* breakerOpen(botId, now))) return undefined;
          const [row] = yield* insertRun({
            id,
            botId,
            by: first.trigger,
            input: Wakes.renderInput(wakes),
            template: source.template,
            now,
            coalescedCount: wakes.length,
            modelAttempts:
              wakes.find((entry) => entry.modelAttempts !== null)?.modelAttempts ?? null,
          });
          if (row === undefined) return undefined;
          yield* Wakes.markDispatched(sql, id, now);
          yield* breakerOpen(botId, now);
          yield* sql.afterCommit(PubSub.publish(scheduleResults, undefined));
          const triggers = [first.trigger, ...rest.map((entry) => entry.trigger)] as const;
          return { row, source, triggers };
        }),
      )
      .pipe(Effect.orDie);
    return reserved === undefined ? undefined : launchRun(reserved);
  });

  /** Launches a Bot's batch in the caller once its window is over, and leaves the rest to the loop. */
  const afterEnqueue = Effect.fn("BotRunService.afterEnqueue")(function* (botId: BotId) {
    const now = yield* Clock.currentTimeMillis;
    const head = (yield* Wakes.heads(sql)).find((entry) => entry.bot_id === botId);
    if (head !== undefined && head.ready_at <= now) {
      const launching = yield* reserveBatch(head);
      if (launching !== undefined) yield* launching;
    }
    yield* signalDispatch;
  }, Effect.uninterruptible);

  /**
   * The one entry for background work: it queues the wake, merges it with others in the same
   * window, and starts a Run when the Bot is free. Resolves to undefined when `claim` refuses.
   */
  const requestWake = Effect.fn("BotRunService.requestWake")(function* (
    request: Omit<Wakes.WakeRequest, "now">,
  ) {
    const ticket = yield* Wakes.enqueue(sql, random, {
      ...request,
      now: yield* Clock.currentTimeMillis,
    }).pipe(Effect.provideService(Wakes.BotWakeWindow, wakeWindow));
    if (ticket === undefined) {
      const [bot] = yield* sql`
        SELECT 1 FROM bots WHERE id = ${request.botId} AND status <> 'deleted'
      `.pipe(Effect.orDie);
      return bot === undefined ? yield* new BotNotFoundError({ botId: request.botId }) : undefined;
    }
    yield* afterEnqueue(request.botId);
    return ticket;
  });

  const resetWakeBreaker = Effect.fn("BotRunService.resetWakeBreaker")(function* (botId: BotId) {
    const [bot] = yield* sql`SELECT 1 FROM bots WHERE id = ${botId} AND status <> 'deleted'`.pipe(
      Effect.orDie,
    );
    if (bot === undefined) return yield* new BotNotFoundError({ botId });
    yield* Wakes.resetBreaker(sql, botId, yield* Clock.currentTimeMillis);
    yield* PubSub.publish(scheduleResults, undefined);
    yield* PubSub.publish(breakerResets, undefined);
  });

  /** Anything that can free a Bot to take queued or due work. */
  const wakeConditions = Stream.mergeAll(
    [
      registry.subscribe().pipe(Stream.map(() => undefined)),
      Stream.fromPubSub(changes).pipe(Stream.map(() => undefined)),
      Stream.fromPubSub(breakerResets),
    ],
    { concurrency: "unbounded" },
  );

  const runDispatcher = Effect.gen(function* () {
    yield* wakeConditions.pipe(
      Stream.runForEach(() => signalDispatch),
      Effect.forkScoped,
    );
    return yield* Effect.gen(function* () {
      yield* sql`
        DELETE FROM bot_wake_queue WHERE state = 'queued'
          AND bot_id IN (SELECT id FROM bots WHERE status = 'deleted')
      `;
      const now = yield* Clock.currentTimeMillis;
      const heads = yield* Wakes.heads(sql);
      for (const head of heads.filter((entry) => entry.ready_at <= now)) {
        // Reserving and handing over the launch must not be separated by an interrupt.
        yield* reserveBatch(head).pipe(
          Effect.flatMap((launching) =>
            launching === undefined ? Effect.void : Effect.forkIn(launching, scope),
          ),
          Effect.uninterruptible,
        );
      }
      const next = heads.find((entry) => entry.ready_at > now);
      const signalled = Queue.take(dispatchSignal);
      yield* next === undefined
        ? signalled
        : signalled.pipe(Effect.timeoutOption(next.ready_at - now));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Bot wake dispatch failed", cause).pipe(
          Effect.andThen(Effect.sleep("5 seconds")),
        ),
      ),
      Effect.forever,
    );
  });

  const start = Effect.fn("BotRunService.start")(function* (id: BotRunId) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* readRow(id);
          if (row.status !== "running") return yield* new BotRunEndedError({ botRunId: id });
          if (row.start_receipt_json === null)
            return yield* new BotRunNotFoundError({ botRunId: id });
          if (row.start_received_at === null) {
            const [started] = yield* sql<RunRow>`
          UPDATE bot_runs SET start_received_at = ${isoTime(yield* Clock.currentTimeMillis)}
          WHERE id = ${id} RETURNING *
        `;
            yield* publish(started!);
          }
          return decodeReceipt(row.start_receipt_json);
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  const yieldRun = Effect.fn("BotRunService.yieldRun")(function* (
    id: BotRunId,
    summary: string,
    options?: {
      readonly artifacts?: ReadonlyArray<TaskReportArtifact>;
      readonly gateVerdict?: BotGateVerdict;
    },
  ) {
    const trimmed = summary.trim();
    const reportJson =
      options?.artifacts !== undefined || options?.gateVerdict !== undefined
        ? encodeFinishReport({
            status: "completed",
            ...(options.gateVerdict === undefined ? {} : { gateVerdict: options.gateVerdict }),
            artifacts: options.artifacts ?? [],
            questions: [],
          } satisfies FinishReport)
        : null;
    const yieldedAt = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* readRow(id);
          if (row.status !== "running") return null;
          const now = yield* Clock.currentTimeMillis;
          const judged = yield* judgeCompleted(row, now);
          if (judged.status !== "running") return null;
          const at = isoTime(now);
          const [updated] = yield* sql<RunRow>`
            UPDATE bot_runs
            SET yield_received_at = ${at},
                yield_summary = ${trimmed},
                yield_report_json = COALESCE(${reportJson}, yield_report_json)
            WHERE id = ${id} AND status = 'running'
            RETURNING *
          `;
          if (updated === undefined) return null;
          yield* publish(updated);
          return at;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
    if (yieldedAt === null) return yield* new BotRunEndedError({ botRunId: id });
    return { botRunId: id, yieldedAt };
  });

  const finish = Effect.fn("BotRunService.finish")(function* (
    id: BotRunId,
    summary: string,
    options?: {
      readonly quiet?: boolean;
      readonly handoff?: BotRunHandoff;
      readonly report?: FinishReport;
    },
  ) {
    const quietFlag = options?.quiet === true || isNoReplyText(summary) ? 1 : 0;
    const effectiveReport: FinishReport | undefined =
      options?.report !== undefined
        ? options.handoff === undefined || options.report.handoff !== undefined
          ? options.report
          : { ...options.report, handoff: options.handoff }
        : options?.handoff !== undefined
          ? {
              status: "completed",
              handoff: options.handoff,
              artifacts: [],
              questions: [],
            }
          : undefined;
    const reportJson = effectiveReport === undefined ? null : encodeFinishReport(effectiveReport);
    const failureClass =
      effectiveReport?.gateVerdict === "block" ? ("quality_rejected" as const) : null;
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* readRow(id);
          if (row.status !== "running") return false;
          const now = yield* Clock.currentTimeMillis;
          const judged = yield* judgeCompleted(row, now);
          if (judged.status !== "running") return false;
          if (row.finish_received_at !== null) return true;
          const [received] = yield* sql<RunRow>`
        UPDATE bot_runs SET finish_received_at = ${isoTime(now)}, finish_summary = ${summary},
          finish_report_json = ${reportJson}, quiet = ${quietFlag},
          failure_class = COALESCE(${failureClass}, failure_class)
        WHERE id = ${id} RETURNING *
      `;
          if (quietFlag === 1 && received?.thread_id != null) {
            const quietThreadId = received.thread_id;
            yield* sql.afterCommit(persistRunQuiet(id, quietThreadId).pipe(Effect.forkIn(scope)));
          }
          const updated = yield* judgeCompleted(received!, now);
          if (updated.status === "running") yield* publish(updated);
          return true;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
    if (!result) return yield* new BotRunEndedError({ botRunId: id });
  });

  const get = Effect.fn("BotRunService.get")(function* (id: BotRunId) {
    return (yield* withThreadState([toRun(yield* readRow(id))]))[0]!;
  });

  // An occurrence is deduplicated by its entire trigger (including dueAt or deliveryId).
  // A coalesced wake has only its first trigger here, so it cannot prove recovery.
  const failure = sql`r.status IN ('errored','timed_out','silent_failure')`;
  const pendingFailure = sql`r.thread_id IS NULL
            AND ${failure}
            AND NOT EXISTS (
              SELECT 1 FROM bot_runs retry
              WHERE retry.bot_id = r.bot_id AND retry.status = 'succeeded'
                AND retry.started_at > r.ended_at AND retry.finish_received_at IS NOT NULL
                AND retry.coalesced_count = 1 AND r.coalesced_count = 1
                AND retry.trigger_json = r.trigger_json
                AND json_extract(r.trigger_json, '$.kind') IN ('schedule','webhook','topic')
                AND (retry.finish_report_json IS NULL OR json_extract(retry.finish_report_json, '$.status') = 'completed')
            )`;
  const visibleResult = sql`r.quiet = 0 AND coalesce(r.notification_disposition, 'none') <> 'quiet'`;
  const filters = {
    pending: pendingFailure,
    failed: failure,
    result: sql`(r.status = 'succeeded' AND ${visibleResult} OR ${failure} AND r.thread_id IS NOT NULL)`,
    precheck: sql`r.status = 'skipped_precheck'`,
  };

  const listForBot = Effect.fn("BotRunService.listForBot")(function* (
    botId: BotId,
    page: BotRunPage,
  ) {
    const rows = yield* sql<RunRow>`
      SELECT r.* FROM bot_runs r WHERE r.bot_id = ${botId}
        ${
          page.before === undefined
            ? sql``
            : sql`AND (r.started_at < ${page.before}
          OR (r.started_at = ${page.before} AND r.id > ${page.beforeId ?? null}))`
        }
        ${page.filter ? sql`AND ${filters[page.filter]}` : sql``}
        ${page.hideQuiet ? sql`AND (r.status <> 'succeeded' OR (${visibleResult}))` : sql``}
        ${
          page.scheduleId === undefined
            ? sql``
            : sql`AND (
          json_extract(r.trigger_json, '$.scheduleId') = ${page.scheduleId}
          OR r.id IN (SELECT batch_run_id FROM bot_wake_queue
            WHERE bot_id = ${botId} AND state = 'dispatched'
              AND json_extract(trigger_json, '$.scheduleId') = ${page.scheduleId})
        )`
        }
      ORDER BY r.started_at DESC, r.id LIMIT ${page.limit}
    `.pipe(Effect.orDie);
    return yield* withThreadState(rows.map(toRun));
  });

  const listRunning = Effect.fn("BotRunService.listRunning")(function* (includePending = false) {
    const rows = yield* sql<RunRow>`
      SELECT * FROM bot_runs WHERE status = 'running'
      ORDER BY started_at DESC, id
    `.pipe(Effect.orDie);
    const active = yield* withThreadState(rows.map(toRun));
    if (!includePending) return active;
    const pending = yield* sql<RunRow>`
      SELECT * FROM bot_runs WHERE id IN (
        SELECT (
          SELECT r.id FROM bot_runs r
          WHERE r.bot_id = bots.id AND ${pendingFailure}
          ORDER BY r.started_at DESC, r.id LIMIT 1
        ) FROM bots WHERE status = 'enabled'
      )
    `.pipe(Effect.orDie);
    return [...active, ...pending.map((row) => toRun({ ...row, input: null }))];
  });

  const getWakeQueueStatus = Effect.fn("BotRunService.getWakeQueueStatus")(function* (
    botId?: BotId,
  ): Effect.fn.Return<readonly BotWakeQueueStatus[]> {
    const now = yield* Clock.currentTimeMillis;
    const queuedRows = yield* sql<{
      readonly bot_id: BotId;
      readonly queued_count: number;
      readonly batch_count: number;
      readonly earliest_ready_at: number;
    }>`
      SELECT bot_id, COUNT(*) AS queued_count, COUNT(DISTINCT batch_run_id) AS batch_count,
        MIN(ready_at) AS earliest_ready_at
      FROM bot_wake_queue
      WHERE state = 'queued' ${botId === undefined ? sql`` : sql`AND bot_id = ${botId}`}
      GROUP BY bot_id
      ORDER BY MIN(seq)
    `.pipe(Effect.orDie);

    const pendingTopicRows = yield* sql<{
      readonly bot_id: BotId;
      readonly pending_count: number;
      readonly earliest_due: number;
    }>`
      SELECT bot_id, COUNT(*) AS pending_count, MIN(due) AS earliest_due
      FROM bot_topic_pending
      WHERE 1 = 1 ${botId === undefined ? sql`` : sql`AND bot_id = ${botId}`}
      GROUP BY bot_id
    `.pipe(Effect.orDie);

    const botIds = new Set<BotId>([
      ...queuedRows.map((row) => row.bot_id),
      ...pendingTopicRows.map((row) => row.bot_id),
    ]);
    if (botIds.size === 0) return [];

    const queuedByBot = new Map(queuedRows.map((row) => [row.bot_id, row]));
    const topicByBot = new Map(pendingTopicRows.map((row) => [row.bot_id, row]));

    const results: BotWakeQueueStatus[] = [];
    for (const id of botIds) {
      const [botRow] = yield* sql<{
        readonly status: Bot["status"];
        readonly conversation_thread_id: ThreadId | null;
      }>`SELECT status, conversation_thread_id FROM bots WHERE id = ${id}`.pipe(Effect.orDie);
      if (botRow === undefined || botRow.status === "deleted") continue;
      const queued = queuedByBot.get(id);
      const pendingTopic = topicByBot.get(id);
      const queuedCount = (queued?.queued_count ?? 0) + (pendingTopic?.pending_count ?? 0);
      const batchCount =
        (queued?.batch_count ?? 0) + (pendingTopic !== undefined && queued === undefined ? 1 : 0);
      const earliestMs =
        queued !== undefined && pendingTopic !== undefined
          ? Math.min(queued.earliest_ready_at, pendingTopic.earliest_due)
          : (queued?.earliest_ready_at ?? pendingTopic?.earliest_due ?? null);

      let blockReason: BotWakeBlockReason = "none";
      if (botRow.status !== "enabled") {
        blockReason = "bot_disabled";
      } else {
        const breaker = yield* Wakes.readBreaker(sql, id, now);
        if (breaker.trippedAt !== null) {
          blockReason = "wake_breaker_tripped";
        } else {
          const [runningRow] = yield* sql`
            SELECT 1 FROM bot_runs WHERE bot_id = ${id} AND status = 'running' LIMIT 1
          `.pipe(Effect.orDie);
          if (runningRow !== undefined) {
            blockReason = "run_in_progress";
          } else {
            const convShell =
              botRow.conversation_thread_id === null
                ? null
                : yield* threads
                    .getThreadShell(botRow.conversation_thread_id)
                    .pipe(Effect.orElseSucceed(() => null));
            if (convShell?.activeRunId != null) {
              blockReason = "held_by_conversation";
            } else {
              const [recentTopicRun] =
                pendingTopic !== undefined
                  ? yield* sql`
                      SELECT 1 FROM bot_runs
                      WHERE bot_id = ${id}
                        AND started_at > ${isoTime(now - cooldownMs)}
                        AND json_extract(trigger_json, '$.kind') = 'topic'
                      LIMIT 1
                    `.pipe(Effect.orDie)
                  : [];
              if (recentTopicRun !== undefined) {
                blockReason = "cooldown";
              } else if (earliestMs !== null && earliestMs > now) {
                blockReason = "coalescing";
              }
            }
          }
        }
      }

      results.push({
        botId: id,
        queuedCount: NonNegativeInt.make(queuedCount),
        batchCount: NonNegativeInt.make(batchCount),
        earliestReadyAt: earliestMs === null ? null : isoTime(earliestMs),
        blockReason,
      });
    }
    return results;
  });

  const subscribe = (botId?: BotId) =>
    Stream.fromPubSub(changes).pipe(
      Stream.filter((run) => botId === undefined || run.botId === botId),
      Stream.mapEffect((run) => withThreadState([run]).pipe(Effect.map(([record]) => record!))),
    );

  // The marks live in memory, so a restart rebuilds them for threads the sweep has not closed yet.
  const endedRuns = yield* sql<
    Pick<RunRow, "status" | "finish_report_json"> & { thread_id: ThreadId; ended_at: string }
  >`
    SELECT thread_id, ended_at, status, finish_report_json FROM bot_runs
    WHERE status IN ('succeeded', 'silent_failure')
      AND thread_id IS NOT NULL AND ended_at IS NOT NULL
  `.pipe(Effect.orDie);
  for (const row of endedRuns) {
    if (runThreadIsDone(row)) markBotRunThreadClosed(row.thread_id, Date.parse(row.ended_at));
  }

  const pending = yield* sql<RunRow>`SELECT * FROM bot_runs WHERE status = 'running'`.pipe(
    Effect.orDie,
  );
  const restoreRuns = Effect.forEach(
    pending,
    (row) =>
      Effect.gen(function* () {
        const [config] = yield* sql<{
          auto_approved_tools_json: string;
        }>`SELECT auto_approved_tools_json FROM bots WHERE id=${row.bot_id}`.pipe(Effect.orDie);
        const tools = decodeTools(config?.auto_approved_tools_json ?? "[]");
        const triggerInfo = decodeTrigger(row.trigger_json);
        const commitmentId = triggerInfo.kind === "agent" ? triggerInfo.commitmentId : undefined;
        const claimed =
          triggerInfo.kind === "agent" &&
          (triggerInfo.dispatchGroupId !== undefined || triggerInfo.commitmentId !== undefined);
        if (row.finish_deadline_ms !== null) {
          if (row.thread_id !== null) {
            registrations.set(
              row.thread_id,
              registerBotRunThread(row.thread_id, row.id, claimed, tools, commitmentId),
            );
          }
          yield* awaitFinish(row.id, row.finish_deadline_ms).pipe(Effect.forkIn(scope));
          return;
        }
        if (row.thread_id !== null) {
          const threadId = row.thread_id;
          const projection = yield* threads
            .getThreadRecords(threadId, ["runs"])
            .pipe(
              Effect.catchTags({ OrchestratorProjectionError: () => Effect.succeed(null) }),
              Effect.orDie,
            );
          const run = projection?.runs.find(
            ({ userMessageId }) => userMessageId === runMessageId(row.id),
          );
          if (projection !== null && run !== undefined) {
            registrations.set(
              threadId,
              registerBotRunThread(threadId, row.id, claimed, tools, commitmentId),
            );
            yield* watch(row, projection.thread.projectId, threadId, run.id).pipe(
              Effect.forkIn(scope),
            );
            return;
          }
        }
        const restoreNow = yield* Clock.currentTimeMillis;
        const preserved = yield* preserveYieldedRun(row.id, restoreNow);
        if (preserved === undefined) {
          yield* end({
            id: row.id,
            status: "errored",
            now: restoreNow,
            reason: "The Bot Run thread was unavailable after restart.",
          });
        }
      }),
    { discard: true },
  );
  const scheduleOutcome = (status: BotRunOutcome["status"], reason?: string | null) =>
    status === "errored"
      ? ({ kind: "error", reason: reason! } as const)
      : status === "skipped_precheck" || status === "skipped_gate"
        ? ({ kind: "skipped", reason: reason! } as const)
        : ({ kind: "dispatched" } as const);

  const readPreviousProbeSuccess = Effect.fn("BotRunService.readPreviousProbeSuccess")(
    function* (
      botId: BotId,
      scheduleId: string,
      dueAt: IsoDateTime,
      prompt: string,
      probeId: string,
    ) {
      const prefix = `schedule:${scheduleId}:`;
      const [previous] = yield* sql<{ runId: BotRunId; dueAt: IsoDateTime; revision: string }>`
      SELECT r.id AS runId, json_extract(q.trigger_json, '$.dueAt') AS dueAt,
        json_extract(q.probe_checkpoint_json, '$.revision') AS revision
      FROM bot_wake_queue q JOIN bot_runs r ON r.id = q.batch_run_id
      WHERE q.bot_id = ${botId} AND q.state = 'dispatched'
        AND q.probe_checkpoint_json IS NOT NULL
        AND q.dedupe_key >= ${prefix} AND q.dedupe_key < ${prefix + dueAt}
        AND json_extract(q.probe_checkpoint_json, '$.probeId') = ${probeId}
        AND json_extract(q.probe_checkpoint_json, '$.prompt') = ${prompt}
        AND r.status = 'succeeded' AND r.coalesced_count = 1
        AND r.finish_received_at IS NOT NULL
        AND (r.finish_report_json IS NULL OR (
          json_extract(r.finish_report_json, '$.status') = 'completed'
          AND json_extract(r.finish_report_json, '$.gateVerdict') IS NOT 'block'
        ))
      ORDER BY q.dedupe_key DESC LIMIT 1
    `;
      return previous;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /**
   * Checks and gates run under a provisional Run row, which keeps the Bot single-flight while they
   * decide. A wake replaces that row with a queued wake, so it can merge with other sources.
   */
  const runCronOccurrence = Effect.fn("BotRunService.runCronOccurrence")(function* (
    input: BotScheduleRunInput,
  ) {
    const { botId, task, dueAt } = input;
    const settled = (
      outcome: ReturnType<typeof scheduleOutcome> | { readonly kind: "inactive" },
      gateState: GateState = input.gateState,
    ) => ({ outcome, gateState });
    if (task.schedule.type !== "cron") {
      return settled({ kind: "error", reason: "The Bot schedule was not a cron task." });
    }
    const by: BotRunTrigger = { kind: "schedule", scheduleId: task.id as never, dueAt };
    const dedupeKey = `schedule:${task.id}:${dueAt}`;
    // A queued wake takes precedence if a crash left both receipts.
    const [previous] = yield* sql<{
      queued: number;
      status: RunRow["status"] | null;
      error_reason: string | null;
    }>`
      SELECT q.queued, r.status, r.error_reason
      FROM (
        SELECT EXISTS (
          SELECT 1 FROM bot_wake_queue WHERE bot_id = ${botId} AND dedupe_key = ${dedupeKey}
        ) AS queued
      ) q
      LEFT JOIN bot_runs r ON q.queued = 0 AND r.bot_id = ${botId}
        AND r.trigger_json = ${encodeTrigger(by)}
      ORDER BY r.started_at DESC, r.id LIMIT 1
    `.pipe(Effect.orDie);
    if (previous?.queued === 1) return settled({ kind: "dispatched" });
    if (previous?.status != null)
      return settled(scheduleOutcome(previous.status, previous.error_reason));

    const now = yield* Clock.currentTimeMillis;
    const breaker = yield* Wakes.readBreaker(sql, botId, now);
    if (breaker.trippedAt !== null) {
      const { message } = new BotCircuitBreakerError({
        botId,
        maxRunsPerHour: breaker.maxRunsPerHour,
      });
      return settled({ kind: "skipped", reason: message });
    }
    const source = yield* loadBot(botId);
    if (source === undefined) return settled({ kind: "inactive" });
    const skipIfRunning = task.skipIfRunning ?? true;
    const [waiting] = yield* sql`
      SELECT 1 FROM bot_wake_queue WHERE bot_id = ${botId} AND state = 'queued'
        AND json_extract(trigger_json, '$.scheduleId') = ${task.id}
    `.pipe(Effect.orDie);
    const busy = settled({ kind: "skipped", reason: new BotBusyError({ botId }).message });
    if (waiting !== undefined && skipIfRunning) return busy;
    const id = BotRunId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const provisional = yield* insertRun({ id, botId, by, template: source.template, now }).pipe(
      Effect.orDie,
    );
    if (provisional.length === 0 && skipIfRunning) return busy;
    yield* PubSub.publish(scheduleResults, undefined);

    const { bot } = source;
    const fail = (reason: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((at) => end({ id, status: "errored", now: at, reason })),
        Effect.as(settled({ kind: "error", reason })),
      );
    if (source.templateFailed) return yield* fail("Template 缺失或无效");
    const pool = bot.model_pools_json
      ? runPool(bot.model_pools_json, providers, sql, id)
      : undefined;
    return yield* Effect.gen(function* () {
      const decision = yield* wake
        .evaluate({
          botId,
          runId: id,
          scheduleId: by.scheduleId,
          dueAt,
          checksJson: input.checksJson,
          prompt: task.prompt,
          main: bot.model_selection_json,
          ...(pool === undefined ? {} : { pooled: pool.gate }),
          gateState: { ...input.gateState },
          readPreviousSuccess: (probeId) =>
            readPreviousProbeSuccess(botId, by.scheduleId, dueAt, task.prompt, probeId),
        })
        .pipe(Effect.interruptible);
      const gateState: GateState = { ...decision.gateState };
      if (decision.status !== "wake") {
        const reason = "reason" in decision ? decision.reason : undefined;
        const ended = yield* end({
          id,
          status: decision.status,
          inboxAlerted: decision.inboxAlerted === true,
          ...(reason === undefined ? {} : { reason }),
          now: yield* Clock.currentTimeMillis,
        });
        return settled(
          ended !== undefined
            ? scheduleOutcome(ended.status, ended.error_reason)
            : { kind: "skipped", reason: reason ?? decision.status },
          gateState,
        );
      }
      const enqueuedAt = yield* Clock.currentTimeMillis;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [spent] = yield* sql<{ model_attempts_json: string | null }>`
              DELETE FROM bot_runs WHERE id = ${id} AND status = 'running'
              RETURNING model_attempts_json
            `;
            yield* Wakes.enqueue(sql, random, {
              botId,
              trigger: by,
              input: [task.prompt, decision.brief].filter((part) => part?.trim()).join("\n\n"),
              dedupeKey,
              now: enqueuedAt,
            });
            const checkpoint = decision.checkpoint;
            yield* sql`
              UPDATE bot_wake_queue
              SET model_attempts_json = ${spent?.model_attempts_json ?? null}
                ${
                  checkpoint === undefined
                    ? sql``
                    : sql`, probe_checkpoint_json = ${encodeProbeCheckpoint({ ...checkpoint, prompt: task.prompt })}`
                }
              WHERE bot_id = ${botId} AND dedupe_key = ${dedupeKey}
            `;
          }),
        )
        .pipe(Effect.provideService(Wakes.BotWakeWindow, wakeWindow), Effect.orDie);
      yield* afterEnqueue(botId);
      return settled({ kind: "dispatched" }, gateState);
    }).pipe(Effect.onInterrupt(() => fail("线程启动被中断")));
  }, Effect.uninterruptible);

  // The unified scheduler owns the clock; this callback is its only entry into
  // Bot runs. Manual and webhook fires skip evaluation because a human or an
  // already-accepted delivery asked for the run.
  const runScheduled = Effect.fn("BotRunService.runScheduled")(function* (
    input: BotScheduleRunInput,
  ) {
    const inactive = {
      outcome: { kind: "inactive" } as const,
      gateState: input.gateState,
    };
    const [botRow] = yield* sql`SELECT status FROM bots WHERE id = ${input.botId}`.pipe(
      Effect.orDie,
    );
    if (botRow === undefined || botRow.status !== "enabled") return inactive;

    if (input.trigger === "scheduled") return yield* runCronOccurrence(input);

    if (input.trigger === "webhook") {
      const deliveryId = input.deliveryId ?? input.dueAt;
      const queued = yield* Effect.result(
        requestWake({
          botId: input.botId,
          trigger: {
            kind: "webhook",
            taskId: input.task.id as never,
            deliveryId: deliveryId as never,
          },
          input: input.webhookPrompt,
          dedupeKey: `webhook:${input.task.id}:${deliveryId}`,
        }),
      );
      return queued._tag === "Failure"
        ? inactive
        : { outcome: { kind: "dispatched" } as const, gateState: input.gateState };
    }

    const result = yield* Effect.result(
      trigger(input.botId, { kind: "manual", by: "user" }, input.webhookPrompt),
    );
    if (result._tag === "Failure") {
      return isBotNotFoundError(result.failure)
        ? inactive
        : {
            outcome: { kind: "skipped", reason: result.failure.message } as const,
            gateState: input.gateState,
          };
    }
    const outcome = result.success.outcome;
    return {
      outcome: scheduleOutcome(outcome.status, "reason" in outcome ? outcome.reason : undefined),
      gateState: input.gateState,
    };
  });

  const checkIn = Option.isSome(serverSettingsOption)
    ? yield* makeProactiveCheckIn({
        sql,
        settings: serverSettingsOption.value,
        readThread: threads.getThreadShell,
        post: (threadId, messageId, text) =>
          postConversationReport(threadId, messageId, text, null),
      })
    : undefined;
  const unregisterRunner = yield* tasks.registerBotScheduleRunner(runScheduled, checkIn);
  yield* Effect.addFinalizer(() => {
    unregisterRunner();
    return Effect.void;
  });

  yield* migrateLegacyBotSchedules(sql, tasks);

  const watchedCommitments = new Set<string>();
  const watchExecutionThread = (commitmentId: string, executionThreadId: ThreadId) => {
    if (watchedCommitments.has(commitmentId)) return Effect.void;
    watchedCommitments.add(commitmentId);
    return Effect.gen(function* () {
      const projection = yield* threads
        .getThreadRecords(executionThreadId, ["runs"])
        .pipe(
          Effect.catchTags({ OrchestratorProjectionError: () => Effect.succeed(null) }),
          Effect.orDie,
        );
      if (projection === null) return;
      const latest = projection.runs.at(-1);
      if (latest === undefined) return;
      if (!isTerminalRunStatus(latest.status)) {
        const { timedOut } = yield* threads.waitForThread({
          projectId: projection.thread.projectId,
          threadId: executionThreadId,
          runId: latest.id,
          timeoutMs: RUN_TIMEOUT_MS,
        });
        if (timedOut) return;
      }
      yield* commitments.wakeExecutionThread(commitmentId, yield* Clock.currentTimeMillis);
    }).pipe(
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => watchedCommitments.delete(commitmentId))),
      Effect.interruptible,
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  };

  const promiseCommitment: typeof commitments.promise = Effect.fn("BotRunService.promise")(
    function* (threadId, criteria, wake, executionThreadId) {
      const record = yield* commitments.promise(threadId, criteria, wake, executionThreadId);
      if (record.status === "open" && record.executionThreadId !== null) {
        yield* watchExecutionThread(record.id, record.executionThreadId);
      }
      return record;
    },
  );

  yield* ServerActivation.forkParked(
    restoreRuns.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const openExecutions = yield* commitments.listOpenExecutionThreads();
          for (const entry of openExecutions) {
            yield* watchExecutionThread(entry.id, entry.execution_thread_id);
          }
        }),
      ),
      Effect.andThen(
        Effect.all(
          [
            commitments.runDue(wakeConditions, (row) =>
              requestWake({
                botId: row.bot_id,
                trigger: { kind: "agent", threadId: row.origin_thread_id, commitmentId: row.id },
                input:
                  row.execution_thread_id === null
                    ? `Review commitment ${row.id}. Check the current evidence before continuing.`
                    : `Review commitment ${row.id} (executionThreadId=${row.execution_thread_id}). Check the current evidence before continuing.`,
                dedupeKey: `commitment:${row.id}:${row.nudges}`,
                claim: () =>
                  Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) => commitments.claimNudge(row.id, now)),
                  ),
              }).pipe(Effect.ignore),
            ),
            runDispatcher,
          ],
          { concurrency: "unbounded", discard: true },
        ),
      ),
    ),
  );

  yield* ServerActivation.forkParked(reportFollowUps);

  yield* ServerActivation.forkParked(runInboxDecisionWakes(sql, bus, requestWake));

  yield* ServerActivation.forkParked(
    runTopicTriggers(sql, bus.commits, (event) =>
      requestWake({
        botId: event.bot_id,
        trigger: { kind: "topic", topic: event.topic, messageId: event.id, seq: event.seq },
        input: event.payload_json,
        dedupeKey: `topic:${event.seq}`,
        claim: Effect.fn("BotRunService.claimTopicEvent")(function* () {
          const now = yield* Clock.currentTimeMillis;
          // A newer event may have replaced this one, or a topic Run started, since it was read.
          const [pending] = yield* sql`
              SELECT 1 FROM bot_topic_pending p JOIN bots b ON b.id = p.bot_id
              WHERE p.bot_id = ${event.bot_id} AND p.seq = ${event.seq} AND p.due <= ${now}
                AND b.status = 'enabled'
                AND NOT EXISTS (SELECT 1 FROM bot_runs WHERE bot_id = ${event.bot_id}
                  AND started_at > ${isoTime(now - cooldownMs)}
                  AND json_extract(trigger_json, '$.kind') = 'topic')
            `;
          if (pending === undefined) return false;
          yield* commitments.claimEvent(event.bot_id, event.seq, now);
          yield* sql`
              DELETE FROM bot_topic_pending WHERE bot_id = ${event.bot_id} AND seq = ${event.seq}
            `;
          return true;
        }, Effect.orDie),
      }),
    ),
  );

  const awaitOutcome = Effect.fn("BotRunService.awaitOutcome")(function* (id: BotRunId) {
    const subscription = yield* PubSub.subscribe(changes);
    const current = yield* get(id);
    if (current.outcome.status !== "running") return current;
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.filter((run) => run.id === id && run.outcome.status !== "running"),
      Stream.runHead,
    );
    return yield* get(id);
  }, Effect.scoped);

  const triggerControlled = (
    botId: BotId,
    threadId: ThreadId,
    input: string,
    dispatchGroupId: string,
    claim: (id: BotRunId) => Effect.Effect<boolean>,
  ) => trigger(botId, { kind: "agent", threadId, dispatchGroupId }, input, claim);
  const revision = (row: RunRow) =>
    JSON.stringify([
      row.id,
      row.status,
      row.started_at,
      row.start_received_at,
      row.finish_received_at,
      row.finish_deadline_ms,
      row.output_count,
    ]);
  const stale = (row: RunRow, now: number) =>
    row.status === "running" &&
    row.finish_received_at === null &&
    row.finish_deadline_ms === null &&
    now >= Date.parse(row.started_at) + RUN_TIMEOUT_MS;
  const diagnose = Effect.fn("BotRunService.diagnose")(function* (botId: BotId) {
    const now = yield* Clock.currentTimeMillis;
    const rows =
      yield* sql<RunRow>`SELECT * FROM bot_runs WHERE bot_id=${botId} ORDER BY started_at DESC LIMIT 20`.pipe(
        Effect.orDie,
      );
    return rows.map((row) => ({
      runId: row.id,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      stuck: stale(row, now),
      observedRevision: revision(row),
    }));
  });
  const repair = Effect.fn("BotRunService.repair")(function* (
    botId: BotId,
    id: BotRunId,
    observed: string,
    authorize: Effect.Effect<void, BotValidationError>,
  ) {
    const row = yield* readRow(id);
    if (
      row.bot_id !== botId ||
      !row.thread_id ||
      revision(row) !== observed ||
      !stale(row, yield* Clock.currentTimeMillis)
    )
      return { repaired: false };
    const threadId = row.thread_id;
    const projection = yield* threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.orElseSucceed(() => null));
    const active = projection?.runs.find((r) => r.userMessageId === runMessageId(id));
    if (!projection || !active || isTerminalRunStatus(active.status)) return { repaired: false };
    yield* authorize;
    const current = yield* readRow(id);
    if (revision(current) !== observed || !stale(current, yield* Clock.currentTimeMillis))
      return { repaired: false };
    const result = yield* threads
      .interruptThread({
        projectId: projection.thread.projectId,
        threadId,
        runId: active.id,
        commandId: CommandId.make(`bot-run:${id}:timeout`),
        followRestart: true,
        reason: "Bot Run reached its 60-minute limit.",
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (!result || result.type === "already_terminal") return { repaired: false };
    return {
      repaired: !!(yield* end({ id, status: "timed_out", now: yield* Clock.currentTimeMillis })),
    };
  });
  return {
    promise: promiseCommitment,
    settleCommitment: commitments.settle,
    listCommitments: commitments.list,
    registerProbe,
    triggerControlled,
    diagnose,
    repair,
    trigger,
    requestWake,
    resetWakeBreaker,
    start,
    yieldRun,
    finish,
    get,
    listForBot,
    listRunning,
    getWakeQueueStatus,
    subscribe,
    awaitOutcome,
  };
});
