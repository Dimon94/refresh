import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AvatarRunningMotion,
  AvatarColor,
  AvatarEyes,
  Bot,
  BotPatch,
  BotAvatar,
  type BotModelPools,
  type TemplateManifest,
} from "@t3tools/contracts/bots";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { PluginTextGeneration } from "../../plugins/textGeneration/PluginTextGeneration.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as BotDatabaseModule from "../BotDatabase.ts";
import {
  BotBoardChanges,
  BotDatabase,
  BotMailChanges,
  BotThreadLinkChanges,
} from "../BotDatabase.ts";
import * as Contract from "../contract/services.ts";

import { defaultBotAvatars } from "./BotRegistry.ts";

it("keeps the full default avatar sequence stable when adding selectable shapes", () => {
  const shapes =
    "blob pill drop pebble flower cloud ghost cat hex circle bean tri donut cube star cushion crescent twin".split(
      " ",
    );
  const colors = AvatarColor.literals;
  expect(defaultBotAvatars).toEqual(
    AvatarEyes.literals.flatMap((eyes) =>
      shapes.flatMap((shape, i) =>
        [...colors.slice(i % colors.length), ...colors.slice(0, i % colors.length)].map(
          (color) => ({ eyes, shape, color }),
        ),
      ),
    ),
  );
});

const list = Schema.Array(Bot);
const decodeBots = Schema.decodeEffect(list);
const encodeBots = Schema.encodeEffect(list);
const isPatch = Schema.is(BotPatch);
const isAvatar = Schema.is(BotAvatar);
const now = IsoDateTime.make("2026-12-25T00:00:00.000Z");
const by = { kind: "user" } as const;

const makePools = (runRole: "brain" | "small"): BotModelPools => ({
  runRole,
  brain: [
    {
      id: "opus-medium",
      enabled: true,
      selection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
    },
  ],
  small: [
    {
      id: "haiku-medium",
      enabled: true,
      selection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-5-5",
      },
    },
  ],
});

