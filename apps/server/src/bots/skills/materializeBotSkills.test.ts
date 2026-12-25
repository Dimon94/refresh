import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { BotId } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import {
  BOT_SKILL_ROOTS,
  TASK_CHAIN_REPORTING_SKILL_MD,
  TASK_CHAIN_REPORTING_SKILL_NAME,
  materializeBotSkills,
} from "./materializeBotSkills.ts";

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

const layer = (baseDir: string) =>
  ManagedProjectFolders.layer.pipe(
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(
      GitWorkflow.layerGitOnly.pipe(
        Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
      ),
    ),
    Layer.provideMerge(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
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
    ManagedProjectFolders.ManagedProjectFolders | NodeServices.NodeServices | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-skills-" });
    return yield* body({ baseDir }).pipe(Effect.provide(layer(baseDir)));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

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
