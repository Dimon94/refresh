import { layerRunReportsOff } from "./runReportsOff.testLayer.ts";
import { promptMemory } from "../memory/BotMemory.ts";
import { voice } from "../BotVoice.ts";
import * as BotAwarenessService from "../awareness/BotAwarenessService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  botConversationThreadId,
  botGroupThreadId,
  BotGroupId,
  type BotId,
  type BotRun,
  type BotRunId,
  type TaskReport,
} from "@t3tools/contracts/bots";
import {
  EventId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ScheduleChecks } from "@t3tools/contracts/scheduledTask";
import {
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { PromptGeneration } from "../../textGeneration/PromptGeneration.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";

import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import {
  ThreadLaunchError,
  ThreadLaunchService,
} from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as BotDatabaseModule from "../BotDatabase.ts";
import { BotDatabase } from "../BotDatabase.ts";
import * as BotCommitments from "../commitments/BotCommitments.ts";
import * as ConversationPrompt from "../conversations/BotConversationPrompt.ts";
import { makeRelay } from "../groups/ControlledRelay.ts";
import {
  deliveryOk,
  make as makeDelegatedTasks,
  type DelegatedTaskReceipt,
} from "../mail/BotMail.ts";
import { isClaimToolApproved } from "./botRunEnv.ts";
import { BotWakeWindow } from "./wakeQueue.ts";
import {
  BotRegistry,
  BuiltInDesk,
  BotRunService,
  TemplateLoader,
  TopicBus,
  botRunEnvForThread,
  botManagementLayer,
  botRunLayer,
  builtInDeskLayer,
  topicBusLayer,
} from "../contract/services.ts";

const manual = { kind: "manual", by: "user" } as const;
const probe = { kind: "template", templateId: "probe" } as const;
const page = { limit: 10 };

interface FixtureThread {
  projection: OrchestrationV2ThreadProjection;
  events: Queue.Queue<OrchestrationV2StoredEvent>;
  error: string | null;
  deleted: boolean;
}

const fixture = Effect.fnUntraced(function* (allowClaimed = false, wakeWindowMs = 0) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dd782-" });
  const projects = new Map<ProjectId, string>();
  const threads = new Map<ThreadId, FixtureThread>();
  const launches: Array<{
    threadId: ThreadId;
    messageId: MessageId;
    title: string;
    generateTitle: boolean | undefined;
    text: string | undefined;
    cwd: string | undefined;
    env: Record<string, string>;
  }> = [];
  const runtimeModes = new Map<ThreadId, string>();
  const shellRuntimeModes = new Map<ThreadId, string>();
  const failLaunch = { value: false };
  const interrupted: ThreadId[] = [];
  const opened = yield* Queue.unbounded<ThreadId>();
  const folders = Layer.mock(ManagedProjectFolders)({
    namedProjectsRoot: home,
    ensureBotHomeProject: (botId) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make(`bot:${botId}`);
        const homeDir = path.join(home, "bots", botId);
        yield* fs.makeDirectory(homeDir, { recursive: true }).pipe(Effect.orDie);
        projects.set(projectId, homeDir);
        return { projectId, homeDir };
      }),
  });
  const launchLayer = Layer.mock(ThreadLaunchService)({
    launch: (input) =>
      Effect.gen(function* () {
        if (input.threadId === undefined)
          return yield* Effect.die("Bot Run must allocate its thread");
        const threadId = input.threadId;
        expect(input.workspaceStrategy).toEqual({ type: "root" });
        if (!allowClaimed) expect(input.runtimeMode).toBe("auto");
        runtimeModes.set(threadId, input.runtimeMode);
        launches.push({
          threadId,
          messageId: input.initialMessage!.messageId!,
          title: input.title,
          generateTitle: input.generateTitle,
          text: input.initialMessage?.text,
          cwd: projects.get(input.projectId),
          env: botRunEnvForThread(threadId),
        });
        if (failLaunch.value) {
          return yield* new ThreadLaunchError({
            operation: "create-thread",
            projectId: input.projectId,
            commandId: input.commandId,
            cause: "fixture",
          });
        }
        const now = yield* DateTime.now;
        const run: OrchestrationV2Run = {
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
          checkpointId: null,
          contextHandoffId: null,
        };
        const projection = {
          thread: { id: threadId, projectId: input.projectId, deletedAt: null },
          runs: [run],
          messages: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
        threads.set(threadId, { projection, events, error: null, deleted: false });
        yield* Queue.offer(opened, threadId);
        return { threadId, projection, resumed: false };
      }),
  });
  const management = ThreadManagement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (id) => Effect.sync(() => threads.get(id)!.projection),
          interruptRunFollowingRestart: (command) =>
            Effect.sync(() => {
              interrupted.push(command.threadId);
              const thread = threads.get(command.threadId)!;
              const run = { ...thread.projection.runs[0]!, status: "interrupted" } as const;
              thread.projection = { ...thread.projection, runs: [run] };
              return { run, dispatch: { sequence: 1, storedEvents: [] } };
            }),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated" && input.threadId !== undefined
              ? Stream.fromQueue(threads.get(input.threadId)!.events)
              : Stream.never,
          getThreadTitles: (ids) =>
            Effect.sync(() =>
              Object.fromEntries(
                ids
                  .filter((id) => threads.get(id)?.deleted === false)
                  .map((id) => [id, "Bot thread"]),
              ),
            ),
          getThreadShell: (id) =>
            Effect.sync(() => {
              const thread = threads.get(id);
              const runtimeMode = shellRuntimeModes.get(id);
              return thread === undefined
                ? runtimeMode === undefined
                  ? null
                  : ({ runtimeMode } as unknown as OrchestrationV2ThreadShell)
                : ({
                    lastError: thread.error,
                    projectId: thread.projection.thread.projectId,
                    activeRunId:
                      thread.projection.runs.find((run) => run.status === "running")?.id ?? null,
                    ...(runtimeMode === undefined ? {} : { runtimeMode }),
                  } as unknown as OrchestrationV2ThreadShell);
            }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        ServerSettings.layerTest(),
        CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
    ),
  );
  const gate = { calls: [] as string[], text: '{"shouldWake":false}' };
  const available = new Map<string, string[]>();
  const sql = yield* SqlClient.SqlClient;
  const serverConfigLayer = ServerConfig.layerTest(home, home);
  // The real scheduler ticks every five seconds, which fires extra scans mid-evaluation
  // under the test clock. Scanning is driven explicitly instead: `scan()` runs every
  // registered source once and the test settles the forked occurrences itself.
  const scanSources: Array<Effect.Effect<void>> = [];
  const manualScheduler = Scheduler.Scheduler.of({
    register: Effect.fnUntraced(function* <E, R>(
      _name: string,
      runDueWork: Effect.Effect<void, E, R>,
    ) {
      const context = yield* Effect.context<R>();
      scanSources.push(runDueWork.pipe(Effect.ignoreCause, Effect.provideContext(context)));
    }) as Scheduler.Scheduler["Service"]["register"],
  });
  const scan = Effect.fnUntraced(function* () {
    for (const run of scanSources) yield* run;
  });
  const manualSchedulerLayer = Layer.succeed(Scheduler.Scheduler, manualScheduler);
  const policyTestLayer = ManagedPolicy.layerTest();
  const textGenerationMock = Layer.succeed(PromptGeneration, {
    generate: (input) =>
      Effect.sync(() => {
        expect(input.allowFallback).toBe(false);
        gate.calls.push(input.prompt);
        return { text: gate.text };
      }),
  });
  const services = Layer.mergeAll(
    botManagementLayer,
    botRunLayer,
    builtInDeskLayer,
    topicBusLayer,
    ConversationPrompt.layer.pipe(
      Layer.provide(BotAwarenessService.layer.pipe(Layer.provide(BotDatabaseModule.layer))),
    ),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        textGenerationMock,
        layerRunReportsOff,
        launchLayer,
        management,
        folders,
        Layer.mock(ProviderInstanceRegistry)({
          getInstance: (instanceId) =>
            Effect.sync(() => {
              const models = available.get(instanceId);
              if (!models) return undefined;
              return {
                driverKind: "codex",
                snapshot: {
                  getSnapshot: Effect.succeed({
                    driver: "codex",
                    instanceId,
                    enabled: true,
                    installed: true,
                    status: "ready",
                    models: models.map((slug) => ({
                      slug,
                      name: slug,
                      aliases: [slug + "-alias"],
                    })),
                    ...(instanceId === "spent"
                      ? { usageLimits: { windows: [{ usedPercent: 100 }] } }
                      : {}),
                  }),
                },
              } as unknown as import("@t3tools/provider-core/server/driver").ProviderInstance;
            }),
        }),
        serverConfigLayer,
      ),
    ),
    Layer.provideMerge(
      ScheduledTaskService.layer.pipe(
        Layer.provideMerge(manualSchedulerLayer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provide(Layer.mergeAll(launchLayer, management, folders, policyTestLayer)),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(textGenerationMock),
      ),
    ),
    Layer.provide(Layer.succeed(BotWakeWindow, wakeWindowMs)),
  );
  const open = Effect.fnUntraced(function* () {
    const scope = yield* Scope.make();
    const stop = Scope.close(scope, Exit.void);
    yield* Effect.addFinalizer(() => stop);
    const context = yield* Layer.buildWithScope(services, scope);
    return { context, stop };
  });
  const { context, stop } = yield* open();
  const endThread = (
    id: ThreadId,
    status: ThreadManagement.ThreadManagementTerminalRunStatus,
    reason?: string,
  ) =>
    Effect.gen(function* () {
      const thread = threads.get(id)!;
      const completedAt = yield* DateTime.now;
      const run = { ...thread.projection.runs[0]!, status, completedAt };
      thread.projection = { ...thread.projection, runs: [run] };
      thread.error = reason ?? null;
      yield* Queue.offer(thread.events, {
        sequence: 1,
        event: {
          type: "run.updated",
          id: EventId.make(`event:${id}`),
          threadId: id,
          runId: run.id,
          occurredAt: completedAt,
          payload: run,
        },
      } as OrchestrationV2StoredEvent);
    });
  return {
    home,
    fs,
    path,
    launches,
    runtimeModes,
    shellRuntimeModes,
    available,
    gate,
    failLaunch,
    threads,
    context,
    endThread,
    interrupted,
    opened,
    open,
    scan,
    sql,
    stop,
  };
});

const withFixture = <A, E, R>(
  test: (harness: Effect.Success<ReturnType<typeof fixture>>) => Effect.Effect<A, E, R>,
  allowClaimed = false,
  wakeWindowMs = 0,
) =>
  Effect.gen(function* () {
    const harness = yield* fixture(allowClaimed, wakeWindowMs);
    return yield* test(harness).pipe(Effect.provide(harness.context));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SqlitePersistence.layerMemory),
    ),
  );

const providerPrompt = Effect.fnUntraced(function* (
  launch: Effect.Success<ReturnType<typeof fixture>>["launches"][number],
) {
  const prompt = yield* ConversationPrompt.BotConversationPrompt;
  return yield* prompt({
    threadId: launch.threadId,
    ordinal: 1,
    providerThreadId: null,
    latestCompactionItemId: null,
    driverKind: "codex",
    turn: { text: launch.text!, owner: false, messageId: launch.messageId },
  });
});

const terminal = (runs: BotRunService["Service"], id: BotRunId) =>
  runs.subscribe().pipe(
    Stream.filter((run) => run.id === id && run.outcome.status !== "running"),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );

const dailySchedule = Effect.fnUntraced(function* (options: ScheduleChecks = {}) {
  const registry = yield* BotRegistry;
  const bot = yield* registry.create(
    {
      name: "Daily schedule",
      from: { kind: "manual", prompt: "Check status" },
      schedules: [{ cron: "0 3 * * *", prompt: "Daily check", ...options }],
    },
    { kind: "user" },
  );
  const schedule = bot.schedules[0]!;
  yield* registry.setScheduleEnabled(bot.id, schedule.id, true);
  yield* registry.setEnabled(bot.id, true);
  return { bot, schedule };
});

const scheduleDay = (day: number, hour: number) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day, hour },
      {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      },
    ),
  );
const beforeDue = () => TestClock.setTime(Date.parse(scheduleDay(9, 2)));

it.effect("S7 restores the original 60-minute timeout after a restart at minute 59", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ open, stop, interrupted, launches }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          const bot = yield* registry.create(
            { name: "Timeout", from: { kind: "manual", prompt: "Check status" } },
            { kind: "user" },
          );
          const run = yield* runs.trigger(bot.id, manual);
          expect(launches[0]?.text).not.toContain(voice.run);
          expect(launches[0]?.generateTitle).toBe(false);
          yield* TestClock.adjust("59 minutes");
          expect((yield* runs.get(run.id)).outcome.status).toBe("running");
          expect(interrupted).toEqual([]);
          yield* stop;

          const restarted = yield* open();
          yield* Effect.gen(function* () {
            const recovered = yield* BotRunService;
            const rebuilt = yield* providerPrompt(launches[0]!);
            expect(rebuilt).toContain(voice.run);
            expect(rebuilt).not.toContain(launches[0]!.text!);
            expect((yield* recovered.get(run.id)).startedAt).toBe(run.startedAt);
            yield* TestClock.adjust("59 seconds");
            expect((yield* recovered.get(run.id)).outcome.status).toBe("running");
            expect(interrupted).toEqual([]);
            const timedOut = yield* terminal(recovered, run.id);
            yield* TestClock.adjust("1 second");
            yield* Fiber.join(timedOut);
            expect(yield* recovered.get(run.id)).toMatchObject({
              endedAt: DateTime.formatIso(
                DateTime.add(DateTime.makeUnsafe(run.startedAt), { minutes: 60 }),
              ),
              outcome: { status: "timed_out" },
            });
            expect(interrupted).toEqual([run.threadId]);
          }).pipe(Effect.provide(restarted.context));
        }),
      ),
    ),
  ),
);

it.effect("S8 catches up once after downtime, then follows the next cron occurrence", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ open, stop, launches, opened, endThread, scan, sql }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          expect(
            yield* sql`SELECT next_run_at FROM scheduled_tasks WHERE task_id = ${schedule.id}`.pipe(
              Effect.orDie,
            ),
          ).toEqual([{ next_run_at: scheduleDay(9, 3) }]);
          yield* stop;
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 5)));
          const restarted = yield* open();
          yield* Effect.gen(function* () {
            const runs = yield* BotRunService;
            const registry = yield* BotRegistry;
            yield* scan();
            yield* Queue.take(opened);
            const [run] = yield* runs.listForBot(bot.id, page);
            expect(run).toMatchObject({
              trigger: { kind: "schedule", dueAt: scheduleDay(9, 3) },
              startedAt: scheduleDay(9, 5),
            });
            expect(launches).toHaveLength(1);
            expect(yield* registry.list()).toMatchObject([
              {
                schedules: [
                  {
                    nextDueAt: scheduleDay(10, 3),
                    lastResult: { status: "running", runId: run!.id },
                  },
                ],
              },
            ]);
            const finished = yield* terminal(runs, run!.id);
            yield* runs.finish(run!.id, "Daily check");
            yield* endThread(run!.threadId!, "completed");
            yield* Fiber.join(finished);
            expect(yield* registry.list()).toMatchObject([
              {
                schedules: [{ lastResult: { status: "succeeded" } }],
              },
            ]);
            yield* TestClock.setTime(Date.parse(scheduleDay(10, 3)));
            yield* scan();
            yield* Queue.take(opened);
            expect(launches).toHaveLength(2);
            expect(yield* runs.listForBot(bot.id, page)).toHaveLength(2);
          }).pipe(Effect.provide(restarted.context));
        }),
      ),
    ),
  ),
);

