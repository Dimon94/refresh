import { layerRunReportsOff } from "../run/runReportsOff.testLayer.ts";
import { hash } from "../memory/storage.ts";
import {
  listMemory,
  LockedMemoryError,
  memory as requestMemory,
  promptMemory,
  resident,
  setMemoryLocked,
} from "../memory/BotMemory.ts";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  BotDeletedError,
  BotId,
  botConversationThreadId,
  DecideInboxInput,
  InboxDecidedNotification,
  InboxItem,
  BotRunId,
  type CreateBotInput,
  type BotRun,
} from "@t3tools/contracts/bots";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type Project } from "@t3tools/contracts/project";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Stream from "effect/Stream";
import * as Statement from "effect/sql/Statement";
import { expect, it } from "@effect/vitest";

import * as Contract from "./services.ts";
import * as BotProbe from "../run/BotProbe.ts";
import { BotWakeWindow } from "../run/wakeQueue.ts";
import { printProbeReport } from "../../cli/bot.ts";
import * as BotAwarenessService from "../awareness/BotAwarenessService.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as ConversationPrompt from "../conversations/BotConversationPrompt.ts";
import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

const botId = BotId.make("bot");
const runId = BotRunId.make("run");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const create: CreateBotInput = { from: { kind: "manual", prompt: "Fixture" } };
const by = { kind: "user" } as const;
const page = { limit: 1 };
const topic = "example.topic";

const probeDay = { year: 2026, month: 7, day: 1 };
const localTime = { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true };
const s1Start = DateTime.toEpochMillis(
  DateTime.makeZonedUnsafe({ ...probeDay, hour: 8, minute: 30 }, localTime),
);
const s1NextDue = DateTime.formatIso(
  DateTime.toUtc(DateTime.makeZonedUnsafe({ ...probeDay, hour: 9 }, localTime)),
);
const now = IsoDateTime.make("2026-07-01T12:00:00.000Z");
const probe = { from: { kind: "template", templateId: "probe" } } as const;

function layerForBots(baseDir: string, launches: ThreadLaunch.ThreadLaunchInput[]) {
  const scanSources: Array<Effect.Effect<void>> = [];
  const manualScheduler = Scheduler.Scheduler.of({
    register: Effect.fnUntraced(function* <E, R2>(
      _name: string,
      runDueWork: Effect.Effect<void, E, R2>,
    ) {
      const context = yield* Effect.context<R2>();
      scanSources.push(runDueWork.pipe(Effect.ignoreCause, Effect.provideContext(context)));
    }) as Scheduler.Scheduler["Service"]["register"],
  });
  const manualSchedulerLayer = Layer.succeed(Scheduler.Scheduler, manualScheduler);
  const projects = new Map<string, Project>();
  const settled = new Set<ThreadId>();
  const receipts = new Set<CommandId>();
  const projectsLayer = Layer.mock(ProjectService.ProjectService)({
    getByWorkspaceRoot: (workspaceRoot) =>
      Effect.sync(() => Option.fromNullishOr(projects.get(workspaceRoot))),
    bootstrap: ({ projectId, title, workspaceRoot }) =>
      Effect.sync(() => {
        const project = {
          id: projectId,
          title,
          workspaceRoot,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          defaultModelSelection: null,
          scripts: [],
        };
        projects.set(workspaceRoot, project);
        return { project, created: true };
      }),
  });
  const gitVcsDriverLayer = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));
  const serverConfigLayer = ServerConfig.layerTest(baseDir, baseDir);
  const managedFoldersLayer = ManagedProjectFolders.layer.pipe(
    Layer.provide(projectsLayer),
    Layer.provide(
      Layer.mock(GitWorkflow.GitWorkflowService)({
        repositoryRoot: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(gitVcsDriverLayer),
    Layer.provideMerge(serverConfigLayer),
  );
  const threadLaunchMock = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Effect.sync(() => {
        launches.push(input);
        const launchedRun = {
          id: RunId.make(`fixture:${input.threadId}`),
          userMessageId: input.initialMessage?.messageId ?? MessageId.make("fixture"),
          status: "running",
        };
        return {
          threadId: input.threadId!,
          resumed: false,
          projection: { runs: [launchedRun] } as never,
        };
      }),
  });
  const threadManagementMock = Layer.mock(ThreadManagement.ThreadManagementService)({
    hasReceipt: (id) => Effect.sync(() => receipts.has(id)),
    waitForThread: () => Effect.never,
    getThreadProjection: () => Effect.succeed(null as never),
    dispatch: (command) =>
      Effect.sync(() => {
        if (receipts.has(command.commandId)) {
          return { sequence: receipts.size, storedEvents: [], replayed: true } as const;
        }
        receipts.add(command.commandId);
        if (command.type === "thread.settle") settled.add(command.threadId);
        if (command.type === "thread.unsettle") settled.delete(command.threadId);
        return { sequence: receipts.size, storedEvents: [] };
      }),
    getThreadShell: (id) =>
      Effect.sync(() => {
        const input = launches.find((launch) => launch.threadId === id);
        return input === undefined
          ? null
          : ({
              id,
              projectId: input.projectId,
              deletedAt: null,
              worktreePath: null,
              settledOverride: settled.has(id) ? "settled" : null,
            } as OrchestrationV2ThreadShell);
      }),
  });
  return Layer.merge(
    Contract.layer,
    ConversationPrompt.layer.pipe(
      Layer.provide(BotAwarenessService.layer.pipe(Layer.provide(BotDatabase.layer))),
    ),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(threadLaunchMock, threadManagementMock)),
    Layer.provideMerge(managedFoldersLayer),
    Layer.provide(gitVcsDriverLayer),
    Layer.provide(layerRunReportsOff),
    Layer.provide(Layer.mock(ProviderInstanceRegistry)({ getInstance: () => Effect.undefined })),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(ProcessRunner.layer),
    Layer.provideMerge(
      ScheduledTaskService.layer.pipe(
        Layer.provideMerge(manualSchedulerLayer),
        Layer.provide(NodeCrypto.layer),
        Layer.provideMerge(ManagedPolicy.layerTest()),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mergeAll(threadLaunchMock, threadManagementMock, managedFoldersLayer)),
      ),
    ),
    Layer.provide(Layer.succeed(BotWakeWindow, 0)),
  );
}

const withBotServices = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  launches: ThreadLaunch.ThreadLaunchInput[] = [],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "dd780-bots-" });
    return yield* body.pipe(Effect.provide(layerForBots(baseDir, launches)));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SqlitePersistence.layerMemory),
    ),
  );

it.effect(
  "S1 copies the probe schedule disabled, preserves its switch and shows the next cron time",
  () =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      yield* TestClock.setTime(s1Start);
      const updates = yield* registry.subscribe().pipe(
        Stream.take(2),
        Stream.tap((items) => (items.length === 0 ? registry.create(probe, by) : Effect.void)),
        Stream.runCollect,
      );
      expect(updates[0]).toEqual([]);
      const first = updates[1]?.[0];
      if (!first) throw new Error("Missing probe");
      const second = yield* registry.create(probe, by);
      expect(first.avatar).not.toEqual(second.avatar);
      const customized = yield* registry.create(
        {
          ...probe,
          avatar: {
            shape: "cat",
            color: "teal",
            customColor: "#38bdf8",
            eyes: "oval",
            accessory: "visor",
          },
        },
        by,
      );
      expect(customized.avatar).toEqual({
        shape: "cat",
        color: "teal",
        customColor: "#38bdf8",
        eyes: "oval",
        accessory: "visor",
      });
      const updatedAvatar = yield* registry.update(customized.id, {
        avatar: { shape: "hex", color: "amber", eyes: "marks" },
      });
      expect(updatedAvatar.avatar).toEqual({ shape: "hex", color: "amber", eyes: "marks" });
      expect(updatedAvatar.avatar.accessory).toBeUndefined();
      expect(updatedAvatar.avatar.customColor).toBeUndefined();
      expect(first.credentialRefs).toEqual([]);
      expect(first.allowedTopics).toEqual(["refresh.activity", "refresh.inbox"]);
      expect(first.status).toBe("disabled");
      expect(first.schedules).toEqual([
        expect.objectContaining({
          cron: "0 9 * * *",
          prompt: "Run the Refresh Bot probe.",
          enabled: false,
          nextDueAt: null,
        }),
      ]);
      const [schedule] = first.schedules;
      const [otherSchedule] = second.schedules;
      expect(schedule!.id).not.toBe(otherSchedule!.id);

      yield* registry.setEnabled(first.id, true);
      const read = () =>
        registry.list().pipe(Effect.map((bots) => bots.find((bot) => bot.id === first.id)));
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [
          {
            id: schedule!.id,
            enabled: false,
            nextDueAt: null,
          },
        ],
      });
      expect(
        yield* Effect.flip(registry.setScheduleEnabled(first.id, otherSchedule!.id, true)),
      ).toMatchObject({ _tag: "BotValidationError" });
      yield* registry.setScheduleEnabled(first.id, schedule!.id, true);
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [{ id: schedule!.id, enabled: true, nextDueAt: s1NextDue }],
      });
      yield* registry.setEnabled(first.id, false);
      expect(yield* read()).toMatchObject({
        status: "disabled",
        schedules: [{ id: schedule!.id, enabled: true, nextDueAt: null }],
      });
      yield* registry.setEnabled(first.id, true);
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [{ id: schedule!.id, enabled: true, nextDueAt: s1NextDue }],
      });
      yield* registry.setScheduleEnabled(first.id, schedule!.id, false);
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [{ id: schedule!.id, enabled: false, nextDueAt: null }],
      });
    }).pipe(withBotServices),
);

