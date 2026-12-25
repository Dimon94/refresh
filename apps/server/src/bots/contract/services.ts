import {
  type AlreadyDecidedError,
  type AlreadyUndoneError,
  type ActivityItem,
  type ActivityUndoneNotification,
  type ActivitySummary,
  BotGroupId,
  botHomeProjectId,
  type BotBusyError,
  type BotCircuitBreakerError,
  type BotNotFoundError,
  BotValidationError,
  type Bot,
  type BotConversation,
  type BotConversationClearResult,
  type BotConversationResetError,
  type BotDeletedError,
  type BotId,
  type BotPatch,
  type BotRun,
  type BotRunEndedError,
  type BotRunEndedNotification,
  type BotRunId,
  type BotRunNotFoundError,
  type BotRunPage,
  type BotRunTrigger,
  type BotSchedule,
  type BotScheduleProbe,
  type BotStillEnabledError,
  type BotThreadLink,
  type CreateBotInput,
  type DecideInboxInput,
  type DeskFilter,
  type DeskPage,
  type EmitInput,
  type InboxDecidedNotification,
  type InboxItem,
  type InboxSource,
  type InboxState,
  type LoadedTemplate,
  type MessageSource,
  type NotUndoableError,
  type PayloadInvalidError,
  type ReasonRequiredError,
  type RunStartReceipt,
  type ScheduleId,
  type TemplateError,
  type TemplateManifest,
  type TopicEmitResult,
  type TaskReportArtifact,
  type TaskReportStatus,
  type TopicMessage,
  type TopicNotAllowedError,
  type TopicPage,
} from "@t3tools/contracts/bots";
import {
  CommandId,
  MessageId,
  ThreadId,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Mentions from "../mentions/BotMentions.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as TopicBusLive from "../bus/TopicBus.ts";
import * as ConversationPrompt from "../conversations/BotConversationPrompt.ts";
import * as Conversations from "../conversations/BotConversations.ts";
import * as Groups from "../groups/BotGroups.ts";
import * as Mail from "../mail/BotMail.ts";
import * as MailThreadDelivery from "../mail/threadDelivery.ts";
import * as WorkSessionLive from "../workSessions/WorkSessionService.ts";
import * as MemoryService from "../memory/BotMemoryService.ts";
import * as Desk from "../desk/BuiltInDesk.ts";
import * as ThreadGuard from "../guard/BotThreadGuard.ts";
import * as Registry from "../registry/BotRegistry.ts";
import * as Runs from "../run/BotRunService.ts";
import * as Templates from "../templates/TemplateLoader.ts";
import {
  isTerminalRunStatus,
  ThreadManagementService,
} from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";

export { parseCredentialRef } from "../credentials/parseCredentialRef.ts";
export { BotMemoryService } from "../memory/BotMemoryService.ts";

// DD-780
export class BotRegistry extends Context.Service<
  BotRegistry,
  {
    readonly list: () => Effect.Effect<readonly Bot[]>;
    readonly get: (id: BotId) => Effect.Effect<Bot, BotNotFoundError>;
    readonly create: (
      input: CreateBotInput,
      by: Bot["createdBy"],
    ) => Effect.Effect<Bot, BotValidationError | TemplateError>;
    readonly update: (
      id: BotId,
      patch: BotPatch,
    ) => Effect.Effect<Bot, BotNotFoundError | BotValidationError>;
    readonly setEnabled: (id: BotId, enabled: boolean) => Effect.Effect<Bot, BotNotFoundError>;
    readonly setScheduleEnabled: (
      botId: BotId,
      scheduleId: ScheduleId,
      enabled: boolean,
    ) => Effect.Effect<Bot, BotNotFoundError | BotValidationError>;
    readonly addSchedule: (
      botId: BotId,
      schedule: Pick<BotSchedule, "cron" | "prompt" | "enabled" | "skipIfRunning">,
    ) => Effect.Effect<Bot, BotNotFoundError | BotValidationError>;
    readonly removeSchedule: (
      botId: BotId,
      scheduleId: ScheduleId,
    ) => Effect.Effect<Bot, BotNotFoundError | BotValidationError>;
    readonly clearScheduleGate: (
      botId: BotId,
      scheduleId: ScheduleId,
    ) => Effect.Effect<Bot, BotNotFoundError | BotValidationError>;
    readonly remove: (id: BotId) => Effect.Effect<void, BotNotFoundError | BotStillEnabledError>;
    readonly subscribe: () => Stream.Stream<readonly Bot[]>;
  }
>()("t3/bots/contract/services/BotRegistry") {}

export class TemplateLoader extends Context.Service<
  TemplateLoader,
  {
    readonly list: () => Effect.Effect<readonly TemplateManifest[], TemplateError>;
    readonly load: (templateId: string) => Effect.Effect<LoadedTemplate, TemplateError>;
    readonly importDir: (sourceDir: string) => Effect.Effect<TemplateManifest, TemplateError>;
  }
>()("t3/bots/contract/services/TemplateLoader") {}

// DD-781
export class TopicBus extends Context.Service<
  TopicBus,
  {
    readonly emit: (
      source: MessageSource,
      input: EmitInput,
    ) => Effect.Effect<
      TopicEmitResult,
      TopicNotAllowedError | BotRunEndedError | PayloadInvalidError
    >;
    readonly read: (topic: string, page: TopicPage) => Effect.Effect<readonly TopicMessage[]>;
    readonly subscribe: (
      topic: string,
      onReady?: Effect.Effect<void>,
    ) => Stream.Stream<TopicMessage>;
    readonly activityRevision: () => Stream.Stream<number>;
    readonly notifyActivityUndone: (item: ActivityUndoneNotification) => Effect.Effect<void>;
    readonly commits: Stream.Stream<void>;
    readonly notifyRunEnded: (item: BotRunEndedNotification) => Effect.Effect<void>;
    readonly readRunEnded: (id: BotRunId) => Effect.Effect<TopicMessage | undefined>;
    readonly notifyInboxDecided: (item: InboxDecidedNotification) => Effect.Effect<void>;
  }
>()("t3/bots/contract/services/TopicBus") {}

export const topicBusLayer = Layer.effect(TopicBus, TopicBusLive.make).pipe(
  Layer.provideMerge(BotDatabase.layer),
);

// DD-782
export class BotRunService extends Context.Service<
  BotRunService,
  {
    readonly registerProbe: (
      pluginId: string,
      botId: BotId,
      name: string,
      probe: BotScheduleProbe,
    ) => Effect.Effect<() => void>;
    readonly promise: Effect.Success<typeof Runs.make>["promise"];
    readonly settleCommitment: Effect.Success<typeof Runs.make>["settleCommitment"];
    readonly listCommitments: Effect.Success<typeof Runs.make>["listCommitments"];
    readonly triggerControlled: Effect.Success<typeof Runs.make>["triggerControlled"];
    readonly diagnose: Effect.Success<typeof Runs.make>["diagnose"];
    readonly repair: Effect.Success<typeof Runs.make>["repair"];
    readonly trigger: (
      botId: BotId,
      trigger: BotRunTrigger,
      input?: string,
    ) => Effect.Effect<BotRun, BotNotFoundError | BotBusyError | BotCircuitBreakerError>;
    readonly requestWake: Effect.Success<typeof Runs.make>["requestWake"];
    readonly resetWakeBreaker: Effect.Success<typeof Runs.make>["resetWakeBreaker"];
    readonly start: (
      id: BotRunId,
    ) => Effect.Effect<RunStartReceipt, BotRunNotFoundError | BotRunEndedError>;
    readonly finish: (
      id: BotRunId,
      summary: string,
      options?: {
        readonly quiet?: boolean;
        readonly report?: {
          readonly status: TaskReportStatus;
          readonly artifacts: ReadonlyArray<TaskReportArtifact>;
          readonly questions: ReadonlyArray<string>;
        };
      },
    ) => Effect.Effect<void, BotRunNotFoundError | BotRunEndedError>;
    readonly get: (id: BotRunId) => Effect.Effect<BotRun, BotRunNotFoundError>;
    readonly listForBot: (botId: BotId, page: BotRunPage) => Effect.Effect<readonly BotRun[]>;
    readonly listRunning: () => Effect.Effect<readonly BotRun[]>;
    readonly subscribe: (botId?: BotId) => Stream.Stream<BotRun>;
    // DD-786
    readonly awaitOutcome: (id: BotRunId) => Effect.Effect<BotRun, BotRunNotFoundError>;
  }
>()("t3/bots/contract/services/BotRunService") {}

export { botRunEnvForThread } from "../run/botRunEnv.ts";

// DD-783
export const ensureBotHomeProject = Effect.fn("Bots.ensureBotHomeProject")(function* (
  botId: BotId,
  displayName: string,
) {
  const folders = yield* ManagedProjectFolders;
  return yield* folders.ensureBotHomeProject(botId, displayName);
});

export { isBotHomeProject } from "../../project/ManagedProjectFolders.ts";

export class BotConversations extends Context.Service<
  BotConversations,
  {
    readonly open: (
      botId: BotId,
      initialMessage?: Conversations.InitialMessage,
    ) => Effect.Effect<BotConversation, BotNotFoundError | BotDeletedError>;
    readonly resetConversation: (
      botId: BotId,
      expectedThreadId?: ThreadId | null,
    ) => Effect.Effect<
      BotConversation,
      BotNotFoundError | BotDeletedError | BotConversationResetError
    >;
    readonly clearActiveConversation: (
      botId: BotId,
      expectedThreadId?: ThreadId | null,
    ) => Effect.Effect<
      BotConversationClearResult,
      BotNotFoundError | BotDeletedError | BotConversationResetError
    >;
    readonly listThreads: (botId: BotId) => Effect.Effect<readonly BotThreadLink[]>;
    readonly restoreOnUnsettle: Effect.Success<typeof Conversations.make>["restoreOnUnsettle"];
    readonly changes: Stream.Stream<void>;
  }
>()("t3/bots/contract/services/BotConversations") {}

export const botConversationsLayer = Layer.effect(BotConversations, Conversations.make).pipe(
  Layer.provide(BotDatabase.layer),
);

export class BotGroups extends Context.Service<
  BotGroups,
  Effect.Success<ReturnType<typeof Groups.make>>
>()("t3/bots/contract/services/BotGroups") {}

export class BotMentions extends Context.Service<
  BotMentions,
  Effect.Success<ReturnType<typeof Mentions.make>>
>()("t3/bots/contract/services/BotMentions") {}

export class DelegatedTasks extends Context.Service<DelegatedTasks, ReturnType<typeof Mail.make>>()(
  "t3/bots/contract/services/DelegatedTasks",
) {}

export class WorkSessions extends Context.Service<
  WorkSessions,
  Effect.Success<ReturnType<typeof WorkSessionLive.make>>
>()("t3/bots/contract/services/WorkSessions") {}

// DD-785 — the tag lives in BotThreadGuard.ts so orchestration services can import it
// without loading the bot implementation graph.
export { BotThreadGuard } from "./BotThreadGuard.ts";

import { BotThreadGuard } from "./BotThreadGuard.ts";

export const botThreadGuardLayer = Layer.effect(BotThreadGuard, ThreadGuard.make).pipe(
  Layer.provide(BotDatabase.layer),
);

export class BuiltInDesk extends Context.Service<
  BuiltInDesk,
  {
    // DD-786
    readonly listActivity: (
      filter: DeskFilter,
      page: DeskPage,
    ) => Effect.Effect<readonly ActivityItem[]>;
    readonly undo: (
      messageId: string,
    ) => Effect.Effect<ActivityItem, NotUndoableError | AlreadyUndoneError>;
    readonly listActivitySummaries: (
      filter: DeskFilter,
      page: DeskPage,
    ) => Effect.Effect<readonly ActivitySummary[]>;
    readonly getActivity: (messageId: string) => Effect.Effect<ActivityItem | null>;
    readonly activityRevision: () => Stream.Stream<number>;
    // DD-787
    readonly listInbox: (state: InboxState, page: DeskPage) => Effect.Effect<readonly InboxItem[]>;
    readonly decide: (
      messageId: string,
      decision: DecideInboxInput,
    ) => Effect.Effect<InboxItem, AlreadyDecidedError | ReasonRequiredError>;
    readonly pendingInboxCount: () => Stream.Stream<number>;
    readonly sourceOf: (messageId: string) => Effect.Effect<InboxSource>;
  }
>()("t3/bots/contract/services/BuiltInDesk") {}

const templateLoaderLayer = Layer.effect(TemplateLoader, Templates.make).pipe(
  Layer.provide(ProcessRunner.layer),
);
const botRegistryLayer = Layer.effect(BotRegistry, Effect.flatMap(TemplateLoader, Registry.make));

export const botManagementLayer = botRegistryLayer.pipe(
  Layer.provideMerge(templateLoaderLayer),
  Layer.provide(BotDatabase.layer),
);

export const botRunLayer = Layer.effect(BotRunService, Runs.make).pipe(
  Layer.provide(Layer.merge(botManagementLayer, topicBusLayer)),
);

export const botGroupsLayer = Layer.effect(
  BotGroups,
  Effect.gen(function* () {
    return yield* Groups.make(yield* BotRunService, yield* TopicBus);
  }),
).pipe(Layer.provide(Layer.mergeAll(botRunLayer, topicBusLayer, ConversationPrompt.layer)));

export const botMentionsLayer = Layer.effect(
  BotMentions,
  Effect.gen(function* () {
    const mentions = yield* Mentions.make(yield* BotConversations);
    yield* forkParked(mentions.reconcile());
    return mentions;
  }),
).pipe(Layer.provide(Layer.merge(botConversationsLayer, BotDatabase.layer)));

export const lastAssistantTextFor = (
  projection: {
    readonly runs: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["runs"][number], "id" | "userMessageId">
    >;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["messages"][number], "role" | "runId" | "text">
    >;
  },
  runId: BotRunId,
): string | undefined => {
  // Messages carry the orchestration run id; the Bot run is linked through its prompt message.
  const promptId = MessageId.make(`bot-run:${runId}:prompt`);
  const orchestrationRun = projection.runs.find(({ userMessageId }) => userMessageId === promptId);
  if (orchestrationRun === undefined) return undefined;
  const message = projection.messages.findLast(
    (entry) => entry.role === "assistant" && entry.runId === orchestrationRun.id,
  );
  const text = message?.text?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
};

const delegatedTasksLayer = Layer.effect(
  DelegatedTasks,
  Effect.gen(function* () {
    const sql = yield* BotDatabase.BotDatabase;
    const wake = yield* BotDatabase.DelegatedTaskWake;
    const runs = yield* BotRunService;
    const bus = yield* TopicBus;
    const groups = yield* BotGroups;
    const threads = yield* ThreadManagementService;
    const resolveExecutorName = Effect.fn("Bots.resolveExecutorName")(function* (botId: BotId) {
      const [bot] = yield* sql<{ name: string | null }>`
        SELECT name FROM bots WHERE id = ${botId}
      `.pipe(Effect.orDie);
      return bot?.name !== undefined && bot.name !== null && bot.name.length > 0 ? bot.name : botId;
    });
    const lastAssistantText = Effect.fn("Bots.lastAssistantText")(function* (runId: BotRunId) {
      const [run] = yield* sql<{ thread_id: ThreadId | null }>`
        SELECT thread_id FROM bot_runs WHERE id = ${runId}
      `.pipe(Effect.orDie);
      if (run?.thread_id === undefined || run.thread_id === null) return undefined;
      const projection = yield* threads
        .getThreadProjection(run.thread_id)
        .pipe(Effect.orElseSucceed(() => null));
      if (projection === null) return undefined;
      return lastAssistantTextFor(projection, runId);
    });
    const delivery: Mail.DelegatedTaskDeliveryAdapter = {
      group: (receipt) => {
        const replyTo = receipt.replyTo;
        if (replyTo.kind !== "group") return Effect.succeed(Mail.deliveryOk);
        return Effect.gen(function* () {
          const executorName = yield* resolveExecutorName(receipt.toBotId);
          return yield* groups
            .deliverMailReceipt({
              groupId: BotGroupId.make(replyTo.groupId),
              fromBotId: receipt.fromBotId,
              toBotId: receipt.toBotId,
              mailId: receipt.mailId,
              runId: receipt.runId,
              status: receipt.status,
              summary: receipt.summary ?? "",
              report: receipt.report,
              executorName,
            })
            .pipe(
              Effect.as(Mail.deliveryOk),
              Effect.catchTags({
                // Deleted or archived groups can never receive the receipt again.
                BotGroupNotFoundError: () =>
                  Effect.succeed(Mail.deliveryPermanent("The target group no longer exists.")),
                BotGroupArchivedError: () =>
                  Effect.succeed(Mail.deliveryPermanent("The target group is archived.")),
                BotValidationError: (error) =>
                  Effect.succeed(Mail.deliveryPermanent(error.message)),
              }),
              Effect.catchCause((cause) =>
                Effect.logError("Delegated task group delivery failed", cause).pipe(
                  Effect.as(Mail.deliveryTransient("Group delivery failed unexpectedly.")),
                ),
              ),
            );
        });
      },
      thread: MailThreadDelivery.makeThreadDelivery(
        (command) => threads.dispatch(command),
        (receipt) => resolveExecutorName(receipt.toBotId),
      ),
      run: (receipt) => {
        const replyTo = receipt.replyTo;
        if (replyTo.kind !== "run") return Effect.succeed(Mail.deliveryOk);
        return Effect.gen(function* () {
          const [row] = yield* sql<{ thread_id: ThreadId | null }>`
            SELECT thread_id FROM bot_runs WHERE id = ${replyTo.runId}
          `.pipe(Effect.orDie);
          const trigger: BotRunTrigger =
            row?.thread_id !== undefined && row?.thread_id !== null
              ? { kind: "agent", threadId: row.thread_id }
              : { kind: "manual", by: "user" };
          const executorName = yield* resolveExecutorName(receipt.toBotId);
          const text = MailThreadDelivery.formatTaskReport(receipt.report, executorName);
          const request = {
            botId: receipt.fromBotId,
            trigger,
            input: text,
            dedupeKey: `mail-receipt:${receipt.mailId}`,
          };
          return yield* runs.requestWake(request).pipe(
            Effect.as(Mail.deliveryOk),
            Effect.catchTags({
              // A deleted sender Bot is exactly the permanent target DD-951 makes visible:
              // the receipt cannot be retried into existence, so it fails terminally.
              BotNotFoundError: () =>
                Effect.succeed(Mail.deliveryPermanent("The sender Bot no longer exists.")),
            }),
            Effect.catchCause((cause) =>
              Effect.logError("Delegated task run delivery failed", cause).pipe(
                Effect.as(Mail.deliveryTransient("Run delivery failed unexpectedly.")),
              ),
            ),
          );
        });
      },
    };
    const delegatedTasks = Mail.make({ sql, runs, bus, wake, delivery, lastAssistantText });
    const ready = yield* Deferred.make<void>();
    yield* Effect.forkIn(
      Effect.interruptible(
        delegatedTasks.listen(Deferred.succeed(ready, undefined).pipe(Effect.asVoid)),
      ),
      yield* Effect.scope,
    );
    yield* Deferred.await(ready);
    // Startup scanning: this process is the only live lease owner on the database, so any
    // lease it finds belongs to a crashed worker and the receipt is reclaimed immediately.
    yield* delegatedTasks.reconcile(undefined, { resetLeases: true });
    return delegatedTasks;
  }),
).pipe(Layer.provide(Layer.mergeAll(botRunLayer, botGroupsLayer, topicBusLayer)));

export const findLaunchedWorkSessionThread = Effect.fn(
  "Bots.WorkSessions.findLaunchedWorkSessionThread",
)(function* (
  mainSql: SqlClient.SqlClient,
  input: { readonly projectId: ProjectId; readonly scheduledTaskId: string },
) {
  const messageRows = yield* mainSql<{ thread_id: string }>`
    SELECT m.thread_id
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
    WHERE t.project_id = ${input.projectId}
      AND json_extract(m.payload_json, '$.scheduledTaskId') = ${input.scheduledTaskId}
    ORDER BY m.rowid DESC LIMIT 1
  `.pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Work session projection message lookup failed", {
        projectId: input.projectId,
        scheduledTaskId: input.scheduledTaskId,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => []),
  );
  if (messageRows[0] !== undefined) return ThreadId.make(messageRows[0].thread_id);
  const pendingRows = yield* mainSql<{ pending_outcome_thread_id: string | null }>`
    SELECT pending_outcome_thread_id FROM scheduled_tasks
    WHERE task_id = ${input.scheduledTaskId} AND pending_outcome_thread_id IS NOT NULL
    LIMIT 1
  `.pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Work session pending outcome lookup failed", {
        scheduledTaskId: input.scheduledTaskId,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => []),
  );
  return pendingRows[0]?.pending_outcome_thread_id
    ? ThreadId.make(pendingRows[0].pending_outcome_thread_id)
    : null;
});

