import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const makeTestLayer = () =>
  GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-workflow-" }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const initRepoWithFile = (filePath: string, content: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-workflow-" });
    yield* driver.execute({ operation: "test.init", cwd, args: ["init", "-b", "main"] });
    yield* fileSystem.writeFileString(pathService.join(cwd, filePath), content);
    yield* driver.execute({ operation: "test.add", cwd, args: ["add", filePath] });
    yield* driver.execute({
      operation: "test.commit",
      cwd,
      args: ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "initial"],
    });
    return cwd;
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect("discards modified, deleted, and untracked files and restores them via undo", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const cwd = yield* initRepoWithFile("tracked.txt", "line1\nline2\n");
      const trackedPath = pathService.join(cwd, "tracked.txt");
      const untrackedPath = pathService.join(cwd, "untracked.txt");

      // 1. Modified tracked file -> discard -> undo
      yield* fileSystem.writeFileString(trackedPath, "line1\nmodified\n");
      const discardModified = yield* workflow.discardFiles({ cwd, filePaths: ["tracked.txt"] });
      assert.deepEqual(discardModified.discardedPaths, ["tracked.txt"]);
      assert.isDefined(discardModified.undoToken);
      assert.equal(yield* fileSystem.readFileString(trackedPath), "line1\nline2\n");

      const undoModified = yield* workflow.undoDiffAction({
        cwd,
        undoToken: discardModified.undoToken!,
      });
      assert.deepEqual(undoModified.restoredPaths, ["tracked.txt"]);
      assert.equal(yield* fileSystem.readFileString(trackedPath), "line1\nmodified\n");

      // 2. Deleted tracked file -> discard -> undo
      yield* fileSystem.remove(trackedPath);
      const discardDeleted = yield* workflow.discardFiles({ cwd, filePaths: ["tracked.txt"] });
      assert.isDefined(discardDeleted.undoToken);
      assert.isTrue(yield* fileSystem.exists(trackedPath));
      assert.equal(yield* fileSystem.readFileString(trackedPath), "line1\nline2\n");

      yield* workflow.undoDiffAction({ cwd, undoToken: discardDeleted.undoToken! });
      assert.isFalse(yield* fileSystem.exists(trackedPath));

      // 3. Untracked file -> discard -> undo
      yield* fileSystem.writeFileString(untrackedPath, "brand new\n");
      const discardUntracked = yield* workflow.discardFiles({ cwd, filePaths: ["untracked.txt"] });
      assert.isDefined(discardUntracked.undoToken);
      assert.isFalse(yield* fileSystem.exists(untrackedPath));

      yield* workflow.undoDiffAction({ cwd, undoToken: discardUntracked.undoToken! });
      assert.isTrue(yield* fileSystem.exists(untrackedPath));
      assert.equal(yield* fileSystem.readFileString(untrackedPath), "brand new\n");
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect("reverts and stages individual hunks without affecting sibling hunks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const original = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", ""].join(
        "\n",
      );
      const modified = [
        "1-edited",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
        "10",
        "11",
        "12-edited",
        "",
      ].join("\n");
      const cwd = yield* initRepoWithFile("multi.txt", original);
      const multiPath = pathService.join(cwd, "multi.txt");
      yield* fileSystem.writeFileString(multiPath, modified);

      const firstHunkPatch = [
        "diff --git a/multi.txt b/multi.txt",
        "--- a/multi.txt",
        "+++ b/multi.txt",
        "@@ -1,4 +1,4 @@",
        "-1",
        "+1-edited",
        " 2",
        " 3",
        " 4",
        "",
      ].join("\n");

      const secondHunkPatch = [
        "diff --git a/multi.txt b/multi.txt",
        "--- a/multi.txt",
        "+++ b/multi.txt",
        "@@ -9,4 +9,4 @@",
        " 9",
        " 10",
        " 11",
        "-12",
        "+12-edited",
        "",
      ].join("\n");

      // Revert only the first hunk; second hunk must remain intact.
      const revertResult = yield* workflow.applyHunkAction({
        cwd,
        filePath: "multi.txt",
        action: "revert",
        patch: firstHunkPatch,
      });
      assert.isDefined(revertResult.undoToken);
      const afterRevert = yield* fileSystem.readFileString(multiPath);
      assert.isTrue(afterRevert.startsWith("1\n2\n"));
      assert.isTrue(afterRevert.endsWith("11\n12-edited\n"));

      // Undo restores the first hunk.
      yield* workflow.undoDiffAction({ cwd, undoToken: revertResult.undoToken! });
      assert.equal(yield* fileSystem.readFileString(multiPath), modified);

      // Stage only the second hunk.
      yield* workflow.applyHunkAction({
        cwd,
        filePath: "multi.txt",
        action: "stage",
        patch: secondHunkPatch,
      });
      const stagedDiff = yield* driver.execute({
        operation: "test.stagedDiff",
        cwd,
        args: ["diff", "--cached", "--", "multi.txt"],
      });
      assert.isTrue(stagedDiff.stdout.includes("+12-edited"));
      assert.isFalse(stagedDiff.stdout.includes("+1-edited"));
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect("rejects stale hunk patches and expires undo when HEAD moves", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* initRepoWithFile("stale.txt", "alpha\nbeta\n");
      const stalePath = pathService.join(cwd, "stale.txt");

      yield* fileSystem.writeFileString(stalePath, "alpha-changed\nbeta\n");
      const stalePatch = [
        "diff --git a/stale.txt b/stale.txt",
        "--- a/stale.txt",
        "+++ b/stale.txt",
        "@@ -1,2 +1,2 @@",
        "-alpha",
        "+alpha-stale",
        " beta",
        "",
      ].join("\n");

      const staleExit = yield* Effect.exit(
        workflow.applyHunkAction({
          cwd,
          filePath: "stale.txt",
          action: "revert",
          patch: stalePatch,
        }),
      );
      assert.isTrue(Exit.isFailure(staleExit));
      assert.equal(yield* fileSystem.readFileString(stalePath), "alpha-changed\nbeta\n");

      const discarded = yield* workflow.discardFiles({ cwd, filePaths: ["stale.txt"] });
      assert.isDefined(discarded.undoToken);

      // Advance HEAD; undo must now fail cleanly.
      yield* driver.execute({
        operation: "test.advanceHead",
        cwd,
        args: [
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "commit",
          "--allow-empty",
          "-m",
          "next",
        ],
      });
      const expiredExit = yield* Effect.exit(
        workflow.undoDiffAction({ cwd, undoToken: discarded.undoToken! }),
      );
      assert.isTrue(Exit.isFailure(expiredExit));
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
});