it.effect(
  "S2 rejects deleting an enabled Bot and retains two Runs and existing memory after removal",
  () =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const sql = yield* BotDatabase.BotDatabase;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bot = yield* registry.create(probe, by);
      const home = yield* Contract.ensureBotHomeProject(bot.id, "Probe renamed");
      expect(home.projectId).toBe(bot.homeProjectId);
      const memory = path.join(home.homeDir, "MEMORY.md");
      expect(yield* fs.exists(path.join(home.homeDir, "memory"))).toBe(true);
      yield* fs.writeFileString(memory, "prior memory");
      yield* sql`
      INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
      VALUES ('first', ${bot.id}, '{"kind":"manual","by":"user"}', ${now}, 'succeeded'),
             ('second', ${bot.id}, '{"kind":"manual","by":"user"}', ${now}, 'errored')
    `;
      yield* registry.setEnabled(bot.id, true);
      const blocked = yield* Effect.flip(registry.remove(bot.id));
      expect(blocked).toMatchObject({ _tag: "BotStillEnabledError", botId: bot.id });
      expect(yield* registry.list()).toMatchObject([{ id: bot.id, status: "enabled" }]);

      yield* registry.setEnabled(bot.id, false);
      yield* registry.remove(bot.id);
      expect(yield* registry.list()).toEqual([]);
      expect(
        yield* sql`SELECT id, status FROM bot_runs WHERE bot_id = ${bot.id} ORDER BY id`,
      ).toEqual([
        { id: "first", status: "succeeded" },
        { id: "second", status: "errored" },
      ]);
      expect(yield* fs.readFileString(memory)).toBe("prior memory");
      expect(yield* Contract.ensureBotHomeProject(bot.id, "Probe")).toEqual(home);
    }).pipe(withBotServices),
);

it.effect(
  "S15 accepts GSC_TOKEN without reading its value and rejects a token without echoing it",
  () => {
    const messages: unknown[] = [];
    return Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const sql = yield* BotDatabase.BotDatabase;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const token = "fixture:.actual/token=value";
      expect(Contract.parseCredentialRef("GSC_TOKEN")).toBe("GSC_TOKEN");
      expect(Contract.parseCredentialRef("GSC_TOKEN\n")).toMatchObject({
        _tag: "CredentialRefInvalid",
      });
      const bot = yield* registry.create({ ...probe, credentialRefs: ["GSC_TOKEN"] }, by);
      const rejected = yield* Effect.flip(
        registry.create({ ...probe, credentialRefs: ["GSC_TOKEN", token] }, by),
      );
      const update = yield* Effect.flip(registry.update(bot.id, { credentialRefs: [token] }));
      expect(rejected).toMatchObject({ _tag: "BotValidationError" });
      expect(update).toEqual(rejected);
      expect(String(rejected)).not.toContain(token);
      expect(yield* registry.list()).toMatchObject([{ id: bot.id, credentialRefs: ["GSC_TOKEN"] }]);
      expect(yield* sql`SELECT credential_refs_json FROM bots`).toEqual([
        { credential_refs_json: '["GSC_TOKEN"]' },
      ]);
      const files = (yield* fs.readDirectory(baseDir)).filter((file) =>
        file.startsWith("bots.sqlite"),
      );
      const storedBytes = yield* Effect.forEach(files, (file) =>
        fs.readFile(path.join(baseDir, file)),
      );
      const persisted = storedBytes.map((bytes) => new TextDecoder().decode(bytes)).join("");
      expect(persisted).not.toContain(token);
      expect(JSON.stringify(messages)).not.toContain(token);
    }).pipe(
      withBotServices,
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            messages.push(message);
          }),
        ]),
      ),
    );
  },
);

it.effect("rejects replay providers and allows other configured Refresh providers", () =>
  Effect.gen(function* () {
    const registry = yield* Contract.BotRegistry;
    const bad = yield* Effect.flip(
      registry.create(
        {
          ...probe,
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
        },
        by,
      ),
    );
    expect(bad).toMatchObject({
      _tag: "BotValidationError",
      message: "This model is not supported for Bots.",
    });
    expect(yield* registry.list()).toEqual([]);

    const created = yield* registry.create(
      {
        ...probe,
        modelSelection: { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4" },
      },
      by,
    );
    expect(created.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4",
    });
  }).pipe(withBotServices),
);

it.effect("validates a Bot's allowed topics using the TopicBus name format", () =>
  Effect.gen(function* () {
    const registry = yield* Contract.BotRegistry;
    const allowedTopics = ["example_team.daily-check.v2", "refresh.activity"];
    const bot = yield* registry.create({ ...probe, allowedTopics }, by);
    for (const topic of ["example", "Example.topic", "example..topic", "refresh.unreserved"]) {
      expect(yield* Effect.flip(registry.update(bot.id, { allowedTopics: [topic] }))).toMatchObject(
        { _tag: "BotValidationError" },
      );
    }
    expect(yield* registry.list()).toMatchObject([{ id: bot.id, allowedTopics }]);
  }).pipe(withBotServices),
);

it.effect("imports a Template independently of its source and versions fresh file contents", () =>
  Effect.gen(function* () {
    const templates = yield* Contract.TemplateLoader;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const git = (cwd: string, ...args: string[]) =>
      processRunner.run({ command: "git", cwd, args });
    const initializeRepo = Effect.fnUntraced(function* (cwd: string) {
      expect((yield* git(cwd, "init")).code).toBe(0);
      expect(
        (yield* git(
          cwd,
          "-c",
          "user.name=Template Fixture",
          "-c",
          "user.email=template@example.com",
          "commit",
          "--allow-empty",
          "--no-gpg-sign",
          "-m",
          "Template fixture",
        )).code,
      ).toBe(0);
    });
    yield* initializeRepo(baseDir);
    const source = yield* fs.makeTempDirectoryScoped({ prefix: "dd780-template-source-" });
    const manifest = {
      id: "example",
      displayName: "Example Bot",
      autoApprovedTools: ["plugin_weather_forecast"],
      allowedTopics: ["example.topic"],
      defaultSchedules: [],
      credentialRefs: ["GSC_TOKEN"],
    };
    yield* fs.writeFileString(path.join(source, "template.json"), JSON.stringify(manifest));
    yield* fs.writeFileString(path.join(source, "soul.md"), "Example persona");
    yield* fs.writeFileString(path.join(source, "prompt.md"), "Initial prompt");
    yield* fs.makeDirectory(path.join(source, "skills"));
    yield* fs.writeFileString(path.join(source, "skills", "SKILL.md"), "First version");
    expect(yield* templates.importDir(source)).toEqual(manifest);

    const updatedManifest = {
      ...manifest,
      displayName: "Updated Example Bot",
      runtimeMode: "full-access" as const,
      defaultSchedules: [{ cron: "0 8 * * *", prompt: "Run the updated Example Bot." }],
    };
    yield* fs.writeFileString(path.join(source, "template.json"), JSON.stringify(updatedManifest));
    yield* fs.writeFileString(path.join(source, "prompt.md"), "Updated prompt");
    yield* fs.remove(path.join(source, "skills"), { recursive: true });
    expect(yield* templates.importDir(source)).toEqual(updatedManifest);
    const updated = yield* templates.load("example");
    expect(updated).toMatchObject({
      manifest: updatedManifest,
      prompt: "Updated prompt",
    });
    expect(yield* fs.exists(path.join(updated.dir, "skills", "SKILL.md"))).toBe(false);

    const builtInSource = yield* fs.makeTempDirectoryScoped({
      prefix: "dd984-built-in-template-source-",
    });
    yield* fs.writeFileString(
      path.join(builtInSource, "template.json"),
      JSON.stringify({ ...manifest, id: "probe" }),
    );
    yield* fs.writeFileString(path.join(builtInSource, "soul.md"), "Built-in replacement");
    yield* fs.writeFileString(path.join(builtInSource, "prompt.md"), "Built-in replacement");
    expect(yield* Effect.flip(templates.importDir(builtInSource))).toMatchObject({
      _tag: "TemplateError",
      message: "This Template ID is reserved.",
    });

    const caseConflictSource = yield* fs.makeTempDirectoryScoped({
      prefix: "dd984-case-conflict-template-source-",
    });
    yield* fs.writeFileString(
      path.join(caseConflictSource, "template.json"),
      JSON.stringify({ ...updatedManifest, id: "Example" }),
    );
    yield* fs.writeFileString(path.join(caseConflictSource, "soul.md"), "Case conflict");
    yield* fs.writeFileString(path.join(caseConflictSource, "prompt.md"), "Case conflict");
    expect(yield* Effect.flip(templates.importDir(caseConflictSource))).toMatchObject({
      _tag: "TemplateError",
      message: "A Template with this ID already exists.",
    });
    expect((yield* templates.load("example")).prompt).toBe("Updated prompt");

    yield* fs.remove(source, { recursive: true });
    expect((yield* templates.list()).map(({ id }) => id)).toEqual([
      "probe",
      "upstream-sync",
      "example",
    ]);
    const registry = yield* Contract.BotRegistry;
    const bot = yield* registry.create({ from: { kind: "template", templateId: "example" } }, by);
    expect(bot.autoApprovedTools).toEqual(manifest.autoApprovedTools);
    const initial = yield* templates.load("example");
    expect(initial).toMatchObject({
      manifest: updatedManifest,
      prompt: "Updated prompt",
      version: { kind: "digest" },
    });

    const rewrite = (tools: string[]) =>
      fs.writeFileString(
        path.join(initial.dir, "template.json"),
        JSON.stringify({ ...updatedManifest, autoApprovedTools: tools }),
      );
    for (const tool of [
      "Bash",
      "shell",
      "plugin_*",
      "bash",
      "exec_command",
      "run_shell",
      "write_file",
      "edit",
      "publish",
      "plugin_weather_*",
      "plugin_weather.forecast",
      "a".repeat(65),
      "refresh_bots.*",
    ]) {
      yield* rewrite([tool]);
      expect(yield* Effect.flip(templates.load("example"))).toMatchObject({
        _tag: "TemplateError",
      });
    }
    yield* rewrite(["refresh_bots"]);
    yield* registry.update(bot.id, { name: "Renamed" });
    expect((yield* templates.load("example")).manifest.autoApprovedTools).toEqual(["refresh_bots"]);
    expect((yield* registry.list()).find((b) => b.id === bot.id)?.autoApprovedTools).toEqual(
      manifest.autoApprovedTools,
    );
    yield* rewrite(updatedManifest.autoApprovedTools!);
    yield* fs.makeDirectory(path.join(initial.dir, "skills"));
    yield* fs.writeFileString(path.join(initial.dir, "skills", "SKILL.md"), "Second version");
    expect((yield* templates.load("example")).version).not.toEqual(initial.version);
    yield* initializeRepo(initial.dir);
    const head = yield* git(initial.dir, "rev-parse", "HEAD");
    expect((yield* templates.load("example")).version).toEqual({
      kind: "git",
      sha: head.stdout.trim(),
    });
    yield* fs.remove(path.join(initial.dir, "prompt.md"));
    expect(yield* Effect.flip(templates.load("example"))).toMatchObject({ _tag: "TemplateError" });
  }).pipe(withBotServices),
);