it.effect("DD-939 imports a due legacy schedule once and retains its original slot", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ open, stop, scan, sql, launches, opened }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          const legacy = yield* BotDatabase;
          const dueAt = scheduleDay(9, 3);
          yield* legacy`
          CREATE TABLE bot_schedules (
            id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, cron TEXT NOT NULL, prompt TEXT NOT NULL,
            enabled INTEGER NOT NULL, next_due_at TEXT, gate_delay INTEGER, gate_remaining INTEGER
          )
        `;
          yield* legacy`
          INSERT INTO bot_schedules VALUES
            (${schedule.id}, ${bot.id}, ${schedule.cron}, ${schedule.prompt}, 1, ${dueAt}, 4, 2)
        `;
          yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${schedule.id}`;
          yield* stop;
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 5)));

          const first = yield* open();
          expect(
            yield* sql`
          SELECT next_run_at, gate_delay, gate_remaining FROM scheduled_tasks
          WHERE task_id = ${schedule.id}
        `,
          ).toEqual([{ next_run_at: dueAt, gate_delay: 4, gate_remaining: 2 }]);
          yield* first.stop;
          const restarted = yield* open();
          yield* Effect.gen(function* () {
            const runs = yield* BotRunService;
            const database = yield* BotDatabase;
            yield* scan();
            yield* Queue.take(opened);
            yield* scan();
            expect(
              yield* database`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_schedules'
          `,
            ).toEqual([]);
            expect(yield* runs.listForBot(bot.id, page)).toMatchObject([
              { trigger: { kind: "schedule", scheduleId: schedule.id, dueAt } },
            ]);
            expect(launches).toHaveLength(1);
          }).pipe(Effect.provide(restarted.context));
        }),
      ),
    ),
  ),
);

it.effect(
  "replays cron receipts across restarts and keeps same-time Bot schedules independent",
  () =>
    beforeDue().pipe(
      Effect.andThen(
        withFixture(({ launches, open, stop, scan, sql }) =>
          Effect.gen(function* () {
            const registry = yield* BotRegistry;
            const tasks = yield* ScheduledTaskService.ScheduledTaskService;
            const checks = { precheck: { probeId: "demo:scheduled" } };
            const first = yield* dailySchedule(checks);
            const second = yield* dailySchedule(checks);
            expect(first.bot.name).toBe(second.bot.name);
            const otherId = ScheduledTaskId.make("parallel-inspection");
            const scheduleId = ScheduledTaskId.make(first.schedule.id);
            yield* tasks.upsertBotTask({
              id: otherId,
              botId: first.bot.id,
              projectId: first.bot.homeProjectId,
              cron: first.schedule.cron,
              prompt: "Another inspection",
              enabled: true,
              checks,
            });
            const dueAt = scheduleDay(9, 3);
            const triggerFor = (id: string) =>
              `{"kind":"schedule","scheduleId":"${id}","dueAt":"${dueAt}"}`;
            const database = yield* BotDatabase;
            yield* database`
            INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status, error_reason)
            VALUES ('old-a', ${first.bot.id}, ${triggerFor(scheduleId)}, ${dueAt}, 'errored', 'Earlier failure'),
                   ('old-b', ${first.bot.id}, ${triggerFor(second.schedule.id)}, ${dueAt}, 'errored', 'Other Bot')
          `;
            yield* database`
            INSERT INTO bot_wake_queue (bot_id, batch_run_id, dedupe_key, trigger_json, ready_at, created_at, state)
            VALUES (${first.bot.id}, 'dispatched-a', ${`schedule:${scheduleId}:${dueAt}`},
              ${triggerFor(scheduleId)}, 0, ${Date.parse(dueAt)}, 'dispatched')
          `;
            yield* registry.update(first.bot.id, { name: "Renamed schedule owner" });
            yield* stop;
            const restarted = yield* open();
            yield* Effect.gen(function* () {
              const runs = yield* BotRunService;
              const seen: string[] = [];
              for (const bot of [first.bot, second.bot]) {
                yield* runs.registerProbe(
                  "demo",
                  bot.id,
                  "scheduled",
                  async ({ botId, scheduleId }) => {
                    seen.push(`${botId}/${scheduleId}`);
                    return { hasWork: false, reason: "Empty" };
                  },
                );
              }
              yield* TestClock.setTime(Date.parse(dueAt));
              yield* Effect.all([scan(), scan()], { concurrency: 2 });
              yield* TestClock.adjust(0);
              expect(seen.sort()).toEqual(
                [`${first.bot.id}/${otherId}`, `${second.bot.id}/${second.schedule.id}`].sort(),
              );
              expect(launches).toHaveLength(0);
              const outcomes = yield* sql<{ task_id: string; last_run_status: string }>`
              SELECT task_id, last_run_status FROM scheduled_tasks ORDER BY task_id
            `;
              expect(outcomes).toEqual(
                [
                  { task_id: scheduleId, last_run_status: "succeeded" },
                  { task_id: otherId, last_run_status: "skipped" },
                  { task_id: second.schedule.id, last_run_status: "skipped" },
                ].sort((left, right) => left.task_id.localeCompare(right.task_id)),
              );
            }).pipe(Effect.provide(restarted.context));
          }),
        ),
      ),
    ),
);

it.effect("DD-939 uses the shared webhook entry point and records the Bot Run", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ opened, launches, gate }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          const tasks = yield* ScheduledTaskService.ScheduledTaskService;
          const runs = yield* BotRunService;
          const { task } = yield* tasks.upsert({
            id: ScheduledTaskId.make(schedule.id),
            enabled: true,
            title: "Bot webhook",
            prompt: "Handle {{ body.action }}",
            projectId: bot.homeProjectId,
            schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: null },
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: bot.modelSelection,
            runtimeMode: "auto",
            interactionMode: "default",
          });
          const bodyText = '{"action":"refresh"}';
          const accepted = yield* tasks.triggerWebhook({
            hookId: task.id,
            token: task.webhook!.path.split("/").at(-1)!,
            method: "POST",
            path: task.webhook!.path,
            query: "",
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(bodyText),
            bodyText,
          });
          expect(accepted._tag).toBe("accepted");
          yield* Queue.take(opened);
          expect(yield* runs.listForBot(bot.id, page)).toMatchObject([
            { trigger: { kind: "webhook", taskId: task.id } },
          ]);
          expect(launches).toHaveLength(1);
          expect(gate.calls).toEqual([]);
          expect((yield* tasks.list()).tasks).toMatchObject([{ id: task.id }]);
        }),
      ),
    ),
  ),
);

it.effect("pausing a Bot skips due times and resumes only its enabled Schedule", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ opened, scan }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          const bot = yield* registry.create(
            {
              name: "Daily checks",
              from: { kind: "manual", prompt: "Check status" },
              schedules: [
                { cron: "0 3 * * *", prompt: "Check the queue" },
                { cron: "0 3 * * *", prompt: "Check the archive" },
              ],
            },
            { kind: "user" },
          );
          const [active, inactive] = bot.schedules;
          yield* registry.setScheduleEnabled(bot.id, active!.id, true);
          yield* registry.setEnabled(bot.id, true);
          yield* registry.setEnabled(bot.id, false);
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 5)));
          yield* scan();
          yield* TestClock.adjust(0);
          expect(yield* runs.listForBot(bot.id, page)).toEqual([]);
          expect(yield* registry.list()).toMatchObject([
            {
              status: "disabled",
              schedules: [
                { id: active!.id, enabled: true, nextDueAt: null },
                { id: inactive!.id, enabled: false, nextDueAt: null },
              ],
            },
          ]);

          yield* registry.setEnabled(bot.id, true);
          yield* scan();
          yield* TestClock.adjust(0);
          expect(yield* runs.listForBot(bot.id, page)).toEqual([]);
          const nextDueAt = scheduleDay(10, 3);
          expect(yield* registry.list()).toMatchObject([
            {
              status: "enabled",
              schedules: [
                { id: active!.id, enabled: true, nextDueAt },
                { id: inactive!.id, enabled: false, nextDueAt: null },
              ],
            },
          ]);
          yield* TestClock.setTime(Date.parse(nextDueAt));
          yield* scan();
          yield* Queue.take(opened);
          expect(yield* runs.listForBot(bot.id, page)).toMatchObject([
            { trigger: { kind: "schedule", scheduleId: active!.id, dueAt: nextDueAt } },
          ]);
          expect((yield* registry.list())[0]?.schedules[1]?.lastResult).toBeNull();
        }),
      ),
    ),
  ),
);

it.effect("S9 rejects manual triggers and records skipped scheduled triggers while busy", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ launches, scan, sql }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          const runs = yield* BotRunService;
          const registry = yield* BotRegistry;
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 2)) + 59 * 60_000);
          const run = yield* runs.trigger(bot.id, manual);
          const [busy] = yield* Effect.all(
            [Effect.flip(runs.trigger(bot.id, manual)), TestClock.adjust("1 minute")],
            { concurrency: 2 },
          );
          expect(busy).toMatchObject({ _tag: "BotBusyError", message: "上一轮仍在运行" });
          yield* scan();
          const skipped = { status: "skipped", dueAt: scheduleDay(9, 3), reason: "上一轮仍在运行" };
          const [row] = yield* sql<{
            last_run_status: string | null;
            last_run_error: string | null;
          }>`
        SELECT last_run_status, last_run_error FROM scheduled_tasks WHERE task_id = ${schedule.id}
      `.pipe(Effect.orDie);
          expect(row).toMatchObject({
            last_run_status: "skipped",
            last_run_error: "上一轮仍在运行",
          });
          expect(yield* registry.list()).toMatchObject([{ schedules: [{ lastResult: skipped }] }]);
          expect(yield* runs.listForBot(bot.id, page)).toEqual([run]);
          expect(launches).toHaveLength(1);
        }),
      ),
    ),
  ),
);

it.effect(
  "DD-927 S3/S11/S17/S18 use the launch snapshot, preserve the first finish and reject late writes",
  () =>
    withFixture(({ fs, path, launches, threads, endThread }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const templates = yield* TemplateLoader;
        const bus = yield* TopicBus;
        const bot = yield* registry.create(
          {
            from: probe,
            credentialRefs: ["GSC_TOKEN"],
            allowedTopics: ["example.topic"],
          },
          { kind: "user" },
        );
        yield* registry.setEnabled(bot.id, true);
        const template = yield* templates.load("probe");
        const first = yield* runs.trigger(bot.id, manual, "Run input");
        expect(first).toMatchObject({ threadState: "opened", templateVersion: template.version });
        const threadId = first.threadId!;
        const promptFile = path.join(template.dir, "prompt.md");
        expect(launches[0]).toMatchObject({
          title: expect.stringMatching(/^Manual run · /),
          generateTitle: false,
          env: { REFRESH_BOT_RUN_ID: first.id },
        });
        const firstPrompt = yield* providerPrompt(launches[0]!);
        expect(firstPrompt).toContain(voice.run);
        expect(firstPrompt?.split("Run input")).toHaveLength(2);
        expect(launches[0]?.text).not.toContain("Run input");
        expect(
          yield* providerPrompt({ ...launches[0]!, messageId: MessageId.make("other") }),
        ).toBeUndefined();
        expect(firstPrompt).not.toContain(template.soul);
        expect(firstPrompt).not.toContain(template.prompt);
        expect(yield* Effect.flip(runs.trigger(bot.id, manual))).toMatchObject({
          _tag: "BotBusyError",
        });
        expect(yield* runs.listForBot(bot.id, page)).toHaveLength(1);
        yield* fs.writeFileString(promptFile, "Updated template prompt.");
        const receipt = yield* runs.start(first.id);
        expect(receipt).toEqual({
          botRunId: first.id,
          homeDir: launches[0]?.cwd,
          memoryFile: path.join(receipt.homeDir, "MEMORY.md"),
          templateDir: template.dir,
          templateVersion:
            template.version.kind === "digest" ? template.version.sha256 : template.version.sha,
          credentialRefs: ["GSC_TOKEN"],
          allowedTopics: ["example.topic"],
          input: "Run input",
        });
        const homeAgents = yield* fs.readFileString(path.join(receipt.homeDir, "AGENTS.md"));
        expect(homeAgents).toContain(template.soul);
        expect(homeAgents).toContain(template.prompt);
        expect(yield* fs.readFileString(path.join(receipt.homeDir, "CLAUDE.md"))).toBe(
          "@AGENTS.md\n",
        );

        const source = { kind: "bot_run", botId: bot.id, botRunId: first.id } as const;
        yield* bus.emit(source, { topic: "example.topic", payload: { original: true } });
        yield* runs.finish(first.id, "First summary");
        yield* runs.finish(first.id, "Ignored summary");
        expect((yield* runs.get(first.id)).outcome).toEqual({ status: "running" });
        const finished = yield* terminal(runs, first.id);
        yield* endThread(threadId, "completed");
        yield* Fiber.join(finished);
        const succeeded = yield* runs.get(first.id);
        expect(succeeded).toMatchObject({
          threadId,
          threadState: "opened",
          templateVersion: template.version,
          outputCount: 1,
          outcome: { status: "succeeded", summary: "First summary" },
        });
        expect(botRunEnvForThread(threadId)).toEqual({});
        for (const rejection of [
          Effect.flip(runs.finish(first.id, "Late summary")),
          Effect.flip(runs.start(first.id)),
          Effect.flip(bus.emit(source, { topic: "example.topic", payload: { late: true } })),
        ]) {
          const rejected = yield* rejection;
          expect(rejected).toMatchObject({ _tag: "BotRunEndedError", message: "Run 已结束" });
        }
        expect(yield* runs.get(first.id)).toEqual(succeeded);
        expect(yield* bus.read("example.topic", page)).toHaveLength(1);

        const fact = yield* promptMemory(
          receipt.homeDir,
          '!memory {"action":"remember","text":"Use the UTC clock","locked":true}',
          true,
        );
        expect(fact).toContain("Use the UTC clock");
        threads.get(threadId)!.deleted = true;
        const dueAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const second = yield* runs.trigger(
          bot.id,
          { kind: "schedule", scheduleId: bot.schedules[0]!.id, dueAt },
          bot.schedules[0]!.prompt,
        );
        const updated = yield* templates.load("probe");
        expect(updated.version).not.toEqual(template.version);
        expect(second.templateVersion).toEqual(updated.version);
        expect(launches[1]?.text).not.toContain(voice.run);
        expect(launches[1]?.text).not.toContain(bot.schedules[0]!.prompt);
        expect(launches[1]?.generateTitle).toBe(false);
        expect(launches[1]?.title).toEqual(launches[1]?.text);
        expect(launches[1]?.title).toMatch(/^Scheduled run · /);
        const scheduledPrompt = yield* providerPrompt(launches[1]!);
        expect(scheduledPrompt).toContain(voice.run);
        expect(scheduledPrompt).toContain("Use the UTC clock");
        expect(scheduledPrompt).toContain("MEMORY.md index:");
        expect(scheduledPrompt).toContain(bot.schedules[0]!.prompt);
        expect(scheduledPrompt).not.toContain("Updated template prompt.");
        expect(yield* fs.readFileString(path.join(receipt.homeDir, "AGENTS.md"))).toContain(
          "Updated template prompt.",
        );
        expect(yield* runs.listForBot(bot.id, page)).toContainEqual({
          ...succeeded,
          threadState: "deleted",
        });
      }),
    ),
);

it.effect.each(["missing template", "unsupported provider", "launch failure"] as const)(
  "S4/S18 records %s immediately without an open thread",
  (failure) =>
    withFixture(({ fs, failLaunch, launches }) =>
      Effect.gen(function* () {
        const bot = yield* BotRegistry.use((registry) =>
          registry.create({ from: probe }, { kind: "user" }),
        );
        const runs = yield* BotRunService;
        switch (failure) {
          case "missing template": {
            const template = yield* TemplateLoader.use((loader) => loader.load("probe"));
            yield* fs.rename(template.dir, `${template.dir}.removed`);
            break;
          }
          case "unsupported provider": {
            const sql = yield* BotDatabase;
            const model = JSON.stringify({
              instanceId: ProviderInstanceId.make("devReplay"),
              model: "fixture",
            });
            yield* sql`UPDATE bots SET model_selection_json = ${model} WHERE id = ${bot.id}`;
            break;
          }
          case "launch failure":
            failLaunch.value = true;
            break;
        }
        const first = yield* runs.trigger(bot.id, manual);
        const reasons = {
          "missing template": "Template 缺失",
          "unsupported provider": "这个模型暂不支持 Bot",
          "launch failure": "failed during create-thread",
        };
        expect(first).toMatchObject({
          threadId: null,
          threadState: "not_started",
          outcome: { status: "errored", reason: expect.stringContaining(reasons[failure]) },
        });
        expect(yield* runs.get(first.id)).toEqual(first);
        expect(yield* runs.listForBot(bot.id, page)).toEqual([first]);
        expect(launches).toHaveLength(failure === "launch failure" ? 1 : 0);
        expect((yield* runs.trigger(bot.id, manual)).id).not.toBe(first.id);
      }),
    ),
);

it.effect("S6 lists only running Bot Runs globally and removes them from refreshed snapshots", () =>
  withFixture(({ threads, endThread }) =>
    Effect.gen(function* () {
      const registry = yield* BotRegistry;
      const runs = yield* BotRunService;
      const firstBot = yield* registry.create({ from: probe, name: "First Bot" }, { kind: "user" });
      const secondBot = yield* registry.create(
        { from: probe, name: "Second Bot" },
        { kind: "user" },
      );
      const historical = yield* runs.trigger(firstBot.id, manual);
      yield* endThread(historical.threadId!, "failed", "Previous failure");
      expect((yield* runs.awaitOutcome(historical.id)).outcome).toEqual({
        status: "errored",
        reason: "Previous failure",
      });

      const first = yield* runs.trigger(firstBot.id, manual);
      yield* TestClock.adjust("1 second");
      const second = yield* runs.trigger(secondBot.id, manual);
      threads.get(second.threadId!)!.deleted = true;

      const secondWithDeletedThread = { ...second, threadState: "deleted" };
      expect(yield* runs.listRunning()).toEqual([
        secondWithDeletedThread,
        { ...first, threadState: "opened" },
      ]);

      yield* runs.finish(first.id, "Completed");
      const snapshots = yield* Queue.unbounded<readonly BotRun[]>();
      yield* runs.subscribe().pipe(
        Stream.mapEffect(() => runs.listRunning()),
        Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* endThread(first.threadId!, "completed");
      expect(yield* Queue.take(snapshots)).toEqual([secondWithDeletedThread]);
      expect(yield* runs.listRunning()).toEqual([secondWithDeletedThread]);

      yield* endThread(second.threadId!, "failed");
      expect(yield* Queue.take(snapshots)).toEqual([]);
      expect(yield* runs.listRunning()).toEqual([]);
    }),
  ),
);

it.effect.each([false, true])(
  "S5 judges the 5-second finish grace window (finish at 4 seconds: %s)",
  (finish) =>
    withFixture(({ endThread }) =>
      Effect.gen(function* () {
        const bot = yield* BotRegistry.use((registry) =>
          registry.create({ from: probe }, { kind: "user" }),
        );
        const runs = yield* BotRunService;
        const run = yield* runs.trigger(bot.id, manual);
        const ended = yield* terminal(runs, run.id);
        yield* endThread(run.threadId!, "completed");
        yield* TestClock.adjust("4 seconds");
        expect((yield* runs.get(run.id)).outcome).toEqual({ status: "running" });
        if (finish) {
          yield* runs.finish(run.id, "In time");
        } else {
          yield* TestClock.adjust("1 second");
        }
        yield* Fiber.join(ended);
        expect((yield* (yield* TopicBus).readRunEnded(run.id))?.payload).toMatchObject({
          runId: run.id,
          outcome: { status: finish ? "succeeded" : "silent_failure" },
        });
        expect((yield* runs.get(run.id)).outcome).toEqual(
          finish ? { status: "succeeded", summary: "In time" } : { status: "silent_failure" },
        );
      }),
    ),
);

it.effect(
  "ADR 0011 converges a delegated task run skipping optional runFinish within 3 seconds",
  () =>
    withFixture(
      ({ endThread }) =>
        Effect.gen(function* () {
          const bot = yield* BotRegistry.use((registry) =>
            registry.create({ from: probe }, { kind: "user" }),
          );
          const runs = yield* BotRunService;
          const run = yield* runs.trigger(bot.id, {
            kind: "agent",
            threadId: ThreadId.make("requester-thread"),
            mailId: "mail-fast-finish",
            rootTaskId: "mail-fast-finish",
          });
          const ended = yield* terminal(runs, run.id);
          yield* endThread(run.threadId!, "completed");
          yield* TestClock.adjust("2 seconds");
          expect((yield* runs.get(run.id)).outcome).toEqual({ status: "running" });
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(ended);
          expect((yield* runs.get(run.id)).outcome).toEqual({ status: "silent_failure" });
        }),
      true,
    ),
);

it.effect.each(["failed", "interrupted", "cancelled", "rolled_back"] as const)(
  "S6 treats %s as errored even when finish has arrived",
  (status) =>
    withFixture(({ endThread }) =>
      Effect.gen(function* () {
        const bot = yield* BotRegistry.use((registry) =>
          registry.create({ from: probe }, { kind: "user" }),
        );
        const runs = yield* BotRunService;
        const run = yield* runs.trigger(bot.id, manual);
        yield* runs.finish(run.id, "Submitted before the failure");
        const ended = yield* terminal(runs, run.id);
        const reason = status === "failed" ? "Provider rejected the prompt" : undefined;
        yield* endThread(run.threadId!, status, reason);
        yield* Fiber.join(ended);
        expect((yield* (yield* TopicBus).readRunEnded(run.id))?.payload).toMatchObject({
          runId: run.id,
          outcome: { status: "errored" },
        });
        expect((yield* runs.get(run.id)).outcome).toEqual({
          status: "errored",
          reason: reason ?? `Thread: ${status}`,
        });
      }),
    ),
);

it.effect("DD-920 S1 queues distinct decisions while busy and resumes only their author", () =>
  withFixture(({ endThread, launches, opened }) =>
    Effect.gen(function* () {
      const registry = yield* BotRegistry;
      const runs = yield* BotRunService;
      const desk = yield* BuiltInDesk;
      const bus = yield* TopicBus;
      const create = (name: string) =>
        registry.create(
          {
            name,
            from: { kind: "manual", prompt: "Check" },
            topicSubscriptions: [{ topic: "refresh.inbox.decided" }],
          },
          { kind: "user" },
        );
      const author = yield* create("Owner");
      const observer = yield* create("Observer");
      yield* registry.setEnabled(author.id, true);
      yield* registry.setEnabled(observer.id, true);
      const first = yield* runs.trigger(author.id, manual);
      yield* Queue.take(opened);
      const source = { kind: "bot_run", botId: author.id, botRunId: first.id } as const;
      const propose = (title: string) =>
        bus.emit(source, {
          topic: "refresh.inbox",
          payload: { title, detail: "Details", basis: "Reviewed", proposedAction: "Proceed" },
        });
      const escalation = {
        topic: "refresh.inbox",
        dedupeScope: "bot",
        dedupeKey: "stall",
        payload: {
          title: "Stalled",
          detail: "Details",
          basis: "Reviewed",
          proposedAction: "Review",
        },
      } as const;
      const original = yield* bus.emit(source, escalation);
      const a = yield* desk.decide((yield* propose("One")).message.id, { kind: "adopted" });
      const b = yield* desk.decide((yield* propose("Two")).message.id, {
        kind: "rejected",
        reason: "Wait",
        reasonCode: "wrong_timing",
      });
      const finish = (run: BotRun) =>
        Effect.gen(function* () {
          yield* runs.finish(run.id, "done");
          yield* endThread(run.threadId!, "completed");
          yield* runs.awaitOutcome(run.id);
        });
      yield* TestClock.adjust("2 seconds");
      expect(launches).toHaveLength(1);
      yield* finish(first);
      yield* Queue.take(opened);
      const [second] = yield* runs.listForBot(author.id, page);
      expect(second?.trigger).toMatchObject({ kind: "topic", topic: "refresh.inbox.decided" });
      expect(second?.coalescedCount).toBe(2);
      const { input } = yield* runs.start(second!.id);
      const events = input!.split("\n").filter((line) => line.startsWith("{"));
      expect(events.map((line) => JSON.parse(line))).toEqual([a, b]);
      const retry = { ...source, botRunId: second!.id };
      expect(yield* bus.emit(retry, escalation)).toEqual({
        message: original.message,
        duplicate: true,
      });
      expect(
        (yield* bus.emit(retry, {
          topic: escalation.topic,
          payload: escalation.payload,
          dedupeKey: "stall",
        })).duplicate,
      ).toBe(false);
      yield* finish(second!);
      yield* TestClock.adjust("31 seconds");
      expect(launches).toHaveLength(2);
      expect(yield* runs.listForBot(observer.id, page)).toHaveLength(0);
    }),
  ),
);

it.effect(
  "DD-920 S2 S3 coalesces overlapping rules, restores pending work and honors unsubscribe",
  () =>
    withFixture(({ stop, open, launches, opened }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const bus = yield* TopicBus;
        const bot = yield* registry.create(
          {
            name: "Listener",
            from: { kind: "manual", prompt: "Check" },
            topicSubscriptions: [{ topic: "vos.*" }, { topic: "vos.signal" }],
          },
          { kind: "user" },
        );
        const emit = (n: number) =>
          bus.emit({ kind: "user" }, { topic: "vos.signal", payload: { n } });
        yield* emit(0);
        yield* registry.setEnabled(bot.id, true);
        yield* TestClock.adjust("2 seconds");
        expect(launches).toHaveLength(0);
        const exact = { topic: "vos.signal" };
        const wildcard = { topic: "vos.*" };
        yield* registry.update(bot.id, { topicSubscriptions: [exact] });
        yield* emit(-1);
        yield* TestClock.adjust("500 millis");
        yield* registry.update(bot.id, { topicSubscriptions: [exact, wildcard] });
        yield* registry.update(bot.id, { topicSubscriptions: [wildcard] });
        yield* TestClock.adjust("1 second");
        expect(yield* (yield* BotRunService).listForBot(bot.id, page)).toHaveLength(0);
        yield* registry.update(bot.id, { topicSubscriptions: [exact, wildcard] });
        yield* emit(1);
        yield* TestClock.adjust("900 millis");
        const latest = yield* emit(2);
        expect((yield* emit(2)).duplicate).toBe(true);
        yield* TestClock.adjust("99 millis");
        expect(launches).toHaveLength(0);
        yield* stop;
        const restarted = yield* open();
        yield* Effect.gen(function* () {
          const runs = yield* BotRunService;
          const reg = yield* BotRegistry;
          const events = yield* TopicBus;
          yield* TestClock.adjust("1 millis");
          yield* Queue.take(opened);
          const [run] = yield* runs.listForBot(bot.id, page);
          expect(run?.trigger).toEqual({
            kind: "topic",
            topic: "vos.signal",
            messageId: latest.message.id,
            seq: latest.message.seq,
          });
          expect(run?.input).toEqual('{"n":2}');
          expect((yield* reg.update(bot.id, { name: "Renamed" })).topicSubscriptions).toHaveLength(
            2,
          );
          yield* events.emit({ kind: "user" }, { topic: "vos.signal", payload: { n: 3 } });
          yield* TestClock.adjust("1 second");
          expect(
            (yield* reg.update(bot.id, { topicSubscriptions: [] })).topicSubscriptions,
          ).toEqual([]);
          yield* TestClock.adjust("61 minutes");
          expect(launches).toHaveLength(1);
          expect((yield* events.readRunEnded(run!.id))?.payload).toMatchObject({
            runId: run!.id,
            outcome: { status: "timed_out" },
          });
        }).pipe(Effect.provide(restarted.context));
      }),
    ),
);

it.effect("DD-991 unsubscribing or disabling drops topic wakes already queued behind a Run", () =>
  withFixture(({ endThread, launches, opened }) =>
    Effect.gen(function* () {
      const registry = yield* BotRegistry;
      const runs = yield* BotRunService;
      const bus = yield* TopicBus;
      const sql = yield* BotDatabase;
      const topicSubscriptions = [{ topic: "vos.signal" }];
      const bot = yield* registry.create(
        { name: "Listener", from: { kind: "manual", prompt: "Check" }, topicSubscriptions },
        { kind: "user" },
      );
      yield* registry.setEnabled(bot.id, true);
      const run = yield* runs.trigger(bot.id, manual);
      yield* Queue.take(opened);
      const queueEvent = (n: number) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(0);
          yield* bus.emit({ kind: "user" }, { topic: "vos.signal", payload: { n } });
          yield* TestClock.adjust("2 seconds");
          expect(yield* sql`SELECT 1 FROM bot_wake_queue WHERE state = 'queued'`).toHaveLength(1);
        });
      yield* queueEvent(1);
      yield* registry.update(bot.id, { topicSubscriptions: [] });
      yield* registry.update(bot.id, { topicSubscriptions });
      yield* queueEvent(2);
      yield* registry.setEnabled(bot.id, false);
      yield* registry.setEnabled(bot.id, true);
      yield* runs.finish(run.id, "done");
      yield* endThread(run.threadId!, "completed");
      yield* runs.awaitOutcome(run.id);
      yield* TestClock.adjust("2 minutes");
      expect(launches).toHaveLength(1);
    }),
  ),
);

const mailTrigger = (mailId: string) =>
  ({ kind: "agent", threadId: ThreadId.make("sender"), mailId }) as const;

it.effect("DD-1013 delegated tasks get their own Run; topics still merge", () =>
  withFixture(
    ({ endThread, launches, opened }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const bus = yield* TopicBus;
        const bot = yield* registry.create(
          {
            name: "Listener",
            from: { kind: "manual", prompt: "Check" },
            topicSubscriptions: [{ topic: "vos.*" }],
          },
          { kind: "user" },
        );
        yield* registry.setEnabled(bot.id, true);
        yield* TestClock.adjust(0);
        const running = Effect.gen(function* () {
          const threadId = yield* Queue.take(opened);
          return (yield* runs.listForBot(bot.id, page)).find((run) => run.threadId === threadId)!;
        });
        const complete = (run: BotRun) =>
          Effect.gen(function* () {
            yield* runs.finish(run.id, "done");
            yield* endThread(run.threadId!, "completed");
            yield* runs.awaitOutcome(run.id);
          });
        for (const id of ["mail-1", "mail-2"])
          yield* runs.requestWake({
            botId: bot.id,
            trigger: mailTrigger(id),
            input: `body of ${id}`,
            dedupeKey: `mail:${id}`,
          });
        for (const name of ["a", "b", "c"])
          yield* bus.emit({ kind: "user" }, { topic: `vos.${name}`, payload: { from: name } });
        yield* TestClock.adjust("10 seconds");
        for (const id of ["mail-1", "mail-2"]) {
          const run = yield* running;
          expect(run).toMatchObject({
            trigger: mailTrigger(id),
            input: `body of ${id}`,
          });
          // A private Run is not a claim, so it gains no tool approvals.
          expect(isClaimToolApproved(run.threadId!, "refresh_bots", { action: "runFinish" })).toBe(
            false,
          );
          yield* complete(run);
        }
        yield* TestClock.adjust("5 seconds");
        const topics = yield* running;
        expect(topics.coalescedCount).toBe(3);
        for (const name of ["a", "b", "c"])
          expect(topics.input).toContain(`topic vos.${name}\n{"from":"${name}"}`);
        yield* complete(topics);
        yield* TestClock.adjust("2 minutes");
        expect(launches).toHaveLength(3);
      }),
    true,
    5_000,
  ),
);

it.effect("DD-1013 tasks arriving with a topic keep their own lineage and Task Report", () =>
  withFixture(
    ({ endThread, opened }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const bus = yield* TopicBus;
        const sql = yield* BotDatabase;
        const reports: TaskReport[] = [];
        const deliver = (receipt: DelegatedTaskReceipt) =>
          Effect.sync(() => {
            reports.push(receipt.report);
            return deliveryOk;
          });
        const mail = makeDelegatedTasks({
          sql,
          runs,
          bus,
          wake: yield* PubSub.unbounded<BotId>(),
          lastAssistantText: () => Effect.undefined,
          delivery: { group: deliver, thread: deliver, run: deliver },
        });
        const create = Effect.fnUntraced(function* (name: string, topics: readonly string[] = []) {
          const bot = yield* registry.create(
            {
              name,
              from: { kind: "manual", prompt: "Check" },
              topicSubscriptions: topics.map((topic) => ({ topic })),
            },
            { kind: "user" },
          );
          yield* registry.setEnabled(bot.id, true);
          return bot;
        });
        const requester = yield* create("Requester");
        const executor = yield* create("Executor", ["vos.signal"]);
        const helper = yield* create("Helper");
        const caller = yield* runs.trigger(requester.id, manual);
        expect(yield* Queue.take(opened)).toBe(caller.threadId);
        yield* TestClock.adjust(0);
        const complete = (run: BotRun, summary: string) =>
          Effect.gen(function* () {
            yield* runs.finish(run.id, summary);
            yield* endThread(run.threadId!, "completed");
            yield* runs.awaitOutcome(run.id);
            yield* mail.onRunEnded(run.id);
          });
        const running = (botId: BotId) =>
          Effect.gen(function* () {
            const threadId = yield* Queue.take(opened);
            return (yield* runs.listForBot(botId, page)).find((run) => run.threadId === threadId)!;
          });

        yield* bus.emit({ kind: "user" }, { topic: "vos.signal", payload: { n: 1 } });
        yield* TestClock.adjust("1 second");
        const tasks = yield* Effect.forEach(["first", "second"], (text) =>
          mail.send(caller.threadId!, { toBotId: executor.id, text }),
        );
        expect(yield* runs.listForBot(executor.id, page)).toHaveLength(0);
        yield* TestClock.adjust("5 seconds");

        const topicRun = yield* running(executor.id);
        expect(topicRun).toMatchObject({ trigger: { kind: "topic" } });
        yield* complete(topicRun, "topic handled");
        expect(reports).toEqual([]);

        for (const [index, task] of tasks.entries()) {
          const run = yield* running(executor.id);
          expect(run.id).toBe(task.runId);
          expect(run.trigger).toMatchObject({ kind: "agent", mailId: task.taskId });
          const nested = yield* mail.send(run.threadId!, { toBotId: helper.id, text: "nested" });
          expect(
            yield* sql`
              SELECT root_task_id, parent_task_id FROM delegated_tasks WHERE id = ${nested.taskId}
            `,
          ).toEqual([{ root_task_id: task.taskId, parent_task_id: task.taskId }]);
          yield* complete(yield* running(helper.id), `nested ${index}`);
          yield* complete(run, `task ${index}`);
          expect(reports.splice(0)).toMatchObject([
            { taskId: nested.taskId, parentTaskId: task.taskId, summary: `nested ${index}` },
            {
              taskId: task.taskId,
              rootTaskId: task.taskId,
              parentTaskId: null,
              executorRunId: run.id,
              summary: `task ${index}`,
            },
          ]);
        }
        expect(yield* runs.listForBot(executor.id, page)).toHaveLength(3);
      }),
    true,
    5_000,
  ),
);

it.effect("DD-991 background wakes wait for the user's conversation turn", () =>
  withFixture(
    ({ endThread, launches, opened, threads }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const botSql = yield* BotDatabase;
        const bot = yield* registry.create(
          { name: "Chatty", from: { kind: "manual", prompt: "Check" } },
          { kind: "user" },
        );
        yield* registry.setEnabled(bot.id, true);
        const conversation = ThreadId.make("conversation");
        const now = yield* DateTime.now;
        threads.set(conversation, {
          projection: {
            thread: {
              id: conversation,
              projectId: ProjectId.make(`bot:${bot.id}`),
              deletedAt: null,
            },
            runs: [
              {
                id: RunId.make("chat"),
                ordinal: 1,
                threadId: conversation,
                status: "running",
                requestedAt: now,
              },
            ],
            messages: [],
          } as unknown as OrchestrationV2ThreadProjection,
          events: yield* Queue.unbounded<OrchestrationV2StoredEvent>(),
          error: null,
          deleted: false,
        });
        yield* botSql`UPDATE bots SET conversation_thread_id = ${conversation} WHERE id = ${bot.id}`;
        const wake = (id: string) =>
          runs.requestWake({
            botId: bot.id,
            trigger: mailTrigger(id),
            input: id,
            dedupeKey: `mail:${id}`,
          });
        yield* wake("held");
        yield* TestClock.adjust("1 minute");
        expect(launches).toHaveLength(0);
        // The user's own trigger does not wait behind the queued wake.
        const own = yield* runs.trigger(bot.id, manual);
        expect(yield* Queue.take(opened)).toBe(own.threadId);
        yield* runs.finish(own.id, "done");
        yield* endThread(own.threadId!, "completed");
        yield* runs.awaitOutcome(own.id);
        yield* TestClock.adjust("1 minute");
        expect(launches).toHaveLength(1);
        yield* endThread(conversation, "completed");
        yield* TestClock.adjust("10 seconds");
        yield* Queue.take(opened);
        expect((yield* runs.listForBot(bot.id, page)).map((run) => run.trigger)).toContainEqual(
          mailTrigger("held"),
        );
      }),
    true,
  ),
);

it.effect("DD-991 the hourly breaker survives a restart and only a reset clears it", () =>
  withFixture(
    ({ endThread, launches, open, opened, stop }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const bot = yield* registry.create(
          { name: "Busy", from: { kind: "manual", prompt: "Check" } },
          { kind: "user" },
        );
        yield* registry.update(bot.id, { maxRunsPerHour: 2 });
        yield* registry.setEnabled(bot.id, true);
        const wake = (service: BotRunService["Service"], id: string) =>
          service.requestWake({
            botId: bot.id,
            trigger: mailTrigger(id),
            input: id,
            dedupeKey: `mail:${id}`,
          });
        const complete = (service: BotRunService["Service"], run: BotRun) =>
          Effect.gen(function* () {
            yield* service.finish(run.id, "done");
            yield* endThread(run.threadId!, "completed");
            yield* service.awaitOutcome(run.id);
          });
        const latest = (service: BotRunService["Service"]) =>
          service.listForBot(bot.id, page).pipe(Effect.map((all) => all[0]!));
        for (const id of ["one", "two"]) {
          yield* wake(runs, id);
          yield* Queue.take(opened);
          yield* complete(runs, yield* latest(runs));
          yield* TestClock.adjust("1 second");
        }
        yield* wake(runs, "three");
        yield* wake(runs, "four");
        yield* TestClock.adjust("1 minute");
        expect(launches).toHaveLength(2);
        expect((yield* registry.get(bot.id)).wakeBreaker?.trippedAt).toBeTruthy();
        const alerts = yield* (yield* TopicBus).read("refresh.inbox", page);
        expect(alerts).toHaveLength(1);
        yield* stop;

        const restarted = yield* open();
        yield* Effect.gen(function* () {
          const again = yield* BotRunService;
          const reg = yield* BotRegistry;
          // Waiting out the window is not enough; the trip needs an explicit reset.
          yield* TestClock.adjust("2 hours");
          expect(launches).toHaveLength(2);
          expect((yield* reg.get(bot.id)).wakeBreaker?.trippedAt).toBeTruthy();
          const own = yield* again.trigger(bot.id, manual);
          yield* Queue.take(opened);
          yield* complete(again, own);
          yield* TestClock.adjust("1 second");
          yield* again.resetWakeBreaker(bot.id);
          yield* TestClock.adjust("1 second");
          yield* Queue.take(opened);
          expect((yield* reg.get(bot.id)).wakeBreaker?.trippedAt).toBeFalsy();
          expect(yield* latest(again)).toMatchObject({ trigger: mailTrigger("three") });
          expect(launches).toHaveLength(4);
          expect(yield* (yield* TopicBus).read("refresh.inbox", page)).toHaveLength(1);
        }).pipe(Effect.provide(restarted.context));
      }),
    true,
  ),
);

it.effect("DD-920 S4 publishes one terminal event and rejects cyclic subscriptions", () =>
  withFixture(({ endThread, opened }) =>
    Effect.gen(function* () {
      const registry = yield* BotRegistry;
      const runs = yield* BotRunService;
      const bus = yield* TopicBus;
      const create = (name: string) =>
        registry.create({ name, from: { kind: "manual", prompt: "Check" } }, { kind: "user" });
      const worker = yield* create("Worker");
      const lead = yield* create("Lead");
      const topic = "refresh.bot.run.ended";
      yield* registry.update(lead.id, { topicSubscriptions: [{ topic, sourceBotId: worker.id }] });
      for (const rule of [
        { topic },
        { topic, sourceBotId: worker.id },
        { topic, sourceBotId: lead.id },
        { topic: "refresh.*" },
      ]) {
        expect(
          yield* Effect.flip(registry.update(worker.id, { topicSubscriptions: [rule] })),
        ).toMatchObject({ _tag: "BotValidationError" });
      }
      yield* registry.setEnabled(lead.id, true);
      const run = yield* runs.trigger(worker.id, manual);
      expect(yield* Queue.take(opened)).toBe(run.threadId);
      yield* runs.finish(run.id, "done");
      yield* runs.finish(run.id, "duplicate");
      yield* endThread(run.threadId!, "completed");
      const done = yield* runs.awaitOutcome(run.id);
      const event = yield* bus.readRunEnded(run.id);
      expect(event).toMatchObject({
        source: { kind: "host" },
        dedupeKey: run.id,
        payload: { botId: worker.id, runId: run.id, outcome: done.outcome, endedAt: done.endedAt },
      });
      expect(yield* bus.read(topic, page)).toEqual([event]);
      yield* TestClock.adjust("1 second");
      const threadId = yield* Queue.take(opened);
      expect(yield* runs.listForBot(lead.id, page)).toMatchObject([
        { threadId, trigger: { kind: "topic", messageId: event!.id } },
      ]);
    }),
  ),
);

const smallGate = {
  model: { instanceId: ProviderInstanceId.make("codex"), model: "small" },
  prompt: "Classify pending items",
};

it.effect("DD-921 reserves a Run before probing and launches only with a focused brief", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ gate, launches, opened, scan }) =>
        Effect.gen(function* () {
          const runs = yield* BotRunService;
          const registry = yield* BotRegistry;
          const { bot, schedule } = yield* dailySchedule({
            precheck: { probeId: "demo:pending" },
            gate: smallGate,
          });
          let work = false;
          yield* runs.registerProbe("demo", bot.id, "pending", async () =>
            work ? { hasWork: true, signal: "item 17" } : { hasWork: false, reason: "empty" },
          );
          const tick = Effect.fnUntraced(function* (day: number) {
            yield* TestClock.setTime(Date.parse(scheduleDay(day, 3)));
            yield* scan();
            yield* TestClock.adjust(0);
          });
          yield* tick(9);
          const [first] = yield* runs.listForBot(bot.id, page);
          expect(first).toMatchObject({
            threadId: null,
            threadState: "not_started",
            outputCount: 0,
            endedAt: scheduleDay(9, 3),
            outcome: { status: "skipped_precheck", reason: "empty" },
          });
          expect(yield* (yield* TopicBus).readRunEnded(first!.id)).toBeUndefined();
          expect(gate.calls).toHaveLength(0);
          expect(yield* runs.listRunning()).toEqual([]);
          expect((yield* registry.list())[0]!.schedules[0]?.lastResult).toMatchObject({
            runId: first!.id,
            status: "skipped_precheck",
            reason: "empty",
          });
          work = true;
          yield* tick(10);
          const gated = (yield* runs.listForBot(bot.id, page))[0];
          expect(gated).toMatchObject({
            threadId: null,
            outcome: { status: "skipped_gate" },
          });
          expect(yield* (yield* TopicBus).readRunEnded(gated!.id)).toBeUndefined();
          expect(gate.calls).toHaveLength(1);
          const sql = yield* BotDatabase;
          yield* sql`UPDATE bot_runs SET started_at = ${first!.startedAt} WHERE id = ${gated!.id}`;
          const tied = yield* runs.listForBot(bot.id, page);
          const cursor = { before: tied[0]!.startedAt, beforeId: tied[0]!.id, limit: 1 };
          expect(yield* runs.listForBot(bot.id, cursor)).toEqual([tied[1]]);
          const checks = { filter: "precheck", scheduleId: schedule.id, limit: 1 } as const;
          expect(yield* runs.listForBot(bot.id, checks)).toEqual([first]);
          expect(gate.calls[0]).toContain("item 17");
          expect(launches).toHaveLength(0);
          gate.text = '{"shouldWake":true,"focusedBrief":"Review #17"}';
          yield* tick(11);
          yield* Queue.take(opened);
          expect(launches).toHaveLength(1);
          const runPrompt = yield* providerPrompt(launches[0]!);
          expect(runPrompt).toContain(voice.run);
          expect(runPrompt).toContain("Daily check\n\nReview #17");
          expect(runPrompt).not.toContain("Check status");
          expect((yield* registry.list())[0]!.schedules[0]?.id).toBe(schedule.id);
        }),
      ),
    ),
  ),
);

it.effect(
  "DD-921 backs off malformed gate replies for 1, 2 and 4 occurrences and resets on a valid veto",
  () =>
    beforeDue().pipe(
      Effect.andThen(
        withFixture(({ gate, launches, scan }) =>
          Effect.gen(function* () {
            const { bot } = yield* dailySchedule({ gate: smallGate });
            const runs = yield* BotRunService;
            gate.text = '{"shouldWake":true,"focusedBrief":" "}';
            for (const [offset, expected] of [1, 1, 2, 2, 2, 3, 3, 3, 3, 3, 4, 5, 5, 6].entries()) {
              if (offset === 10) gate.text = '{"shouldWake":false}';
              if (offset === 11) gate.text = "not JSON";
              yield* TestClock.setTime(Date.parse(scheduleDay(9 + offset, 3)));
              yield* scan();
              yield* TestClock.adjust(0);
              expect(gate.calls).toHaveLength(expected);
              expect((yield* runs.listForBot(bot.id, page))[0]?.outcome.status).toBe(
                "skipped_gate",
              );
            }
            expect(launches).toHaveLength(0);
          }),
        ),
      ),
    ),
);

it.effect("DD-921 aborts a slow probe, never launches late and keeps manual runs independent", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ gate, launches, scan }) =>
        Effect.gen(function* () {
          const { bot } = yield* dailySchedule({
            precheck: { probeId: "demo:slow", timeoutSeconds: 1 },
            gate: smallGate,
          });
          const runs = yield* BotRunService;
          const late = Promise.withResolvers<{ hasWork: true; signal: string }>();
          let aborted = false;
          yield* runs.registerProbe("demo", bot.id, "slow", (_, signal) => {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
            return late.promise;
          });
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
          yield* scan();
          yield* TestClock.adjust(0);
          expect(yield* runs.listRunning()).toHaveLength(1);
          yield* TestClock.adjust(1000);
          late.resolve({ hasWork: true, signal: "late" });
          yield* TestClock.adjust(0);
          expect(aborted).toBe(true);
          expect((yield* runs.listForBot(bot.id, page))[0]).toMatchObject({
            threadId: null,
            outcome: { status: "errored" },
          });
          expect(launches).toHaveLength(0);
          yield* runs.trigger(bot.id, manual);
          expect(launches).toHaveLength(1);
          const runPrompt = yield* providerPrompt(launches[0]!);
          expect(runPrompt).toContain(voice.run);
          expect(runPrompt).not.toContain("Check status");
          expect(gate.calls).toEqual([]);
        }),
      ),
    ),
  ),
);

it.effect("DD-921 upgrades legacy Run history and keeps the running uniqueness index", () =>
  withFixture(({ open, stop }) =>
    Effect.gen(function* () {
      const registry = yield* BotRegistry;
      const bot = yield* registry.create(
        { name: "Legacy", from: { kind: "manual", prompt: "Manual" } },
        { kind: "user" },
      );
      const sql = yield* BotDatabase;
      yield* sql`ALTER TABLE bot_wake_queue DROP COLUMN probe_checkpoint_json`;
      yield* sql`DROP TABLE bot_runs`;
      yield* sql`CREATE TABLE bot_runs (id TEXT PRIMARY KEY,bot_id TEXT,trigger_json TEXT,started_at TEXT,ended_at TEXT,status TEXT,finish_summary TEXT)`;
      yield* sql`INSERT INTO bot_runs VALUES ('old',${bot.id},'{"kind":"manual","by":"user"}','2026-01-01T00:00:00.000Z','2026-01-01T00:01:00.000Z','succeeded','kept')`;
      yield* stop;
      const restarted = yield* open();
      yield* Effect.gen(function* () {
        const runs = yield* BotRunService;
        const upgraded = yield* BotDatabase;
        const wakeColumns = yield* upgraded<{ name: string }>`PRAGMA table_info(bot_wake_queue)`;
        expect(wakeColumns.map(({ name }) => name)).toContain("probe_checkpoint_json");
        expect((yield* runs.listForBot(bot.id, page))[0]?.outcome).toEqual({
          status: "succeeded",
          summary: "kept",
        });
        yield* runs.trigger(bot.id, manual);
        expect(yield* Effect.flip(runs.trigger(bot.id, manual))).toMatchObject({
          _tag: "BotBusyError",
        });
      }).pipe(Effect.provide(restarted.context));
    }),
  ),
);
it.effect.each(["default", "auto", "antigravity-default"])(
  "DD-921 rejects implicit gate model %s as errored with clear guidance and no backoff",
  (model) =>
    beforeDue().pipe(
      Effect.andThen(
        withFixture(({ gate, launches, scan }) =>
          Effect.gen(function* () {
            const { bot } = yield* dailySchedule({
              gate: { ...smallGate, model: { instanceId: ProviderInstanceId.make("pi"), model } },
            });
            gate.text = '{"shouldWake":true,"focusedBrief":"Review #17"}';
            const runs = yield* BotRunService;
            yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
            yield* scan();
            yield* TestClock.adjust(0);
            expect(gate.calls).toHaveLength(0);
            expect(launches).toHaveLength(0);
            expect((yield* runs.listForBot(bot.id, page))[0]?.outcome).toEqual({
              status: "errored",
              reason: "Gate 模型需与主模型不同",
            });
          }),
        ),
      ),
    ),
);

it.effect("DD-921 withholds quoted credentials from history, gate input and the main thread", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ gate, launches, scan }) =>
        Effect.gen(function* () {
          const { bot } = yield* dailySchedule({
            gate: smallGate,
            precheck: { probeId: "demo:items" },
          });
          const runs = yield* BotRunService;
          const credential = '{"password":"fixture-only"}';
          let signal = "public";
          yield* runs.registerProbe("demo", bot.id, "items", async () => ({
            hasWork: true,
            signal,
          }));
          gate.text = '{"shouldWake":false,"reason":"{\\"password\\":\\"fixture-only\\"}"}';
          const tick = Effect.fnUntraced(function* (day: number) {
            yield* TestClock.setTime(Date.parse(scheduleDay(day, 3)));
            yield* scan();
            yield* TestClock.adjust(0);
          });
          yield* tick(9);
          expect((yield* runs.listForBot(bot.id, page))[0]?.outcome).toEqual({
            status: "skipped_gate",
            reason: "No action needed.",
          });
          signal = credential;
          yield* tick(10);
          expect(gate.calls).toHaveLength(1);
          expect((yield* runs.listForBot(bot.id, page))[0]?.outcome.status).toBe("errored");
          signal = "public";
          gate.text =
            '{"shouldWake":true,"focusedBrief":"{\\"access_token\\":\\"fixture-only\\"}"}';
          yield* tick(11);
          expect((yield* runs.listForBot(bot.id, page))[0]?.outcome.status).toBe("skipped_gate");
          expect(launches).toHaveLength(0);
        }),
      ),
    ),
  ),
);

const tickPool = Effect.fnUntraced(function* (
  runs: BotRunService["Service"],
  bot: { id: BotRun["botId"] },
  scan: () => Effect.Effect<void>,
) {
  const settled = yield* runs.subscribe(bot.id).pipe(
    Stream.filter(
      (run) =>
        run.botId === bot.id &&
        (run.outcome.status !== "running" ||
          run.modelAttempts?.some((a) => a.phase === "run" && a.status === "started") === true),
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
  yield* scan();
  yield* TestClock.adjust(0);
  yield* Fiber.join(settled);
});

it.effect(
  "keeps ordered gate and Run choices on one scheduled Run and persists the projection",
  () =>
    beforeDue().pipe(
      Effect.andThen(
        withFixture(({ available, gate, launches, scan }) =>
          Effect.gen(function* () {
            const registry = yield* BotRegistry;
            const runs = yield* BotRunService;
            available.set("codex", ["large", "small"]);
            available.set("spent", ["small", "large"]);
            const member = (id: string, model: string, instance = "codex", enabled = true) => ({
              id,
              enabled,
              selection: { instanceId: ProviderInstanceId.make(instance), model },
            });
            const { bot } = yield* dailySchedule({ gate: smallGate });
            const brain = [
              member("off", "unused", "codex", false),
              member("old", "missing"),
              member("big", "large"),
            ];
            const small = [member("limited", "small", "spent"), member("fast", "small")];
            const modelPools = { runRole: "brain", brain, small } as const;
            const saved = yield* registry.update(bot.id, { modelPools });
            expect(saved.modelSelection.model).toBe("missing");
            expect((yield* registry.list())[0]?.modelPools).toEqual(modelPools);
            for (const invalid of [
              { ...modelPools, small: [] },
              { ...modelPools, brain: small },
              { ...modelPools, brain: [member("alias", "small-alias")] },
              { ...modelPools, brain: [...brain, member("dupe", "large")] },
            ]) {
              expect(
                (yield* Effect.result(registry.update(bot.id, { modelPools: invalid })))._tag,
              ).toBe("Failure");
            }
            gate.text = '{"shouldWake":true,"focusedBrief":"due"}';
            yield* tickPool(runs, bot, scan);
            expect(gate.calls).toHaveLength(1);
            expect(launches).toHaveLength(1);
            expect(yield* runs.listForBot(bot.id, page)).toMatchObject([
              {
                modelAttempts: [
                  { phase: "gate", memberId: "limited", reason: "quota_exhausted" },
                  { phase: "gate", memberId: "fast", status: "started" },
                  { phase: "run", memberId: "old", reason: "model_unavailable" },
                  { phase: "run", memberId: "big", status: "started" },
                ],
              },
            ]);
          }),
        ),
      ),
    ),
);

it.effect("keeps worker gates explicit and never replays an ambiguous launch failure", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ available, gate, launches, failLaunch, scan }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          available.set("codex", ["large", "small"]);
          const { bot } = yield* dailySchedule({ gate: smallGate });
          const small = ["medium", "high"].map((value) => ({
            id: value,
            enabled: true,
            selection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "large",
              options: [{ id: "reasoningEffort", value }],
            },
          }));
          const modelPools = { runRole: "small", brain: [], small } as const;
          yield* registry.update(bot.id, { modelPools });
          expect(
            (yield* Effect.result(
              registry.update(bot.id, {
                modelPools: {
                  ...modelPools,
                  small: [{ id: "conflict", enabled: true, selection: smallGate.model }],
                },
              }),
            ))._tag,
          ).toBe("Failure");
          gate.text = '{"shouldWake":true,"focusedBrief":"due"}';
          failLaunch.value = true;
          yield* tickPool(runs, bot, scan);
          expect(gate.calls).toHaveLength(1);
          expect(launches).toHaveLength(1);
          expect(yield* runs.listForBot(bot.id, page)).toMatchObject([
            {
              outcome: { status: "errored" },
              modelAttempts: [
                { phase: "run", role: "small", memberId: "medium", reason: "launch_failed" },
              ],
            },
          ]);
        }),
      ),
    ),
  ),
);
it.effect("exhausted gate skips once without an ended event or a Run launch", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ available, gate, launches, scan }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          available.set("codex", ["large"]);
          const { bot } = yield* dailySchedule({ gate: smallGate });
          const row = { id: "one", enabled: true, selection: smallGate.model };
          yield* registry.update(bot.id, {
            modelPools: {
              runRole: "brain",
              brain: [{ ...row, selection: { ...row.selection, model: "large" } }],
              small: [row],
            },
          });
          yield* tickPool(runs, bot, scan);
          const [run] = yield* runs.listForBot(bot.id, page);
          expect(run).toMatchObject({
            outcome: { status: "skipped_gate" },
            modelAttempts: [{ phase: "gate", reason: "model_unavailable" }],
          });
          expect(yield* (yield* TopicBus).readRunEnded(run!.id)).toBeUndefined();
          expect(launches).toHaveLength(0);
          expect(gate.calls).toHaveLength(0);
        }),
      ),
    ),
  ),
);

const commitmentDeadline = { kind: "deadline" } as const;

const finishCommitmentFixtureRun = Effect.fn("test.finishCommitmentFixtureRun")(function* (
  endThread: Effect.Success<ReturnType<typeof fixture>>["endThread"],
  run: BotRun,
) {
  const runs = yield* BotRunService;
  yield* runs.finish(run.id, "Checked the work");
  yield* endThread(run.threadId!, "completed");
  yield* runs.awaitOutcome(run.id);
});

const enabledBot = Effect.fn("test.enabledBot")(function* (name: string) {
  const registry = yield* BotRegistry;
  const bot = yield* registry.create(
    {
      name,
      allowedTopics: ["refresh.inbox"],
      from: { kind: "manual", prompt: "Check assigned work" },
    },
    { kind: "user" },
  );
  return yield* registry.setEnabled(bot.id, true);
});

it.effect("DD-928 rejects unusable wakes and publishes one terminal Inbox across restart", () =>
  withFixture(
    ({ open, opened, endThread, stop, context, runtimeModes, launches }) =>
      Effect.gen(function* () {
        const pending = yield* Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          const owner = yield* enabledBot("Owner");
          const peer = yield* enabledBot("Peer");
          yield* registry.update(peer.id, { topicSubscriptions: [{ topic: "demo.peer" }] });
          const origin = yield* runs.trigger(owner.id, manual);
          yield* Queue.take(opened);
          const thread = origin.threadId!;
          const home = launches.at(-1)!.cwd!;
          const fact = "Read invoices on the UTC clock";
          const privateFact = "Only Owner can see the ledger reconciliation memo";
          yield* promptMemory(
            home,
            `!memory ${JSON.stringify({ action: "remember", text: fact, locked: true })}`,
            true,
          );
          yield* promptMemory(home, '!memory {"action":"scope","ventures":["owner-only"]}', true);
          yield* promptMemory(
            home,
            `!memory ${JSON.stringify({ action: "remember", text: privateFact, locked: true })}`,
            true,
          );
          expect(
            yield* Effect.flip(
              runs.promise(thread, "Read peer result", { kind: "topic", topic: "demo.peer" }),
            ),
          ).toMatchObject({ _tag: "BotValidationError" });
          expect(yield* runs.listCommitments(thread)).toEqual([]);
          const [promise, duplicate] = yield* Effect.all(
            [
              runs.promise(thread, "Check whether the bill clears", commitmentDeadline),
              runs.promise(thread, "Check whether the bill clears", commitmentDeadline),
            ],
            { concurrency: 2 },
          );
          expect(duplicate).toEqual(promise);
          const sql = yield* BotDatabase;
          const assembleConversation = yield* ConversationPrompt.BotConversationPrompt;
          const direct = botConversationThreadId(owner.id, 1);
          const room = BotGroupId.make("commitment-privacy");
          const group = botGroupThreadId(room, owner.id, 1);
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* sql`INSERT INTO bot_thread_links(bot_id,thread_id,relation,at)
            VALUES(${owner.id},${direct},'conversation',${at})`;
          yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
            VALUES(${room},'Shared room','active',${at},${at})`;
          yield* sql`INSERT INTO bot_group_members(group_id,bot_id,thread_id,joined_at)
            VALUES(${room},${owner.id},${group},${at})`;
          const directContext = yield* assembleConversation({
            threadId: direct,
            ordinal: 1,
            providerThreadId: "pt-direct",
            latestCompactionItemId: null,
          });
          expect(directContext).toContain("openCommitments=1");
          expect(directContext).not.toContain(promise.criteria);
          expect(directContext).toContain(privateFact);
          const sharedContext = yield* assembleConversation({
            threadId: group,
            ordinal: 1,
            providerThreadId: "pt-group",
            latestCompactionItemId: null,
          });
          expect(sharedContext).toContain(fact);
          expect(sharedContext).not.toContain(privateFact);
          expect(sharedContext).not.toContain(promise.criteria);
          expect(sharedContext).not.toContain("openCommitments");
          const fulfilled = yield* runs.promise(
            thread,
            "Read the acknowledgement",
            commitmentDeadline,
          );
          const cancelled = yield* runs.promise(thread, "Send a status update", commitmentDeadline);
          yield* runs.settleCommitment(thread, fulfilled.id, {
            kind: "fulfilled",
            evidence: "Acknowledgement 12",
          });
          yield* runs.settleCommitment(thread, cancelled.id, {
            kind: "cancelled",
            reason: "Request withdrawn",
          });
          expect(
            yield* runs.settleCommitment(thread, fulfilled.id, {
              kind: "cancelled",
              reason: "Retry raced",
            }),
          ).toMatchObject({ status: "fulfilled", detail: "Acknowledgement 12" });
          const foreign = yield* runs.trigger(peer.id, manual);
          yield* Queue.take(opened);
          const wakePrompt = yield* providerPrompt(launches.at(-1)!);
          expect(wakePrompt).not.toContain(promise.criteria);
          expect(wakePrompt).not.toContain(fact);
          expect(wakePrompt).not.toContain(privateFact);
          expect(yield* runs.listCommitments(foreign.threadId!, promise.id)).toEqual([]);
          expect(
            yield* Effect.flip(
              runs.settleCommitment(foreign.threadId!, promise.id, {
                kind: "cancelled",
                reason: "Foreign mutation",
              }),
            ),
          ).toMatchObject({ _tag: "BotValidationError" });
          yield* finishCommitmentFixtureRun(endThread, foreign);
          yield* TestClock.adjust("45 minutes");
          expect(yield* Queue.size(opened)).toBe(0);
          yield* finishCommitmentFixtureRun(endThread, origin);
          const wake = yield* Queue.take(opened);
          expect(runtimeModes.get(wake)).toBe("approval-required");
          expect(
            isClaimToolApproved(wake, "refresh_bots", {
              action: "fulfill",
              input: promise.id,
            }),
          ).toBe(true);
          expect(
            isClaimToolApproved(wake, "refresh_bots", {
              action: "fulfill",
              input: fulfilled.id,
            }),
          ).toBe(false);
          const prompt = (yield* providerPrompt(launches.at(-1)!))!;
          expect(prompt).toContain("openCommitments=1");
          expect(prompt).toContain(fact);
          expect(prompt).not.toContain(privateFact);
          expect(prompt).not.toContain(promise.criteria);
          expect(prompt).not.toContain(fulfilled.criteria);
          expect(prompt).not.toContain(cancelled.criteria);
          const [run] = yield* runs.listRunning();
          expect(run?.threadId).toBe(wake);
          yield* finishCommitmentFixtureRun(endThread, run!);
          return { owner, promise, fulfilled, cancelled };
        }).pipe(Effect.provide(context));

        yield* stop;
        const restarted = yield* open();
        yield* Effect.gen(function* () {
          const runs = yield* BotRunService;
          const bus = yield* TopicBus;
          const desk = yield* BuiltInDesk;
          for (const expected of [2, 3]) {
            yield* TestClock.adjust("45 minutes");
            const wake = yield* Queue.take(opened);
            const [run] = yield* runs.listRunning();
            expect(run?.threadId).toBe(wake);
            expect(yield* runs.listCommitments(wake, pending.promise.id)).toMatchObject([
              { nudges: expected, status: "open" },
            ]);
            yield* finishCommitmentFixtureRun(endThread, run!);
          }
          const ready = yield* Deferred.make<void>();
          const inbox = yield* bus
            .subscribe("refresh.inbox", Deferred.succeed(ready, undefined).pipe(Effect.asVoid))
            .pipe(Stream.runHead, Effect.forkChild);
          yield* Deferred.await(ready);
          yield* TestClock.adjust("45 minutes");
          yield* Fiber.join(inbox);
          expect(yield* bus.read("refresh.activity", page)).toHaveLength(3);
          const rows = yield* bus.read("refresh.inbox", page);
          expect(rows).toMatchObject([{ payload: { basis: pending.promise.id } }]);
          const inspect = yield* runs.trigger(pending.owner.id, manual);
          yield* Queue.take(opened);
          const wakePrompt = yield* providerPrompt(launches.at(-1)!);
          expect(wakePrompt).toContain("pendingInbox=1");
          expect(wakePrompt).not.toContain(pending.promise.criteria);
          yield* finishCommitmentFixtureRun(endThread, inspect);
          yield* desk.decide(rows[0]!.id, { kind: "rejected", reason: "Handle manually" });
          yield* TestClock.adjust("7 days");
          expect(yield* bus.read("refresh.inbox", page)).toEqual(rows);
          expect(yield* Queue.size(opened)).toBe(0);
          const check = yield* runs.trigger(pending.owner.id, manual);
          expect(yield* runs.listCommitments(check.threadId!)).toMatchObject([
            { id: pending.cancelled.id, status: "cancelled" },
            { id: pending.fulfilled.id, status: "fulfilled" },
            { id: pending.promise.id, status: "escalated", nudges: 3, inboxId: rows[0]!.id },
          ]);
        }).pipe(Effect.provide(restarted.context));
      }),
    true,
  ),
);