const withRegistry = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-template-sync-" });
    const projects = new Map<string, { id: string; workspaceRoot: string }>();
    const serverConfigLayer = ServerConfig.layerTest(baseDir, baseDir);
    const projectsLayer = Layer.succeed(ProjectService.ProjectService, {
      getByWorkspaceRoot: (workspaceRoot: string) =>
        Effect.sync(() =>
          Option.fromNullishOr(
            projects.has(workspaceRoot)
              ? {
                  id: projects.get(workspaceRoot)!.id,
                  title: "Bot",
                  workspaceRoot,
                  createdAt: now,
                  updatedAt: now,
                  deletedAt: null,
                  defaultModelSelection: null,
                  scripts: [],
                }
              : null,
          ),
        ),
      bootstrap: ({
        projectId,
        title,
        workspaceRoot,
      }: {
        readonly projectId: string;
        readonly title: string;
        readonly workspaceRoot: string;
      }) =>
        Effect.sync(() => {
          projects.set(workspaceRoot, { id: projectId, workspaceRoot });
          return {
            project: {
              id: projectId,
              title,
              workspaceRoot,
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
              defaultModelSelection: null,
              scripts: [],
            },
            created: true,
          };
        }),
    } as unknown as ProjectService.ProjectService["Service"]);
    const managedFoldersLayer = ManagedProjectFolders.layer.pipe(
      Layer.provide(projectsLayer),
      Layer.provide(
        Layer.succeed(GitWorkflow.GitWorkflowService, {
          repositoryRoot: () => Effect.succeed(null),
        } as unknown as GitWorkflow.GitWorkflowService["Service"]),
      ),
      Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(serverConfigLayer),
    );
    const schedulerLayer = Layer.succeed(
      Scheduler.Scheduler,
      Scheduler.Scheduler.of({
        register: () => Effect.void,
      } as Scheduler.Scheduler["Service"]),
    );
    const scheduledTasksLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          schedulerLayer,
          serverConfigLayer,
          managedFoldersLayer,
          Layer.succeed(
            ThreadLaunch.ThreadLaunchService,
            {} as unknown as ThreadLaunch.ThreadLaunchService["Service"],
          ),
          Layer.succeed(
            ThreadManagement.ThreadManagementService,
            {} as unknown as ThreadManagement.ThreadManagementService["Service"],
          ),
          ManagedPolicy.layerTest(),
          Layer.succeed(
            SecretRequests.SecretRequests,
            {} as unknown as SecretRequests.SecretRequests["Service"],
          ),
          Layer.succeed(PluginTextGeneration, {} as unknown as PluginTextGeneration["Service"]),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    );
    const baseLayer = Layer.mergeAll(
      managedFoldersLayer,
      scheduledTasksLayer,
      Layer.succeed(ProviderInstanceRegistry, {
        getInstance: () => Effect.undefined,
      } as unknown as ProviderInstanceRegistry["Service"]),
    );
    return yield* body.pipe(
      Effect.provide(
        Layer.mergeAll(Contract.botManagementLayer, BotDatabaseModule.layer).pipe(
          Layer.provide(baseLayer),
          Layer.provideMerge(serverConfigLayer),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const writeTemplateDir = Effect.fnUntraced(function* (
  dir: string,
  manifest: TemplateManifest,
  soul: string,
  prompt: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(path.join(dir, "template.json"), JSON.stringify(manifest));
  yield* fs.writeFileString(path.join(dir, "soul.md"), soul);
  yield* fs.writeFileString(path.join(dir, "prompt.md"), prompt);
});

it.effect(
  "importTemplate upserts template files and safely syncs declarative fields without expanding autoApprovedTools or runtimeMode",
  () =>
    withRegistry(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const registry = yield* Contract.BotRegistry;
        const templates = yield* Contract.TemplateLoader;
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "seo-growth-src-" });

        const v1: TemplateManifest = {
          id: "seo-growth",
          displayName: "SEO Growth",
          autoApprovedTools: ["plugin_site_inspect"],
          runtimeMode: "approval-required",
          defaultModelPools: makePools("small"),
          allowedTopics: ["vos.seo"],
          topicSubscriptions: [{ topic: "vos.seo.*" }],
          credentialRefs: ["GSC_TOKEN"],
          defaultSchedules: [
            {
              cron: "0 10 * * *",
              prompt: "Old scorecard prompt",
              precheck: { probeId: "venture-os:operating", timeoutSeconds: 10 },
            },
            {
              cron: "0 12 * * *",
              prompt: "Obsolete schedule",
            },
          ],
        };
        yield* writeTemplateDir(source, v1, "Soul v1", "Prompt v1");
        expect(yield* registry.importTemplate(source)).toEqual(v1);

        const existing = yield* registry.create(
          { from: { kind: "template", templateId: "seo-growth" } },
          by,
        );
        const peer = yield* registry.create(
          { name: "Subordinate", from: { kind: "manual", prompt: "Peer" } },
          by,
        );
        const originalSchedule = existing.schedules.find((s) => s.cron === "0 10 * * *")!;
        yield* registry.setScheduleEnabled(existing.id, originalSchedule.id, true);
        yield* registry.addSchedule(existing.id, {
          cron: "0 18 * * *",
          prompt: "User custom schedule",
          enabled: true,
        });
        yield* registry.update(existing.id, {
          topicSubscriptions: [
            ...(existing.topicSubscriptions ?? []),
            { topic: "refresh.bot.run.ended", sourceBotId: peer.id },
          ],
        });

        const v2: TemplateManifest = {
          id: "seo-growth",
          displayName: "SEO Growth v2",
          autoApprovedTools: ["plugin_site_inspect", "plugin_secret_reader"],
          runtimeMode: "full-access",
          defaultModelPools: makePools("brain"),
          allowedTopics: ["vos.seo", "vos.backlinks"],
          topicSubscriptions: [{ topic: "vos.scorecard.*" }],
          credentialRefs: ["GSC_TOKEN", "BING_TOKEN"],
          defaultSchedules: [
            {
              cron: "0 10 * * *",
              prompt: "Updated scorecard prompt",
            },
            {
              cron: "0 14 * * *",
              prompt: "New backlinks check",
            },
          ],
        };
        yield* writeTemplateDir(source, v2, "Soul v2", "Prompt v2");
        yield* fs.makeDirectory(path.join(source, "skills", "rank-check"), { recursive: true });
        yield* fs.writeFileString(
          path.join(source, "skills", "rank-check", "SKILL.md"),
          "---\nname: rank-check\ndescription: Check keyword rankings on demand.\n---\nBody\n",
        );
        expect(yield* registry.importTemplate(source)).toEqual(v2);

        const loaded = yield* templates.load("seo-growth");
        expect(loaded.soul).toBe("Soul v2");
        expect(loaded.prompt).toBe("Prompt v2");

        const { baseDir } = yield* ServerConfig.ServerConfig;
        const existingHome = path.join(baseDir, "bots", existing.id);
        const existingAgents = yield* fs.readFileString(path.join(existingHome, "AGENTS.md"));
        expect(existingAgents).toContain("Soul v2");
        expect(existingAgents).toContain("Prompt v2");
        expect(existingAgents).toContain("rank-check");
        expect(yield* fs.readFileString(path.join(existingHome, "CLAUDE.md"))).toBe("@AGENTS.md\n");
        expect(
          yield* fs.exists(path.join(existingHome, ".agents", "skills", "rank-check", "SKILL.md")),
        ).toBe(true);
        expect(
          yield* fs.exists(path.join(existingHome, ".claude", "skills", "rank-check", "SKILL.md")),
        ).toBe(true);

        yield* registry.update(existing.id, { name: "SEO Growth Renamed" });
        expect(yield* fs.readFileString(path.join(existingHome, "AGENTS.md"))).toContain(
          "# SEO Growth Renamed",
        );

        const synced = yield* registry.get(existing.id);
        expect(synced.autoApprovedTools).toEqual(["plugin_site_inspect"]);
        expect(synced.runtimeMode).toBe("approval-required");

        expect(synced.modelPools).toEqual(v2.defaultModelPools);
        expect(synced.modelSelection).toEqual(v2.defaultModelPools!.brain[0]!.selection);
        expect(synced.allowedTopics).toEqual(
          expect.arrayContaining(["refresh.activity", "refresh.inbox", "vos.seo", "vos.backlinks"]),
        );
        expect(synced.credentialRefs).toEqual(["GSC_TOKEN", "BING_TOKEN"]);
        expect(synced.topicSubscriptions).toEqual(
          expect.arrayContaining([
            { topic: "refresh.bot.run.ended", sourceBotId: peer.id },
            { topic: "vos.scorecard.*" },
          ]),
        );
        expect(synced.topicSubscriptions).not.toContainEqual({ topic: "vos.seo.*" });

        const updatedScorecard = synced.schedules.find((s) => s.id === originalSchedule.id);
        expect(updatedScorecard).toMatchObject({
          id: originalSchedule.id,
          cron: "0 10 * * *",
          prompt: "Updated scorecard prompt",
          enabled: true,
        });
        expect(updatedScorecard?.precheck).toBeUndefined();
        expect(synced.schedules.find((s) => s.cron === "0 12 * * *")).toBeUndefined();
        expect(synced.schedules.find((s) => s.cron === "0 14 * * *")).toMatchObject({
          prompt: "New backlinks check",
          enabled: false,
        });
        expect(synced.schedules.find((s) => s.cron === "0 18 * * *")).toMatchObject({
          prompt: "User custom schedule",
          enabled: true,
        });

        const newlyCreated = yield* registry.create(
          { from: { kind: "template", templateId: "seo-growth" } },
          by,
        );
        expect(newlyCreated.autoApprovedTools).toEqual([
          "plugin_site_inspect",
          "plugin_secret_reader",
        ]);
        expect(newlyCreated.runtimeMode).toBe("full-access");
      }),
    ),
);