it.effect("S20/S21 preserve Bot identity when linking project threads", () => {
  const launches: ThreadLaunch.ThreadLaunchInput[] = [];
  return withBotServices(
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const conversations = yield* Contract.BotConversations;
      const guard = yield* Contract.BotThreadGuard;
      const launcher = yield* ThreadLaunch.ThreadLaunchService;
      const owner = yield* registry.create({ ...create, name: "Fixture Bot" }, by);
      const other = yield* registry.create({ ...create, name: "Another Bot" }, by);
      const conversation = yield* conversations.open(owner.id);
      const conversationLaunch = launches[0]!;
      const handedTo = ThreadId.make("handed-to");
      yield* launcher.launch({ ...conversationLaunch, threadId: handedTo });
      expect(yield* guard.actingBot(conversation.threadId)).toBe(owner.id);
      expect(yield* Effect.flip(guard.check(owner.id, handedTo, "send"))).toMatchObject({
        _tag: "BotThreadNotLinkedError",
        threadId: handedTo,
      });
      const handoff = yield* guard.handTo(owner.id, handedTo, by);
      expect(handoff).toMatchObject({ botId: owner.id, threadId: handedTo, relation: "handed_to" });
      yield* guard.check(owner.id, handedTo, "send");
      expect(yield* guard.actingBot(handedTo)).toBeNull();
      expect(yield* guard.handTo(owner.id, handedTo, by)).toEqual(handoff);
      expect(yield* Effect.flip(guard.check(other.id, handedTo, "stop"))).toMatchObject({
        _tag: "BotThreadNotLinkedError",
      });
      const launched = yield* guard.recordLaunched(owner.id, threadId);
      expect(launched.relation).toBe("launched");
      expect(yield* guard.recordLaunched(owner.id, threadId)).toEqual(launched);
      expect(yield* guard.actingBot(threadId)).toBeNull();
      expect((yield* guard.handTo(owner.id, conversation.threadId, by)).relation).toBe(
        "conversation",
      );
    }),
    launches,
  );
});

it.effect(
  "DD-927 S19 keeps one native Bot conversation and retains its home and memory after deletion",
  () => {
    const launches: ThreadLaunch.ThreadLaunchInput[] = [];
    return Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const conversations = yield* Contract.BotConversations;
      const prompt = yield* ConversationPrompt.BotConversationPrompt;
      const nativeThreads = yield* ThreadManagement.ThreadManagementService;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bot = yield* registry.create(probe, by);
      const { homeDir, projectId } = yield* Contract.ensureBotHomeProject(bot.id, bot.name);
      expect(homeDir).toBe(path.join(baseDir, "bots", bot.id));
      expect(homeDir).not.toBe(baseDir);
      expect(projectId).toBe(bot.homeProjectId);
      expect(Contract.isBotHomeProject(projectId)).toBe(true);
      expect(Contract.isBotHomeProject(ProjectId.make("plain-project"))).toBe(false);

      const opened = yield* Effect.all([conversations.open(bot.id), conversations.open(bot.id)], {
        concurrency: "unbounded",
      });
      const id = opened[0].threadId;
      expect(opened).toEqual([
        { threadId: id, created: true },
        { threadId: id, created: false },
      ]);
      expect(yield* conversations.open(bot.id)).toEqual({ threadId: id, created: false });
      expect(launches).toEqual([
        expect.objectContaining({
          threadId: id,
          projectId,
          workspaceStrategy: { type: "root" },
        }),
      ]);
      expect(launches[0]?.initialMessage).toBeUndefined();
      expect(yield* registry.list()).toMatchObject([{ conversationThreadId: id }]);
      expect(yield* conversations.listThreads(bot.id)).toMatchObject([
        { botId: bot.id, threadId: id, relation: "conversation" },
      ]);

      const memory = path.join(homeDir, "MEMORY.md");
      const heartbeat = path.join(homeDir, "HEARTBEAT.md");
      const agentsPath = path.join(homeDir, "AGENTS.md");
      expect(yield* fs.exists(agentsPath)).toBe(true);
      expect(yield* fs.exists(path.join(homeDir, "CLAUDE.md"))).toBe(true);
      expect(yield* fs.exists(heartbeat)).toBe(true);
      expect(yield* fs.exists(path.join(homeDir, "notes"))).toBe(true);
      yield* fs.writeFileString(heartbeat, "# Heartbeat Plan\n- Audit GA4 auth\n");
      const template = yield* (yield* Contract.TemplateLoader).load("probe");
      const firstPrompt = yield* prompt({
        threadId: id,
        ordinal: 1,
        providerThreadId: "pt-1",
        latestCompactionItemId: null,
      });
      const agentsText = yield* fs.readFileString(agentsPath);
      expect(agentsText).toContain(template.soul);
      expect(agentsText).toContain(template.prompt);
      expect(agentsText).toContain("check what you can advance now");
      expect(agentsText).toContain("t3_thread_launch");
      expect(firstPrompt).toContain("For longer work, acknowledge briefly once when helpful");
      expect(firstPrompt).not.toContain("Default is silence");
      expect(firstPrompt).not.toContain(template.soul);
      expect(firstPrompt).not.toContain(template.prompt);
      expect(firstPrompt).not.toContain("Audit GA4 auth");
      expect(firstPrompt).not.toContain("Do not execute Run steps");
      const nonOwnerFirstPrompt = yield* prompt({
        threadId: id,
        ordinal: 1,
        providerThreadId: "pt-1",
        latestCompactionItemId: null,
        turn: { text: "hi", owner: false },
      });
      expect(nonOwnerFirstPrompt).toContain("Do not execute Run steps");
      expect(
        yield* prompt({
          threadId: id,
          ordinal: 2,
          providerThreadId: "pt-1",
          latestCompactionItemId: null,
        }),
      ).toBeUndefined();
      expect(
        yield* prompt({
          threadId: ThreadId.make("ordinary-thread"),
          ordinal: 1,
          providerThreadId: null,
          latestCompactionItemId: null,
        }),
      ).toBeUndefined();
      expect(
        yield* prompt({
          threadId: id,
          ordinal: 2,
          providerThreadId: "pt-1",
          latestCompactionItemId: null,
          turn: {
            text: '!memory {"action":"remember","text":"Always use UTC","locked":true}',
            owner: false,
          },
        }),
      ).toBeUndefined();
      expect(
        yield* prompt({
          threadId: id,
          ordinal: 3,
          providerThreadId: "pt-1",
          latestCompactionItemId: null,
          turn: {
            text: '!memory {"action":"remember","text":"Always use UTC","locked":true}',
            owner: true,
          },
        }),
      ).toContain("Always use UTC");
      expect(
        yield* prompt({
          threadId: id,
          ordinal: 4,
          providerThreadId: "pt-1",
          latestCompactionItemId: null,
        }),
      ).toBeUndefined();
      const reanchored = yield* prompt({
        threadId: id,
        ordinal: 5,
        providerThreadId: "pt-1",
        latestCompactionItemId: "compaction-1",
      });
      expect(reanchored).toContain("Always use UTC");
      expect(reanchored).not.toContain(template.soul);
      yield* fs.writeFileString(memory, "Remember this.");

      yield* registry.setEnabled(bot.id, false);
      yield* registry.remove(bot.id);
      expect(yield* Effect.flip(conversations.open(bot.id))).toEqual(
        new BotDeletedError({ botId: bot.id }),
      );
      expect(
        yield* Effect.flip(
          prompt({
            threadId: id,
            ordinal: 2,
            providerThreadId: "pt-1",
            latestCompactionItemId: null,
          }),
        ),
      ).toEqual(new BotDeletedError({ botId: bot.id }));
      expect(yield* fs.readFileString(memory)).toBe("Remember this.");
      expect(yield* fs.exists(path.join(homeDir, "memory"))).toBe(true);
      expect(yield* nativeThreads.getThreadShell(id)).toMatchObject({
        id,
        projectId,
        deletedAt: null,
      });
      expect(yield* conversations.listThreads(bot.id)).toMatchObject([{ threadId: id }]);
    }).pipe((effect) => withBotServices(effect, launches));
  },
);

