import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { botConversationThreadId } from "@t3tools/contracts/bots";
import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_BOT_NOTIFICATION_SETTINGS,
  type BotNotificationSettings,
} from "@t3tools/contracts/settings";
import {
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { PromptGeneration } from "../../textGeneration/PromptGeneration.ts";
import * as BotDb from "../BotDatabase.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { LAUNCH_NOTICE_MESSAGE_PREFIX } from "../../mcp/launchNoticeMessage.ts";
import { isBotRunThreadClosed } from "./botRunEnv.ts";
import { resolveAgentAwarenessRelayPublishSnapshot } from "../../relay/AgentAwarenessRelay.ts";
import * as Option from "effect/Option";
import {
  BotRegistry,
  BotRunService,
  botManagementLayer,
  botRunLayer,
  topicBusLayer,
} from "../contract/services.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

const makeFixture = Effect.fnUntraced(function* (botNotifications?: BotNotificationSettings) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dd989-" });
  const threads = new Map<
    ThreadId,
    {
      projection: OrchestrationV2ThreadProjection;
      events: Queue.Queue<OrchestrationV2StoredEvent>;
      settled: boolean;
    }
  >();
  const providerLaunches: ThreadId[] = [];
  const dmReports: Array<{ threadId: ThreadId; text: string }> = [];
  const dispatchedMessages: Array<{
    readonly threadId: ThreadId;
    readonly text: string;
    readonly createdBy?: string | undefined;
    readonly creationSource?: string | undefined;
  }> = [];
  const quietMarkedThreads: Array<{ threadId: ThreadId; runId: RunId }> = [];
  const resultRecordedEvents: Array<{ threadId: ThreadId; lastResultAt: DateTime.Utc }> = [];
  const settledThreads: ThreadId[] = [];
  const activeRunIdByThread = new Map<ThreadId, RunId>();
  const userReplies = new Map<ThreadId, DateTime.Utc>();
  const reactorEvents = yield* Queue.unbounded<OrchestrationV2StoredEvent["event"]>();
  let seq = 1;

  const launch = Layer.succeed(ThreadLaunchService, {
    launch: (input: Parameters<ThreadLaunchService["Service"]["launch"]>[0]) =>
      Effect.gen(function* () {
        const threadId = input.threadId ?? ThreadId.make(`thread-${seq++}`);
        providerLaunches.push(threadId);
        const run: OrchestrationV2Run = {
          id: RunId.make(`run-${seq++}`),
          threadId,
          userMessageId: input.initialMessage?.messageId ?? MessageId.make(`msg-${seq++}`),
          status: "running",
          createdAt: DateTime.makeUnsafe(0),
          updatedAt: DateTime.makeUnsafe(0),
          completedAt: null,
          error: null,
          output: undefined,
          activeAttemptId: null,
          modelSelection: input.modelSelection,
          interactionMode: input.interactionMode,
          runtimeMode: input.runtimeMode,
        } as unknown as OrchestrationV2Run;
        const projection = {
          thread: {
            id: threadId,
            projectId: input.projectId,
            modelSelection: input.modelSelection,
            deletedAt: null,
          },
          runs: [run],
          messages: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
        threads.set(threadId, { projection, events, settled: false });
        return { threadId, projection, resumed: false };
      }),
  } as unknown as ThreadLaunchService["Service"]);

  const settingsLayer = ServerSettings.layerTest({
    providerInstances: {
      [ProviderInstanceId.make("codex-main")]: {
        driver: "codex" as never,
        enabled: true,
      },
    },
    ...(botNotifications === undefined ? {} : { refresh: { botNotifications } }),
  });

  const management = ThreadManagement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Orchestrator.OrchestratorV2, {
          dispatch: (command: {
            readonly type: string;
            readonly threadId: ThreadId;
            readonly projectId?: ProjectId;
            readonly modelSelection?: {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
            };
            readonly text?: string;
            readonly createdBy?: string;
            readonly creationSource?: string;
          }) =>
            Effect.gen(function* () {
              if (command.type === "thread.create" && !threads.has(command.threadId)) {
                const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
                threads.set(command.threadId, {
                  projection: {
                    thread: {
                      id: command.threadId,
                      projectId: command.projectId ?? ProjectId.make("bot-home"),
                      modelSelection: command.modelSelection ?? {
                        instanceId: ProviderInstanceId.make("codex-main"),
                        model: "gpt-5",
                      },
                      deletedAt: null,
                    },
                    runs: [],
                    messages: [],
                  } as unknown as OrchestrationV2ThreadProjection,
                  events,
                  settled: false,
                });
              } else if (command.type === "thread.settle") {
                settledThreads.push(command.threadId);
                const t = threads.get(command.threadId);
                if (t) t.settled = true;
              } else if (command.type === "message.dispatch" && command.text !== undefined) {
                dispatchedMessages.push({
                  threadId: command.threadId,
                  text: command.text,
                  createdBy: command.createdBy,
                  creationSource: command.creationSource,
                });
              }
              return { sequence: seq++, storedEvents: [] };
            }),
          streamReactorEvents: () => Stream.fromQueue(reactorEvents),
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (id: ThreadId) =>
            Effect.sync(
              () =>
                threads.get(id)?.projection ??
                ({
                  thread: {
                    id,
                    projectId: ProjectId.make("bot-home"),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex-main"),
                      model: "gpt-5",
                    },
                    deletedAt: null,
                  },
                  runs: [],
                  messages: [],
                } as unknown as OrchestrationV2ThreadProjection),
            ),
          getThreadProjection: (id: ThreadId) => Effect.sync(() => threads.get(id)!.projection),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input?: {
            readonly eventType?: string;
            readonly threadId?: ThreadId;
          }) =>
            input?.eventType === "run.updated" && input.threadId !== undefined
              ? Stream.fromQueue(threads.get(input.threadId)!.events)
              : Stream.never,
          getThreadTitles: (ids: ReadonlyArray<ThreadId>) =>
            Effect.sync(() => Object.fromEntries(ids.map((id) => [id, "Bot run thread"]))),
          getThreadShell: (id: ThreadId) =>
            Effect.sync(() => {
              const t = threads.get(id);
              const activeRunId = activeRunIdByThread.get(id) ?? null;
              return t === undefined
                ? ({
                    id,
                    projectId: ProjectId.make("bot-home"),
                    activeRunId,
                    latestUserAuthoredMessageAt: userReplies.get(id) ?? null,
                    deletedAt: null,
                    archivedAt: null,
                    settledOverride: null,
                  } as unknown as OrchestrationV2ThreadShell)
                : ({
                    id,
                    projectId: t.projection.thread.projectId,
                    activeRunId,
                    latestUserAuthoredMessageAt: userReplies.get(id) ?? null,
                    deletedAt: null,
                    archivedAt: null,
                    settledOverride: t.settled ? "settled" : null,
                  } as unknown as OrchestrationV2ThreadShell);
            }),
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        Layer.succeed(
          ProviderSessionManager.ProviderSessionManagerV2,
          {} as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"],
        ),
        settingsLayer,
        CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
    ),
  );

  const eventSink = Layer.succeed(EventSink.EventSinkV2, {
    write: (input: { readonly events: ReadonlyArray<OrchestrationV2StoredEvent["event"]> }) =>
      Effect.sync(() => {
        for (const event of input.events) {
          if (event.type === "message.updated") {
            dmReports.push({ threadId: event.threadId, text: event.payload.text });
          } else if (event.type === "run.quiet-marked") {
            quietMarkedThreads.push({ threadId: event.threadId, runId: event.payload.runId });
          } else if (event.type === "thread.result-recorded") {
            resultRecordedEvents.push({
              threadId: event.threadId,
              lastResultAt: event.payload.lastResultAt,
            });
          }
        }
        return { sequence: seq++, storedEvents: [] };
      }),
  } as unknown as EventSink.EventSinkV2["Service"]);

  const ids = Layer.succeed(IdAllocator.IdAllocatorV2, {
    allocate: {
      event: () => Effect.succeed(EventId.make(`evt-${seq++}`)),
    },
  } as unknown as IdAllocator.IdAllocatorV2["Service"]);

  const serverEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed("env-test" as never),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

  const folders = Layer.succeed(ManagedProjectFolders, {
    ensureBotHomeProject: (botId: string) =>
      Effect.succeed({
        projectId: ProjectId.make(`bot:${botId}`),
        homeDir: `${home}/${botId}`,
      }),
  } as unknown as ManagedProjectFolders["Service"]);

  const providers = Layer.succeed(ProviderInstanceRegistry, {
    getInstance: () =>
      Effect.succeed({
        driverKind: "codex",
        snapshot: {
          getSnapshot: Effect.succeed({
            driver: "codex",
            instanceId: ProviderInstanceId.make("codex-main"),
            enabled: true,
            installed: true,
            status: "ready",
            models: [{ slug: "gpt-5", name: "GPT-5", aliases: [] }],
          }),
        },
      } as unknown as import("@t3tools/provider-core/server/driver").ProviderInstance),
  } as unknown as ProviderInstanceRegistry["Service"]);

  const serverConfigLayer = ServerConfig.layerTest(home, home);
  const scanCheckIns = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const manualScheduler = Layer.succeed(Scheduler.Scheduler, {
    register: Effect.fnUntraced(function* <E, R>(name: string, work: Effect.Effect<void, E, R>) {
      if (name !== "bot-proactive-check-in") return;
      const context = yield* Effect.context<R>();
      yield* Ref.set(scanCheckIns, work.pipe(Effect.provideContext(context), Effect.orDie));
    }),
  });
  const modelCalls: string[] = [];
  const textGeneration = Layer.succeed(PromptGeneration, {
    generate: ({ prompt }: Parameters<PromptGeneration["Service"]["generate"]>[0]) =>
      Effect.sync(() => {
        modelCalls.push(prompt);
        return { text: '{"shouldWake":true,"focusedBrief":"unexpected"}' };
      }),
  } as PromptGeneration["Service"]);

  const scheduledTasks = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        manualScheduler,
        management,
        launch,
        folders,
        ManagedPolicy.layerTest(),
        settingsLayer,
        Layer.succeed(
          SecretRequests.SecretRequests,
          {} as unknown as SecretRequests.SecretRequests["Service"],
        ),
      ),
    ),
  );

  const base = Layer.mergeAll(
    serverConfigLayer,
    settingsLayer,
    textGeneration,
    BotDb.layer.pipe(Layer.provide(serverConfigLayer)),
    folders,
    providers,
    launch,
    management,
    eventSink,
    ids,
    serverEnv,
    scheduledTasks,
    Layer.succeed(
      SecretRequests.SecretRequests,
      {} as unknown as SecretRequests.SecretRequests["Service"],
    ),
  );

  const fullLayer = Layer.mergeAll(botManagementLayer, botRunLayer, topicBusLayer).pipe(
    Layer.provideMerge(base),
  );
  const ctx = yield* Layer.buildWithScope(fullLayer, yield* Scope.Scope);
  const registry = Context.get(ctx, BotRegistry);
  const runs = Context.get(ctx, BotRunService);

  const bot = yield* registry.create(
    {
      name: "Monitor",
      from: { kind: "manual", prompt: "Watch metrics" },
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex-main"),
        model: "gpt-5",
      },
    },
    { kind: "user" },
  );
  const dmThreadId = botConversationThreadId(bot.id, 1);

  const completeRunThread = (
    threadId: ThreadId,
    status: "completed" | "failed",
    assistantText?: string,
  ) =>
    Effect.gen(function* () {
      const entry = threads.get(threadId)!;
      const completedAt = yield* DateTime.now;
      const run = entry.projection.runs[0]!;
      const updated = { ...run, status, completedAt };
      const messages =
        assistantText === undefined
          ? entry.projection.messages
          : ([
              ...entry.projection.messages,
              { role: "assistant", runId: run.id, text: assistantText },
            ] as unknown as OrchestrationV2ThreadProjection["messages"]);
      entry.projection = {
        ...entry.projection,
        runs: [updated as OrchestrationV2Run],
        messages,
      };
      yield* Queue.offer(entry.events, {
        sequence: seq++,
        event: {
          type: "run.updated",
          id: EventId.make(`evt-run-${seq++}`),
          threadId,
          runId: run.id,
          occurredAt: completedAt,
          payload: updated,
        },
      } as unknown as OrchestrationV2StoredEvent);
    });

  const followUp = (threadId: ThreadId, text: string) =>
    Effect.gen(function* () {
      const entry = threads.get(threadId)!;
      const run = {
        ...entry.projection.runs[0]!,
        id: RunId.make("run-follow-up"),
        userMessageId: MessageId.make(`${LAUNCH_NOTICE_MESSAGE_PREFIX}here:child:run-child`),
        status: "completed",
      } as OrchestrationV2Run;
      entry.projection = {
        ...entry.projection,
        messages: [
          { role: "assistant", runId: run.id, text },
        ] as unknown as OrchestrationV2ThreadProjection["messages"],
      };
      const event = {
        type: "run.updated",
        threadId,
        payload: run,
      } as unknown as OrchestrationV2StoredEvent["event"];
      yield* Queue.offerAll(reactorEvents, [event, event]);
    });

  return {
    bot,
    dmThreadId,
    scanCheckIns: Ref.get(scanCheckIns).pipe(Effect.flatten),
    settings: Context.get(ctx, ServerSettings.ServerSettingsService),
    botSql: Context.get(ctx, BotDb.BotDatabase),
    userReplies,
    modelCalls,
    providerLaunches,
    registry,
    runs,
    dmReports,
    dispatchedMessages,
    quietMarkedThreads,
    resultRecordedEvents,
    settledThreads,
    activeRunIdByThread,
    completeRunThread,
    followUp,
  };
});