it.effect(
  "importTemplate respects syncExistingBots: false and preserves manual modelPools on unchanged re-imports",
  () =>
    withRegistry(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const registry = yield* Contract.BotRegistry;
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "sync-opt-" });

        const v1: TemplateManifest = {
          id: "sync-opt",
          displayName: "Sync Opt",
          defaultModelPools: makePools("small"),
          allowedTopics: [],
          defaultSchedules: [{ cron: "0 9 * * *", prompt: "V1" }],
          credentialRefs: [],
        };
        yield* writeTemplateDir(source, v1, "Soul 1", "Prompt 1");
        yield* registry.importTemplate(source);
        const bot = yield* registry.create(
          { from: { kind: "template", templateId: "sync-opt" } },
          by,
        );

        const userPools = makePools("brain");
        yield* registry.update(bot.id, { modelPools: userPools });

        yield* registry.importTemplate(source);
        expect((yield* registry.get(bot.id)).modelPools).toEqual(userPools);

        const v2: TemplateManifest = {
          ...v1,
          defaultModelPools: makePools("small"),
          defaultSchedules: [{ cron: "0 9 * * *", prompt: "V2" }],
        };
        yield* writeTemplateDir(source, v2, "Soul 2", "Prompt 2");
        yield* registry.importTemplate(source, { syncExistingBots: false });
        const untouched = yield* registry.get(bot.id);
        expect(untouched.modelPools).toEqual(userPools);
        expect(untouched.schedules.map((s) => s.prompt)).toEqual(["V1"]);

        yield* registry.importTemplate(source, { syncExistingBots: true });
        const forced = yield* registry.get(bot.id);
        expect(forced.modelPools).toEqual(v2.defaultModelPools);
        expect(forced.schedules.map((s) => s.prompt)).toEqual(["V2"]);
      }),
    ),
);