it.effect(
  "DD-928 reuses topic delivery, holds due work during a pause and cancels on deletion",
  () =>
    withFixture(
      ({ opened, endThread, launches }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const sql = yield* BotDatabase;
          const runs = yield* BotRunService;
          const bus = yield* TopicBus;
          const bot = yield* enabledBot("Owner");
          const topic = "demo.result";
          yield* registry.update(bot.id, { topicSubscriptions: [{ topic }] });
          const origin = yield* runs.trigger(bot.id, manual);
          yield* Queue.take(opened);
          const promise = yield* runs.promise(origin.threadId!, "Verify the delivery receipt", {
            kind: "topic",
            topic,
          });
          yield* finishCommitmentFixtureRun(endThread, origin);
          const event = { topic, payload: { delivered: true }, dedupeKey: "delivery" };
          yield* bus.emit({ kind: "user" }, event);
          yield* bus.emit({ kind: "user" }, event);
          yield* TestClock.adjust("1 second");
          const wake = yield* Queue.take(opened);
          const [run] = yield* runs.listRunning();
          expect(run?.threadId).toBe(wake);
          expect(run?.trigger.kind).toBe("topic");
          const wakePrompt = yield* providerPrompt(launches.at(-1)!);
          expect(wakePrompt).toContain("openCommitments=1");
          expect(wakePrompt).toContain('{"delivered":true}');
          yield* finishCommitmentFixtureRun(endThread, run!);
          yield* registry.setEnabled(bot.id, false);
          yield* TestClock.adjust("1 day");
          expect(yield* Queue.size(opened)).toBe(0);
          yield* registry.setEnabled(bot.id, true);
          const resumed = yield* Queue.take(opened);
          const [current] = yield* runs.listRunning();
          expect(yield* runs.listCommitments(resumed, promise.id)).toMatchObject([
            { status: "open", nudges: 1 },
          ]);
          yield* finishCommitmentFixtureRun(endThread, current!);
          yield* registry.setEnabled(bot.id, false);
          yield* registry.remove(bot.id);
          expect(
            yield* sql`SELECT status,detail FROM bot_commitments WHERE id=${promise.id}`,
          ).toEqual([{ status: "cancelled", detail: "Bot deleted." }]);
          expect(yield* bus.read("refresh.inbox", page)).toEqual([]);
        }),
      true,
    ),
);