it.effect(
  "only sends useful proactive check-ins in opted-in local slots, without waking a model",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { bot, dmThreadId, dmReports, dispatchedMessages, modelCalls, botSql, scanCheckIns } =
        fixture;
      const local = (day: number, hours: number, minutes: number) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 7, day, hour: hours, minute: minutes },
          {
            timeZone: DateTime.zoneMakeLocal(),
            adjustForTimeZone: true,
          },
        );
      const at = (day: number, hours: number, minutes: number) =>
        TestClock.setTime(DateTime.toEpochMillis(local(day, hours, minutes)));
      const settings = (enabled: boolean) =>
        fixture.settings.updateSettings({
          botProactiveCheckIns: enabled,
        });
      const title = "Review the deployment notes";
      const detail = "The deployment notes include the maintenance window.";
      const blockedReport = { threadId: dmThreadId, text: `“${title}” is blocked. ${detail}` };
      const block = (id: string) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* botSql`
        INSERT INTO bot_board_items (id, bot_id, kind, title, lane, blocker_kind, blocker_summary, created_at, updated_at)
        VALUES (${id}, ${bot.id}, 'outcome', ${title}, 'needs_action', 'decision', ${detail}, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)})
      `;
        });
      yield* at(1, 9, 0);
      yield* fixture.registry.setEnabled(bot.id, true);
      yield* botSql`UPDATE bots SET conversation_thread_id = ${dmThreadId} WHERE id = ${bot.id}`;
      fixture.userReplies.set(dmThreadId, DateTime.toUtc(local(1, 9, 0)));
      yield* at(1, 9, 30);
      yield* settings(true);
      yield* scanCheckIns;
      expect(dmReports).toEqual([]);

      yield* block("first");
      yield* settings(false);
      yield* at(1, 13, 30);
      yield* scanCheckIns;
      expect(dmReports).toEqual([]);

      yield* settings(true);
      yield* at(1, 17, 29);
      yield* scanCheckIns;
      expect(dmReports).toEqual([]);
      yield* at(1, 17, 30);
      yield* scanCheckIns;
      yield* scanCheckIns;
      expect(dmReports).toEqual([blockedReport]);

      yield* block("second");
      yield* at(1, 21, 30);
      yield* scanCheckIns;
      expect(dmReports).toHaveLength(1);

      fixture.userReplies.set(dmThreadId, DateTime.toUtc(local(2, 8, 0)));
      yield* fixture.settings.updateSettings({
        refresh: {
          botNotifications: {
            ...DEFAULT_BOT_NOTIFICATION_SETTINGS,
            quietHours: { enabled: true, start: "21:00", end: "11:00" },
          },
        },
      });
      yield* at(2, 9, 30);
      yield* scanCheckIns;
      expect(dmReports).toHaveLength(1);

      yield* at(2, 13, 30);
      yield* scanCheckIns;
      expect(dmReports).toEqual([blockedReport, blockedReport]);

      fixture.userReplies.set(dmThreadId, DateTime.toUtc(local(2, 15, 0)));
      yield* botSql`
        UPDATE bot_board_items SET updated_at = ${DateTime.formatIso(local(2, 15, 0))}
        WHERE id = 'first'
      `;
      yield* at(2, 17, 30);
      yield* scanCheckIns;
      expect(dmReports).toEqual([blockedReport, blockedReport]);

      yield* at(3, 13, 29);
      const completedAt = yield* DateTime.now;
      yield* botSql`
        UPDATE bot_board_items
        SET lane = 'done', outcome_summary = blocker_summary,
          blocker_kind = NULL, blocker_summary = NULL,
          completed_at = ${DateTime.formatIso(completedAt)}, updated_at = ${DateTime.formatIso(completedAt)}
        WHERE id = 'first'
      `;
      yield* at(3, 13, 30);
      yield* scanCheckIns;
      expect(dmReports).toEqual([
        blockedReport,
        blockedReport,
        { threadId: dmThreadId, text: `“${title}” is complete. ${detail}` },
      ]);
      expect(dispatchedMessages).toEqual([]);
      expect(modelCalls).toEqual([]);
      expect(fixture.providerLaunches).toEqual([]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("suppresses DM report and settles run thread when runFinish marks quiet: true", () =>
  Effect.gen(function* () {
    const {
      bot,
      runs,
      dmReports,
      quietMarkedThreads,
      resultRecordedEvents,
      settledThreads,
      completeRunThread,
    } = yield* makeFixture();
    const started = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
    yield* runs.finish(started.id, "Checked 6 sites, no new findings", { quiet: true });
    yield* completeRunThread(started.threadId!, "completed");
    yield* runs.awaitOutcome(started.id);
    yield* TestClock.adjust("100 millis");

    const finished = yield* runs.get(started.id);
    expect(finished.outcome).toEqual({
      status: "succeeded",
      summary: "Checked 6 sites, no new findings",
    });
    expect(finished.quiet).toBe(true);
    expect(finished.notificationDisposition).toBe("quiet");
    expect(dmReports).toHaveLength(0);
    expect(resultRecordedEvents).toHaveLength(0);
    expect(settledThreads).toContain(started.threadId);
    expect(quietMarkedThreads.some((entry) => entry.threadId === started.threadId)).toBe(true);

    // Persisted latestRunQuiet=true on the thread shell suppresses relay notifications across restarts.
    const suppressed = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId: "env-test" as never,
      thread: Option.some({
        id: started.threadId!,
        projectId: ProjectId.make(`bot:${bot.id}`),
        title: "Monitor run",
        status: "completed",
        activityRunStatus: "completed",
        latestRunCompletedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 22, 15, 0)),
        latestRunId: null,
        latestRunBackgroundWake: false,
        latestRunQuiet: true,
        latestRunStopRequested: false,
        lineage: { relationshipToParent: null, sideChat: false },
        delegatedFrom: null,
        modelSelection: { instanceId: ProviderInstanceId.make("codex-main"), model: "gpt-5" },
        pendingBackgroundTasks: [],
        pendingRuntimeRequest: null,
        settledOverride: null,
        snoozedAt: null,
        snoozedUntil: null,
        archivedAt: null,
        updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 22, 15, 0)),
      } as never),
      project: Option.some({ id: ProjectId.make(`bot:${bot.id}`), title: "Monitor" } as never),
      pendingSubagentRequest: null,
      now: Date.UTC(2026, 11, 22, 15, 0),
    });
    expect(suppressed.state).toBeNull();
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "treats exact [NO_REPLY] without runFinish as persisted quiet and extracts plain assistant text within 5s grace",
  () =>
    Effect.gen(function* () {
      const {
        bot,
        dmThreadId,
        runs,
        dmReports,
        quietMarkedThreads,
        resultRecordedEvents,
        settledThreads,
        completeRunThread,
      } = yield* makeFixture();

      // 1. Exact [NO_REPLY] output -> persisted quiet, zero DM reports, settled after 5s grace.
      const noReplyRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
      yield* completeRunThread(noReplyRun.threadId!, "completed", "  [NO_REPLY] \n");
      yield* TestClock.adjust("5 seconds");
      yield* runs.awaitOutcome(noReplyRun.id);
      yield* TestClock.adjust("100 millis");

      const finishedQuiet = yield* runs.get(noReplyRun.id);
      expect(finishedQuiet.outcome).toEqual({ status: "succeeded", summary: "[NO_REPLY]" });
      expect(finishedQuiet.quiet).toBe(true);
      expect(finishedQuiet.notificationDisposition).toBe("quiet");
      expect(dmReports).toHaveLength(0);
      expect(resultRecordedEvents).toHaveLength(0);
      expect(settledThreads).toContain(noReplyRun.threadId);
      expect(quietMarkedThreads.some((entry) => entry.threadId === noReplyRun.threadId)).toBe(true);

      // 2. Explicit assistant reply without runFinish -> completes as succeeded (not silent_failure), posts DM + lastResultAt.
      const textRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
      yield* completeRunThread(textRun.threadId!, "completed", "All 6 checks passed.");
      yield* TestClock.adjust("5 seconds");
      yield* runs.awaitOutcome(textRun.id);
      yield* TestClock.adjust("100 millis");

      const finishedText = yield* runs.get(textRun.id);
      expect(finishedText.outcome).toEqual({
        status: "succeeded",
        summary: "All 6 checks passed.",
      });
      expect(finishedText.quiet).toBe(false);
      expect(dmReports).toHaveLength(1);
      expect(dmReports[0]?.threadId).toBe(dmThreadId);
      expect(dmReports[0]?.text).toContain("All 6 checks passed.");
      expect(resultRecordedEvents).toHaveLength(1);
      expect(resultRecordedEvents[0]?.threadId).toBe(dmThreadId);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("posts DM report with unread_only during quiet hours and notified on failure", () =>
  Effect.gen(function* () {
    const quietSettings: BotNotificationSettings = {
      directReply: "notify",
      backgroundRun: "notify",
      quietHours: { enabled: true, start: "22:00", end: "09:00", timeZone: "UTC" },
    };
    const { bot, dmThreadId, runs, dmReports, dispatchedMessages, completeRunThread, followUp } =
      yield* makeFixture(quietSettings);
    // 23:30 UTC falls inside 22:00-09:00 UTC quiet hours.
    yield* TestClock.setTime(Date.UTC(2026, 11, 22, 23, 30));

    const foundRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
    yield* runs.finish(foundRun.id, "New order detected", { quiet: false });
    yield* completeRunThread(foundRun.threadId!, "completed");
    yield* runs.awaitOutcome(foundRun.id);
    yield* TestClock.adjust("100 millis");

    const finishedFound = yield* runs.get(foundRun.id);
    expect(finishedFound.quiet).toBe(false);
    expect(finishedFound.notificationDisposition).toBe("unread_only");
    expect(dmReports).toHaveLength(1);
    expect(dispatchedMessages).toHaveLength(0);
    // The Bot had no conversation yet, so the report opened one.
    expect(dmReports[0]!.threadId).toBe(dmThreadId);
    expect(dmReports[0]!.text).toContain("New order detected");
    const endedAt = Date.parse(finishedFound.endedAt!);
    expect(isBotRunThreadClosed(foundRun.threadId!, null)).toBe(true);
    expect(isBotRunThreadClosed(foundRun.threadId!, endedAt + 1)).toBe(false);

    // Failed run during DND still penetrates as notified and wakes the main conversation.
    const failedRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
    yield* completeRunThread(failedRun.threadId!, "failed");
    yield* runs.awaitOutcome(failedRun.id);

    const finishedFailed = yield* runs.get(failedRun.id);
    expect(finishedFailed.outcome.status).toBe("errored");
    expect(finishedFailed.notificationDisposition).toBe("notified");
    yield* TestClock.adjust("100 millis");
    expect(dispatchedMessages).toHaveLength(1);
    expect(dispatchedMessages[0]!.threadId).toBe(dmThreadId);
    expect(dispatchedMessages[0]!.createdBy).toBe("system");
    expect(dispatchedMessages[0]!.creationSource).toBe("server");
    expect(dispatchedMessages[0]!.text).toContain("Run failed:");
    expect(dispatchedMessages[0]!.text).toContain(`sourceRunId=${failedRun.id}`);
    expect(isBotRunThreadClosed(failedRun.threadId!, null)).toBe(false);

    // A Run that never called runFinish still hands over as a summary report and closes its thread.
    const silentRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
    yield* completeRunThread(silentRun.threadId!, "completed");
    yield* TestClock.adjust("61 seconds");
    yield* runs.awaitOutcome(silentRun.id);
    yield* TestClock.adjust("100 millis");
    expect(dmReports[1]!.text).toContain("Run ended without a report");
    expect(isBotRunThreadClosed(silentRun.threadId!, null)).toBe(true);

    // A second wake from the same manual trigger within 15 minutes is throttled to a summary card.
    const askingRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
    yield* runs.finish(askingRun.id, "Which plan?", {
      report: { status: "needs_input", artifacts: [], questions: ["Which plan?"] },
    });
    yield* completeRunThread(askingRun.threadId!, "completed");
    yield* runs.awaitOutcome(askingRun.id);
    yield* TestClock.adjust("100 millis");
    expect(dispatchedMessages).toHaveLength(1);
    expect(dmReports[2]!.text).toContain("Which plan?");
    expect(isBotRunThreadClosed(askingRun.threadId!, null)).toBe(false);

    // A thread the first Run launched ends later and wakes it; that conclusion is reported once.
    yield* followUp(foundRun.threadId!, "Fix merged");
    yield* TestClock.adjust("100 millis");
    expect(dmReports).toHaveLength(4);
    expect(dmReports[3]!.threadId).toBe(dmThreadId);
    expect(dmReports[3]!.text).toContain("Fix merged");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "wakes main conversation on handoff: wake_conversation and gateVerdict: block, prevents sourceRunId loops, and throttles per source",
  () =>
    Effect.gen(function* () {
      const { bot, dmThreadId, runs, dmReports, dispatchedMessages, completeRunThread } =
        yield* makeFixture();
      yield* TestClock.setTime(Date.UTC(2026, 11, 23, 10, 0));

      // 1. Explicit wake_conversation wakes main conversation via message.dispatch.
      const wakeRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
      yield* runs.finish(wakeRun.id, "Deployment drift detected; ready to rollback?", {
        handoff: "wake_conversation",
      });
      yield* completeRunThread(wakeRun.threadId!, "completed");
      yield* runs.awaitOutcome(wakeRun.id);
      yield* TestClock.adjust("100 millis");
      expect(dispatchedMessages).toHaveLength(1);
      expect(dispatchedMessages[0]!.threadId).toBe(dmThreadId);
      expect(dispatchedMessages[0]!.text).toContain("Deployment drift detected");
      expect(dispatchedMessages[0]!.text).toContain(`sourceRunId=${wakeRun.id}`);
      expect(dmReports).toHaveLength(0);

      // 2. Same source within 15 minutes is throttled and downgraded to a summary card.
      const throttledRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
      yield* runs.finish(throttledRun.id, "Second drift alert", {
        handoff: "wake_conversation",
      });
      yield* completeRunThread(throttledRun.threadId!, "completed");
      yield* runs.awaitOutcome(throttledRun.id);
      yield* TestClock.adjust("100 millis");
      expect(dispatchedMessages).toHaveLength(1);
      expect(dmReports).toHaveLength(1);
      expect(dmReports[0]!.text).toContain("Second drift alert");

      // 3. After 16 minutes, gateVerdict: "block" wakes main conversation again.
      yield* TestClock.adjust("16 minutes");
      const blockedRun = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
      yield* runs.finish(blockedRun.id, "Quality gate blocked release", {
        report: {
          status: "completed",
          gateVerdict: "block",
          artifacts: [],
          questions: [],
        },
      });
      yield* completeRunThread(blockedRun.threadId!, "completed");
      yield* runs.awaitOutcome(blockedRun.id);
      yield* TestClock.adjust("100 millis");
      expect(dispatchedMessages).toHaveLength(2);
      expect(dispatchedMessages[1]!.text).toContain("Quality gate blocked release");

      // 4. Loop guard: a run whose input already contains sourceRunId= never wakes recursively.
      yield* TestClock.adjust("16 minutes");
      const recursiveRun = yield* runs.trigger(
        bot.id,
        { kind: "manual", by: "user" },
        `Follow-up triggered from sourceRunId=${blockedRun.id}`,
      );
      yield* runs.finish(recursiveRun.id, "Recursive follow-up complete", {
        handoff: "wake_conversation",
      });
      yield* completeRunThread(recursiveRun.threadId!, "completed");
      yield* runs.awaitOutcome(recursiveRun.id);
      yield* TestClock.adjust("100 millis");
      expect(dispatchedMessages).toHaveLength(2);
      expect(dmReports).toHaveLength(2);
      expect(dmReports[1]!.text).toContain("Recursive follow-up complete");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports bot_wake_queue queued count and held_by_conversation / coalescing reasons", () =>
  Effect.gen(function* () {
    const { bot, registry, runs, activeRunIdByThread, completeRunThread } = yield* makeFixture();
    yield* registry.setEnabled(bot.id, true);

    // Enqueue a non-exclusive wake; during the 5s wake window it reports coalescing.
    yield* runs.requestWake({
      botId: bot.id,
      trigger: { kind: "plugin", pluginId: "watcher" },
      input: "Check 1",
      dedupeKey: "wake-q-1",
    });
    const coalescing = yield* runs.getWakeQueueStatus(bot.id);
    expect(coalescing).toHaveLength(1);
    expect(coalescing[0]).toMatchObject({
      botId: bot.id,
      queuedCount: 1,
      batchCount: 1,
      blockReason: "coalescing",
    });

    // While a manual Run is active, queued wakes report run_in_progress.
    const started = yield* runs.trigger(bot.id, { kind: "manual", by: "user" });
    expect(started.outcome.status).toBe("running");
    const whileRunning = yield* runs.getWakeQueueStatus(bot.id);
    expect(whileRunning[0]?.blockReason).toBe("run_in_progress");

    // When a Bot's direct conversation has an activeRunId, queued wakes report held_by_conversation.
    const busyBot = yield* registry.create(
      {
        name: "BusyBot",
        from: { kind: "manual", prompt: "Busy" },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex-main"),
          model: "gpt-5",
        },
      },
      { kind: "user" },
    );
    yield* registry.setEnabled(busyBot.id, true);
    const busyDm = botConversationThreadId(busyBot.id, 1);
    const runForBusy = yield* runs.trigger(busyBot.id, { kind: "manual", by: "user" });
    yield* runs.finish(runForBusy.id, "Opened DM");
    yield* completeRunThread(runForBusy.threadId!, "completed");
    yield* runs.awaitOutcome(runForBusy.id);
    yield* TestClock.adjust("100 millis");

    activeRunIdByThread.set(busyDm, RunId.make("active-dm-run"));
    yield* runs.requestWake({
      botId: busyBot.id,
      trigger: { kind: "plugin", pluginId: "watcher" },
      input: "Check while user chats",
      dedupeKey: "wake-q-busy",
    });
    const heldStatus = yield* runs.getWakeQueueStatus(busyBot.id);
    expect(heldStatus).toHaveLength(1);
    expect(heldStatus[0]).toMatchObject({
      botId: busyBot.id,
      queuedCount: 1,
      batchCount: 1,
      blockReason: "held_by_conversation",
    });
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "persists run.quiet-marked as latestRunQuiet=true across run.updated and thread.result-recorded as lastResultAt in ProjectionStore",
  () =>
    Effect.gen(function* () {
      const storeLayer = ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("bot-bg-quiet-thread");
        const runId = RunId.make("run-bg-quiet-1");
        const msgId = MessageId.make("bot-run:r1:prompt");
        const t0 = DateTime.makeUnsafe("2026-12-29T02:00:00.000Z");
        const t1 = DateTime.makeUnsafe("2026-12-29T02:00:05.000Z");
        const t2 = DateTime.makeUnsafe("2026-12-29T02:01:00.000Z");

        const baseThread = {
          createdBy: "system" as const,
          creationSource: "server" as const,
          id: threadId,
          projectId: ProjectId.make("bot:test"),
          title: "Quiet check",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "auto" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          activeProviderThreadId: null,
          createdAt: t0,
          updatedAt: t0,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        const baseRun: OrchestrationV2Run = {
          id: runId,
          threadId,
          ordinal: 1 as never,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          providerThreadId: null,
          userMessageId: msgId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: t0,
          startedAt: t0,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };

        yield* store.apply({
          id: EventId.make("e-1"),
          type: "thread.created",
          threadId,
          occurredAt: t0,
          payload: baseThread,
        });
        yield* store.apply({
          id: EventId.make("e-2"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: t0,
          payload: baseRun,
        });
        // Mark quiet while still running, then complete via run.updated without quiet field.
        yield* store.apply({
          id: EventId.make("e-3"),
          type: "run.quiet-marked",
          threadId,
          runId,
          occurredAt: t0,
          payload: { runId },
        });
        yield* store.apply({
          id: EventId.make("e-4"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: t1,
          payload: { ...baseRun, status: "completed", completedAt: t1 },
        });

        const shell = yield* store.getThreadShell(threadId);
        expect(shell?.latestRunQuiet).toBe(true);

        // Recording a report result advances lastResultAt on the thread shell.
        yield* store.apply({
          id: EventId.make("e-5"),
          type: "thread.result-recorded",
          threadId,
          occurredAt: t2,
          payload: { lastResultAt: t2 },
        });
        const updatedShell = yield* store.getThreadShell(threadId);
        expect(updatedShell?.lastResultAt?.epochMilliseconds).toBe(t2.epochMilliseconds);
      }).pipe(Effect.provide(storeLayer));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
