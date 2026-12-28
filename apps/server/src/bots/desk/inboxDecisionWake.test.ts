import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  botConversationThreadId,
  type BotId,
  type BotRun,
  type BotRunId,
} from "@t3tools/contracts/bots";
import { IsoDateTime, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { layerRunReportsOff } from "../run/runReportsOff.testLayer.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { PluginTextGeneration } from "../../plugins/textGeneration/PluginTextGeneration.ts";
import {
  ThreadLaunchService,
  type ThreadLaunchInput,
} from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { BotDatabase } from "../BotDatabase.ts";
import {
  BotRegistry,
  BotRunService,
  BuiltInDesk,
  TopicBus,
  botManagementLayer,
  botRunLayer,
  builtInDeskLayer,
  topicBusLayer,
} from "../contract/services.ts";
import { BotWakeWindow } from "../run/wakeQueue.ts";
import { resolveInboxDecisionWake } from "./inboxDecisionWake.ts";

const manual = { kind: "manual", by: "user" } as const;
const page = { limit: 10 };

interface FixtureThread {
  projection: OrchestrationV2ThreadProjection;
  done: Queue.Queue<void>;
  activeRunId: RunId | null;
}

const makeFixture = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "inbox-decision-wake-" });
  const threads = new Map<ThreadId, FixtureThread>();
  const opened = yield* Queue.unbounded<ThreadId>();
  const interrupted: ThreadId[] = [];
  const folders = Layer.succeed(ManagedProjectFolders, {
    namedProjectsRoot: home,
    ensureBotHomeProject: (botId: BotId) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make(`bot:${botId}`);
        const homeDir = path.join(home, "bots", botId);
        yield* fs.makeDirectory(homeDir, { recursive: true }).pipe(Effect.orDie);
        return { projectId, homeDir };
      }),
  } as unknown as ManagedProjectFolders["Service"]);
  const launchLayer = Layer.succeed(ThreadLaunchService, {
    launch: (input: ThreadLaunchInput) =>
      Effect.gen(function* () {
        if (input.threadId === undefined)
          return yield* Effect.die("Bot Run must allocate its thread");
        const threadId = input.threadId;
        const now = yield* DateTime.now;
        const run = {
          id: RunId.make(`first:${threadId}`),
          ordinal: 1,
          threadId,
          providerInstanceId: input.modelSelection.instanceId,
          modelSelection: input.modelSelection,
          providerThreadId: null,
          rootNodeId: null,
          activeAttemptId: null,
          userMessageId: input.initialMessage?.messageId ?? MessageId.make("unbound"),
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          errorMessage: null,
          usage: null,
          turnCost: null,
          postTurn: {
            checkpointStatus: "not_applicable",
            checkpointRef: null,
            checkpointError: null,
          },
        } as unknown as OrchestrationV2Run;
        const projection = {
          thread: {
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            titleSource: "user",
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            workspaceStrategy: input.workspaceStrategy,
            branch: null,
            worktreePath: null,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            deletedAt: null,
            settledOverride: "active",
            settledAt: null,
            lastError: null,
            estimatedContextTokens: null,
            queuedMessages: [],
            pendingApprovals: [],
            pendingUserInputs: [],
            sessionStatus: "running",
            sessionUpdatedAt: now,
          },
          runs: [run],
          messages: [],
          steps: [],
          nodes: [],
          checkpoints: [],
          activities: [],
          artifacts: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const done = yield* Queue.unbounded<void>();
        threads.set(threadId, {
          projection,
          done,
          activeRunId: run.id,
        });
        yield* Queue.offer(opened, threadId);
        return {
          threadId,
          commandId: input.commandId,
          projection,
          resumed: false,
        };
      }),
  } as unknown as ThreadLaunchService["Service"]);
  const endThread = (threadId: ThreadId, status: "completed" | "failed") =>
    Effect.gen(function* () {
      const state = threads.get(threadId);
      if (state === undefined) return;
      const now = yield* DateTime.now;
      const [run] = state.projection.runs;
      if (run === undefined) return;
      const ended: OrchestrationV2Run = { ...run, status, completedAt: now };
      state.projection = {
        ...state.projection,
        runs: [ended],
      };
      state.activeRunId = null;
      yield* Queue.offer(state.done, undefined);
    });
  const registerActiveConversation = (botId: BotId) =>
    Effect.gen(function* () {
      const threadId = botConversationThreadId(botId, 1);
      const runId = RunId.make(`dm-run:${threadId}`);
      const now = yield* DateTime.now;
      const run = {
        id: runId,
        ordinal: 1,
        threadId,
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        providerThreadId: null,
        rootNodeId: null,
        activeAttemptId: null,
        userMessageId: MessageId.make("dm-user-1"),
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        errorMessage: null,
        usage: null,
        turnCost: null,
        postTurn: {
          checkpointStatus: "not_applicable",
          checkpointRef: null,
          checkpointError: null,
        },
      } as unknown as OrchestrationV2Run;
      const done = yield* Queue.unbounded<void>();
      threads.set(threadId, {
        projection: {
          thread: {
            id: threadId,
            projectId: ProjectId.make(`bot:${botId}`),
            title: "DM",
            deletedAt: null,
            archivedAt: null,
            settledOverride: "active",
          },
          runs: [run],
          messages: [],
          steps: [],
          nodes: [],
          checkpoints: [],
          activities: [],
          artifacts: [],
        } as unknown as OrchestrationV2ThreadProjection,
        done,
        activeRunId: runId,
      });
      return threadId;
    });
  const managementLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
    getThreadTitles: (ids: ReadonlyArray<ThreadId>) =>
      Effect.succeed(Object.fromEntries(ids.filter((id) => threads.has(id)).map((id) => [id, id]))),
    getThreadShell: (id: ThreadId) =>
      Effect.sync(() => {
        const state = threads.get(id);
        return state
          ? ({
              ...state.projection.thread,
              activeRunId: state.activeRunId,
            } as unknown as OrchestrationV2ThreadShell)
          : null;
      }),
    getThreadRecords: (id: ThreadId) =>
      Effect.sync(() => {
        const state = threads.get(id);
        return state ? { thread: state.projection.thread, runs: state.projection.runs } : null;
      }),
    waitForThread: ({ threadId }: { readonly threadId: ThreadId }) =>
      Effect.gen(function* () {
        const state = threads.get(threadId);
        if (state === undefined) return { threadId, run: null, timedOut: false };
        if (state.activeRunId === null) {
          return { threadId, run: state.projection.runs[0] ?? null, timedOut: false };
        }
        yield* Queue.take(state.done);
        return { threadId, run: state.projection.runs[0] ?? null, timedOut: false };
      }),
    interruptThread: ({ threadId }: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        interrupted.push(threadId);
        return {
          type: "already_terminal" as const,
          run: threads.get(threadId)!.projection.runs[0]!,
        };
      }),
    dispatch: () => Effect.void,
  } as unknown as ThreadManagement.ThreadManagementService["Service"]);
  const serverConfigLayer = ServerConfig.layerTest(home, home);
  const sqliteLayer = SqlitePersistence.layerMemory;
  const schedulerLayer = Layer.succeed(
    Scheduler.Scheduler,
    Scheduler.Scheduler.of({
      register: () => Effect.void,
    } as Scheduler.Scheduler["Service"]),
  );
  const emptyProvidersLayer = Layer.succeed(ProviderInstanceRegistry, {
    getInstance: () => Effect.undefined,
  } as unknown as ProviderInstanceRegistry["Service"]);
  const emptyTextGenerationLayer = Layer.succeed(
    PluginTextGeneration,
    {} as unknown as PluginTextGeneration["Service"],
  );
  const emptySecretRequestsLayer = Layer.succeed(
    SecretRequests.SecretRequests,
    {} as unknown as SecretRequests.SecretRequests["Service"],
  );
  const scheduledTasksLayer = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqliteLayer,
        schedulerLayer,
        serverConfigLayer,
        folders,
        launchLayer,
        managementLayer,
        ManagedPolicy.layerTest(),
        emptySecretRequestsLayer,
        emptyTextGenerationLayer,
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  const baseLayer = Layer.mergeAll(
    serverConfigLayer,
    folders,
    launchLayer,
    managementLayer,
    scheduledTasksLayer,
    emptyProvidersLayer,
    emptyTextGenerationLayer,
    layerRunReportsOff,
    Layer.succeed(BotWakeWindow, 0),
  );
  const servicesLayer = Layer.mergeAll(
    botManagementLayer,
    topicBusLayer,
    botRunLayer,
    builtInDeskLayer,
  ).pipe(Layer.provide(baseLayer), Layer.provide(NodeCrypto.layer));

  return {
    servicesLayer,
    opened,
    interrupted,
    endThread,
    registerActiveConversation,
  };
});

