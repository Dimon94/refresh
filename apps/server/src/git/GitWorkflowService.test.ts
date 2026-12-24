import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const layerGitWorkflow = (platformLayer: Layer.Layer<never> = Layer.empty) =>
  GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-workflow-" }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(platformLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const makeTestLayer = () => layerGitWorkflow();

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
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow())),
  );

  // Status polls on a WSL drive mount relax the stat check while the index refresh runs.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "shows a WSL drive checkout's hidden edit once a slow refresh finishes, and never pulls over it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-remote-" });
        const mountPoint = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-drive-" }),
        );
        // The first refresh is held until released; any later one counts as slow and never ends.
        const refreshHeld = yield* Deferred.make<void>();
        const releaseRefresh = yield* Deferred.make<void>();
        const laterRefreshStarted = yield* Deferred.make<void>();
        const testDone = yield* Deferred.make<void>();
        let refreshes = 0;
        let released = false;
        const holdRefreshes = Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
            ChildProcessSpawner.make((command) =>
              Effect.map(delegate.spawn(command), (handle) => {
                if (!ChildProcess.isStandardCommand(command) || !command.args.includes("--refresh"))
                  return handle;
                const hold =
                  ++refreshes === 1
                    ? Deferred.succeed(refreshHeld, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseRefresh)),
                      )
                    : released
                      ? Deferred.succeed(laterRefreshStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(testDone)),
                        )
                      : Effect.void;
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: hold.pipe(Effect.andThen(handle.exitCode)),
                });
              }),
            ),
          ),
        );
        const onWslDrive = Layer.mergeAll(
          holdRefreshes,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (delegate) => ({
              ...delegate,
              readFileString: (path: string, encoding?: string) =>
                path === "/proc/self/mountinfo"
                  ? Effect.succeed(
                      [
                        "1 0 8:32 / / rw,relatime - ext4 /dev/sdc rw",
                        `2 1 0:52 / ${mountPoint} rw - 9p C:\\134 rw,aname=drvfs;path=C:\\`,
                      ].join("\n"),
                    )
                  : delegate.readFileString(path, encoding),
            })),
          ),
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          const path = yield* Path.Path;
          const git = (cwd: string, args: ReadonlyArray<string>) =>
            driver
              .execute({
                operation: "test.setupRepo",
                cwd,
                args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
              })
              .pipe(Effect.map((result) => result.stdout.trim()));
          const cwd = path.join(mountPoint, "repo");
          const assetPath = path.join(cwd, "asset.txt");
          yield* git(remote, ["init", "--bare", "-b", "main"]);
          yield* git(mountPoint, ["init", "-b", "main", "repo"]);
          // The host's own Git config may already relax the stat check; pin Git's default.
          yield* git(cwd, ["config", "core.checkStat", "default"]);
          yield* git(cwd, ["config", "core.trustctime", "true"]);
          yield* fileSystem.writeFileString(assetPath, "original\n");
          // An mtime older than the index keeps Git's racy-entry check from reading the file anyway.
          yield* fileSystem.utimes(assetPath, 1, 1);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "asset"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "upstream"]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["reset", "--keep", "HEAD~1"]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          // Same size and mtime, new inode and contents.
          yield* fileSystem.writeFileString(`${assetPath}.copy`, "modified\n");
          yield* fileSystem.utimes(`${assetPath}.copy`, 1, 1);
          yield* fileSystem.rename(`${assetPath}.copy`, assetPath);

          const poll = yield* driver
            .statusDetailsLocal(cwd, { includeNumstat: false })
            .pipe(Effect.forkChild);
          yield* Deferred.await(refreshHeld);
          yield* TestClock.adjust("3 seconds");
          assert.isFalse((yield* Fiber.join(poll)).hasWorkingTreeChanges);

          assert.equal(yield* workflow.autoPullDefaultBranch(cwd, "main"), "working-tree-changes");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);

          // The refresh leaves the dirty entry stale, so the index stays byte for byte the same.
          released = true;
          yield* Deferred.succeed(releaseRefresh, undefined);
          for (const _ of [1, 2]) {
            const status = yield* Effect.raceFirst(
              driver.statusDetailsLocal(cwd),
              Deferred.await(laterRefreshStarted).pipe(
                Effect.andThen(Effect.die("a poll waited on another timed index refresh")),
              ),
            );
            assert.deepStrictEqual(status.workingTree.files, [
              { path: "asset.txt", insertions: 1, deletions: 1 },
            ]);
          }
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseRefresh, undefined).pipe(
              Effect.andThen(Deferred.succeed(testDone, undefined)),
            ),
          ),
          Effect.provide(layerGitWorkflow(onWslDrive)),
        );
      }).pipe(Effect.scoped),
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