it.effect("DD-928 adopts legacy follow-through receipts without giving both paths ownership", () =>
  withFixture(
    ({ opened, endThread }) =>
      Effect.gen(function* () {
        const sql = yield* BotDatabase;
        const runs = yield* BotRunService;
        const bus = yield* TopicBus;
        const chief = yield* enabledBot("Chief");
        const deputy = yield* enabledBot("Deputy");
        const worker = yield* enabledBot("Worker");
        yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
        yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${deputy.id}`;
        const groupId = BotGroupId.make("existing-room");
        const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
        VALUES(${groupId},'Review','active',${openedAt},${openedAt})`;
        yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
        VALUES(${groupId},${chief.id},10)`;
        for (const bot of [chief, deputy, worker]) {
          yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at) VALUES(${groupId},${bot.id},${openedAt})`;
        }
        const relay = makeRelay(
          sql,
          runs,
          bus,
          () => Effect.void,
          () => Effect.void,
        );
        let coordinator = chief.id;
        let principal = yield* runs.trigger(coordinator, manual);
        yield* Queue.take(opened);
        let thread = principal.threadId!;
        const advanceCoordinator = Effect.fn("test.advanceCoordinator")(function* (
          by: "45 minutes" | "44 minutes" | "1 minute",
        ) {
          yield* finishCommitmentFixtureRun(endThread, principal);
          yield* TestClock.adjust(by);
          principal = yield* runs.trigger(coordinator, manual);
          thread = principal.threadId!;
          yield* Queue.take(opened);
        });
        const request = {
          action: "follow_up",
          groupId,
          botId: worker.id,
          subjectId: "finding",
          openedAt,
          input: "Inspect",
          escalation: {
            title: "Review",
            detail: "Still open",
            basis: "finding",
            proposedAction: "Assign a reviewer",
          },
        } as const;
        const legacy = (n: number) =>
          ({
            action: "trigger_bot",
            groupId,
            botId: worker.id,
            dispatchId: JSON.stringify(["finding", openedAt, n]),
            input: request.input,
          }) as const;
        const acceptWorker = Effect.gen(function* () {
          const launch = yield* Queue.take(opened);
          const [run] = yield* runs.listForBot(worker.id, page);
          expect(run?.threadId).toBe(launch);
          yield* finishCommitmentFixtureRun(endThread, run!);
          yield* relay.onRunEnded(run!.id);
          expect(yield* relay.claimReturn(`relay:${run!.id}`)).toBe(true);
        });
        yield* relay.executeCoordinatorAction(thread, legacy(0));
        yield* acceptWorker;
        yield* advanceCoordinator("45 minutes");
        const both = yield* Effect.all(
          [
            relay.executeCoordinatorAction(thread, request).pipe(Effect.result),
            relay.executeCoordinatorAction(thread, legacy(1)).pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        expect(both.some((attempt) => attempt._tag === "Success")).toBe(true);
        yield* acceptWorker;
        expect(yield* relay.executeCoordinatorAction(thread, request)).toMatchObject({
          action: "wait",
        });
        yield* sql`UPDATE bot_group_relay SET used = 0, tripped = 0 WHERE group_id = ${groupId}`;
        yield* relay.invalidate(groupId);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* relay.invalidate(groupId);
            yield* sql`UPDATE bot_groups SET status='archived' WHERE id=${groupId}`;
          }),
        );
        expect(yield* Effect.flip(relay.executeCoordinatorAction(thread, request))).toMatchObject({
          _tag: "BotValidationError",
        });
        yield* sql`UPDATE bot_groups SET status='active' WHERE id=${groupId}`;
        for (const index of [2, 3]) {
          if (index === 3) {
            coordinator = deputy.id;
            yield* sql`UPDATE bot_group_relay SET coordinator = ${coordinator} WHERE group_id = ${groupId}`;
            yield* relay.invalidate(groupId);
            expect(
              yield* Effect.flip(relay.executeCoordinatorAction(thread, request)),
            ).toMatchObject({ _tag: "BotValidationError" });
          }
          yield* advanceCoordinator("44 minutes");
          expect(yield* relay.executeCoordinatorAction(thread, request)).toMatchObject({
            action: "wait",
          });
          expect(
            yield* Effect.flip(relay.executeCoordinatorAction(thread, legacy(index))),
          ).toMatchObject({ _tag: "BotValidationError" });
          yield* advanceCoordinator("1 minute");
          expect(yield* relay.executeCoordinatorAction(thread, request)).toMatchObject({
            action: "nudge",
          });
          yield* acceptWorker;
        }
        yield* advanceCoordinator("45 minutes");
        expect(yield* relay.executeCoordinatorAction(thread, request)).toMatchObject({
          action: "escalate_inbox",
        });
        expect(yield* relay.executeCoordinatorAction(thread, request)).toMatchObject({
          action: "wait",
        });
        coordinator = chief.id;
        yield* sql`UPDATE bot_group_relay SET coordinator = ${coordinator}, used = 0, tripped = 0 WHERE group_id = ${groupId}`;
        yield* relay.invalidate(groupId);
        yield* advanceCoordinator("45 minutes");
        expect(yield* relay.executeCoordinatorAction(thread, request)).toMatchObject({
          action: "wait",
        });
        const receipts = (yield* relay.dispatchReceipts(thread)).groups[0]!.targets.find(
          (target) => target.botId === worker.id,
        )!.receipts;
        expect(receipts.map(({ dispatchId }) => dispatchId)).toEqual(
          [3, 2, 1, 0].map((n) => legacy(n).dispatchId),
        );
        expect(yield* bus.read("refresh.inbox", page)).toMatchObject([
          {
            dedupeKey: JSON.stringify(["follow-up-stall", groupId, "finding", openedAt]),
            source: { kind: "bot_run", botId: deputy.id },
          },
        ]);
      }),
    true,
  ),
);

