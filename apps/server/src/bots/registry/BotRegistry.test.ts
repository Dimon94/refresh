import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AvatarRunningMotion,
  BotAvatar,
  type BotModelPools,
  type TemplateManifest,
} from "@t3tools/contracts/bots";
import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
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
import { BotDatabase, BotMailChanges } from "../BotDatabase.ts";
import * as Contract from "../contract/services.ts";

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
