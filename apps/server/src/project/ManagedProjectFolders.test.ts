import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotId } from "@t3tools/contracts/bots";
import { VcsProcessSpawnError, VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  BOT_SKILL_ROOTS,
  TASK_CHAIN_REPORTING_SKILL_MD,
  TASK_CHAIN_REPORTING_SKILL_NAME,
  materializeBotSkills,
} from "../bots/skills/materializeBotSkills.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";

const layerGitWorkflow = (vcsProcess?: Layer.Layer<VcsProcess.VcsProcess>) =>
  GitWorkflow.layerGitOnly.pipe(
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(vcsProcess ?? VcsProcess.layer))),
  );

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

const layerRealGit = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));

interface HarnessOptions {
  readonly vcsProcess?: Layer.Layer<VcsProcess.VcsProcess>;
  readonly projects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
}

const layer = (baseDir: string, options?: HarnessOptions) =>
  ManagedProjectFolders.layer.pipe(
    Layer.provide(
      options?.projects === undefined
        ? Layer.empty
        : Layer.effect(
            ProjectService.ProjectService,
            ProjectService.ProjectService.pipe(Effect.map(options.projects)),
          ),
    ),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(layerGitWorkflow(options?.vcsProcess)),
    Layer.provideMerge(layerRealGit),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const withScratch = <A, E>(
  body: (input: {
    readonly baseDir: string;
  }) => Effect.Effect<
    A,
    E,
    | ManagedProjectFolders.ManagedProjectFolders
    | ProjectService.ProjectService
    | GitWorkflow.GitWorkflowService
    | NodeServices.NodeServices
    | Scope.Scope
  >,
  options?: HarnessOptions,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-managed-folders-" });
    return yield* body({ baseDir }).pipe(Effect.provide(layer(baseDir, options)));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const git = (cwd: string, args: ReadonlyArray<string>) =>
  ProcessRunner.ProcessRunner.pipe(
    Effect.flatMap((runner) => runner.run({ command: "git", args: ["-C", cwd, ...args] })),
    Effect.provide(ProcessRunner.layer),
  );

const requireRoot = Effect.gen(function* () {
  const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
  return Option.getOrThrow(yield* scratch.scratchRoot);
});

it.effect("offers a Scratch folder when Git is not installed", () =>
  withScratch(
    ({ baseDir }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        assert.equal(yield* requireRoot, path.resolve(baseDir, "scratch"));
      }),
    {
      vcsProcess: Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              cause: PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                syscall: `spawn ${input.command}`,
              }),
            }),
          ),
      }),
    },
  ),
);

it.effect("waits out timed-out Git checks until Git answers", () =>
  Effect.gen(function* () {
    const secondCheckFailed = yield* Deferred.make<void>();
    let calls = 0;
    const slowAtStartup = Layer.effect(
      VcsProcess.VcsProcess,
      Effect.gen(function* () {
        const real = yield* VcsProcess.VcsProcess;
        return {
          run: (input) =>
            ++calls > 2
              ? real.run(input)
              : Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    timeoutMs: 5_000,
                  }),
                ).pipe(
                  Effect.ensuring(
                    calls === 2 ? Deferred.succeed(secondCheckFailed, undefined) : Effect.void,
                  ),
                ),
        } satisfies VcsProcess.VcsProcess["Service"];
      }),
    ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer));
    yield* withScratch(
      ({ baseDir }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
          assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
          const settled = yield* Effect.forkChild(scratch.settledScratchRoot);
          yield* Deferred.await(secondCheckFailed);
          yield* TestClock.adjust("1 second");
          assert.deepEqual(
            yield* Fiber.join(settled),
            Option.some(path.resolve(baseDir, "scratch")),
          );
        }),
      { vcsProcess: slowAtStartup },
    );
  }),
);

it.effect("creates one Scratch project, even for concurrent first requests", () =>
  withScratch(() =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      const racers = yield* Effect.all(
        Array.from({ length: 8 }, () => scratch.ensureScratchProject),
        { concurrency: "unbounded" },
      );
      const again = yield* scratch.ensureScratchProject;
      assert.deepEqual(
        new Set(racers.map((result) => result.projectId)),
        new Set([again.projectId]),
      );

      const snapshot = yield* projects.snapshot;
      const root = yield* requireRoot;
      const scratchProjects = snapshot.projects.filter((project) => project.workspaceRoot === root);
      assert.lengthOf(scratchProjects, 1);
      assert.equal(scratchProjects[0]?.title, "No project");
      assert.deepEqual(scratchProjects[0]?.projectIcon, {
        kind: "lucide",
        name: "message-square-dashed",
        color: "gray",
      });
    }),
  ),
);