const makeProjectionStub = () => {
  const assistantAt = new Map<string, string>();
  const calls = { single: 0, batched: 0 };
  const latestAcross = (threadIds: ReadonlyArray<ThreadId>): string | null => {
    let bestValid: { readonly raw: string; readonly ms: number } | null = null;
    let fallbackRaw: string | null = null;
    for (const threadId of threadIds) {
      const raw = assistantAt.get(threadId);
      if (raw === undefined) continue;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms)) {
        if (bestValid === null || ms > bestValid.ms) bestValid = { raw, ms };
      } else if (fallbackRaw === null) {
        fallbackRaw = raw;
      }
    }
    return bestValid?.raw ?? fallbackRaw;
  };
  return {
    assistantAt,
    calls,
    service: {
      latestAssistantMessageAt: (threadId: ThreadId) => {
        calls.single += 1;
        return Effect.succeed(assistantAt.get(threadId) ?? null);
      },
      latestAssistantMessageAtForThreads: (threadIds: ReadonlyArray<ThreadId>) => {
        calls.batched += 1;
        return Effect.succeed(latestAcross(threadIds));
      },
    } as unknown as import("../../orchestration-v2/ProjectionStore.ts").ProjectionStoreV2["Service"],
  };
};

it.effect(
  "DD-932 reads follow-up ownership, terminal states and cadence deadlines without writing",
  () =>
    withFixture(
      ({ opened, endThread }) =>
        Effect.gen(function* () {
          const { makeCeoEvidence } = yield* Effect.promise(
            () => import("../groups/ceoEvidence.ts"),
          );
          const sql = yield* BotDatabase;
          const runs = yield* BotRunService;
          const bus = yield* TopicBus;
          const projections = makeProjectionStub();
          const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(false));
          const chief = yield* enabledBot("Chief");
          const peer = yield* enabledBot("Peer");
          const worker = yield* enabledBot("Worker");
          yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
          const groupId = BotGroupId.make("evidence-room");
          const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
        VALUES(${groupId},'Evidence','active',${openedAt},${openedAt})`;
          yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
        VALUES(${groupId},${chief.id},10)`;
          for (const bot of [chief, worker]) {
            yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at) VALUES(${groupId},${bot.id},${openedAt})`;
          }
          const relay = makeRelay(
            sql,
            runs,
            bus,
            () => Effect.void,
            () => Effect.void,
          );

          // An unknown subject is demonstrably unadopted, eligible from the moment it opened.
          expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
            status: "not_adopted",
            nextEligibleAt: openedAt,
            blocked: false,
          });
          // A bot that neither coordinates a legacy relay group nor has bot-mail mounted
          // reads nothing.
          expect(yield* evidence.readCeoFollowUp(peer.id, "finding", openedAt)).toBeUndefined();
          const revoked = yield* enabledBot("Revoked");
          const revokedRoom = BotGroupId.make("revoked-room");
          yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
        VALUES(${revokedRoom},'Revoked','active',${openedAt},${openedAt})`;
          yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at) VALUES(${revokedRoom},${revoked.id},${openedAt})`;
          yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds) VALUES(${revokedRoom},${revoked.id},10)`;
          yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${revoked.id}`;
          expect(yield* evidence.readCeoFollowUp(revoked.id, "finding", openedAt)).toMatchObject({
            status: "not_adopted",
          });
          // A coordinator stripped of its relay role, with no bot-mail mount, loses evidence
          // authority.
          yield* sql`UPDATE bot_group_relay SET coordinator = NULL WHERE group_id = ${revokedRoom}`;
          expect(yield* evidence.readCeoFollowUp(revoked.id, "finding", openedAt)).toBeUndefined();

          // Evidence reads must not write: replaying every read leaves the durable tables untouched.
          const tableCount = (table: string) =>
            sql<{ count: number }>`SELECT count(*) AS count FROM ${sql(table)}`.pipe(
              Effect.map((rows) => rows[0]!.count),
            );
          const snapshot = Effect.forEach(
            [
              "bot_runs",
              "bot_group_dispatch",
              "bot_commitment_coordinator_work",
              "bot_group_messages",
              "topic_messages",
              "bot_thread_links",
            ],
            (table) => tableCount(table),
          );
          const before = yield* snapshot;
          yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt);
          yield* evidence.readCeoFollowUp(peer.id, "finding", openedAt);
          yield* evidence.readCeoFollowUp(revoked.id, "finding", openedAt);
          yield* evidence.readCeoActivity(chief.id);
          expect(yield* snapshot).toEqual(before);

          const principal = yield* runs.trigger(chief.id, manual);
          yield* Queue.take(opened);
          const thread = principal.threadId!;
          const legacy = (n: number) =>
            ({
              action: "trigger_bot",
              groupId,
              botId: worker.id,
              dispatchId: JSON.stringify(["finding", openedAt, n]),
              input: "Inspect",
            }) as const;
          yield* relay.executeCoordinatorAction(thread, legacy(0));
          const [dispatched] = yield* runs.listForBot(worker.id, page);
          if (!dispatched) return yield* Effect.die("Missing dispatch");
          const startMs = Date.parse(dispatched.startedAt);
          const deadline = DateTime.formatIso(DateTime.makeUnsafe(startMs + 45 * 60_000));
          // While the worker is still running, the first accepted receipt anchors the deadline.
          expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
            status: "open",
            nextEligibleAt: deadline,
            blocked: false,
          });
          yield* finishCommitmentFixtureRun(endThread, dispatched);
          yield* relay.onRunEnded(dispatched.id);
          // The durable subordinate result message for the same dispatch is fulfillment evidence.
          expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
            status: "fulfilled",
          });
        }),
      true,
    ),
);

it.effect("DD-932 fails closed on forged, gapped and cancelled follow-up evidence", () =>
  withFixture(
    ({ opened, endThread }) =>
      Effect.gen(function* () {
        const { makeCeoEvidence } = yield* Effect.promise(() => import("../groups/ceoEvidence.ts"));
        const sql = yield* BotDatabase;
        const runs = yield* BotRunService;
        const bus = yield* TopicBus;
        const projections = makeProjectionStub();
        const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(false));
        const chief = yield* enabledBot("Chief");
        const worker = yield* enabledBot("Worker");
        yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
        const groupId = BotGroupId.make("gapped-room");
        const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
        VALUES(${groupId},'Gapped','active',${openedAt},${openedAt})`;
        yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
        VALUES(${groupId},${chief.id},10)`;
        for (const bot of [chief, worker]) {
          yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at) VALUES(${groupId},${bot.id},${openedAt})`;
        }
        const relay = makeRelay(
          sql,
          runs,
          bus,
          () => Effect.void,
          () => Effect.void,
        );
        const principal = yield* runs.trigger(chief.id, manual);
        yield* Queue.take(opened);
        const thread = principal.threadId!;
        const legacy = (n: number) =>
          ({
            action: "trigger_bot",
            groupId,
            botId: worker.id,
            dispatchId: JSON.stringify(["finding", openedAt, n]),
            input: "Inspect",
          }) as const;
        const finishWorker = Effect.gen(function* () {
          const [dispatched] = yield* runs.listForBot(worker.id, page);
          yield* finishCommitmentFixtureRun(endThread, dispatched!);
          yield* relay.onRunEnded(dispatched!.id);
          expect(yield* relay.claimReturn(`relay:${dispatched!.id}`)).toBe(true);
        });
        yield* relay.executeCoordinatorAction(thread, legacy(0));
        yield* Queue.take(opened);
        const [dispatched] = yield* runs.listForBot(worker.id, page);
        const acceptedAt = dispatched!.startedAt;
        yield* finishWorker;
        // Tampering the accepted time backwards forges the cadence: evidence is unreadable.
        yield* sql`UPDATE bot_runs SET started_at = '2020-01-01T00:00:00Z'
          WHERE bot_id = ${worker.id}`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toBeUndefined();
        yield* sql`UPDATE bot_runs SET started_at = ${acceptedAt}
          WHERE id = ${dispatched!.id}`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
          status: "fulfilled",
        });

        // Forging run ownership on the accepted receipt breaks its identity binding:
        // the run no longer belongs to the dispatched target, so evidence is Unknown
        // rather than fulfillment or non-adoption read off a partial chain.
        const chiefless = yield* enabledBot("Chiefless");
        yield* sql`UPDATE bot_group_dispatch SET target = ${chiefless.id}
          WHERE dispatch_id = ${JSON.stringify(["finding", openedAt, 0])}`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toBeUndefined();
        yield* sql`UPDATE bot_group_dispatch SET target = ${worker.id}
          WHERE dispatch_id = ${JSON.stringify(["finding", openedAt, 0])}`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
          status: "fulfilled",
        });

        // A skipped slot is a receipt-chain gap: even terminal-looking evidence stays Unknown.
        yield* TestClock.adjust("45 minutes");
        yield* relay.executeCoordinatorAction(thread, legacy(2));
        yield* Queue.take(opened);
        yield* finishWorker;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toBeUndefined();
      }),
    true,
  ),
);

