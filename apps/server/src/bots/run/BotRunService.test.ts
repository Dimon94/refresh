import { promptMemory } from "../memory/BotMemory.ts";
import { voice } from "../BotVoice.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type BotRun,
  type ScheduleChecks,
  type BotRunId,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { PluginTextGeneration } from "../../plugins/textGeneration/PluginTextGeneration.ts";
import * as ServerConfig from "../../config.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import {
  ThreadLaunchError,
  ThreadLaunchService,
} from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { BotDatabase } from "../BotDatabase.ts";
import {
  BotRegistry,
  BuiltInDesk,
  BotRunService,
  TemplateLoader,
  TopicBus,
  botRunEnvForThread,
  layer,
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

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dd782-" });
  const projects = new Map<ProjectId, string>();
  const threads = new Map<ThreadId, FixtureThread>();
  const launches: Array<{
    title: string;
    generateTitle: boolean | undefined;
    text: string | undefined;
    cwd: string | undefined;
    env: Record<string, string>;
  }> = [];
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
        expect(input.runtimeMode).toBe("auto");
        launches.push({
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
              return thread === undefined
                ? null
                : ({ lastError: thread.error } as OrchestrationV2ThreadShell);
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
  const services = layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PluginTextGeneration)({
          generate: (_, input) =>
            Effect.sync(() => {
              gate.calls.push(input.prompt);
              return { text: gate.text };
            }),
        }),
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
        ServerConfig.layerTest(home, home),
      ),
    ),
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
    available,
    gate,
    failLaunch,
    threads,
    context,
    endThread,
    interrupted,
    opened,
    open,
    stop,
  };
});

const withFixture = <A, E, R>(
  test: (harness: Effect.Success<typeof fixture>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const harness = yield* fixture;
    return yield* test(harness).pipe(Effect.provide(harness.context));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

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
  withFixture(({ open, stop, interrupted }) =>
    Effect.gen(function* () {
      const registry = yield* BotRegistry;
      const runs = yield* BotRunService;
      const bot = yield* registry.create(
        { name: "Timeout", from: { kind: "manual", prompt: "Check status" } },
        { kind: "user" },
      );
      const run = yield* runs.trigger(bot.id, manual);
      yield* TestClock.adjust("59 minutes");
      expect((yield* runs.get(run.id)).outcome.status).toBe("running");
      expect(interrupted).toEqual([]);
      yield* stop;

      const restarted = yield* open();
      yield* Effect.gen(function* () {
        const recovered = yield* BotRunService;
        expect((yield* recovered.get(run.id)).startedAt).toBe(run.startedAt);
        yield* TestClock.adjust("59 seconds");
        expect((yield* recovered.get(run.id)).outcome.status).toBe("running");
        expect(interrupted).toEqual([]);
        yield* TestClock.adjust("1 second");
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
);

it.effect("S8 catches up once after downtime, then follows the next cron occurrence", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ open, stop, launches, opened, endThread }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          yield* TestClock.adjust(0);
          const sql = yield* BotDatabase;
          expect(
            yield* sql`SELECT next_due_at FROM bot_schedules WHERE id = ${schedule.id}`,
          ).toEqual([{ next_due_at: scheduleDay(9, 3) }]);
          yield* stop;
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 5)));
          const restarted = yield* open();
          yield* Effect.gen(function* () {
            const runs = yield* BotRunService;
            const registry = yield* BotRegistry;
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
            yield* Queue.take(opened);
            expect(launches).toHaveLength(2);
            expect(yield* runs.listForBot(bot.id, page)).toHaveLength(2);
          }).pipe(Effect.provide(restarted.context));
        }),
      ),
    ),
  ),
);