it.effect("gives each Scratch thread its own folder, named from its message", () =>
  withScratch(() =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { projectId } = yield* scratch.ensureScratchProject;
      const root = yield* requireRoot;
      const text = "Convert these PNGs to WebP, please!";
      const first = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread:a:0123456789abcdef"),
          text,
        }),
      );
      const second = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread:b:0123456789abcdef"),
          text,
        }),
      );

      const third = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread:b0123456789abcdef"),
          text,
        }),
      );

      assert.equal(new Set([first, second, third]).size, 3);
      for (const folder of [first, second, third]) {
        assert.equal(path.dirname(folder), root);
        assert.match(path.basename(folder), /^\d{4}-\d{2}-\d{2}-convert-these-pngs-to-webp-/);
        assert.isTrue(yield* fileSystem.exists(folder));
      }

      const pasted = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread-pasted"),
          text: `${"word ".repeat(10_000)}../../etc`,
        }),
      );
      assert.equal(path.dirname(pasted), root);
      assert.isAtMost(path.basename(pasted).length, 80);

      const accented = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread-diacritics"),
          text: "tìm kiếm skill",
        }),
      );
      assert.match(path.basename(accented), /^\d{4}-\d{2}-\d{2}-tim-kiem-skill-/);
    }),
  ),
);

it.effect(
  "does not give a Scratch thread a folder inside a repository that contains the data folder",
  () =>
    withScratch(({ baseDir }) =>
      Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
        const { projectId } = yield* scratch.ensureScratchProject;
        // Someone runs `git init` in a folder above the data folder, such as the home folder.
        yield* git(baseDir, ["init", "--quiet"]);

        const folder = yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread-after-home-git-init"),
          text: "Summarize this",
        });

        if (Option.isSome(folder)) {
          assert.notEqual(yield* gitWorkflow.repositoryRoot(folder.value), baseDir);
        }
      }),
    ),
);

it.effect("leaves threads in other projects alone", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { projectId: scratchId } = yield* scratch.ensureScratchProject;
      const other = yield* projects.create({
        commandId: CommandId.make("command:other"),
        projectId: ProjectId.make("project:other"),
        title: "Other",
        workspaceRoot: path.join(baseDir, "other"),
        createWorkspaceRootIfMissing: true,
      });

      const folder = yield* scratch.folderForThread({
        projectId: other.id,
        threadId: ThreadId.make("thread-other"),
        text: "Hello",
      });
      assert.isTrue(Option.isNone(folder));
      assert.deepEqual(yield* fileSystem.readDirectory(yield* requireRoot), []);
      assert.isTrue(yield* scratch.isScratchProject(scratchId));
      assert.isFalse(yield* scratch.isScratchProject(other.id));
    }),
  ),
);

const GIT_IDENTITY_KEYS = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "EMAIL",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
] as const;

const withGitEnv = <A, E, R>(
  env: Partial<Record<(typeof GIT_IDENTITY_KEYS)[number], string>>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const emptyConfig = yield* fileSystem.makeTempFileScoped({ prefix: "t3-gitconfig-" });
    const hostEnv: NodeJS.ProcessEnv = { ...(yield* HostProcess.Environment) };
    for (const key of GIT_IDENTITY_KEYS) delete hostEnv[key];
    return yield* effect.pipe(
      Effect.provideService(HostProcess.Environment, {
        ...hostEnv,
        GIT_CONFIG_GLOBAL: emptyConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        ...env,
      }),
    );
  });

const TEST_IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

const gitOutput = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