const withFixture = <A, E, R>(
  body: (helpers: {
    readonly opened: Queue.Queue<ThreadId>;
    readonly interrupted: readonly ThreadId[];
    readonly endThread: (threadId: ThreadId, status: "completed" | "failed") => Effect.Effect<void>;
    readonly registerActiveConversation: (botId: BotId) => Effect.Effect<ThreadId>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const f = yield* makeFixture();
    return yield* body(f).pipe(Effect.provide(f.servicesLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const finishRun = (
  runs: BotRunService["Service"],
  endThread: (threadId: ThreadId, status: "completed" | "failed") => Effect.Effect<void>,
  run: BotRun,
) =>
  Effect.gen(function* () {
    yield* runs.finish(run.id, "done");
    yield* endThread(run.threadId!, "completed");
    yield* runs.awaitOutcome(run.id);
  });

it.effect(
  "auto-wakes proposing Bot on adopt and reject without explicit topic subscription, queues while busy, ignores dismiss, and stays idempotent",
  () =>
    withFixture(({ opened, interrupted, endThread }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const desk = yield* BuiltInDesk;
        const bus = yield* TopicBus;

        const proposer = yield* registry.create(
          { name: "Proposer", from: { kind: "manual", prompt: "Handle tasks" } },
          { kind: "user" },
        );
        const bystander = yield* registry.create(
          { name: "Bystander", from: { kind: "manual", prompt: "Idle" } },
          { kind: "user" },
        );
        yield* registry.setEnabled(proposer.id, true);
        yield* registry.setEnabled(bystander.id, true);

        const firstRun = yield* runs.trigger(proposer.id, manual);
        const firstThread = yield* Queue.take(opened);
        const source = { kind: "bot_run", botId: proposer.id, botRunId: firstRun.id } as const;

        const adoptedItem = yield* bus.emit(source, {
          topic: "refresh.inbox",
          dedupeKey: "deploy:prod:1",
          payload: {
            title: "Approve production deploy",
            detail: "Release build 42 to production",
            basis: "All staging checks green",
            proposedAction: "Run production cutover",
          },
        });
        const dismissedItem = yield* bus.emit(source, {
          topic: "refresh.inbox",
          dedupeKey: "noise:1",
          payload: {
            title: "Stale reminder",
            detail: "Old alert",
            basis: "Old check",
            proposedAction: "Ignore",
          },
        });

        yield* desk.decide(adoptedItem.message.id, { kind: "adopted" });
        yield* desk.decide(dismissedItem.message.id, { kind: "dismissed" });
        expect(
          yield* Effect.flip(
            desk.decide(adoptedItem.message.id, { kind: "rejected", reason: "Too late" }),
          ),
        ).toMatchObject({ _tag: "AlreadyDecidedError", messageId: adoptedItem.message.id });

        yield* TestClock.adjust("1 second");
        expect(interrupted).toEqual([]);
        expect(yield* Queue.size(opened)).toBe(0);

        yield* finishRun(runs, endThread, firstRun);
        const resumeThread = yield* Queue.take(opened);
        expect(resumeThread).not.toBe(firstThread);
        const [secondRun] = yield* runs.listRunning();
        expect(secondRun?.trigger).toMatchObject({
          kind: "topic",
          topic: "refresh.inbox.decided",
        });
        const { input: adoptInput } = yield* runs.start(secondRun!.id);
        expect(adoptInput).toContain("Human decision: ADOPTED");
        expect(adoptInput).toContain(`Inbox Item ID: ${adoptedItem.message.id}`);
        expect(adoptInput).toContain(`Origin Bot Run ID: ${firstRun.id}`);
        expect(adoptInput).toContain(`Origin Thread ID: ${firstThread}`);
        expect(adoptInput).toContain("Approve production deploy");
        expect(adoptInput).not.toContain("Stale reminder");

        const rejectedItem = yield* bus.emit(
          { kind: "bot_run", botId: proposer.id, botRunId: secondRun!.id },
          {
            topic: "refresh.inbox",
            dedupeKey: "buy-domain:1",
            payload: {
              title: "Buy example.com",
              detail: "Registrar quote $12",
              basis: "RDAP available",
              proposedAction: "Open checkout",
            },
          },
        );
        yield* finishRun(runs, endThread, secondRun!);

        yield* desk.decide(rejectedItem.message.id, {
          kind: "rejected",
          reason: "Use a shorter domain name",
          reasonCode: "risk_too_high",
        });
        yield* Queue.take(opened);
        const [thirdRun] = yield* runs.listRunning();
        const { input: rejectInput } = yield* runs.start(thirdRun!.id);
        expect(rejectInput).toContain("Human decision: REJECTED");
        expect(rejectInput).toContain(
          "Rejection reason: Use a shorter domain name (risk_too_high)",
        );
        expect(rejectInput).toContain(`Inbox Item ID: ${rejectedItem.message.id}`);
        expect(rejectInput).toContain(`Origin Bot Run ID: ${secondRun!.id}`);
        yield* finishRun(runs, endThread, thirdRun!);

        const replay = yield* runs.requestWake({
          botId: proposer.id,
          trigger: thirdRun!.trigger,
          input: rejectInput ?? undefined,
          dedupeKey: `inbox-decision:${rejectedItem.message.id}`,
        });
        expect(replay).toMatchObject({ runId: thirdRun!.id, deduped: true });
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(opened)).toBe(0);
        expect(yield* runs.listForBot(bystander.id, page)).toHaveLength(0);
      }),
    ),
);

it.effect(
  "wakes thread-originated Inbox owner Bot after active DM turn completes and skips explicit topic subscribers",
  () =>
    withFixture(({ opened, endThread, registerActiveConversation }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const desk = yield* BuiltInDesk;
        const bus = yield* TopicBus;
        const sql = yield* BotDatabase;

        const dmBot = yield* registry.create(
          { name: "DM Proposer", from: { kind: "manual", prompt: "Assist" } },
          { kind: "user" },
        );
        yield* registry.setEnabled(dmBot.id, true);
        const dmThread = yield* registerActiveConversation(dmBot.id);
        yield* sql`UPDATE bots SET conversation_thread_id = ${dmThread} WHERE id = ${dmBot.id}`;

        const threadItem = yield* bus.emit(
          { kind: "thread", threadId: dmThread },
          {
            topic: "refresh.inbox",
            dedupeKey: "dm:proposal:1",
            payload: {
              title: "Confirm customer refund",
              detail: "Refund order #1042",
              basis: "Duplicate charge verified",
              proposedAction: "Issue Stripe refund",
            },
          },
        );
        yield* desk.decide(threadItem.message.id, { kind: "adopted" });
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.size(opened)).toBe(0);

        yield* endThread(dmThread, "completed");
        yield* Queue.take(opened);
        const [dmResumeRun] = yield* runs.listRunning();
        const { input } = yield* runs.start(dmResumeRun!.id);
        expect(input).toContain("Human decision: ADOPTED");
        expect(input).toContain(`Inbox Item ID: ${threadItem.message.id}`);
        expect(input).toContain(`Origin Thread ID: ${dmThread}`);
        yield* finishRun(runs, endThread, dmResumeRun!);

        const legacySubscriber = yield* registry.create(
          {
            name: "Legacy Subscriber",
            from: { kind: "manual", prompt: "Legacy" },
            topicSubscriptions: [{ topic: "refresh.inbox.decided" }],
          },
          { kind: "user" },
        );
        yield* registry.setEnabled(legacySubscriber.id, true);
        const fakeRunId = "legacy-run-1" as BotRunId;
        yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
          VALUES (${fakeRunId}, ${legacySubscriber.id}, '{"kind":"manual","by":"user"}', ${IsoDateTime.make("2026-12-25T00:00:00.000Z")}, 'running')
        `;
        const legacyItem = yield* bus.emit(
          { kind: "bot_run", botId: legacySubscriber.id, botRunId: fakeRunId },
          {
            topic: "refresh.inbox",
            dedupeKey: "legacy:item",
            payload: {
              title: "Legacy decision",
              detail: "Details",
              basis: "Basis",
              proposedAction: "Proceed",
            },
          },
        );
        yield* desk.decide(legacyItem.message.id, { kind: "adopted" });
        const notices = yield* bus.read("refresh.inbox.decided", page);
        const legacyNotice = notices.find((entry) => entry.dedupeKey === legacyItem.message.id)!;
        expect(yield* resolveInboxDecisionWake(sql, legacyNotice)).toBeNull();
      }),
    ),
);