it.effect("DD-932 rejects a forged trailing receipt after a valid prefix", () =>
  withFixture(
    ({ opened, endThread }) =>
      Effect.gen(function* () {
        const { makeCeoEvidence } = yield* Effect.promise(() => import("../groups/ceoEvidence.ts"));
        const sql = yield* BotDatabase;
        const runs = yield* BotRunService;
        const bus = yield* TopicBus;
        const projections = makeProjectionStub();
        const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(false));
        const chief = yield* enabledBot("Chief");
        const worker = yield* enabledBot("Worker");
        const other = yield* enabledBot("Other");
        yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
        const groupId = BotGroupId.make("forged-trailing-room");
        const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
        VALUES(${groupId},'ForgedTrailing','active',${openedAt},${openedAt})`;
        yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
        VALUES(${groupId},${chief.id},10)`;
        for (const bot of [chief, worker, other]) {
          yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at) VALUES(${groupId},${bot.id},${openedAt})`;
        }
        const relay = makeRelay(
          sql,
          runs,
          bus,
          () => Effect.void,
          () => Effect.void,
        );
        const principal = yield* runs.trigger(chief.id, manual);
        yield* Queue.take(opened);
        const thread = principal.threadId!;
        const legacy = (n: number) =>
          ({
            action: "trigger_bot",
            groupId,
            botId: worker.id,
            dispatchId: JSON.stringify(["finding", openedAt, n]),
            input: "Inspect",
          }) as const;
        const silenceWorker = Effect.gen(function* () {
          const [dispatched] = yield* runs.listForBot(worker.id, page);
          yield* endThread(dispatched!.threadId!, "completed");
          yield* TestClock.adjust("61 seconds");
          yield* relay.onRunEnded(dispatched!.id);
          expect(yield* relay.claimReturn(`relay:${dispatched!.id}`)).toBe(true);
        });
        // Slots 0 and 1 are consecutive and valid: the read opens with slot 1's deadline.
        yield* relay.executeCoordinatorAction(thread, legacy(0));
        yield* Queue.take(opened);
        yield* silenceWorker;
        yield* finishCommitmentFixtureRun(endThread, principal);
        yield* TestClock.adjust("45 minutes");
        const second = yield* runs.trigger(chief.id, manual);
        yield* Queue.take(opened);
        yield* relay.executeCoordinatorAction(second.threadId!, legacy(1));
        yield* Queue.take(opened);
        yield* silenceWorker;
        const intact = yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt);
        expect(intact).toMatchObject({ status: "open" });
        // Forging slot 1's run ownership must not silently drop the receipt and expose a
        // deadline derived from slot 0 alone: partial evidence is Unknown end to end.
        yield* sql`UPDATE bot_group_dispatch SET target = ${other.id}
          WHERE dispatch_id = ${JSON.stringify(["finding", openedAt, 1])}`;
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toBeUndefined();
      }),
    true,
  ),
);

it.effect("DD-932 reports a durable Inbox escalation as the terminal state", () =>
  withFixture(
    ({ opened, endThread }) =>
      Effect.gen(function* () {
        const { makeCeoEvidence } = yield* Effect.promise(() => import("../groups/ceoEvidence.ts"));
        const sql = yield* BotDatabase;
        const runs = yield* BotRunService;
        const bus = yield* TopicBus;
        const projections = makeProjectionStub();
        const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(false));
        const chief = yield* enabledBot("Chief");
        const worker = yield* enabledBot("Worker");
        yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
        const groupId = BotGroupId.make("escalated-room");
        const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
        VALUES(${groupId},'Escalated','active',${openedAt},${openedAt})`;
        yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
        VALUES(${groupId},${chief.id},10)`;
        for (const bot of [chief, worker]) {
          yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at) VALUES(${groupId},${bot.id},${openedAt})`;
        }
        const relay = makeRelay(
          sql,
          runs,
          bus,
          () => Effect.void,
          () => Effect.void,
        );
        const principal = yield* runs.trigger(chief.id, manual);
        yield* Queue.take(opened);
        const thread = principal.threadId!;
        const legacy = (n: number) =>
          ({
            action: "trigger_bot",
            groupId,
            botId: worker.id,
            dispatchId: JSON.stringify(["finding", openedAt, n]),
            input: "Inspect",
          }) as const;
        const request = {
          action: "follow_up",
          groupId,
          botId: worker.id,
          subjectId: "finding",
          openedAt,
          input: "Inspect",
          escalation: {
            title: "Review",
            detail: "Still open",
            basis: "finding",
            proposedAction: "Assign a reviewer",
          },
        } as const;
        // Slots 0-3 complete without a worker reply because every assignment ends in silence.
        const silenceWorker = Effect.gen(function* () {
          const [dispatched] = yield* runs.listForBot(worker.id, page);
          yield* endThread(dispatched!.threadId!, "completed");
          yield* TestClock.adjust("61 seconds");
          expect((yield* runs.get(dispatched!.id)).outcome.status).toBe("silent_failure");
          yield* relay.onRunEnded(dispatched!.id);
          expect(yield* relay.claimReturn(`relay:${dispatched!.id}`)).toBe(true);
        });
        yield* relay.executeCoordinatorAction(thread, legacy(0));
        yield* Queue.take(opened);
        yield* silenceWorker;
        yield* finishCommitmentFixtureRun(endThread, principal);
        for (const _slot of [1, 2, 3]) {
          yield* TestClock.adjust("44 minutes");
          const next = yield* runs.trigger(chief.id, manual);
          yield* Queue.take(opened);
          const action = yield* relay.executeCoordinatorAction(next.threadId!, request);
          expect(action).toMatchObject({ action: "nudge" });
          yield* silenceWorker;
          yield* finishCommitmentFixtureRun(endThread, next);
        }
        yield* TestClock.adjust("44 minutes");
        const last = yield* runs.trigger(chief.id, manual);
        yield* Queue.take(opened);
        expect(yield* relay.executeCoordinatorAction(last.threadId!, request)).toMatchObject({
          action: "escalate_inbox",
        });
        const rows = yield* bus.read("refresh.inbox", page);
        expect(rows).toHaveLength(1);
        expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toEqual({
          status: "escalated",
          inboxItemId: rows[0]!.id,
        });
      }),
    true,
  ),
);

it.effect(
  "DD-932 aggregates CEO content activity across speech surfaces and fails closed on ambiguity",
  () =>
    withFixture(
      ({ opened }) =>
        Effect.gen(function* () {
          const { makeCeoEvidence } = yield* Effect.promise(
            () => import("../groups/ceoEvidence.ts"),
          );
          const registry = yield* BotRegistry;
          const sql = yield* BotDatabase;
          const runs = yield* BotRunService;
          const bus = yield* TopicBus;
          const projections = makeProjectionStub();
          const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(false));
          const chief = yield* enabledBot("Chief");
          const peer = yield* enabledBot("Peer");
          yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
          yield* registry.update(chief.id, {
            allowedTopics: ["refresh.inbox", "refresh.activity"],
          });
          const groupId = BotGroupId.make("activity-room");
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
          VALUES(${groupId},'Activity','active',${at},${at})`;
          yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
          VALUES(${groupId},${chief.id},10)`;
          yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at)
          VALUES(${groupId},${chief.id},${at})`;

          // Never active is explicitly null for the coordinator; a bot without coordinating
          // authority reads nothing.
          expect(yield* evidence.readCeoActivity(chief.id)).toEqual({ lastActiveAt: null });
          expect(yield* evidence.readCeoActivity(peer.id)).toBeUndefined();

          // Group speech authored by the CEO counts at its content time.
          yield* TestClock.adjust("2 minutes");
          const spokenAt = DateTime.formatIso(yield* DateTime.now);
          yield* sql`INSERT INTO bot_group_messages(id,group_id,sender_kind,sender_bot_id,text,mentions_json,created_at)
          VALUES('msg-one',${groupId},'bot',${chief.id},'Noted','[]',${spokenAt})`;
          expect(yield* evidence.readCeoActivity(chief.id)).toEqual({ lastActiveAt: spokenAt });

          // A newer bot-authored Activity publication supersedes it.
          yield* TestClock.adjust("3 minutes");
          const run = yield* runs.trigger(chief.id, manual);
          yield* Queue.take(opened);
          yield* TestClock.adjust("4 minutes");
          const publishMs = yield* Clock.currentTimeMillis;
          yield* bus.emit(
            { kind: "bot_run", botId: chief.id, botRunId: run.id },
            {
              topic: "refresh.activity",
              payload: { summary: "Reviewed the board", basis: "patrol" },
            },
          );
          const [published] = yield* sql<{ created_at: string }>`
          SELECT created_at FROM topic_messages WHERE topic = 'refresh.activity'`;
          expect(published).toBeDefined();
          expect(Date.parse(published!.created_at)).toBe(publishMs);
          expect(yield* evidence.readCeoActivity(chief.id)).toEqual({
            lastActiveAt: published!.created_at,
          });

          // Newer direct-conversation speech wins over both.
          const direct = `direct:${chief.id}`;
          yield* sql`INSERT INTO bot_thread_links(bot_id,thread_id,relation,at)
          VALUES(${chief.id},${direct},'conversation',${spokenAt})`;
          yield* TestClock.adjust("5 minutes");
          const assistantAt = DateTime.formatIso(yield* DateTime.now);
          projections.assistantAt.set(direct, assistantAt);
          expect(yield* evidence.readCeoActivity(chief.id)).toEqual({ lastActiveAt: assistantAt });

          // A second live bot sourced from the same template does not block reading activity.
          const twin = yield* enabledBot("Twin");
          for (const bot of [chief, twin]) {
            yield* sql`UPDATE bots SET source_json = json_set(source_json, '$.templateId', 'venture-os-ceo')
            WHERE id = ${bot.id}`;
          }
          expect(yield* evidence.readCeoActivity(chief.id)).toEqual({ lastActiveAt: assistantAt });
          yield* registry.setEnabled(twin.id, false);
          yield* registry.remove(twin.id);
          expect(yield* evidence.readCeoActivity(chief.id)).toEqual({ lastActiveAt: assistantAt });
        }),
      true,
    ),
);

it.effect(
  "DD-932 batches CEO activity threads and multi-group follow-up while preserving fail-closed semantics",
  () =>
    withFixture(
      () =>
        Effect.gen(function* () {
          const { makeCeoEvidence } = yield* Effect.promise(
            () => import("../groups/ceoEvidence.ts"),
          );
          const { followThroughKey } = yield* Effect.promise(
            () => import("../commitments/followThrough.ts"),
          );
          const sql = yield* BotDatabase;
          const projections = makeProjectionStub();
          const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(false));
          const chief = yield* enabledBot("Chief");
          const worker = yield* enabledBot("Worker");
          const other = yield* enabledBot("Other");
          yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
          const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

          // Seed 5 coordinated groups for the CEO.
          for (let i = 0; i < 5; i += 1) {
            const gid = BotGroupId.make(`batched-room-${i}`);
            yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
              VALUES(${gid},${`Room ${i}`},'active',${openedAt},${openedAt})`;
            yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
              VALUES(${gid},${chief.id},10)`;
            for (const bot of [chief, worker]) {
              yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at)
                VALUES(${gid},${bot.id},${openedAt})`;
            }
          }

          // Seed multiple historical run threads; readCeoActivity should call the batched reader once.
          for (let i = 0; i < 12; i += 1) {
            yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,thread_id,started_at,status)
              VALUES(${`hist-run-${i}`},${chief.id},'{}',${`hist-thread-${i}`},${openedAt},'succeeded')`;
          }
          yield* TestClock.adjust("10 minutes");
          const latestAt = DateTime.formatIso(yield* DateTime.now);
          projections.assistantAt.set("hist-thread-7", latestAt);

          expect(yield* evidence.readCeoActivity(chief.id)).toEqual({ lastActiveAt: latestAt });
          expect(projections.calls.batched).toBe(1);
          expect(projections.calls.single).toBe(0);

          // Unparsable timestamp with no valid timestamp on any surface fails closed to undefined.
          projections.assistantAt.clear();
          projections.assistantAt.set("hist-thread-3", "not-a-timestamp");
          expect(yield* evidence.readCeoActivity(chief.id)).toBeUndefined();
          expect(projections.calls.batched).toBe(2);
          expect(projections.calls.single).toBe(0);

          // Multi-group follow-up detects an identity gap (dispatch run owned by another bot) and fails closed.
          const slot0 = followThroughKey("batched-finding", openedAt, 0);
          yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,thread_id,started_at,status)
            VALUES('run-forged',${other.id},'{}','thread-forged',${openedAt},'running')`;
          yield* sql`INSERT INTO bot_group_dispatch(group_id,generation,dispatch_id,run_id,coordinator,target,state)
            VALUES('batched-room-3',0,${slot0},'run-forged',${chief.id},${worker.id},'running')`;
          expect(
            yield* evidence.readCeoFollowUp(chief.id, "batched-finding", openedAt),
          ).toBeUndefined();

          // Fixing run ownership resolves to an open cadence across the 5 coordinated groups.
          yield* sql`UPDATE bot_runs SET bot_id = ${worker.id} WHERE id = 'run-forged'`;
          expect(yield* evidence.readCeoFollowUp(chief.id, "batched-finding", openedAt)).toEqual({
            status: "open",
            nextEligibleAt: DateTime.formatIso(
              DateTime.makeUnsafe(Date.parse(openedAt) + 45 * 60_000),
            ),
            blocked: false,
          });
        }),
      true,
    ),
);