it.effect(
  "persists pinnedAt, defaultPinned, 3D avatar fields, and notifies subscribe() on BotMail changes",
  () =>
    withRegistry(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-29T01:00:00.000Z"));
        const fs = yield* FileSystem.FileSystem;
        const registry = yield* Contract.BotRegistry;
        const sql = yield* BotDatabase;
        const mailChanges = yield* BotMailChanges;
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "pin-avatar-" });

        const manifest: TemplateManifest = {
          id: "flagship-assistant",
          displayName: "Flagship",
          defaultPinned: true,
          defaultAvatar: {
            shape: "donut",
            color: "violet",
            eyes: "oval",
            material: "holographic",
            appearanceMode: "auto",
          },
          allowedTopics: [],
          defaultSchedules: [],
          credentialRefs: [],
        };
        yield* writeTemplateDir(source, manifest, "Flagship soul", "Flagship prompt");
        yield* registry.importTemplate(source);

        const created = yield* registry.create(
          { from: { kind: "template", templateId: "flagship-assistant" } },
          by,
        );
        expect(created.pinnedAt).toBe("2026-12-29T01:00:00.000Z");
        expect(created.avatar).toEqual({
          shape: "donut",
          color: "violet",
          eyes: "oval",
          material: "holographic",
          appearanceMode: "auto",
        });

        const futureBot = { ...created, avatar: { ...created.avatar, shape: "future" } };
        const decoded = yield* decodeBots([created, futureBot]);
        expect(decoded[1]?.avatar).toMatchObject({ shape: "donut", unknownShape: "future" });
        expect((yield* encodeBots(decoded))[1]?.avatar.shape).toBe("future");
        expect(isPatch({ avatar: futureBot.avatar })).toBe(false);
        yield* registry.update(created.id, { avatar: { ...created.avatar, shape: "refresh" } });
        const legacy = yield* registry.update(
          created.id,
          { avatar: { ...created.avatar, color: "blue" } },
          { preserveRefreshShape: true },
        );
        expect(legacy.avatar).toMatchObject({ shape: "refresh", color: "blue" });
        expect(created.avatar.runningMotion).toBeUndefined();
        expect(isAvatar({ ...created.avatar, runningMotion: "unknown" })).toBe(false);
        for (const runningMotion of AvatarRunningMotion.literals) {
          const avatar = { ...created.avatar, runningMotion };
          yield* registry.update(created.id, { avatar });
          expect((yield* registry.get(created.id)).avatar).toEqual(avatar);
        }
        // Re-pinning preserves original pinnedAt; unpinning clears it.
        yield* TestClock.adjust("10 minutes");
        const stillPinned = yield* registry.update(created.id, { pinned: true });
        expect(stillPinned.pinnedAt).toBe("2026-12-29T01:00:00.000Z");

        const unpinned = yield* registry.update(created.id, { pinned: false });
        expect(unpinned.pinnedAt).toBeNull();

        const repinned = yield* registry.update(created.id, {
          pinned: true,
          avatar: {
            shape: "crescent",
            color: "teal",
            eyes: "dot",
            material: "terrazzo",
            appearanceMode: "fixed",
          },
        });
        expect(repinned.pinnedAt).toBe("2026-12-29T01:10:00.000Z");
        expect(repinned.avatar.runningMotion).toBe("none");
        expect(repinned.avatar.material).toBe("terrazzo");
        expect(repinned.avatar.shape).toBe("crescent");

        // subscribe() emits a fresh list when BotMail sender state changes (tripped/paused/failed).
        const snapshots =
          yield* Queue.unbounded<readonly import("@t3tools/contracts/bots").Bot[]>();
        const watcher = yield* registry.subscribe().pipe(
          Stream.runForEach((list) => Queue.offer(snapshots, list)),
          Effect.forkChild,
        );
        const initial = yield* Queue.take(snapshots);
        expect(initial.find((b) => b.id === created.id)?.mail?.tripped).toBe(false);

        yield* sql`
          INSERT INTO delegated_task_senders (bot_id, paused, tripped, generation)
          VALUES (${created.id}, 0, 1, 0)
          ON CONFLICT (bot_id) DO UPDATE SET tripped = 1
        `.pipe(Effect.orDie);
        yield* PubSub.publish(mailChanges, undefined);

        const next = yield* Queue.take(snapshots);
        expect(next.find((b) => b.id === created.id)?.mail?.tripped).toBe(true);
        yield* Fiber.interrupt(watcher);
      }),
    ),
);