it.effect("starts a named project as a committed repository, and suffixes a taken name", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      TEST_IDENTITY,
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.resolve(baseDir, "projects");
        assert.equal(folders.namedProjectsRoot, root);
        const attributes = path.join(baseDir, "crlf.gitattributes");
        const crlfConfig = path.join(baseDir, "crlf.gitconfig");
        yield* fileSystem.writeFileString(attributes, "* text=auto eol=crlf\n");
        yield* git(baseDir, ["config", "--file", crlfConfig, "core.safecrlf", "true"]);
        yield* git(baseDir, ["config", "--file", crlfConfig, "core.attributesFile", attributes]);
        (yield* HostProcess.Environment).GIT_CONFIG_GLOBAL = crlfConfig;

        const first = yield* folders.createNamedProject({ name: "Pinball Stats" });
        const second = yield* folders.createNamedProject({ name: "pinball stats" });

        assert.equal(first.workspaceRoot, path.join(root, "pinball-stats"));
        assert.equal(second.workspaceRoot, path.join(root, "pinball-stats-2"));
        assert.isUndefined(first.commitError);
        const project = Option.getOrThrow(yield* projects.getById(first.projectId));
        assert.equal(project.title, "Pinball Stats");
        assert.equal(project.workspaceRoot, first.workspaceRoot);

        const readme = yield* fileSystem.readFileString(
          path.join(first.workspaceRoot, "README.md"),
        );
        assert.include(readme, "# Pinball Stats");
        assert.include(readme, `src="assets/icon.svg"`);
        const icon = yield* fileSystem.readFileString(
          path.join(first.workspaceRoot, "assets", "icon.svg"),
        );
        assert.include(icon, ">PS</text>");
        assert.equal(
          yield* gitOutput(first.workspaceRoot, ["log", "--format=%s"]),
          "Initial commit",
        );
        assert.equal(
          yield* gitOutput(first.workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "main",
        );
        assert.equal(yield* gitOutput(first.workspaceRoot, ["status", "--porcelain"]), "");
      }),
    ),
  ),
);

it.effect("keeps a named project and reports why when Git cannot commit", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      {},
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(
          path.join(baseDir, "no-identity.gitconfig"),
          "[user]\n\tuseConfigOnly = true\n",
        );
        (yield* HostProcess.Environment).GIT_CONFIG_GLOBAL = path.join(
          baseDir,
          "no-identity.gitconfig",
        );

        const result = yield* folders.createNamedProject({ name: "No Identity" });

        assert.include(result.commitError ?? "", "no name or email");
        assert.isTrue(Option.isSome(yield* projects.getById(result.projectId)));
        assert.isTrue(yield* fileSystem.exists(path.join(result.workspaceRoot, "README.md")));
        assert.isTrue(yield* fileSystem.exists(path.join(result.workspaceRoot, ".git")));
      }),
    ),
  ),
);

it.effect(
  "removes an unowned named project folder on interrupt before commit so retry reuses the slug",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let attempts = 0;
      yield* withScratch(
        ({ baseDir }) =>
          withGitEnv(
            TEST_IDENTITY,
            Effect.gen(function* () {
              const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const expectedFolder = path.resolve(baseDir, "projects", "pinball-stats");

              const fiber = yield* folders
                .createNamedProject({ name: "Pinball Stats" })
                .pipe(Effect.forkChild);
              yield* Deferred.await(entered);
              yield* Fiber.interrupt(fiber);

              const exit = yield* Fiber.await(fiber);
              assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
              assert.isFalse(yield* fileSystem.exists(expectedFolder));

              const retried = yield* folders.createNamedProject({ name: "Pinball Stats" });
              assert.equal(retried.workspaceRoot, expectedFolder);
              assert.isTrue(yield* fileSystem.exists(expectedFolder));
            }),
          ),
        {
          projects: (real) => ({
            ...real,
            create: (input) => {
              attempts += 1;
              return attempts === 1
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                : real.create(input);
            },
          }),
        },
      );
    }),
);

it.effect("preserves an owned named project folder when interrupted after commit", () =>
  Effect.gen(function* () {
    const committed = yield* Deferred.make<void>();
    yield* withScratch(
      ({ baseDir }) =>
        withGitEnv(
          TEST_IDENTITY,
          Effect.gen(function* () {
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const projects = yield* ProjectService.ProjectService;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const expectedFolder = path.resolve(baseDir, "projects", "pinball-stats");

            const fiber = yield* folders
              .createNamedProject({ name: "Pinball Stats" })
              .pipe(Effect.forkChild);
            yield* Deferred.await(committed);
            yield* Fiber.interrupt(fiber);

            const exit = yield* Fiber.await(fiber);
            assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
            assert.isTrue(yield* fileSystem.exists(expectedFolder));
            assert.isTrue(Option.isSome(yield* projects.getByWorkspaceRoot(expectedFolder)));
          }),
        ),
      {
        projects: (real) => ({
          ...real,
          create: (input) =>
            real.create(input).pipe(
              Effect.tap(() => Deferred.succeed(committed, undefined)),
              Effect.andThen(Effect.never),
            ),
        }),
      },
    );
  }),
);