it.effect(
  "DD-932 reads cancellation when continuation authority is revoked, never as a rotation side effect",
  () =>
    withFixture(
      ({ opened, endThread }) =>
        Effect.gen(function* () {
          const { makeCeoEvidence } = yield* Effect.promise(
            () => import("../groups/ceoEvidence.ts"),
          );
          const sql = yield* BotDatabase;
          const runs = yield* BotRunService;
          const bus = yield* TopicBus;
          const projections = makeProjectionStub();
          const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(false));
          const chief = yield* enabledBot("Chief");
          const deputy = yield* enabledBot("Deputy");
          const worker = yield* enabledBot("Worker");
          yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${chief.id}`;
          yield* sql`UPDATE bots SET can_manage_bots = 1 WHERE id = ${deputy.id}`;
          const groupId = BotGroupId.make("rotation-room");
          const openedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          yield* sql`INSERT INTO bot_groups(id,name,status,created_at,updated_at)
          VALUES(${groupId},'Rotation','active',${openedAt},${openedAt})`;
          yield* sql`INSERT INTO bot_group_relay(group_id,coordinator,max_rounds)
          VALUES(${groupId},${chief.id},10)`;
          for (const bot of [chief, deputy, worker]) {
            yield* sql`INSERT INTO bot_group_members(group_id,bot_id,joined_at) VALUES(${groupId},${bot.id},${openedAt})`;
          }
          const relay = makeRelay(
            sql,
            runs,
            bus,
            () => Effect.void,
            () => Effect.void,
          );
          let coordinator = chief.id;
          let principal = yield* runs.trigger(coordinator, manual);
          yield* Queue.take(opened);
          const request = {
            action: "follow_up",
            groupId,
            botId: worker.id,
            subjectId: "finding",
            openedAt,
            input: "Inspect",
            escalation: {
              title: "Review",
              detail: "Still open",
              basis: "finding",
              proposedAction: "Assign a reviewer",
            },
          } as const;
          yield* relay.executeCoordinatorAction(principal.threadId!, request);
          yield* Queue.take(opened);
          expect(yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt)).toMatchObject({
            status: "open",
          });

          // Rotation alone does not cancel accepted work: ownership survives coordinator changes.
          yield* finishCommitmentFixtureRun(endThread, principal);
          coordinator = deputy.id;
          yield* sql`UPDATE bot_group_relay SET coordinator = ${coordinator} WHERE group_id = ${groupId}`;
          yield* relay.invalidate(groupId);
          principal = yield* runs.trigger(coordinator, manual);
          yield* Queue.take(opened);
          expect(yield* evidence.readCeoFollowUp(deputy.id, "finding", openedAt)).toMatchObject({
            status: "open",
          });

          // Revoking the adopting coordinator's legitimacy is cancellation evidence (F2):
          // legitimacy now means remaining an enabled member of the group.
          yield* sql`UPDATE bots SET status = 'disabled' WHERE id = ${chief.id}`;
          expect(yield* evidence.readCeoFollowUp(deputy.id, "finding", openedAt)).toEqual({
            status: "cancelled",
          });
        }),
      true,
    ),
);

it.effect(
  "M2c S6 reads escalated and cancelled groupless bot-mail follow-up states without writing",
  () =>
    withFixture(
      () =>
        Effect.gen(function* () {
          const { makeCeoEvidence } = yield* Effect.promise(
            () => import("../groups/ceoEvidence.ts"),
          );
          const { followThroughKey } = yield* Effect.promise(
            () => import("../commitments/followThrough.ts"),
          );
          const sql = yield* BotDatabase;
          const projections = makeProjectionStub();
          const evidence = makeCeoEvidence(sql, projections.service, () => Effect.succeed(true));
          const chief = yield* enabledBot("Chief");
          const worker = yield* enabledBot("Worker");
          const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
          const openedMs = Date.parse(DateTime.formatIso(yield* DateTime.now));
          const openedAt = iso(openedMs);
          // A live sender budget leaves the cadence unblocked; everything else is seeded per read.
          yield* sql`INSERT INTO delegated_task_senders(bot_id) VALUES(${chief.id})`;

          const tableCount = (table: string) =>
            sql<{ count: number }>`SELECT count(*) AS count FROM ${sql(table)}`.pipe(
              Effect.map((rows) => rows[0]!.count),
            );
          const tables = ["delegated_task_follow_up_work", "delegated_tasks", "topic_messages"];
          const snapshot = Effect.forEach(tables, tableCount);
          // Evidence reads are read-only: replaying any read leaves the durable tables untouched.
          const readUnchanged = Effect.fnUntraced(function* () {
            const before = yield* snapshot;
            const result = yield* evidence.readCeoFollowUp(chief.id, "finding", openedAt);
            expect(yield* snapshot).toEqual(before);
            return result;
          });

          // (a) No work row and no receipts: the work is simply not adopted, eligible from open.
          expect(yield* readUnchanged()).toEqual({
            status: "not_adopted",
            nextEligibleAt: openedAt,
            blocked: false,
          });

          // (b) One accepted mail slot anchors the cadence at its run start plus 45 minutes.
          const startedMs = openedMs + 60_000;
          const startedAt = iso(startedMs);
          yield* sql`INSERT INTO delegated_task_follow_up_work(sender_bot_id,subject_id,opened_at,target,created_at)
            VALUES(${chief.id},'finding',${openedAt},${worker.id},${openedAt})`;
          yield* sql`INSERT INTO bot_runs(id,bot_id,trigger_json,thread_id,started_at,status)
            VALUES('run-slot-0',${worker.id},'{}','thread-slot-0',${startedAt},'running')`;
          yield* sql`INSERT INTO delegated_tasks(id,from_bot_id,to_bot_id,generation,dispatch_key,run_id,reply_to_json,text,state,created_at)
            VALUES('mail-slot-0',${chief.id},${worker.id},1,${followThroughKey("finding", openedAt, 0)},'run-slot-0','null','Inspect','running',${startedAt})`;
          yield* TestClock.adjust("5 minutes");
          expect(yield* readUnchanged()).toEqual({
            status: "open",
            nextEligibleAt: iso(startedMs + 45 * 60_000),
            blocked: false,
          });

          // (c) A delivered mail whose run succeeded is fulfillment evidence.
          yield* sql`UPDATE delegated_tasks SET state = 'delivered', receipt_status = 'succeeded'
            WHERE id = 'mail-slot-0'`;
          yield* sql`UPDATE bot_runs SET status = 'succeeded' WHERE id = 'run-slot-0'`;
          expect(yield* readUnchanged()).toEqual({ status: "fulfilled" });

          // (d) The target losing continuation authority is cancellation evidence, which
          // precedes cadence arithmetic and even a fulfilled-looking receipt chain.
          yield* sql`UPDATE bots SET status = 'disabled' WHERE id = ${worker.id}`;
          expect(yield* readUnchanged()).toEqual({ status: "cancelled" });

          // (e) A durable inbox escalation id is terminal evidence on its own, even after the
          // target lost continuation authority.
          yield* sql`UPDATE delegated_task_follow_up_work SET inbox_id = 'inbox-1'
            WHERE sender_bot_id = ${chief.id} AND subject_id = 'finding' AND opened_at = ${openedAt}`;
          expect(yield* readUnchanged()).toEqual({
            status: "escalated",
            inboxItemId: "inbox-1",
          });
        }),
      true,
    ),
);

it.effect("uses instance runtimeMode when launching a Bot Run", () =>
  withFixture(
    ({ opened, runtimeModes }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const bot = yield* registry.create(
          { name: "Full Access Bot", from: { kind: "manual", prompt: "Run checks" } },
          { kind: "user" },
        );
        yield* registry.update(bot.id, { runtimeMode: "full-access" });
        const run = yield* runs.trigger(bot.id, manual);
        const threadId = yield* Queue.take(opened);
        expect(threadId).toBe(run.threadId);
        expect(runtimeModes.get(threadId)).toBe("full-access");
      }),
    true,
  ),
);

it.effect("caps an agent-triggered Bot Run at the caller thread runtime mode", () =>
  withFixture(
    ({ opened, runtimeModes, shellRuntimeModes }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const callerThread = "caller-thread" as ThreadId;

        // Both the Bot and the caller allow auto: the Bot's own mode carries through.
        const autoBot = yield* enabledBot("Auto Bot");
        yield* registry.update(autoBot.id, { runtimeMode: "auto" });
        shellRuntimeModes.set(callerThread, "auto");
        const autoRun = yield* runs.trigger(autoBot.id, {
          kind: "agent",
          threadId: callerThread,
        });
        const autoThreadId = yield* Queue.take(opened);
        expect(autoThreadId).toBe(autoRun.threadId);
        expect(runtimeModes.get(autoThreadId)).toBe("auto");

        // A broader Bot mode never escapes the caller thread's narrower mode.
        const fullAccessBot = yield* enabledBot("Full Access Bot");
        yield* registry.update(fullAccessBot.id, { runtimeMode: "full-access" });
        shellRuntimeModes.set(callerThread, "approval-required");
        const cappedRun = yield* runs.trigger(fullAccessBot.id, {
          kind: "agent",
          threadId: callerThread,
        });
        const cappedThreadId = yield* Queue.take(opened);
        expect(cappedThreadId).toBe(cappedRun.threadId);
        expect(runtimeModes.get(cappedThreadId)).toBe("approval-required");
      }),
    true,
  ),
);

it.effect(
  "BotCommitments.recall returns pending bot_run and escalated commitment inbox items in seq DESC order using covering indexes",
  () =>
    withFixture(
      () =>
        Effect.gen(function* () {
          const sql = yield* BotDatabase;
          const bus = yield* TopicBus;
          const desk = yield* BuiltInDesk;
          const owner = yield* enabledBot("Recall Owner");
          const other = yield* enabledBot("Other Bot");
          const now = yield* Clock.currentTimeMillis;

          const inboxPayload = (title: string) => ({
            title,
            detail: `${title} detail`,
            basis: `${title} basis`,
            proposedAction: "Review item",
          });

          const decidedRunInbox = yield* bus.emit(
            { kind: "bot_run", botId: owner.id, botRunId: "run-decided" as BotRunId },
            {
              topic: "refresh.inbox",
              dedupeKey: "decided-run-inbox",
              payload: inboxPayload("Decided bot run item"),
            },
          );
          yield* desk.decide(decidedRunInbox.message.id, { kind: "adopted" });

          const pendingRunInbox = yield* bus.emit(
            { kind: "bot_run", botId: owner.id, botRunId: "run-pending" as BotRunId },
            {
              topic: "refresh.inbox",
              dedupeKey: "pending-run-inbox",
              payload: inboxPayload("Pending bot run item"),
            },
          );

          const otherBotInbox = yield* bus.emit(
            { kind: "bot_run", botId: other.id, botRunId: "run-other" as BotRunId },
            {
              topic: "refresh.inbox",
              dedupeKey: "other-bot-inbox",
              payload: inboxPayload("Other bot pending item"),
            },
          );

          const decidedEscalation = yield* bus.emit(
            { kind: "host" },
            {
              topic: "refresh.inbox",
              dedupeKey: "decided-escalation",
              payload: inboxPayload("Decided escalated commitment"),
            },
          );
          yield* sql`
            INSERT INTO bot_commitments(
              id, bot_id, run_id, origin_thread_id, criteria, wake_json,
              created_at, due_at, next_due_at, nudges, status, settled_at, inbox_id
            ) VALUES (
              'commit-decided', ${owner.id}, 'run-1', 'thread-1', 'Decided criteria', '{"kind":"deadline"}',
              ${now}, ${now}, ${now}, 3, 'escalated', ${now}, ${decidedEscalation.message.id}
            )
          `;
          yield* desk.decide(decidedEscalation.message.id, { kind: "dismissed" });

          const pendingEscalation = yield* bus.emit(
            { kind: "host" },
            {
              topic: "refresh.inbox",
              dedupeKey: "pending-escalation",
              payload: inboxPayload("Pending escalated commitment"),
            },
          );
          yield* sql`
            INSERT INTO bot_commitments(
              id, bot_id, run_id, origin_thread_id, criteria, wake_json,
              created_at, due_at, next_due_at, nudges, status, settled_at, inbox_id
            ) VALUES (
              'commit-pending', ${owner.id}, 'run-2', 'thread-2', 'Pending criteria', '{"kind":"deadline"}',
              ${now}, ${now}, ${now}, 3, 'escalated', ${now}, ${pendingEscalation.message.id}
            )
          `;

          const otherEscalation = yield* bus.emit(
            { kind: "host" },
            {
              topic: "refresh.inbox",
              dedupeKey: "other-escalation",
              payload: inboxPayload("Other bot escalated commitment"),
            },
          );
          yield* sql`
            INSERT INTO bot_commitments(
              id, bot_id, run_id, origin_thread_id, criteria, wake_json,
              created_at, due_at, next_due_at, nudges, status, settled_at, inbox_id
            ) VALUES (
              'commit-other', ${other.id}, 'run-3', 'thread-3', 'Other criteria', '{"kind":"deadline"}',
              ${now}, ${now}, ${now}, 3, 'escalated', ${now}, ${otherEscalation.message.id}
            )
          `;

          yield* bus.emit(
            { kind: "host" },
            {
              topic: "refresh.activity",
              dedupeKey: "non-inbox-activity",
              payload: { summary: "Non-inbox activity", detail: "Activity detail", basis: "act-1" },
            },
          );

          const recalled = yield* BotCommitments.recall(owner.id);
          expect(recalled).toBeDefined();
          const parsed = JSON.parse(recalled!.split("\n")[1]!) as {
            commitments: unknown[];
            pendingInbox: Array<{ id: string; title: string }>;
          };
          expect(parsed.commitments).toEqual([]);
          expect(parsed.pendingInbox).toEqual([
            { id: pendingEscalation.message.id, title: "Pending escalated commitment" },
            { id: pendingRunInbox.message.id, title: "Pending bot run item" },
          ]);

          const planRows = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT m.id, substr(json_extract(m.payload_json,'$.title'),1,200) AS title
            FROM topic_messages m
            WHERE m.topic='refresh.inbox'
              AND NOT EXISTS (SELECT 1 FROM desk_decisions d WHERE d.message_id=m.id)
              AND (
                (json_extract(m.source_json,'$.kind')='bot_run' AND json_extract(m.source_json,'$.botId')=${owner.id})
                OR EXISTS (SELECT 1 FROM bot_commitments c WHERE c.bot_id=${owner.id} AND c.inbox_id=m.id)
              )
            ORDER BY m.seq DESC LIMIT 20
          `;
          const details = planRows.map((row) => row.detail);
          expect(details).toContain(
            "SEARCH d USING COVERING INDEX sqlite_autoindex_desk_decisions_1 (message_id=?)",
          );
          expect(details).toContain(
            "SEARCH c USING COVERING INDEX bot_commitments_by_inbox (bot_id=? AND inbox_id=?)",
          );
          expect(details.some((detail) => /\bSCAN\s+(c|bot_commitments)\b/.test(detail))).toBe(
            false,
          );
          const deskIdx = details.findIndex((detail) => detail.includes("desk_decisions"));
          const commitIdx = details.findIndex((detail) =>
            detail.includes("bot_commitments_by_inbox"),
          );
          expect(deskIdx).toBeGreaterThanOrEqual(0);
          expect(commitIdx).toBeGreaterThan(deskIdx);

          yield* desk.decide(pendingRunInbox.message.id, { kind: "adopted" });
          yield* desk.decide(pendingEscalation.message.id, { kind: "adopted" });
          expect(yield* BotCommitments.recall(owner.id)).toBeUndefined();

          const otherRecalled = yield* BotCommitments.recall(other.id);
          expect(otherRecalled).toBeDefined();
          const otherParsed = JSON.parse(otherRecalled!.split("\n")[1]!) as {
            pendingInbox: Array<{ id: string; title: string }>;
          };
          expect(otherParsed.pendingInbox).toEqual([
            { id: otherEscalation.message.id, title: "Other bot escalated commitment" },
            { id: otherBotInbox.message.id, title: "Other bot pending item" },
          ]);
        }),
      true,
    ),
);

it.effect("forwards precheck signal as focused brief when schedule has no gate", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ gate, launches, opened, scan }) =>
        Effect.gen(function* () {
          const runs = yield* BotRunService;
          const { bot } = yield* dailySchedule({
            precheck: { probeId: "demo:direct" },
          });
          yield* runs.registerProbe("demo", bot.id, "direct", async () => ({
            hasWork: true,
            signal: '{"kind":"follow_up","findingId":"f-1"}',
          }));
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
          yield* scan();
          yield* TestClock.adjust(0);
          yield* Queue.take(opened);
          expect(gate.calls).toHaveLength(0);
          expect(launches).toHaveLength(1);
          const runPrompt = yield* providerPrompt(launches[0]!);
          expect(runPrompt).toContain(voice.run);
          expect(runPrompt).toContain("Daily check");
          expect(runPrompt).toContain('{"kind":"follow_up","findingId":"f-1"}');
          expect(runPrompt).not.toContain("Check status");
        }),
      ),
    ),
  ),
);