const followWorkSessionContinuation = (
  start: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
) => {
  const ordered = runs.toSorted((left, right) => left.ordinal - right.ordinal);
  const seen = new Set<RunId>([start.id]);
  let active = start;
  while (true) {
    const next = ordered.find(
      (candidate) =>
        !seen.has(candidate.id) &&
        !(
          candidate.status === "cancelled" &&
          candidate.startedAt === null &&
          (candidate.usageLimitContinuationOfRunId !== undefined ||
            candidate.manualContinuationOfRunId !== undefined)
        ) &&
        (candidate.restartContinuationOfRunId === active.id ||
          candidate.usageLimitContinuationOfRunId === active.id ||
          (active.status === "failed" && candidate.manualContinuationOfRunId === active.id)),
    );
    if (next === undefined) return { active, chainRunIds: seen };
    seen.add(next.id);
    active = next;
  }
};

const EMPTY_QUESTION_CURSOR = canonicalJsonDigest([]);

const pendingHumanDecisionReason = (
  runtimeRequests:
    | ReadonlyArray<{
        readonly kind: string;
        readonly status: string;
        readonly responseCapability?: { readonly type: string };
      }>
    | undefined,
): string | null => {
  const pending = runtimeRequests?.find(
    (request) =>
      request.status === "pending" &&
      request.kind !== "dynamic_tool_call" &&
      request.kind !== "auth_refresh" &&
      request.responseCapability?.type !== "message",
  );
  if (pending === undefined) return null;
  return pending.kind === "user_input"
    ? "Work session stopped: requires human input."
    : `Work session stopped: requires human approval (${pending.kind}).`;
};