it.effect("DD-1016 bundled and template Skills materialize into every Bot home", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const templateDir = path.join(baseDir, "template-with-skills");
      yield* fileSystem.makeDirectory(path.join(templateDir, "skills", "custom-ops"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(templateDir, "skills", "custom-ops", "SKILL.md"),
        "---\nname: custom-ops\ndescription: Template ops skill\n---\nRun ops checks.\n",
      );

      const { homeDir } = yield* folders.ensureBotHomeProject(
        "bot-skills-1" as BotId,
        "Reporter Bot",
        { templateDir },
      );

      for (const root of BOT_SKILL_ROOTS) {
        const bundledPath = path.join(homeDir, root, TASK_CHAIN_REPORTING_SKILL_NAME, "SKILL.md");
        const templatePath = path.join(homeDir, root, "custom-ops", "SKILL.md");
        assert.isTrue(yield* fileSystem.exists(bundledPath));
        assert.equal(yield* fileSystem.readFileString(bundledPath), TASK_CHAIN_REPORTING_SKILL_MD);
        assert.isTrue(yield* fileSystem.exists(templatePath));
        assert.include(yield* fileSystem.readFileString(templatePath), "Run ops checks.");
      }
    }),
  ),
);

it.effect("DD-1016 reporting Skill updates owned files without deleting user Skills", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const templateDir = path.join(baseDir, "template-v1");
      yield* fileSystem.makeDirectory(path.join(templateDir, "skills", "ops-v1"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(templateDir, "skills", "ops-v1", "SKILL.md"),
        "v1 skill content",
      );

      const { homeDir } = yield* folders.ensureBotHomeProject(
        "bot-skills-2" as BotId,
        "Reporter Bot 2",
        { templateDir },
      );

      // Re-ensuring home without templateDir (conversations, groups, probes) must preserve template skills.
      yield* folders.ensureBotHomeProject("bot-skills-2" as BotId, "Reporter Bot 2");
      for (const root of BOT_SKILL_ROOTS) {
        assert.equal(
          yield* fileSystem.readFileString(path.join(homeDir, root, "ops-v1", "SKILL.md")),
          "v1 skill content",
        );
      }

      for (const root of BOT_SKILL_ROOTS) {
        const userSkillDir = path.join(homeDir, root, "user-custom-skill");
        yield* fileSystem.makeDirectory(userSkillDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(userSkillDir, "SKILL.md"),
          "user owned skill content",
        );
        // User also pre-created a skill at the exact path a future template version introduces.
        const collidingUserDir = path.join(homeDir, root, "ops-v2");
        yield* fileSystem.makeDirectory(collidingUserDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(collidingUserDir, "SKILL.md"),
          "user custom ops-v2 content",
        );
      }

      const templateDirV2 = path.join(baseDir, "template-v2");
      yield* fileSystem.makeDirectory(path.join(templateDirV2, "skills", "ops-v2"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(templateDirV2, "skills", "ops-v2", "SKILL.md"),
        "v2 template content",
      );
      yield* fileSystem.makeDirectory(path.join(templateDirV2, "skills", "ops-v3"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(templateDirV2, "skills", "ops-v3", "SKILL.md"),
        "v3 template content",
      );

      const updatedReportingMd = `${TASK_CHAIN_REPORTING_SKILL_MD}\n<!-- v2 -->\n`;
      yield* materializeBotSkills(homeDir, {
        templateDir: templateDirV2,
        bundledFiles: [
          [
            `${TASK_CHAIN_REPORTING_SKILL_NAME}/SKILL.md`,
            new TextEncoder().encode(updatedReportingMd),
          ],
        ],
      });

      for (const root of BOT_SKILL_ROOTS) {
        assert.equal(
          yield* fileSystem.readFileString(
            path.join(homeDir, root, TASK_CHAIN_REPORTING_SKILL_NAME, "SKILL.md"),
          ),
          updatedReportingMd,
        );
        assert.isFalse(yield* fileSystem.exists(path.join(homeDir, root, "ops-v1", "SKILL.md")));
        assert.equal(
          yield* fileSystem.readFileString(path.join(homeDir, root, "ops-v3", "SKILL.md")),
          "v3 template content",
        );
        // Pre-existing user file at colliding path was neither overwritten nor claimed.
        assert.equal(
          yield* fileSystem.readFileString(path.join(homeDir, root, "ops-v2", "SKILL.md")),
          "user custom ops-v2 content",
        );
        assert.equal(
          yield* fileSystem.readFileString(
            path.join(homeDir, root, "user-custom-skill", "SKILL.md"),
          ),
          "user owned skill content",
        );
      }
    }),
  ),
);