it.effect(
  "projects assignedThreadIds from launched/handed_to links, outgoing delegated tasks, and active board items while excluding own conversation and bot_runs",
  () =>
    withRegistry(
      Effect.gen(function* () {
        const registry = yield* Contract.BotRegistry;
        const sql = yield* BotDatabase;
        const linkChanges = yield* BotThreadLinkChanges;
        const boardChanges = yield* BotBoardChanges;

        const ceo = yield* registry.create(
          { name: "CEO", from: { kind: "manual", prompt: "Lead work" } },
          by,
        );
        const worker = yield* registry.create(
          { name: "Worker", from: { kind: "manual", prompt: "Execute tasks" } },
          by,
        );

        const ownConvThread = ThreadId.make("bot-conv-ceo-1");
        const ownRunThread = ThreadId.make("bot-run-ceo-1");
        const launchedThread = ThreadId.make("refresh-launched-1");
        const handedThread = ThreadId.make("refresh-handed-1");
        const delegatedExecutorThread = ThreadId.make("worker-exec-1");
        const boardLinkedThread = ThreadId.make("refresh-board-1");
        const archivedBoardThread = ThreadId.make("refresh-board-archived");

        yield* sql`
          UPDATE bots SET conversation_thread_id = ${ownConvThread} WHERE id = ${ceo.id}
        `.pipe(Effect.orDie);
        yield* sql`
          INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
          VALUES
            ('run-ceo-own', ${ceo.id}, '{"kind":"manual","by":"user"}', ${ownRunThread}, ${now}, 'running'),
            ('run-worker-del', ${worker.id}, '{"kind":"agent","threadId":"bot-conv-ceo-1"}', ${delegatedExecutorThread}, ${now}, 'running')
        `.pipe(Effect.orDie);
        yield* sql`
          INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
          VALUES
            (${ceo.id}, ${ownConvThread}, 'conversation', ${now}),
            (${ceo.id}, ${ownRunThread}, 'run', ${now}),
            (${ceo.id}, ${launchedThread}, 'launched', '2026-12-25T00:02:00.000Z'),
            (${ceo.id}, ${handedThread}, 'handed_to', '2026-12-25T00:01:00.000Z')
        `.pipe(Effect.orDie);
        yield* sql`
          INSERT INTO delegated_tasks (id, root_task_id, from_bot_id, to_bot_id, generation, run_id, reply_to_json, text, state, created_at)
          VALUES (
            'task-1',
            'task-1',
            ${ceo.id},
            ${worker.id},
            0,
            'run-worker-del',
            '{"kind":"thread","threadId":"bot-conv-ceo-1"}',
            'Ship feature',
            'running',
            '2026-12-25T00:03:00.000Z'
          )
        `.pipe(Effect.orDie);
        yield* sql`
          INSERT INTO bot_board_items (id, bot_id, title, lane, linked_thread_id, created_at, updated_at)
          VALUES
            ('brd-active', ${ceo.id}, 'Active board work', 'in_progress', ${boardLinkedThread}, ${now}, '2026-12-25T00:04:00.000Z'),
            ('brd-archived', ${ceo.id}, 'Archived board work', 'archived', ${archivedBoardThread}, ${now}, '2026-12-25T00:05:00.000Z'),
            ('brd-own-run', ${ceo.id}, 'Own run link', 'in_progress', ${ownRunThread}, ${now}, '2026-12-25T00:06:00.000Z')
        `.pipe(Effect.orDie);

        const loadedCeo = yield* registry.get(ceo.id);
        expect(loadedCeo.assignedThreadIds).toEqual([
          launchedThread,
          handedThread,
          delegatedExecutorThread,
          boardLinkedThread,
        ]);
        expect(loadedCeo.assignedThreadIds).not.toContain(ownConvThread);
        expect(loadedCeo.assignedThreadIds).not.toContain(ownRunThread);
        expect(loadedCeo.assignedThreadIds).not.toContain(archivedBoardThread);

        // Worker receiving the delegated task does NOT see its own execution thread as assigned-out.
        const loadedWorker = yield* registry.get(worker.id);
        expect(loadedWorker.assignedThreadIds).toBeUndefined();

        // subscribe() emits fresh assignedThreadIds when linkChanges or boardChanges fires.
        const snapshots =
          yield* Queue.unbounded<readonly import("@t3tools/contracts/bots").Bot[]>();
        const watcher = yield* registry.subscribe().pipe(
          Stream.runForEach((list) => Queue.offer(snapshots, list)),
          Effect.forkChild,
        );
        yield* Queue.take(snapshots);

        const launchedSecond = ThreadId.make("refresh-launched-2");
        yield* sql`
          INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
          VALUES (${ceo.id}, ${launchedSecond}, 'launched', '2026-12-25T00:07:00.000Z')
        `.pipe(Effect.orDie);
        yield* PubSub.publish(linkChanges, undefined);
        const afterLink = yield* Queue.take(snapshots);
        expect(afterLink.find((b) => b.id === ceo.id)?.assignedThreadIds).toContain(launchedSecond);

        const boardSecond = ThreadId.make("refresh-board-2");
        yield* sql`
          INSERT INTO bot_board_items (id, bot_id, title, lane, linked_thread_id, created_at, updated_at)
          VALUES ('brd-active-2', ${ceo.id}, 'Second board work', 'in_progress', ${boardSecond}, ${now}, '2026-12-25T00:08:00.000Z')
        `.pipe(Effect.orDie);
        yield* PubSub.publish(boardChanges, ceo.id);
        const afterBoard = yield* Queue.take(snapshots);
        expect(afterBoard.find((b) => b.id === ceo.id)?.assignedThreadIds).toContain(boardSecond);

        yield* Fiber.interrupt(watcher);
      }),
    ),
);