it.effect("pausing a Bot skips due times and resumes only its enabled Schedule", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ opened }) =>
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
          yield* TestClock.adjust(0);
          yield* registry.setEnabled(bot.id, false);
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 5)));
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
      withFixture(({ launches }) =>
        Effect.gen(function* () {
          const { bot, schedule } = yield* dailySchedule();
          const runs = yield* BotRunService;
          const registry = yield* BotRegistry;
          const sql = yield* BotDatabase;
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 2)) + 59 * 60_000);
          const run = yield* runs.trigger(bot.id, manual);
          const [busy] = yield* Effect.all(
            [Effect.flip(runs.trigger(bot.id, manual)), TestClock.adjust("1 minute")],
            { concurrency: 2 },
          );
          expect(busy).toMatchObject({ _tag: "BotBusyError", message: "上一轮仍在运行" });
          const skipped = { status: "skipped", dueAt: scheduleDay(9, 3), reason: "上一轮仍在运行" };
          const [row] = yield* sql<{ last_result_json: string }>`
        SELECT last_result_json FROM bot_schedules WHERE id = ${schedule.id}
      `;
          expect(JSON.parse(row!.last_result_json)).toEqual(skipped);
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
          title: "Probe",
          generateTitle: true,
          text: [voice.run, template.soul, template.prompt, "Run input"].join("\n\n"),
          env: { REFRESH_BOT_RUN_ID: first.id },
        });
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
        expect(yield* fs.readDirectory(receipt.homeDir)).toEqual([]);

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
          '!memory {"action":"remember","text":"Use the UTC clock"}',
          true,
        );
        expect(fact).toContain("Use the UTC clock");
        threads.get(threadId)!.deleted = true;
        const dueAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const second = yield* runs.trigger(
          bot.id,
          { kind: "schedule", scheduleId: bot.schedules[0]!.id, dueAt },
          "Scheduled input",
        );
        const updated = yield* templates.load("probe");
        expect(updated.version).not.toEqual(template.version);
        expect(second.templateVersion).toEqual(updated.version);
        expect(launches[1]?.text).toBe(
          [
            voice.run,
            template.soul,
            "Updated template prompt.",
            bot.schedules[0]!.prompt,
            fact,
            "Scheduled input",
          ].join("\n\n"),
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
              instanceId: ProviderInstanceId.make("cursor"),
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
  "S5 judges the 60-second window (finish at 59 seconds: %s)",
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
        yield* TestClock.adjust("59 seconds");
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
      expect(JSON.parse((yield* runs.start(second!.id)).input!)).toEqual(a);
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
      yield* TestClock.adjust("29 seconds");
      expect(launches).toHaveLength(2);
      yield* TestClock.adjust("1 second");
      yield* Queue.take(opened);
      const [third] = yield* runs.listForBot(author.id, page);
      expect(JSON.parse(third!.input!)).toEqual(b);
      expect(launches).toHaveLength(3);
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
          expect(yield* Effect.flip(runs.trigger(bot.id, run!.trigger, run!.input!))).toMatchObject(
            { _tag: "BotBusyError" },
          );
          expect(launches).toHaveLength(1);
          expect((yield* events.readRunEnded(run!.id))?.payload).toMatchObject({
            runId: run!.id,
            outcome: { status: "timed_out" },
          });
        }).pipe(Effect.provide(restarted.context));
      }),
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
      withFixture(({ gate, launches, opened }) =>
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
          yield* TestClock.adjust(0);
          const tick = (day: number) => TestClock.setTime(Date.parse(scheduleDay(day, 3)));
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
          expect(gate.calls[0]).toContain("item 17");
          expect(launches).toHaveLength(0);
          gate.text = '{"shouldWake":true,"focusedBrief":"Review #17"}';
          yield* tick(11);
          yield* Queue.take(opened);
          expect(launches.map((l) => l.text)).toEqual([
            voice.run + "\n\nCheck status\n\nDaily check\n\nReview #17",
          ]);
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
        withFixture(({ gate, launches }) =>
          Effect.gen(function* () {
            const { bot } = yield* dailySchedule({ gate: smallGate });
            const runs = yield* BotRunService;
            gate.text = '{"shouldWake":true,"focusedBrief":" "}';
            yield* TestClock.adjust(0);
            for (const [offset, expected] of [1, 1, 2, 2, 2, 3, 3, 3, 3, 3, 4, 5, 5, 6].entries()) {
              if (offset === 10) gate.text = '{"shouldWake":false}';
              if (offset === 11) gate.text = "not JSON";
              yield* TestClock.setTime(Date.parse(scheduleDay(9 + offset, 3)));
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
      withFixture(({ gate, launches }) =>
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
          yield* TestClock.adjust(0);
          yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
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
          expect(launches.map((l) => l.text)).toEqual([voice.run + "\n\nCheck status"]);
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
      yield* sql`DROP TABLE bot_runs`;
      yield* sql`CREATE TABLE bot_runs (id TEXT PRIMARY KEY,bot_id TEXT,trigger_json TEXT,started_at TEXT,ended_at TEXT,status TEXT,finish_summary TEXT)`;
      yield* sql`INSERT INTO bot_runs VALUES ('old',${bot.id},'{"kind":"manual","by":"user"}','2026-01-01T00:00:00.000Z','2026-01-01T00:01:00.000Z','succeeded','kept')`;
      yield* stop;
      const restarted = yield* open();
      yield* Effect.gen(function* () {
        const runs = yield* BotRunService;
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
  "DD-921 rejects implicit gate model %s before generation",
  (model) =>
    beforeDue().pipe(
      Effect.andThen(
        withFixture(({ gate, launches }) =>
          Effect.gen(function* () {
            const { bot } = yield* dailySchedule({
              gate: { ...smallGate, model: { instanceId: ProviderInstanceId.make("pi"), model } },
            });
            gate.text = '{"shouldWake":true,"focusedBrief":"Review #17"}';
            const runs = yield* BotRunService;
            yield* TestClock.adjust(0);
            yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
            expect(gate.calls).toHaveLength(0);
            expect(launches).toHaveLength(0);
            expect((yield* runs.listForBot(bot.id, page))[0]?.outcome.status).toBe("skipped_gate");
          }),
        ),
      ),
    ),
);

it.effect("DD-921 withholds quoted credentials from history, gate input and the main thread", () =>
  beforeDue().pipe(
    Effect.andThen(
      withFixture(({ gate, launches }) =>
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
          yield* TestClock.adjust(0);
          const tick = (day: number) => TestClock.setTime(Date.parse(scheduleDay(day, 3)));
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
  yield* TestClock.adjust(0);
  yield* TestClock.setTime(Date.parse(scheduleDay(9, 3)));
  yield* Fiber.join(settled);
});

it.effect(
  "keeps ordered gate and Run choices on one scheduled Run and persists the projection",
  () =>
    beforeDue().pipe(
      Effect.andThen(
        withFixture(({ available, gate, launches }) =>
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
            yield* tickPool(runs, bot);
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
      withFixture(({ available, gate, launches, failLaunch }) =>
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
          yield* tickPool(runs, bot);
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
      withFixture(({ available, gate, launches }) =>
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
          yield* tickPool(runs, bot);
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