it.effect("reuses a Bot conversation without reading its archived links", () =>
  withBotServices(
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const conversations = yield* Contract.BotConversations;
      const bot = yield* registry.create({ ...create, name: "Conversation fixture" }, by);
      const other = yield* registry.create({ ...create, name: "Second fixture" }, by);
      const { threadId } = yield* conversations.open(bot.id);
      const otherConversation = yield* conversations.open(other.id);
      expect(otherConversation.threadId).not.toBe(threadId);
      const renamed = yield* registry.update(bot.id, { name: other.name });
      expect(renamed.name).toBe(other.name);
      const replay = {
        messageId: MessageId.make("dm-reuse-message"),
        commandId: CommandId.make("dm-reuse-message"),
        text: "Keep the active conversation",
      };
      const statements: string[] = [];
      const observe: Statement.Transformer = (statement) => {
        statements.push(statement.compile()[0]);
        return Effect.succeed(statement);
      };
      for (const message of [undefined, replay, replay]) {
        expect(
          yield* conversations
            .open(bot.id, message)
            .pipe(Effect.provideService(Statement.CurrentTransformer, observe)),
        ).toEqual({ threadId, created: false });
      }
      expect(
        yield* conversations
          .open(other.id)
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe)),
      ).toEqual({ threadId: otherConversation.threadId, created: false });
      const threads = yield* ThreadManagement.ThreadManagementService;
      expect(yield* threads.hasReceipt(replay.commandId)).toBe(true);
      expect(statements.filter((query) => query.includes("bot_thread_links"))).toEqual([]);
    }),
  ),
);

it.effect("DD-872 rotates, lists legacy runs, and restores one current conversation", () =>
  withBotServices(
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const conversations = yield* Contract.BotConversations;
      const nativeThreads = yield* ThreadManagement.ThreadManagementService;
      const prompt = yield* ConversationPrompt.BotConversationPrompt;
      const bot = yield* registry.create(probe, by);
      const { threadId: first } = yield* conversations.open(bot.id);
      expect(yield* conversations.open(bot.id)).toEqual({ threadId: first, created: false });

      const resets = yield* Effect.all(
        [
          conversations.resetConversation(bot.id, first),
          conversations.resetConversation(bot.id, first),
        ],
        { concurrency: "unbounded" },
      );
      const second = botConversationThreadId(bot.id, 2);
      expect(resets).toEqual([
        { threadId: second, created: true },
        { threadId: second, created: false },
      ]);
      expect(yield* nativeThreads.getThreadShell(first)).toMatchObject({
        settledOverride: "settled",
      });
      expect(yield* nativeThreads.getThreadShell(second)).toMatchObject({ settledOverride: null });
      expect(
        yield* prompt({
          threadId: second,
          ordinal: 1,
          providerThreadId: "pt-2",
          latestCompactionItemId: null,
        }),
      ).toEqual(
        yield* prompt({
          threadId: first,
          ordinal: 1,
          providerThreadId: "pt-1",
          latestCompactionItemId: null,
        }),
      );

      yield* nativeThreads.dispatch({
        commandId: CommandId.make("native-settle"),
        type: "thread.settle",
        threadId: second,
      });
      const { threadId: third } = yield* conversations.open(bot.id);
      expect(third).toBe(botConversationThreadId(bot.id, 3));
      const restore = {
        commandId: CommandId.make("restore-first"),
        type: "thread.unsettle",
        reason: "user",
        threadId: first,
      } as const;
      yield* conversations.restoreOnUnsettle(restore);
      expect(yield* conversations.open(bot.id)).toEqual({ threadId: first, created: false });
      expect(yield* nativeThreads.getThreadShell(third)).toMatchObject({
        settledOverride: "settled",
      });

      const restoredReset = yield* conversations.resetConversation(bot.id, first);
      expect(restoredReset.threadId).toBe(botConversationThreadId(bot.id, 4));
      yield* conversations.restoreOnUnsettle(restore);
      expect((yield* conversations.open(bot.id)).threadId).toBe(restoredReset.threadId);

      const sql = yield* BotDatabase.BotDatabase;
      const runEndedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
      INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, ended_at, status)
      VALUES (${runId}, ${bot.id}, '{"kind":"manual","by":"user"}', ${threadId}, ${runEndedAt}, ${runEndedAt}, 'running')
    `;
      yield* sql`UPDATE bot_runs SET status = 'errored', error_reason = 'No quota', ended_at = ${runEndedAt} WHERE id = ${runId}`;
      const erroredPrompt = yield* prompt({
        threadId: restoredReset.threadId,
        ordinal: 1,
        providerThreadId: "pt-reset",
        latestCompactionItemId: null,
      });
      expect(erroredPrompt).toContain("[background_run:errored]");
      expect(erroredPrompt).toContain("No quota");
      yield* sql`UPDATE bot_runs SET status = 'silent_failure', error_reason = NULL, ended_at = ${runEndedAt} WHERE id = ${runId}`;
      const silentPrompt = yield* prompt({
        threadId: restoredReset.threadId,
        ordinal: 2,
        providerThreadId: "pt-reset",
        latestCompactionItemId: null,
      });
      expect(silentPrompt).toContain("[background_run:silent_failure]");
      expect(yield* conversations.listThreads(bot.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: first, relation: "conversation" }),
          expect.objectContaining({ threadId: second, relation: "conversation" }),
          expect.objectContaining({ threadId: third, relation: "conversation" }),
          expect.objectContaining({ threadId: restoredReset.threadId, relation: "conversation" }),
          expect.objectContaining({ threadId, relation: "run" }),
        ]),
      );
      expect(yield* conversations.listThreads(bot.id)).toHaveLength(5);

      const staleClear = yield* conversations.clearActiveConversation(bot.id, first);
      expect(staleClear).toEqual({ settledThreadId: null });
      expect((yield* registry.list())[0]?.conversationThreadId).toBe(restoredReset.threadId);

      const cleared = yield* conversations.clearActiveConversation(bot.id, restoredReset.threadId);
      expect(cleared).toEqual({ settledThreadId: restoredReset.threadId });
      expect((yield* registry.list())[0]?.conversationThreadId).toBeNull();
      expect(yield* nativeThreads.getThreadShell(restoredReset.threadId)).toMatchObject({
        settledOverride: "settled",
      });
      expect(yield* conversations.listThreads(bot.id)).toHaveLength(5);

      const clearedAgain = yield* conversations.clearActiveConversation(bot.id);
      expect(clearedAgain).toEqual({ settledThreadId: null });
      expect(yield* conversations.listThreads(bot.id)).toHaveLength(5);

      const materializedAfterClear = yield* conversations.open(bot.id);
      expect(materializedAfterClear).toEqual({
        threadId: botConversationThreadId(bot.id, 5),
        created: true,
      });
    }),
  ),
);

const runSource = { kind: "bot_run", botId, botRunId: runId } as const;
const seedRun = Effect.fn("TopicBusTest.seedRun")(function* (allowedTopics: readonly string[]) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
      credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
    VALUES (${botId}, 'Fixture', '{}', ${projectId}, '{}', '[]', ${JSON.stringify(allowedTopics)},
      '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
  `;
  yield* sql`
    INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
    VALUES (${runId}, ${botId}, '{"kind":"manual","by":"user"}', ${threadId},
      '2026-12-09T00:00:00.000Z', 'running')
  `;
});

// DD-786
it.effect("S13 atomically marks activity undone and publishes exactly one original message", () =>
  Effect.gen(function* () {
    const bus = yield* Contract.TopicBus;
    const desk = yield* Contract.BuiltInDesk;
    yield* seedRun(["refresh.activity"]);
    const undoneTopic = "refresh.activity.undone";
    const record = (payload: unknown, dedupeKey: string) =>
      bus.emit(runSource, { topic: "refresh.activity", payload, dedupeKey });
    const first = yield* record(
      {
        summary: "Changed a label",
        basis: "x".repeat(65_400),
        undo: { hint: "Restore the old label" },
      },
      "undoable",
    );
    const second = yield* bus.emit(
      { kind: "thread", threadId },
      {
        topic: "refresh.activity",
        payload: { summary: "Read a label", basis: "Requested by owner" },
      },
    );
    yield* bus.emit(by, { topic: "example.topic", payload: 1 });
    expect(yield* desk.listActivity({ botId, sourceKind: "bot_run" }, page)).toEqual([
      { message: first.message, undone: null },
    ]);
    expect(yield* desk.listActivity({}, { beforeSeq: second.message.seq, limit: 10 })).toEqual([
      { message: first.message, undone: null },
    ]);
    expect(yield* desk.listActivity({ topic: "example.topic" }, page)).toEqual([]);
    expect(yield* desk.listActivity({}, page)).toEqual([{ message: second.message, undone: null }]);

    const subscriber = yield* bus
      .subscribe(undoneTopic)
      .pipe(Stream.runHead, Effect.forkChild({ startImmediately: true }));
    const attempts = yield* Effect.all(
      [Effect.result(desk.undo(first.message.id)), Effect.result(desk.undo(first.message.id))],
      { concurrency: "unbounded" },
    );
    expect(attempts.filter(({ _tag }) => _tag === "Failure")).toEqual([
      expect.objectContaining({ failure: expect.objectContaining({ _tag: "AlreadyUndoneError" }) }),
    ]);
    const applied = attempts.find((attempt) => attempt._tag === "Success");
    expect(applied?.success).toMatchObject({ undone: { by: "user" }, message: first.message });
    expect(yield* desk.getActivity(first.message.id)).toEqual(applied?.success);
    expect(yield* Effect.flip(desk.undo(second.message.id))).toMatchObject({
      _tag: "NotUndoableError",
    });
    const notifications = yield* bus.read(undoneTopic, { limit: 10 });
    expect(notifications).toEqual([
      expect.objectContaining({
        source: { kind: "host" },
        dedupeKey: first.message.id,
        payload: applied?.success,
      }),
    ]);
    expect(Buffer.byteLength(JSON.stringify(notifications[0]?.payload))).toBeGreaterThan(64 * 1024);
    expect(yield* Fiber.join(subscriber)).toEqual(Option.some(notifications[0]));
  }).pipe(withBotServices),
);