it.effect("only gives a schedule probe the revision of a fully completed occurrence", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ gate, launches, opened, scan, endThread, open, stop }) =>
        Effect.gen(function* () {
          let runs = yield* BotRunService;
          const checks = { precheck: { probeId: "demo:operating" } };
          const { bot, schedule } = yield* dailySchedule(checks);
          const previous: unknown[] = [];
          const baselineBrief = JSON.stringify({
            findings: Array.from({ length: 30 }, (_, index) => ({
              id: `finding-${index}`,
              status: "open",
              evidence: "Site check requires review",
            })),
          });
          const focusedBrief = '{"findingId":"finding-7","status":"due"}';
          let revision = "radar-v1";
          let due = false;
          const register = () =>
            runs.registerProbe(
              "demo",
              bot.id,
              "operating",
              async ({ previousSuccess }) => {
                previous.push(previousSuccess);
                if (previousSuccess === undefined)
                  return { hasWork: true, signal: baselineBrief, revision };
                if (!due) return { hasWork: false, reason: "No changes or due items" };
                return { hasWork: true, signal: focusedBrief, revision };
              },
              { revisions: true },
            );
          yield* register();

          const tick = Effect.fnUntraced(function* (day: number) {
            const dueAt = scheduleDay(day, 3);
            const result = yield* runs.subscribe(bot.id).pipe(
              Stream.filter(
                (run) =>
                  run.trigger.kind === "schedule" &&
                  run.trigger.dueAt === dueAt &&
                  (run.threadId !== null || run.outcome.status !== "running"),
              ),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* TestClock.setTime(Date.parse(dueAt));
            yield* scan();
            const run = Option.getOrThrow(yield* Fiber.join(result));
            if (run.threadId !== null) yield* Queue.take(opened);
            return run;
          });
          const finish = Effect.fnUntraced(function* (run: BotRun, status: "completed" | "failed") {
            yield* runs.finish(run.id, "operating review", {
              report: { status, artifacts: [], questions: [] },
            });
            yield* endThread(run.threadId!, "completed");
            yield* runs.awaitOutcome(run.id);
          });

          const first = yield* tick(9);
          expect(first.input).toBe(`Daily check\n\n${baselineBrief}`);
          yield* finish(first, "completed");
          const firstCheckpoint = { runId: first.id, dueAt: scheduleDay(9, 3), revision };
          const empty = yield* tick(10);
          expect(previous).toEqual([undefined, firstCheckpoint]);
          expect(empty.outcome.status).toBe("skipped_precheck");
          expect(launches).toHaveLength(1);

          due = true;
          revision = "radar-v2";
          const failed = yield* tick(11);
          expect(failed.input).toBe(`Daily check\n\n${focusedBrief}`);
          yield* finish(failed, "failed");
          const retried = yield* tick(12);
          expect(previous.at(-1)).toEqual(firstCheckpoint);
          expect(retried.input).toBe(failed.input);
          yield* finish(retried, "completed");

          yield* stop;
          const restarted = yield* open();
          runs = yield* BotRunService.pipe(Effect.provide(restarted.context));
          yield* register();

          // Due work can legitimately repeat the same revision and text.
          const nextDue = yield* tick(13);
          expect(previous.at(-1)).toEqual({
            runId: retried.id,
            dueAt: scheduleDay(12, 3),
            revision,
          });
          expect(nextDue.input).toBe(retried.input);
          expect(launches).toHaveLength(4);
          expect(gate.calls).toHaveLength(0);
          yield* finish(nextDue, "completed");

          const tasks = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(restarted.context),
          );
          yield* tasks.upsertBotTask({
            id: ScheduledTaskId.make(schedule.id),
            botId: bot.id,
            projectId: bot.homeProjectId,
            cron: schedule.cron,
            prompt: "Updated daily check",
            enabled: true,
            checks,
          });
          const edited = yield* tick(14);
          expect(previous.at(-1)).toBeUndefined();
          expect(edited.input).toBe(`Updated daily check\n\n${baselineBrief}`);
          yield* finish(edited, "completed");
        }),
      ),
    ),
  ),
);

it.effect("preserves topic-led schedule work without advancing its probe revision", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ opened, scan, endThread }) =>
        Effect.gen(function* () {
          const runs = yield* BotRunService;
          const bus = yield* TopicBus;
          const { bot } = yield* dailySchedule({ precheck: { probeId: "demo:mixed" } });
          const previous: unknown[] = [];
          const started = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          yield* runs.registerProbe(
            "demo",
            bot.id,
            "mixed",
            async ({ previousSuccess }) => {
              previous.push(previousSuccess);
              if (previous.length === 1) {
                started.resolve();
                await release.promise;
              }
              return { hasWork: true, signal: "Finding needs review", revision: "finding-v1" };
            },
            { revisions: true },
          );

          const readOpened = Effect.fnUntraced(function* () {
            const threadId = yield* Queue.take(opened);
            return (yield* runs.listForBot(bot.id, page)).find((run) => run.threadId === threadId)!;
          });
          const complete = Effect.fnUntraced(function* (run: BotRun) {
            yield* runs.finish(run.id, "Reviewed");
            yield* endThread(run.threadId!, "completed");
            expect((yield* runs.awaitOutcome(run.id)).outcome.status).toBe("succeeded");
          });

          yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
          yield* scan();
          yield* Effect.promise(() => started.promise);
          const { message } = yield* bus.emit(
            { kind: "user" },
            { topic: "vos.finding", payload: { findingId: "f1" } },
          );
          yield* runs.requestWake({
            botId: bot.id,
            trigger: {
              kind: "topic",
              topic: message.topic,
              messageId: message.id,
              seq: message.seq,
            },
            input: "Finding event",
            dedupeKey: `topic:${message.id}`,
          });
          release.resolve();
          const mixed = yield* readOpened();
          expect(mixed.trigger.kind).toBe("topic");
          expect(mixed.coalescedCount).toBe(2);
          expect(mixed.input).toContain("Finding event");
          expect(mixed.input).toContain("Daily check\n\nFinding needs review");
          yield* complete(mixed);

          yield* TestClock.setTime(Date.parse(scheduleDay(10, 3)));
          yield* scan();
          const next = yield* readOpened();
          expect(previous).toEqual([undefined, undefined]);
          expect(next.input).toBe("Daily check\n\nFinding needs review");
          yield* complete(next);
        }),
      ),
    ),
  ),
);

it.effect(
  "alerts refresh.inbox once on 2 consecutive failed runs, ignores skipped runs, and resets after success",
  () =>
    beforeDue().pipe(
      Effect.andThen(
        withFixture(({ endThread, opened, scan }) =>
          Effect.gen(function* () {
            const runs = yield* BotRunService;
            const bus = yield* TopicBus;
            const { bot } = yield* dailySchedule({
              precheck: { probeId: "demo:flaky" },
            });
            let mode: "skip" | "fail" | "wake" = "fail";
            yield* runs.registerProbe("demo", bot.id, "flaky", async () => {
              if (mode === "skip") return { hasWork: false, reason: "quiet" };
              if (mode === "fail") throw new Error("boom");
              return { hasWork: true, signal: "work" };
            });
            const tick = Effect.fnUntraced(function* (day: number) {
              yield* TestClock.setTime(Date.parse(scheduleDay(day, 3)));
              yield* scan();
              yield* TestClock.adjust(0);
            });
            const readAlerts = () =>
              bus
                .read("refresh.inbox", { limit: 20 })
                .pipe(
                  Effect.map((messages) =>
                    messages.filter((m) =>
                      m.dedupeKey?.startsWith(`bot:${bot.id}:consecutive-failures:`),
                    ),
                  ),
                );

            yield* tick(9);
            const [failed] = yield* runs.listRunning(true);
            expect(failed).toMatchObject({
              botId: bot.id,
              threadId: null,
              outcome: { status: "errored" },
            });
            expect(yield* runs.listRunning()).toEqual([]);
            mode = "skip";
            yield* tick(10);
            expect(yield* runs.listRunning(true)).toEqual([failed]);
            expect(yield* readAlerts()).toHaveLength(0);

            mode = "fail";
            yield* tick(11);
            expect(yield* readAlerts()).toHaveLength(1);

            yield* tick(12);
            const [latest] = yield* runs.listRunning(true);
            expect(latest?.id).not.toBe(failed!.id);
            expect(yield* readAlerts()).toHaveLength(1);

            mode = "wake";
            yield* tick(13);
            const threadId = yield* Queue.take(opened);
            const [running] = yield* runs.listForBot(bot.id, page);
            yield* runs.finish(running!.id, "recovered");
            yield* endThread(threadId, "completed");
            yield* runs.awaitOutcome(running!.id);
            expect(yield* runs.listRunning(true)).toEqual([latest]);
            const manualRun = yield* runs.trigger(bot.id, manual);
            yield* runs.finish(manualRun.id, "unrelated");
            yield* endThread(manualRun.threadId!, "completed");
            yield* runs.awaitOutcome(manualRun.id);
            expect(yield* runs.listRunning(true)).toEqual([latest]);
            const pending = { filter: "pending", limit: 50 } as const;
            expect((yield* runs.listForBot(bot.id, pending)).map((run) => run.id)).toEqual([
              latest!.id,
              expect.any(String),
              failed!.id,
            ]);
            const retry = yield* runs.trigger(bot.id, latest!.trigger);
            yield* runs.finish(retry.id, "recovered this occurrence");
            yield* endThread(retry.threadId!, "completed");
            yield* runs.awaitOutcome(retry.id);
            const [stillPending] = yield* runs.listRunning(true);
            expect(stillPending?.id).toBeDefined();
            expect(stillPending?.id).not.toBe(latest!.id);
            expect((yield* runs.listForBot(bot.id, pending)).map((run) => run.id)).toEqual([
              stillPending!.id,
              failed!.id,
            ]);
            expect((yield* runs.get(latest!.id)).outcome.status).toBe("errored");

            mode = "fail";
            yield* tick(14);
            expect(yield* readAlerts()).toHaveLength(1);
            yield* tick(15);
            expect(yield* readAlerts()).toHaveLength(2);
          }),
        ),
      ),
    ),
);

it.effect(
  "links a commitment to an executionThreadId, recalls it, and wakes verification when the thread completes",
  () =>
    withFixture(
      ({ endThread, launches, opened, threads }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          const ceo = yield* registry.create(
            { name: "CEO", from: { kind: "manual", prompt: "Lead" } },
            { kind: "user" },
          );
          yield* registry.setEnabled(ceo.id, true);
          const executionThreadId = ThreadId.make("exec-thread-1");
          const now = yield* DateTime.now;
          const execRun: OrchestrationV2Run = {
            id: RunId.make(`first:${executionThreadId}`),
            ordinal: 1,
            threadId: executionThreadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            providerThreadId: null,
            rootNodeId: null,
            activeAttemptId: null,
            userMessageId: MessageId.make("exec-msg-1"),
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          threads.set(executionThreadId, {
            projection: {
              thread: {
                id: executionThreadId,
                projectId: ProjectId.make("project-1"),
                deletedAt: null,
              },
              runs: [execRun],
              messages: [],
            } as unknown as OrchestrationV2ThreadProjection,
            events: yield* Queue.unbounded<OrchestrationV2StoredEvent>(),
            error: null,
            deleted: false,
          });

          const ceoRun = yield* runs.trigger(ceo.id, manual);
          const ceoThreadId = yield* Queue.take(opened);
          const created = yield* runs.promise(
            ceoThreadId,
            "Verify fix PR",
            { kind: "deadline" },
            executionThreadId,
          );
          expect(created.executionThreadId).toBe(executionThreadId);

          const recalled = yield* BotCommitments.recall(ceo.id);
          expect(recalled).toContain(`"executionThreadId":"${executionThreadId}"`);

          yield* runs.finish(ceoRun.id, "waiting for execution thread");
          yield* endThread(ceoThreadId, "completed");
          yield* runs.awaitOutcome(ceoRun.id);

          yield* endThread(executionThreadId, "completed");
          yield* TestClock.adjust(0);

          yield* Queue.take(opened);
          const wakePrompt = yield* providerPrompt(launches.at(-1)!);
          expect(wakePrompt).toContain(
            `Review commitment ${created.id} (executionThreadId=${executionThreadId})`,
          );
        }),
      true,
    ),
);

it.effect("finish stores a Task Report JSON and leaves it NULL when absent", () =>
  withFixture(() =>
    Effect.gen(function* () {
      const sql = yield* BotDatabase;
      const runs = yield* BotRunService;
      for (const [botId, runId] of [
        ["report-bot", "run-report"],
        ["plain-bot", "run-plain"],
      ] as const) {
        yield* sql`INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json, credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
          VALUES (${botId}, ${botId}, '{}', 'project-report', '{}', '[]', '[]', '{"kind":"manual","prompt":"Report"}', 'enabled', '{"kind":"user"}')`;
        yield* sql`INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
          VALUES (${runId}, ${botId}, '{"kind":"manual","by":"user"}', '2026-12-24T00:00:00.000Z', 'running')`;
      }
      const report = {
        status: "needs_input" as const,
        artifacts: [{ url: "https://example.com/report", title: "Report" }],
        questions: ["Which dataset should I use?"],
      };
      const finishWithReport = runs.finish as unknown as (
        id: BotRunId,
        summary: string,
        options: { readonly report: typeof report },
      ) => Effect.Effect<void>;
      yield* finishWithReport("run-report" as BotRunId, "Need input", { report });
      const [stored] = yield* sql<{ finish_report_json: string | null }>`
        SELECT finish_report_json FROM bot_runs WHERE id = 'run-report'
      `;
      expect(JSON.parse(stored!.finish_report_json!)).toEqual(report);

      yield* runs.finish("run-plain" as BotRunId, "Done");
      const [plainStored] = yield* sql<{ finish_report_json: string | null }>`
        SELECT finish_report_json FROM bot_runs WHERE id = 'run-plain'
      `;
      expect(plainStored!.finish_report_json).toBeNull();
    }),
  ),
);

it.effect("clearScheduleGate removes the wake gate while preserving precheck", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ gate, launches, opened, scan }) =>
        Effect.gen(function* () {
          const registry = yield* BotRegistry;
          const runs = yield* BotRunService;
          const { bot, schedule } = yield* dailySchedule({
            precheck: { probeId: "demo:keep" },
            gate: smallGate,
          });
          yield* runs.registerProbe("demo", bot.id, "keep", async () => ({
            hasWork: true,
            signal: '{"findingId":"f-keep"}',
          }));
          const updated = yield* registry.clearScheduleGate(bot.id, schedule.id);
          expect(updated.schedules[0]?.precheck?.probeId).toBe("demo:keep");
          expect(updated.schedules[0]?.gate).toBeUndefined();

          yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
          yield* scan();
          yield* TestClock.adjust(0);
          yield* Queue.take(opened);
          expect(gate.calls).toHaveLength(0);
          const wakePrompt = yield* providerPrompt(launches.at(-1)!);
          expect(wakePrompt).toContain('{"findingId":"f-keep"}');
        }),
      ),
    ),
  ),
);

it.effect(
  "run_yield preserves delivered summary when a run crashes or times out during trailing cleanup, and classifies unyielded failures",
  () =>
    withFixture(({ opened, endThread }) =>
      Effect.gen(function* () {
        const registry = yield* BotRegistry;
        const runs = yield* BotRunService;
        const sql = yield* BotDatabase;

        const bot = yield* registry.create(
          {
            name: "YieldBot",
            from: { kind: "manual", prompt: "Deliver and clean up" },
          },
          { kind: "user" },
        );
        yield* registry.setEnabled(bot.id, true);

        // 1. Run calls yieldRun before trailing thread failure -> preserved as succeeded with deliverable intact.
        const yieldedRun = yield* runs.trigger(bot.id, manual, "run with yield");
        const yieldedThread = yield* Queue.take(opened);
        const receipt = yield* runs.yieldRun(
          yieldedRun.id,
          "PR #42 verified and ready for review",
          {
            artifacts: [{ url: "https://example.com/pr/42", title: "PR #42" }],
            gateVerdict: "pass",
          },
        );
        expect(receipt.botRunId).toBe(yieldedRun.id);

        yield* endThread(yieldedThread, "failed", "cleanup hook crashed");
        const preservedOutcome = yield* runs.awaitOutcome(yieldedRun.id);
        expect(preservedOutcome.outcome).toEqual({
          status: "succeeded",
          summary: "PR #42 verified and ready for review",
        });
        expect(preservedOutcome.yieldSummary).toBe("PR #42 verified and ready for review");
        expect(preservedOutcome.failureClass).toBeUndefined();

        // 2. Unyielded run failing with auth error persists structured failureClass = runtime_fatal.
        const failedRun = yield* runs.trigger(bot.id, manual, "run without yield");
        const failedThread = yield* Queue.take(opened);
        yield* endThread(failedThread, "failed", "API key unauthorized");
        const failedOutcome = yield* runs.awaitOutcome(failedRun.id);
        expect(failedOutcome.outcome).toEqual({
          status: "errored",
          reason: "API key unauthorized",
        });
        expect(failedOutcome.failureClass).toBe("runtime_fatal");

        // 3. Blocking gateVerdict on finish records quality_rejected and parks linked board item under review_rejected.
        const reviewRun = yield* runs.trigger(bot.id, manual, "quality gate check");
        const reviewThread = yield* Queue.take(opened);
        yield* sql`
          INSERT INTO bot_board_items (
            id, bot_id, kind, title, lane, priority, linked_run_id, created_by, created_at, updated_at
          )
          VALUES (
            'b_gate_1', ${bot.id}, 'dispatch', 'Quality gate target', 'in_progress', 1,
            ${reviewRun.id}, 'bot', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'
          )
        `;
        yield* runs.finish(reviewRun.id, "Found 2 blocking test gaps", {
          report: {
            status: "completed",
            gateVerdict: "block",
            artifacts: [],
            questions: [],
          },
        });
        yield* endThread(reviewThread, "completed");
        const blockedOutcome = yield* runs.awaitOutcome(reviewRun.id);
        expect(blockedOutcome.failureClass).toBe("quality_rejected");

        const [boardRow] = yield* sql<{
          readonly lane: string;
          readonly blocker_kind: string | null;
          readonly blocker_summary: string | null;
        }>`SELECT lane, blocker_kind, blocker_summary FROM bot_board_items WHERE id = 'b_gate_1'`;
        expect(boardRow?.lane).toBe("needs_action");
        expect(boardRow?.blocker_kind).toBe("review_rejected");
        expect(boardRow?.blocker_summary).toContain("[quality_rejected]");
      }),
    ),
);