it.effect(
  "persists autonomyMode with backward-compatible auto default and protects existing Bots during template re-import",
  () =>
    withRegistry(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const registry = yield* Contract.BotRegistry;
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "autonomy-mode-" });

        const manualBot = yield* registry.create(
          { from: { kind: "manual", prompt: "Default autonomy bot" }, name: "Default Auto" },
          by,
        );
        expect(manualBot.autonomyMode).toBe("auto");

        const supervised = yield* registry.update(manualBot.id, { autonomyMode: "supervised" });
        expect(supervised.autonomyMode).toBe("supervised");

        const renamed = yield* registry.update(manualBot.id, { name: "Renamed Supervised" });
        expect(renamed.autonomyMode).toBe("supervised");

        const strict = yield* registry.update(manualBot.id, { autonomyMode: "manual" });
        expect(strict.autonomyMode).toBe("manual");

        const v1: TemplateManifest = {
          id: "trust-template",
          displayName: "Trust Template",
          autonomyMode: "supervised",
          allowedTopics: [],
          defaultSchedules: [],
          credentialRefs: [],
        };
        yield* writeTemplateDir(source, v1, "Soul", "Prompt");
        yield* registry.importTemplate(source);
        const fromTemplate = yield* registry.create(
          { from: { kind: "template", templateId: "trust-template" } },
          by,
        );
        expect(fromTemplate.autonomyMode).toBe("supervised");

        // Re-importing template with a looser autonomyMode must not override existing Bot setting.
        yield* writeTemplateDir(source, { ...v1, autonomyMode: "auto" }, "Soul v2", "Prompt v2");
        yield* registry.importTemplate(source, { syncExistingBots: true });
        expect((yield* registry.get(fromTemplate.id)).autonomyMode).toBe("supervised");
      }),
    ),
);