export const awaitWorkSessionExecution = ({
  threads,
  scheduledTasks,
}: {
  readonly threads: Pick<
    ThreadManagementService["Service"],
    "getThreadShell" | "getProjectThreadRecords" | "waitForThread"
  > &
    Partial<Pick<ThreadManagementService["Service"], "interruptThread">>;
  readonly scheduledTasks: Pick<ScheduledTaskService["Service"], "find">;
}): WorkSessionLive.WorkSessionDeps["awaitExecution"] =>
  Effect.fn("Bots.WorkSessions.awaitExecution")(function* ({ taskId, scheduledTaskId, threadId }) {
    let resumeRunId: RunId | undefined;
    const stopForHumanDecision = (
      projectId: ProjectId,
      runId: RunId,
      reason: string,
    ): Effect.Effect<WorkSessionLive.WorkSessionExecutionOutcome> =>
      (threads.interruptThread === undefined
        ? Effect.void
        : threads
            .interruptThread({
              projectId,
              commandId: CommandId.make(`work-session-human-decision:${taskId}:${runId}`),
              threadId,
              runId,
              followRestart: true,
              reason,
            })
            .pipe(Effect.ignore)
      ).pipe(Effect.as({ status: "failed" as const, reason }));

    while (true) {
      const shellResult = yield* threads.getThreadShell(threadId).pipe(
        Effect.match({
          onFailure: () => ({ ok: false as const }),
          onSuccess: (shell) => ({ ok: true as const, shell }),
        }),
      );
      if (!shellResult.ok) {
        yield* Effect.sleep("1 second");
        continue;
      }
      const shell = shellResult.shell;
      if (shell === null || shell.deletedAt !== null) {
        return {
          status: "failed",
          reason: "Work session thread was deleted before completing.",
        };
      }
      const thread = { projectId: shell.projectId, threadId };
      const recordsResult = yield* threads
        .getProjectThreadRecords(thread, ["runs", "messages", "runtimeRequests"])
        .pipe(
          Effect.match({
            onFailure: () => ({ ok: false as const }),
            onSuccess: (records) => ({ ok: true as const, records }),
          }),
        );
      if (!recordsResult.ok) {
        yield* Effect.sleep("1 second");
        continue;
      }
      const records = recordsResult.records;
      const initialMessage =
        records.messages.find((message) => message.scheduledTaskId === scheduledTaskId) ??
        records.messages[0];
      const baseRun =
        (initialMessage === undefined
          ? undefined
          : records.runs.find((candidate) => candidate.userMessageId === initialMessage.id)) ??
        records.runs[0];
      if (baseRun === undefined) {
        const task = yield* scheduledTasks
          .find(scheduledTaskId)
          .pipe(Effect.orElseSucceed(() => null));
        return {
          status: "failed",
          reason: task?.lastRunError ?? "Work session started without a run.",
        };
      }
      const { active, chainRunIds } = followWorkSessionContinuation(
        records.runs.find((run) => run.id === resumeRunId) ?? baseRun,
        records.runs,
      );
      if (!isTerminalRunStatus(active.status)) {
        const humanReason = pendingHumanDecisionReason(records.runtimeRequests);
        if (humanReason !== null) {
          return yield* stopForHumanDecision(thread.projectId, active.id, humanReason);
        }
      }
      // A run cut by a restart is terminal before its continuation exists; only the wait knows one is due.
      const waited = yield* threads
        .waitForThread({
          ...thread,
          runId: active.id,
          timeoutMs: 10_000,
          questionCursor: EMPTY_QUESTION_CURSOR,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (waited === null) {
        yield* Effect.sleep("1 second");
        continue;
      }
      if (
        waited.pendingQuestionRequestIds !== undefined &&
        waited.pendingQuestionRequestIds.length > 0
      ) {
        return yield* stopForHumanDecision(
          thread.projectId,
          active.id,
          "Work session stopped: requires human input.",
        );
      }
      if (waited.run !== null && waited.run.id !== active.id) {
        resumeRunId = waited.run.id;
        continue;
      }
      if (waited.timedOut || !isTerminalRunStatus(active.status)) continue;
      const latest = yield* threads
        .getProjectThreadRecords(thread, ["messages", "turnItems"])
        .pipe(Effect.orElseSucceed(() => ({ messages: records.messages, turnItems: [] })));
      if (active.status === "completed") {
        const lastAssistant =
          latest.messages.findLast(
            (message) =>
              message.role === "assistant" &&
              (message.runId === null || chainRunIds.has(message.runId)),
          ) ?? latest.messages.findLast((message) => message.role === "assistant");
        return { status: "completed", summary: lastAssistant?.text };
      }
      const failure = latestRootProviderFailure(active, latest.turnItems)?.message;
      const fallback =
        active.status === "cancelled"
          ? "Work session was cancelled."
          : active.status === "interrupted"
            ? "Work session was interrupted."
            : "Work session failed.";
      return { status: "failed", reason: failure ?? fallback };
    }
  });

const workSessionsLayer = Layer.effect(
  WorkSessions,
  Effect.gen(function* () {
    const sql = yield* BotDatabase.BotDatabase;
    const scheduledTasks = yield* ScheduledTaskService;
    const runs = yield* BotRunService;
    const groups = yield* BotGroups;
    const threads = yield* ThreadManagementService;
    const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const mainSql = yield* Effect.serviceOption(SqlClient.SqlClient);

    const resolveTargetProject = Effect.fn("Bots.WorkSessions.resolveTargetProject")(function* (
      projectId: ProjectId,
    ) {
      if (projects._tag === "None") {
        return yield* new BotValidationError({ message: "Target project not found." });
      }
      const projectOption = yield* projects.value
        .getById(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (projectOption._tag === "None") {
        return yield* new BotValidationError({ message: "Target project not found." });
      }
      const project = projectOption.value;
      const serverSettings =
        settings._tag === "Some" ? yield* settings.value.getSettings.pipe(Effect.orDie) : undefined;
      const resolved =
        serverSettings === undefined
          ? undefined
          : resolveProjectSettings(serverSettings, projectId, project).settings;
      const modelSelection =
        resolved?.defaultModelSelection ?? project.defaultModelSelection ?? null;
      if (modelSelection === null) {
        return yield* new BotValidationError({
          message: "Target project has no usable default model selection.",
        });
      }
      return {
        projectId,
        title: project.title,
        modelSelection,
        workspaceStrategy: { type: "root" } as const,
        runtimeMode: resolved?.defaultRuntimeMode ?? "approval-required",
        interactionMode: "default" as const,
      };
    });

    const resolveProjectTitle = Effect.fn("Bots.WorkSessions.resolveProjectTitle")(function* (
      projectId: ProjectId,
    ) {
      if (projects._tag === "None") return projectId;
      const projectOption = yield* projects.value
        .getById(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const title = projectOption._tag === "Some" ? projectOption.value.title.trim() : "";
      return title.length > 0 ? title : projectId;
    });

    const resolveInitiatingThread = Effect.fn("Bots.WorkSessions.resolveInitiatingThread")(
      function* (threadId: ThreadId, requesterBotId: BotId) {
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        return {
          projectId: shell?.projectId ?? botHomeProjectId(requesterBotId),
          threadId,
        };
      },
    );

    const findLaunchedThread: NonNullable<WorkSessionLive.WorkSessionDeps["findLaunchedThread"]> =
      Effect.fn("Bots.WorkSessions.findLaunchedThread")(function* ({ projectId, scheduledTaskId }) {
        if (mainSql._tag === "None") return null;
        return yield* findLaunchedWorkSessionThread(mainSql.value, {
          projectId,
          scheduledTaskId,
        });
      });

    const awaitExecution = awaitWorkSessionExecution({ threads, scheduledTasks });

    const delivery: WorkSessionLive.WorkSessionDeliveryAdapter = {
      group: (envelope) => {
        const replyTo = envelope.replyTo;
        if (replyTo.kind !== "group") return Effect.succeed(Mail.deliveryOk);
        return groups
          .deliverWorkSessionReport({
            groupId: BotGroupId.make(replyTo.groupId),
            requesterBotId: envelope.requesterBotId,
            taskId: envelope.taskId,
            report: envelope.report,
            executorName: envelope.executorName,
          })
          .pipe(
            Effect.as(Mail.deliveryOk),
            Effect.catchTags({
              BotGroupNotFoundError: () =>
                Effect.succeed(Mail.deliveryPermanent("The target group no longer exists.")),
              BotGroupArchivedError: () =>
                Effect.succeed(Mail.deliveryPermanent("The target group is archived.")),
              BotValidationError: (error) => Effect.succeed(Mail.deliveryPermanent(error.message)),
            }),
            Effect.catchCause((cause) =>
              Effect.logError("Work session group delivery failed", cause).pipe(
                Effect.as(Mail.deliveryTransient("Group delivery failed unexpectedly.")),
              ),
            ),
          );
      },
      thread: MailThreadDelivery.makeWorkSessionThreadDelivery((command) =>
        threads.dispatch(command),
      ),
      run: (envelope) => {
        const replyTo = envelope.replyTo;
        if (replyTo.kind !== "run") return Effect.succeed(Mail.deliveryOk);
        return Effect.gen(function* () {
          const [row] = yield* sql<{ thread_id: ThreadId | null }>`
            SELECT thread_id FROM bot_runs WHERE id = ${replyTo.runId}
          `.pipe(Effect.orDie);
          const trigger: BotRunTrigger =
            row?.thread_id !== undefined && row?.thread_id !== null
              ? { kind: "agent", threadId: row.thread_id }
              : { kind: "manual", by: "user" };
          const text = MailThreadDelivery.formatTaskReport(envelope.report, envelope.executorName);
          return yield* runs
            .requestWake({
              botId: envelope.requesterBotId,
              trigger,
              input: text,
              dedupeKey: `work-session-report:${envelope.taskId}`,
            })
            .pipe(
              Effect.as(Mail.deliveryOk),
              Effect.catchTags({
                BotNotFoundError: () =>
                  Effect.succeed(Mail.deliveryPermanent("The requester Bot no longer exists.")),
              }),
              Effect.catchCause((cause) =>
                Effect.logError("Work session run delivery failed", cause).pipe(
                  Effect.as(Mail.deliveryTransient("Run delivery failed unexpectedly.")),
                ),
              ),
            );
        });
      },
    };

    const workSessions = yield* WorkSessionLive.make({
      sql,
      scheduledTasks,
      resolveTargetProject,
      resolveProjectTitle,
      resolveInitiatingThread,
      findLaunchedThread,
      awaitExecution,
      delivery,
    });
    const ready = yield* Deferred.make<void>();
    yield* Effect.forkIn(
      Effect.interruptible(
        workSessions.listen(Deferred.succeed(ready, undefined).pipe(Effect.asVoid)),
      ),
      yield* Effect.scope,
    );
    yield* Deferred.await(ready);
    yield* workSessions.reconcile({ resetLeases: true });
    return workSessions;
  }),
).pipe(Layer.provide(Layer.mergeAll(BotDatabase.layer, botRunLayer, botGroupsLayer)));
export const builtInDeskLayer = Layer.provide(Desk.layer(BuiltInDesk), topicBusLayer);
export const botMemoryLayer = MemoryService.layer;

export const layer = Layer.mergeAll(
  botManagementLayer,
  topicBusLayer,
  botRunLayer,
  botConversationsLayer,
  botGroupsLayer,
  botMentionsLayer,
  delegatedTasksLayer,
  workSessionsLayer,
  botThreadGuardLayer,
  builtInDeskLayer,
  botMemoryLayer,
);