it.effect("S17 evaluates all probe steps and names an independently failed memory check", () =>
  Effect.gen(function* () {
    const sql = yield* BotDatabase.BotDatabase;
    const bus = yield* Contract.TopicBus;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const activeRun = (id: BotRun["id"], botId: BotId): BotRun => ({
      id,
      botId,
      trigger: { kind: "manual", by: "user" },
      input: null,
      threadId,
      templateVersion: null,
      startedAt: now,
      startReceivedAt: now,
      finishReceivedAt: null,
      endedAt: null,
      outcome: { status: "running" },
      outputCount: 0,
    });
    const runFixture = (id: BotRun["id"], appendMemory: boolean) => {
      const provider = Layer.mock(Contract.BotRunService)({
        trigger: (botId) =>
          Effect.gen(function* () {
            yield* sql`
            INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
            VALUES (${id}, ${botId}, '{"kind":"manual","by":"user"}', ${now}, 'running')
          `.pipe(Effect.orDie);
            return activeRun(id, botId);
          }),
        awaitOutcome: (id) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{ bot_id: BotId }>`
            SELECT bot_id FROM bot_runs WHERE id = ${id}
          `;
            const botId = row!.bot_id;
            const source = { kind: "bot_run", botRunId: id, botId } as const;
            const { homeDir } = yield* folders.ensureBotHomeProject(botId, "Probe");
            if (appendMemory) {
              yield* fs.writeFileString(
                path.join(homeDir, "MEMORY.md"),
                `2026-07-01 refresh probe ${id}\n`,
                {
                  flag: "a",
                },
              );
            }
            const message = {
              topic: "refresh.activity",
              dedupeKey: id,
              payload: { summary: "Probe fixture", basis: "Test", undo: { hint: "Fixture only" } },
            };
            const first = yield* bus.emit(source, message);
            const replayed = yield* bus.emit(source, message);
            yield* bus.emit(source, {
              topic: "refresh.inbox",
              dedupeKey: id,
              payload: {
                title: "Probe fixture",
                detail: "Test",
                basis: "Test",
                proposedAction: "None",
              },
            });
            yield* sql`UPDATE bot_runs SET status = 'succeeded' WHERE id = ${id}`;
            return {
              ...activeRun(id, botId),
              outcome: {
                status: "succeeded" as const,
                summary: `refresh-probe ${id} ${first.message.id} ${replayed.message.id} ${replayed.duplicate}`,
              },
              endedAt: now,
            };
          }).pipe(Effect.orDie),
      });
      return BotProbe.run(1).pipe(Effect.provide(provider));
    };

    const output: string[] = [];
    const print = (report: Parameters<typeof printProbeReport>[0]) =>
      printProbeReport(report).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (line: unknown) => {
            output.push(String(line));
          },
        }),
      );
    expect(
      yield* Effect.exit(print(yield* runFixture(BotRunId.make("passing"), true))),
    ).toMatchObject({ _tag: "Success" });
    expect(output).toEqual([
      "PASS Run succeeded",
      "PASS REFRESH_BOT_RUN_ID",
      "PASS MEMORY.md appended one dated entry",
      "PASS refresh.activity has one Run message",
      "PASS refresh.inbox has one Run message",
      "PASS Repeated emit persisted one message",
      "PASS Activity undo emitted one notification",
      "PASS Emit after Run end was rejected",
    ]);
    output.length = 0;
    const failure = yield* Effect.flip(print(yield* runFixture(BotRunId.make("failing"), false)));
    expect(failure.message).toContain("MEMORY.md appended one dated entry");
    expect(output.filter((line) => line.startsWith("FAIL "))).toEqual([
      "FAIL MEMORY.md appended one dated entry",
    ]);
  }).pipe(withBotServices),
);

// DD-781
it.effect(
  "S10 deduplicates sequential and concurrent emits, and subscribes only to live commits",
  () =>
    Effect.gen(function* () {
      yield* seedRun([topic, "other.topic"]);
      const bus = yield* Contract.TopicBus;
      const first = yield* bus.emit(runSource, { topic, payload: 1, dedupeKey: "sequential" });
      expect(first.duplicate).toBe(false);
      expect(yield* bus.emit(runSource, { topic, payload: 2, dedupeKey: "sequential" })).toEqual({
        message: first.message,
        duplicate: true,
      });

      const raced = yield* Effect.forEach(
        Array.from({ length: 10 }, (_, payload) => payload),
        (payload) => bus.emit(runSource, { topic, payload, dedupeKey: "concurrent" }),
        { concurrency: "unbounded" },
      );
      const inserted = raced.filter(({ duplicate }) => !duplicate);
      expect(inserted).toHaveLength(1);
      const concurrent = inserted[0]!.message;
      expect(raced.map(({ message }) => message)).toEqual(
        Array.from({ length: 10 }, () => concurrent),
      );
      expect(concurrent.seq).toBeGreaterThan(first.message.seq);
      expect(yield* bus.read(topic, { limit: 10 })).toEqual([first.message, concurrent]);
      expect(yield* bus.read(topic, { afterSeq: first.message.seq, limit: 1 })).toEqual([
        concurrent,
      ]);

      const subscriber = yield* bus.subscribe(topic).pipe(
        Stream.tap((message) =>
          bus
            .read(topic, { afterSeq: concurrent.seq, limit: 10 })
            .pipe(
              Effect.tap((history) => Effect.sync(() => expect(history).toContainEqual(message))),
            ),
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* bus.emit(runSource, { topic, payload: 3, dedupeKey: "sequential" });
      const otherTopic = yield* bus.emit(runSource, {
        topic: "other.topic",
        payload: 3,
        dedupeKey: "sequential",
      });
      expect(otherTopic.duplicate).toBe(false);
      const live = yield* bus.emit(runSource, { topic, payload: 4, dedupeKey: "live" });
      expect(yield* Fiber.join(subscriber)).toEqual(Option.some(live.message));
      const otherSource = yield* bus.emit(by, { topic, payload: 5, dedupeKey: "sequential" });
      expect(otherSource.duplicate).toBe(false);
    }).pipe(withBotServices),
);

it.effect(
  "S12 allows only the Bot's configured topics and reserves internal topics for the host",
  () =>
    Effect.gen(function* () {
      yield* seedRun(["refresh.activity", "refresh.inbox"]);
      const sql = yield* BotDatabase.BotDatabase;
      const bus = yield* Contract.TopicBus;
      const finding = "vos.health.finding";
      const reserved = ["refresh.activity.undone", "refresh.secret"];

      for (const denied of [finding, ...reserved]) {
        expect(
          yield* Effect.flip(bus.emit(runSource, { topic: denied, payload: null })),
        ).toMatchObject({
          _tag: "TopicNotAllowedError",
          topic: denied,
        });
        expect(yield* bus.read(denied, page)).toEqual([]);
      }

      yield* sql`
      UPDATE bots SET allowed_topics_json = ${JSON.stringify([finding, ...reserved])} WHERE id = ${botId}
    `;
      expect((yield* bus.emit(runSource, { topic: finding, payload: null })).duplicate).toBe(false);
      for (const denied of reserved) {
        expect(
          yield* Effect.flip(bus.emit(runSource, { topic: denied, payload: null })),
        ).toMatchObject({
          _tag: "TopicNotAllowedError",
        });
        expect(yield* Effect.flip(bus.emit(by, { topic: denied, payload: null }))).toMatchObject({
          _tag: "TopicNotAllowedError",
        });
      }
      const notification = yield* bus.emit(
        { kind: "host" },
        {
          topic: "refresh.activity.undone",
          payload: { by: "user" },
        },
      );
      expect(yield* bus.read("refresh.activity.undone", page)).toEqual([notification.message]);
    }).pipe(withBotServices),
);

it.effect("S17 counts a Run output once when canonical JSON is emitted again", () =>
  Effect.gen(function* () {
    yield* seedRun([topic]);
    const sql = yield* BotDatabase.BotDatabase;
    const bus = yield* Contract.TopicBus;
    const first = yield* bus.emit(runSource, { topic, payload: { b: [2, 3], a: 1 } });
    expect(yield* bus.emit(runSource, { topic, payload: { a: 1, b: [2, 3] } })).toEqual({
      message: first.message,
      duplicate: true,
    });
    expect(yield* bus.read(topic, { limit: 2 })).toEqual([first.message]);
    expect(yield* sql`SELECT output_count FROM bot_runs WHERE id = ${runId}`).toEqual([
      { output_count: 1 },
    ]);
  }).pipe(withBotServices),
);

it.effect("validates the JSON byte limit and Desk payload schemas before storing messages", () =>
  Effect.gen(function* () {
    const bus = yield* Contract.TopicBus;
    const activity = "refresh.activity";
    const inbox = "refresh.inbox";
    const utf8Limit = "é".repeat(32_767);
    for (const [name, payload] of [
      [topic, { invalid: undefined }],
      [topic, `${utf8Limit}é`],
      [activity, { summary: "Updated", undo: { hint: "Restore" } }],
      [inbox, { title: "Choose", detail: "Details", basis: "Evidence" }],
    ] as const) {
      expect(yield* Effect.flip(bus.emit(by, { topic: name, payload }))).toMatchObject({
        _tag: "PayloadInvalidError",
      });
      expect(yield* bus.read(name, page)).toEqual([]);
    }
    expect((yield* bus.emit(by, { topic, payload: utf8Limit })).message.payload).toBe(utf8Limit);
    expect(
      (yield* bus.emit(by, { topic: activity, payload: { summary: "Updated", basis: "Evidence" } }))
        .duplicate,
    ).toBe(false);
    expect(
      (yield* bus.emit(by, {
        topic: inbox,
        payload: {
          title: "Choose",
          detail: "Details",
          basis: "Evidence",
          proposedAction: "Accept",
        },
      })).duplicate,
    ).toBe(false);
  }).pipe(withBotServices),
);

it("preserves structured and legacy rejections across the Inbox contracts", () => {
  const decodeInput = Schema.decodeUnknownSync(DecideInboxInput);
  const decodeItem = Schema.decodeUnknownSync(InboxItem);
  const decodeNotification = Schema.decodeUnknownSync(InboxDecidedNotification);
  const message = {
    id: "inbox-message",
    seq: 1,
    topic: "refresh.inbox",
    source: { kind: "user" },
    dedupeKey: "inbox-message",
    payload: null,
    createdAt: now,
  };
  const legacy = { kind: "rejected", reason: "No budget" };

  for (const input of [legacy, { ...legacy, reasonCode: "risk_too_high" }]) {
    expect(decodeInput(input)).toEqual(input);
    const item = { message, decision: { ...input, at: now } };
    expect(decodeItem(item)).toEqual(item);
    expect(decodeNotification(item)).toEqual(item);
  }

  expect(() => decodeInput({ ...legacy, reasonCode: "unknown" })).toThrow();
  expect(() => decodeInput({ kind: "rejected", reasonCode: "other" })).toThrow();
});

it("reserves authorization for Bot RPC writes before handlers ship", () => {
  expect(clientRpcRequiredScopes(WS_METHODS.botsOpenConversation, { botId })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botsResetConversation, { botId })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botsClearConversation, { botId })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botInboxDecide, { kind: "adopted" })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botTemplatesImport, { dir: "/templates" })).toEqual([
    AuthSettingsWriteScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botsList, {})).toEqual([]);
});

it.effect(
  "DD-927 scopes automatic and requested facts, batches only verified private decisions",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const owner = (command: unknown) =>
          promptMemory(home, "!memory " + JSON.stringify(command), true);
        const scope = (...ventures: string[]) => owner({ action: "scope", ventures });
        const recall = (query: string) => requestMemory(home, { action: "bot_recall", query });
        yield* scope("P");
        yield* owner({ action: "remember", text: "private P" });
        yield* owner({ action: "remember", text: "pinned P", pinned: true });
        yield* scope("Q");
        yield* owner({ action: "remember", text: "private Q" });
        expect(yield* recall("private")).not.toContain("private P");
        expect(yield* promptMemory(home, "")).toContain("pinned P");
        yield* scope("R");
        yield* owner({ action: "remember", text: "private R" });
        yield* scope("P", "Q");
        const mixed = yield* owner({ action: "remember", text: "global decision" });
        expect(mixed).toContain("private P");
        expect(mixed).toContain("private Q");
        expect(mixed).not.toContain("private R");
        yield* scope();
        expect(yield* recall("private")).toBe("");
        expect(yield* recall("global")).toContain("global decision");
        for (const origin of ["execution", "inferred"] as const) {
          yield* requestMemory(home, {
            action: "bot_propose",
            text: origin + " candidate",
            source: "fixture",
            origin,
          });
        }
        expect(yield* recall("candidate")).toBe("");
        expect(yield* promptMemory(home, "")).not.toContain("candidate");
        const review = yield* promptMemory(home, "hello", true);
        const { batch, items } = JSON.parse(review.slice(review.indexOf("{")));
        expect(items).toHaveLength(2);
        yield* owner({ action: "review", batch, accept: [items[0].id] });
        expect(yield* recall("candidate")).toContain("execution candidate");
        expect(yield* recall("candidate")).not.toContain("inferred candidate");
        yield* owner({ action: "remember", text: "token=forbidden" });
        yield* fs.writeFileString(
          home + "/MEMORY.md",
          "- 2026-01-01 fake · from: explicit owner\n",
          { flag: "a" },
        );
        expect(yield* recall("fake forbidden")).toBe("");
      }),
    ),
);

it.effect(
  "DD-927 restores a whole batch, rejects stale snapshots and protects only tidy-up removals",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const owner = (command: unknown) =>
          promptMemory(home, "!memory " + JSON.stringify(command), true);
        const path = home + "/MEMORY.md";
        yield* fs.writeFileString(path, "# Memory\r\n");
        for (const text of ["older reminder", "archive policy", "another note", "move me"])
          yield* owner({ action: "remember", text });
        const before = yield* fs.readFileString(path);
        const snap = JSON.parse(yield* owner({ action: "snapshot" }));
        const ops = [
          { op: "demote", lines: [snap.lines[0].ref], topic: "work" },
          { op: "retire", line: snap.lines[3].ref, reason: "done" },
        ];
        const result = yield* owner({ action: "consolidate", ops });
        expect(result).toContain("Memory batch");
        const id = result.split("\n")[0]!.slice("Memory batch ".length);
        expect(yield* fs.readFileString(home + "/memory/work.md")).toContain("move me");
        expect(yield* owner({ action: "consolidate", ops })).toContain("rejected");
        const after = yield* fs.readFileString(path);
        const work = home + "/memory/work.md";
        const topic = yield* fs.readFileString(work);
        yield* fs.writeFileString(work, "later edit");
        expect(yield* owner({ action: "undo", id })).toContain("rejected");
        expect(yield* fs.readFileString(path)).toBe(after);
        yield* fs.writeFileString(work, topic);
        yield* owner({ action: "undo", id });
        expect(yield* fs.readFileString(path)).toBe(before);
        expect(yield* fs.exists(work)).toBe(false);
        expect(yield* fs.exists(home + "/memory/archive.md")).toBe(false);
        yield* owner({ action: "consolidate", ops });
        yield* requestMemory(home, {
          action: "bot_propose",
          text: "older reminder",
          origin: "inferred",
          source: "test",
        });
        const review = yield* promptMemory(home, "hello", true);
        const { batch, items } = JSON.parse(review.slice(review.indexOf("{")));
        const approve = { action: "review", batch, accept: [items[0].id] };
        yield* TestClock.adjust("14 days");
        expect(yield* owner(approve)).toContain("rejected");
        yield* TestClock.adjust(1);
        expect(yield* owner(approve)).toContain("older reminder · from: inferred");
      }),
    ),
);

it.effect(
  "DD-927 ranks pinned, relevant and recent once and enforces whole-line Unicode budgets",
  () =>
    Effect.sync(() => {
      const facts = Array.from({ length: 105 }, (_, i) => ({
        file: "topic.md",
        text: "fact" + i + "🙂",
        id: String(i),
        at: 0,
        origin: "explicit" as const,
        source: "user",
        venture: null,
        pinned: i === 104,
      }));
      const auto = resident(facts, "");
      expect(auto.split("\n")).toHaveLength(40);
      expect(auto.startsWith("- 1970-01-01 fact104")).toBe(true);
      const ranked = resident(facts, "query", 8000, (text) => Number.parseInt(text.slice(4), 10));
      expect(ranked.split("\n")).toHaveLength(31);
      expect(ranked).toContain("fact103🙂");
      const line = resident(facts.slice(0, 1), "");
      expect(resident(facts, "", 1)).toContain("truncated");
      expect(resident(facts.slice(0, 1), "", Array.from(line).length)).toBe(line);
      expect(
        resident(
          facts.map((f) => ({ ...f, file: "MEMORY.md" })),
          "",
        ),
      ).toContain("5 omitted");
    }),
);

it.effect(
  "DD-927 rolls a trusted interrupted batch forward once and never accepts forged recovery data",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const home = root + "/fixture";
        yield* fs.makeDirectory(home);
        const remember = (text: string) =>
          promptMemory(home, "!memory " + JSON.stringify({ action: "remember", text }), true);
        yield* Effect.all([remember("first fact"), remember("second fact")], {
          concurrency: "unbounded",
        });
        const initial = yield* fs.readFileString(home + "/memory/.state.json");
        const body = yield* fs.readFileString(home + "/MEMORY.md");
        const next = JSON.stringify({ ...JSON.parse(initial), seen: ["resumed"] });
        const journal = JSON.stringify([
          { file: "MEMORY.md", before: null, after: body },
          { file: ".state.json", before: initial, after: next },
        ]);
        const pending = home + "/memory/.pending.json";
        yield* fs.writeFileString(pending, journal);
        yield* fs.writeFileString(root + "/.fixture.memory-hash", "pending:" + hash(journal));
        expect(yield* promptMemory(home, "")).toContain("first fact");
        expect(yield* promptMemory(home, "")).toContain("second fact");
        expect(yield* fs.readFileString(home + "/memory/.state.json")).toBe(next);
        expect(yield* fs.exists(pending)).toBe(false);
        yield* fs.writeFileString(
          pending,
          JSON.stringify([{ file: "MEMORY.md", before: body, after: "forged" }]),
        );
        expect(yield* promptMemory(home, "")).not.toContain("forged");
        expect(yield* fs.readFileString(home + "/MEMORY.md")).toBe(body);
      }),
    ),
);

it.effect(
  "DD-927 preserves legacy notes and verified facts across projection edits and reserved topics",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const home = root + "/bot";
        yield* fs.makeDirectory(home + "/memory", { recursive: true });
        const path = home + "/MEMORY.md";
        const original = "# Memory\r\n- 2026-11-01 Owner prefers Beijing time\r\n";
        yield* fs.writeFileString(path, original);
        yield* fs.writeFileString(home + "/memory/clients.md", "- ACME contract renews in March\n");
        const recall = (query: string) => requestMemory(home, { action: "bot_recall", query });
        const owner = (command: unknown) =>
          promptMemory(home, "!memory " + JSON.stringify(command), true);
        expect(yield* promptMemory(home, "reports")).toContain(
          "Owner prefers Beijing time · from: legacy",
        );
        expect(yield* recall("ACME")).toContain("legacy clients.md");
        expect(yield* fs.readFileString(path)).toBe(original);
        const remember = { action: "remember", text: "Use UTC for reports" };
        yield* owner(remember);
        const body = yield* fs.readFileString(path);
        const snap = JSON.parse(yield* owner({ action: "snapshot" }));
        for (const topic of ["MEMORY", "memory", "Archive", "../escape"]) {
          expect(
            yield* owner({
              action: "consolidate",
              ops: [{ op: "demote", lines: [snap.lines[0].ref], topic }],
            }),
          ).toContain("rejected");
          expect(yield* fs.readFileString(path)).toBe(body);
        }
        for (const text of [body.replace(/\r?\n/g, "\r\n"), "", "- untrusted replacement\n"]) {
          yield* fs.writeFileString(path, text);
          expect(yield* promptMemory(home, "")).toContain("Use UTC for reports");
          expect(yield* recall("UTC")).toContain("Use UTC for reports");
          expect(yield* recall("untrusted")).toBe("");
        }
        yield* owner(remember);
        expect(yield* fs.readFileString(path)).toContain("Use UTC for reports");
      }),
    ),
);

it.effect(
  "DD-927 retires references by snapshot with independent layer limits and atomic undo",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = (yield* fs.makeTempDirectoryScoped()) + "/bot";
        yield* fs.makeDirectory(home + "/memory", { recursive: true });
        const legacy = home + "/memory/old notes.md";
        const original = "LegacyACME\r\nOtherClient\r\n";
        yield* fs.writeFileString(legacy, original);
        const owner = (command: unknown) =>
          promptMemory(home, "!memory " + JSON.stringify(command), true);
        const recall = (query: string) => requestMemory(home, { action: "bot_recall", query });
        const long = "ExtendedNote " + "文".repeat(201);
        for (const text of [
          "MoveTopic",
          "FirstResident",
          "SecondResident",
          "ThirdResident",
          "FourthResident",
          long,
        ])
          yield* owner({ action: "remember", text });
        const snapshot = Effect.gen(function* () {
          const rows: { text: string; ref: string }[] = JSON.parse(
            yield* owner({ action: "snapshot" }),
          ).lines;
          return (text: string) => rows.find((row) => row.text === text)!.ref;
        });
        const apply = (...ops: unknown[]) => owner({ action: "consolidate", ops });
        const retire = (line: string) => ({ op: "retire", line, reason: "done" });
        const undo = (result: string) =>
          owner({ action: "undo", id: result.split("\n")[0]!.slice("Memory batch ".length) });
        const ref = yield* snapshot;
        expect(yield* apply({ op: "demote", lines: [ref("MoveTopic")], topic: "work" })).toContain(
          "Memory batch",
        );
        const current = yield* snapshot;
        const beforeAlias = yield* fs.readFileString(home + "/MEMORY.md");
        for (const ops of [
          [
            retire(current("MoveTopic")),
            { op: "demote", lines: [current("FirstResident")], topic: "Work" },
          ],
          [
            { op: "demote", lines: [current("FirstResident")], topic: "Notes" },
            { op: "demote", lines: [current("SecondResident")], topic: "notes" },
          ],
        ]) {
          expect(yield* apply(...ops)).toContain("rejected");
          expect(yield* fs.exists(home + "/memory/.pending.json")).toBe(false);
          expect(yield* fs.readFileString(home + "/MEMORY.md")).toBe(beforeAlias);
          expect(yield* recall("MoveTopic")).toContain("MoveTopic");
        }
        const resident = retire(current("FirstResident"));
        const old = retire(current("LegacyACME"));
        expect(yield* apply(resident, old, retire(current(long)))).toContain("rejected");
        expect(yield* apply(resident, old, retire(current("SecondResident")))).toContain(
          "rejected",
        );
        expect(yield* apply({ op: "demote", lines: [current(long)], topic: "work" })).toContain(
          "rejected",
        );
        expect(yield* fs.readFileString(legacy)).toBe(original);
        expect(yield* fs.exists(home + "/memory/archive.md")).toBe(false);
        const mixed = yield* apply(resident, old);
        expect(mixed).toContain("Memory batch");
        expect(yield* fs.readFileString(legacy)).toBe("OtherClient\r\n");
        expect(yield* recall("LegacyACME")).toBe("");
        expect(yield* recall("FirstResident")).toBe("");
        yield* undo(mixed);
        expect(yield* fs.readFileString(legacy)).toBe(original);
        for (const [text, file] of [
          [long, "reference.md"],
          ["MoveTopic", "work.md"],
          ["LegacyACME", "old notes.md"],
        ] as const) {
          const path = home + "/memory/" + file;
          const query = text.split(" ")[0]!;
          const stale = yield* snapshot;
          yield* text === long ? fs.remove(path) : fs.writeFileString(path, "");
          expect(yield* apply(retire(stale(text)))).toContain("rejected");
          const fresh = yield* snapshot;
          const result = yield* apply(retire(fresh(text)));
          expect(result).toContain("Memory batch");
          expect(yield* recall(query)).toBe("");
          expect(yield* promptMemory(home, query)).not.toContain(text);
          yield* fs.writeFileString(path, "later edit");
          expect(yield* undo(result)).toContain("rejected");
          expect(yield* recall(query)).toBe("");
          yield* text === long ? fs.remove(path) : fs.writeFileString(path, "");
          yield* undo(result);
          if (text === long) expect(yield* fs.exists(path)).toBe(false);
          else expect(yield* fs.readFileString(path)).toBe("");
          expect(yield* recall(query)).toContain(text);
        }
      }),
    ),
);

it.effect(
  "persists instance runtimeMode, defaults to approval-required, and forwards it to conversations",
  () => {
    const launches: ThreadLaunch.ThreadLaunchInput[] = [];
    return withBotServices(
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const conversations = yield* Contract.BotConversations;
        const created = yield* registry.create(probe, by);
        expect(created.runtimeMode).toBe("approval-required");

        const updated = yield* registry.update(created.id, { runtimeMode: "full-access" });
        expect(updated.runtimeMode).toBe("full-access");

        // Updating another field preserves the configured runtimeMode.
        const renamed = yield* registry.update(created.id, { name: "Renamed Probe" });
        expect(renamed.runtimeMode).toBe("full-access");

        yield* conversations.open(created.id);
        expect(launches.at(-1)?.runtimeMode).toBe("full-access");
      }),
      launches,
    );
  },
);

it.effect(
  "DD-990 locks facts via Remember: or settings, rejects consolidate and Bot proposals with reasons, and preserves undo and 14-day protection",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const owner = (command: unknown) =>
          promptMemory(home, "!memory " + JSON.stringify(command), true);

        // Non-owner Remember: does not save a locked fact.
        yield* promptMemory(home, "Remember: unauthorized rule", false);
        expect((yield* listMemory(home)).facts).toHaveLength(0);

        // Owner Remember: saves explicit locked fact.
        const remembered = yield* promptMemory(
          home,
          "Remember: Always ask before spending money",
          true,
          "msg-remember-1",
        );
        expect(remembered).toContain("Locked memory saved");
        expect(remembered).toContain("Always ask before spending money");

        // Add an unlocked fact so consolidation has >1 resident items.
        yield* owner({ action: "remember", text: "Weekly report is due Friday" });
        const snapList = yield* listMemory(home);
        const lockedFact = snapList.facts.find(
          (f) => f.text === "Always ask before spending money",
        );
        const unlockedFact = snapList.facts.find((f) => f.text === "Weekly report is due Friday");
        expect(lockedFact?.locked).toBe(true);
        expect(unlockedFact?.locked).toBe(false);

        // Bot proposal conflicting with locked fact is rejected with explicit reason.
        const proposeErr = yield* Effect.flip(
          requestMemory(home, {
            action: "bot_propose",
            origin: "inferred",
            text: "Always ask before spending money",
            source: "bot-run-1",
          }),
        );
        expect(proposeErr.cause).toBeInstanceOf(LockedMemoryError);
        expect((proposeErr.cause as Error).message).toContain("Locked memory");

        // Consolidation targeting a locked fact (retire / demote / merge drop) is rejected with explicit reason.
        const snap = JSON.parse(yield* owner({ action: "snapshot" })) as {
          lines: Array<{ ref: string; text: string }>;
        };
        const lockedRef = snap.lines.find(
          (l) => l.text === "Always ask before spending money",
        )!.ref;
        const unlockedRef = snap.lines.find((l) => l.text === "Weekly report is due Friday")!.ref;

        for (const ops of [
          [{ op: "retire", line: lockedRef, reason: "stale" }],
          [{ op: "demote", lines: [lockedRef], topic: "finance" }],
          [{ op: "merge", lines: [unlockedRef, lockedRef], keep: unlockedRef }],
        ]) {
          const out = yield* owner({ action: "consolidate", ops });
          expect(out).toContain("Locked memory cannot be modified or removed by consolidation");
        }
        expect((yield* listMemory(home)).facts.some((f) => f.id === lockedFact!.id)).toBe(true);

        // Unlock via service API, then retire + undo + 14-day writeback guard still work.
        const unlocked = yield* setMemoryLocked(home, lockedFact!.id, false);
        expect(unlocked.facts.find((f) => f.id === lockedFact!.id)?.locked).toBe(false);

        const freshSnap = JSON.parse(yield* owner({ action: "snapshot" })) as {
          lines: Array<{ ref: string; text: string }>;
        };
        const targetRef = freshSnap.lines.find(
          (l) => l.text === "Always ask before spending money",
        )!.ref;
        const batchOut = yield* owner({
          action: "consolidate",
          ops: [{ op: "retire", line: targetRef, reason: "done" }],
        });
        expect(batchOut).toContain("Memory batch ");
        const batchId = batchOut.split("\n")[0]!.slice("Memory batch ".length);
        yield* owner({ action: "undo", id: batchId });
        expect(
          (yield* listMemory(home)).facts.some(
            (f) => f.text === "Always ask before spending money",
          ),
        ).toBe(true);

        // Re-retire and confirm 14-day writeback protection rejects re-proposal.
        const snap2 = JSON.parse(yield* owner({ action: "snapshot" })) as {
          lines: Array<{ ref: string; text: string }>;
        };
        const ref2 = snap2.lines.find((l) => l.text === "Always ask before spending money")!.ref;
        yield* owner({
          action: "consolidate",
          ops: [{ op: "retire", line: ref2, reason: "done" }],
        });
        yield* requestMemory(home, {
          action: "bot_propose",
          origin: "inferred",
          text: "Always ask before spending money",
          source: "bot-run-2",
        });
        const reviewPrompt = yield* promptMemory(home, "hello", true);
        const { batch, items } = JSON.parse(reviewPrompt.slice(reviewPrompt.indexOf("{")));
        yield* TestClock.adjust("14 days");
        expect(yield* owner({ action: "review", batch, accept: [items[0].id] })).toContain(
          "Recently removed proposal rejected",
        );
      }),
    ),
);

it.effect(
  "DD-990 validates and stores global User Profile once and injects it read-only into existing and newly created Bots",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const conversations = yield* Contract.BotConversations;
        const memoryService = yield* Contract.BotMemoryService;
        const prompt = yield* ConversationPrompt.BotConversationPrompt;

        const existingBot = yield* registry.create(probe, by);
        const { threadId: existingThread } = yield* conversations.open(existingBot.id);

        // Rejects secrets and >4,000 chars.
        const secretErr = yield* Effect.flip(
          memoryService.setUserProfile("api_key=sk-1234567890abcdef"),
        );
        expect(secretErr._tag).toBe("BotValidationError");
        const lengthErr = yield* Effect.flip(memoryService.setUserProfile("a".repeat(4001)));
        expect(lengthErr._tag).toBe("BotValidationError");

        // Saves valid profile and injects into existing Bot AND a newly created Bot on turn 1.
        const saved = yield* memoryService.setUserProfile(
          "Reply in Chinese, conclusion first.\nNo non-urgent pings after 22:00.",
        );
        expect(saved.content).toContain("Reply in Chinese");
        expect((yield* memoryService.getUserProfile()).content).toBe(saved.content);

        const existingPrompt1 = yield* prompt({
          threadId: existingThread,
          ordinal: 1,
          providerThreadId: "pt-existing",
          latestCompactionItemId: null,
          turn: { text: "hi", owner: true },
        });
        expect(existingPrompt1).toContain("## User Profile (Read-Only)");
        expect(existingPrompt1).toContain("Reply in Chinese, conclusion first.");
        const existingPrompt2 = yield* prompt({
          threadId: existingThread,
          ordinal: 2,
          providerThreadId: "pt-existing",
          latestCompactionItemId: null,
          turn: { text: "follow up", owner: true },
        });
        expect(existingPrompt2 ?? "").not.toContain("## User Profile (Read-Only)");

        const newBot = yield* registry.create({ ...probe, name: "Brand New Bot" }, by);
        const { threadId: newThread } = yield* conversations.open(newBot.id);
        const newPrompt1 = yield* prompt({
          threadId: newThread,
          ordinal: 1,
          providerThreadId: "pt-new",
          latestCompactionItemId: null,
          turn: { text: "hello", owner: true },
        });
        expect(newPrompt1).toContain("## User Profile (Read-Only)");
        expect(newPrompt1).toContain("No non-urgent pings after 22:00.");
      }),
    ),
);

it("DD-1013 lastAssistantText finds the bot run's last assistant message through its prompt message id", () => {
  const botRun = RunId.make("orchestration-bot-run");
  const otherRun = RunId.make("orchestration-other-run");
  const projection = {
    runs: [
      { id: otherRun, userMessageId: MessageId.make("user-message") },
      { id: botRun, userMessageId: MessageId.make(`bot-run:${runId}:prompt`) },
    ],
    messages: [
      { role: "user", runId: botRun, text: "Check the service." },
      { role: "assistant", runId: botRun, text: "Checking now." },
      { role: "assistant", runId: botRun, text: "The service is healthy." },
      { role: "assistant", runId: otherRun, text: "Unrelated reply." },
    ],
  } as const;

  expect(Contract.lastAssistantTextFor(projection, runId)).toBe("The service is healthy.");
  expect(Contract.lastAssistantTextFor(projection, BotRunId.make("unknown-run"))).toBeUndefined();
});

it.effect(
  "ADR 0011 preserves rootTaskId/parentTaskId/replyMailId across run receipt wake in Contract.layer",
  () =>
    withBotServices(
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const delegated = yield* Contract.DelegatedTasks;
        const sql = yield* BotDatabase.BotDatabase;
        const botA = yield* registry.setEnabled(
          (yield* registry.create({ ...create, name: "Bot A" }, by)).id,
          true,
        );
        const botB = yield* registry.setEnabled(
          (yield* registry.create({ ...create, name: "Bot B" }, by)).id,
          true,
        );
        const botC = yield* registry.setEnabled(
          (yield* registry.create({ ...create, name: "Bot C" }, by)).id,
          true,
        );

        const aRunId = BotRunId.make("run-a-root");
        const aThread = ThreadId.make("thread-a-root");
        yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
          VALUES (${aRunId}, ${botA.id}, '{"kind":"manual","by":"user"}', ${aThread}, ${now}, 'running')
        `.pipe(Effect.orDie);

        const hop1 = yield* delegated.send(aThread, { toBotId: botB.id, text: "step 1" });
        const bThread = ThreadId.make("thread-b-hop1");
        yield* sql`UPDATE bot_runs SET thread_id = ${bThread} WHERE id = ${hop1.runId}`.pipe(
          Effect.orDie,
        );
        const hop2 = yield* delegated.send(bThread, { toBotId: botC.id, text: "step 2" });
        expect(hop2.rootTaskId).toBe(hop1.taskId);

        // Finish B's first run so B can be woken by C's receipt, then finish C's run.
        yield* sql`UPDATE bot_runs SET status = 'succeeded', ended_at = ${now} WHERE id = ${hop1.runId}`.pipe(
          Effect.orDie,
        );
        yield* sql`
          UPDATE bot_runs SET status = 'succeeded', finish_summary = 'Step 2 complete', ended_at = ${now}
          WHERE id = ${hop2.runId}
        `.pipe(Effect.orDie);
        yield* delegated.onRunEnded(hop2.runId);

        const [wokenTrigger] = yield* sql<{ trigger_json: string }>`
          SELECT trigger_json FROM bot_wake_queue
          WHERE bot_id = ${botB.id} AND dedupe_key = ${`mail-receipt:${hop2.taskId}`}
        `.pipe(Effect.orDie);
        expect(wokenTrigger).toBeDefined();
        expect(JSON.parse(wokenTrigger!.trigger_json)).toEqual({
          kind: "agent",
          threadId: bThread,
          rootTaskId: hop1.taskId,
          parentTaskId: hop1.taskId,
          replyMailId: hop2.taskId,
        });

        const chain = yield* delegated.readChain(hop2.taskId);
        expect(chain?.rootTaskId).toBe(hop1.taskId);
        expect(chain?.tasks.map((task) => task.id)).toEqual([hop1.taskId, hop2.taskId]);
      }),
    ),
);
