import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import {
  GitManagerError,
  GitCommandError,
  type VcsApplyHunkActionInput,
  type VcsApplyHunkActionResult,
  type VcsDiscardFilesInput,
  type VcsDiscardFilesResult,
  type VcsUndoDiffActionInput,
  type VcsUndoDiffActionResult,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type GitManagerServiceError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type VcsPullResult,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
} from "@t3tools/contracts/git";
import type { VcsError } from "@t3tools/contracts/vcs";

import * as GitManager from "./GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { withGitActionLease, withGitCheckoutLease } from "../workspace/workspaceLease.ts";

export interface GitWorkflowCheckoutOptions {
  /** Runs inside the checkout lease before changing HEAD. */
  readonly beforeCheckout?: Effect.Effect<void, GitCommandError>;
}

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  {
    readonly repositoryRoot: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly hasCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly hasRefNamed: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly currentBranch: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly upstreamDivergence: (cwd: string) => Effect.Effect<
      {
        readonly refName: string;
        readonly aheadCount: number;
        readonly behindCount: number;
        readonly details: GitVcsDriver.GitRemoteStatusDetails;
      } | null,
      GitManagerServiceError
    >;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly readStatusRefreshRefs: GitVcsDriver.GitVcsDriver["Service"]["readStatusRefreshRefs"];
    readonly readStatusPoll: GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"];
    readonly readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"];
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    /** The checkout's own HEAD file, inside a linked worktree's admin directory when there is one. */
    readonly headPath: (cwd: string) => Effect.Effect<string | null, never>;
    readonly pullCurrentBranch: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly autoPullDefaultBranch: (
      cwd: string,
      expectedBranch: string,
    ) => Effect.Effect<
      VcsPullResult | "checkout-changed" | "not-on-default-branch" | "working-tree-changes",
      GitCommandError
    >;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitManager.GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly prepareWorktreeCheckout: GitVcsDriver.GitVcsDriver["Service"]["prepareWorktreeCheckout"];
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    readonly fetchRemote: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName?: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly fallbackRemoteName: string;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string },
      GitCommandError
    >;
    readonly resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"];
    readonly fetchWorktreeBaseCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly remote?: GitVcsDriver.GitWorktreeBaseRemote;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string } | null,
      GitCommandError
    >;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"];
    readonly pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"];
    readonly deleteLocalBranch: (
      input: GitVcsDriver.GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly renameBranch: (input: {
      readonly exactName?: boolean;
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
    readonly discardFiles: (
      input: VcsDiscardFilesInput,
    ) => Effect.Effect<VcsDiscardFilesResult, GitCommandError>;
    readonly applyHunkAction: (
      input: VcsApplyHunkActionInput,
    ) => Effect.Effect<VcsApplyHunkActionResult, GitCommandError>;
    readonly undoDiffAction: (
      input: VcsUndoDiffActionInput,
    ) => Effect.Effect<VcsUndoDiffActionResult, GitCommandError>;
  }
>()("t3/git/GitWorkflowService") {}

function nonRepositoryLocalStatus(): VcsStatusLocalResult {
  return {
    isRepo: false,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  };
}

function nonRepositoryStatus(): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

const detectionDetail = (cause: VcsError, fallback: string) =>
  cause._tag === "VcsRepositoryDetectionError" ? cause.detail : fallback;

const DIFF_UNDO_TTL_MS = 15 * 60 * 1000;
const DIFF_UNDO_MAX_ENTRIES = 50;
const DIFF_UNDO_MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;

type DiffUndoEntry =
  | {
      readonly kind: "tracked-file";
      readonly filePath: string;
      readonly cachedPatch: string;
      readonly worktreePatch: string;
    }
  | {
      readonly kind: "untracked-file";
      readonly filePath: string;
      readonly content: Uint8Array;
      readonly mode: number | undefined;
      readonly wasStaged: boolean;
    }
  | {
      readonly kind: "hunk-revert";
      readonly filePath: string;
      readonly patch: string;
      readonly applyMode: "worktree" | "index" | "cached";
    };

interface DiffUndoSnapshot {
  readonly checkoutRoot: string;
  readonly headSha: string | null;
  readonly createdAtMs: number;
  readonly entries: ReadonlyArray<DiffUndoEntry>;
}

function normalizeRepoRelativePath(
  pathService: Path.Path,
  repoRoot: string,
  rawPath: string,
  operation: string,
  cwd: string,
): Effect.Effect<
  { readonly repoRelativePath: string; readonly absolutePath: string },
  GitCommandError
> {
  const trimmed = rawPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    pathService.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return Effect.fail(
      new GitCommandError({
        operation,
        command: "git",
        cwd,
        detail: `Invalid repository file path: ${rawPath}`,
      }),
    );
  }
  const normalized = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  const segments = normalized.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return Effect.fail(
      new GitCommandError({
        operation,
        command: "git",
        cwd,
        detail: `Path escapes repository root: ${rawPath}`,
      }),
    );
  }
  const absolutePath = pathService.resolve(repoRoot, ...segments);
  const relative = pathService.relative(repoRoot, absolutePath);
  if (relative.length === 0 || relative.startsWith("..") || pathService.isAbsolute(relative)) {
    return Effect.fail(
      new GitCommandError({
        operation,
        command: "git",
        cwd,
        detail: `Path escapes repository root: ${rawPath}`,
      }),
    );
  }
  return Effect.succeed({ repoRelativePath: segments.join("/"), absolutePath });
}

type GitWorkflowManager = Pick<
  GitManager.GitManager["Service"],
  | "status"
  | "localStatus"
  | "remoteStatus"
  | "invalidateLocalStatus"
  | "invalidateRemoteStatus"
  | "invalidateStatus"
  | "resolvePullRequest"
  | "preparePullRequestThread"
  | "runStackedAction"
  | "createWorktree"
  | "prepareWorktreeCheckout"
  | "updateWorktreeSubmodules"
>;

const makeWithGitManager = Effect.fn("GitWorkflowService.makeWithGitManager")(function* (
  gitManager: GitWorkflowManager,
) {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const undoSnapshots = new Map<string, DiffUndoSnapshot>();

  const pruneUndoSnapshots = (nowMs: number) => {
    for (const [token, snapshot] of undoSnapshots) {
      if (nowMs - snapshot.createdAtMs > DIFF_UNDO_TTL_MS) {
        undoSnapshots.delete(token);
      }
    }
    while (undoSnapshots.size > DIFF_UNDO_MAX_ENTRIES) {
      const oldest = undoSnapshots.keys().next().value;
      if (oldest === undefined) break;
      undoSnapshots.delete(oldest);
    }
  };

  const recordUndoSnapshot = Effect.fn("GitWorkflowService.recordUndoSnapshot")(function* (
    checkoutPath: string,
    headSha: string | null,
    entries: ReadonlyArray<DiffUndoEntry>,
  ) {
    if (entries.length === 0) return undefined;
    const nowMs = yield* Clock.currentTimeMillis;
    pruneUndoSnapshots(nowMs);
    const token = yield* random.uuidV4();
    undoSnapshots.set(token, {
      checkoutRoot: checkoutPath,
      headSha,
      createdAtMs: nowMs,
      entries,
    });
    return token;
  });

  const readHeadSha = (cwd: string) =>
    git
      .execute({
        operation: "GitWorkflowService.readHeadSha",
        cwd,
        args: ["rev-parse", "--verify", "HEAD"],
        allowNonZeroExit: true,
      })
      .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)));

  // Nested projects and path aliases must share the checkout's branch-mutation lease.
  const checkoutRoot = (rootPath: string) =>
    fileSystem.realPath(rootPath).pipe(Effect.orElseSucceed(() => rootPath));
  const withCheckoutLease = <A, E, R>(rootPath: string, effect: Effect.Effect<A, E, R>) =>
    checkoutRoot(rootPath).pipe(Effect.flatMap((cwd) => withGitCheckoutLease(cwd, effect)));

  const ensureGit = Effect.fn("GitWorkflowService.ensureGit")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git workflow.",
            ),
            cause,
          }),
      ),
    );
    return handle;
  });

  const ensureGitCommand = Effect.fn("GitWorkflowService.ensureGitCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git command.",
            ),
            cause,
          }),
      ),
    );
    return handle;
  });

  const withPullCheckoutLease = <A, E>(operation: string, cwd: string, pull: Effect.Effect<A, E>) =>
    ensureGitCommand(operation, cwd).pipe(
      Effect.flatMap(({ repository }) => withCheckoutLease(repository.rootPath, pull)),
    );

  const detectGitRepositoryForStatus = Effect.fn("GitWorkflowService.detectGitRepositoryForStatus")(
    function* (operation: string, cwd: string) {
      const handle = yield* registry.detect({ cwd }).pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation,
              cwd,
              detail: "Failed to detect a VCS repository for this Git workflow.",
              cause,
            }),
        ),
      );
      if (!handle) {
        return false;
      }
      return true;
    },
  );

  const detectGitRepositoryForCommand = Effect.fn(
    "GitWorkflowService.detectGitRepositoryForCommand",
  )(function* (operation: string, cwd: string) {
    const handle = yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: "Failed to detect a VCS repository for this Git command.",
            cause,
          }),
      ),
    );
    if (!handle) {
      return false;
    }
    return true;
  });

  const routeGitManager =
    <Input extends { readonly cwd: string }, Output>(
      operation: string,
      run: (input: Input) => Effect.Effect<Output, GitManagerServiceError>,
    ) =>
    (input: Input) =>
      ensureGit(operation, input.cwd).pipe(Effect.andThen(run(input)));

  return GitWorkflowService.of({
    repositoryRoot: Effect.fn("GitWorkflowService.repositoryRoot")(function (cwd) {
      return registry.detect({ cwd }).pipe(
        Effect.map((handle) => (handle?.kind === "git" ? handle.repository.rootPath : null)),
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "GitWorkflowService.repositoryRoot",
              cwd,
              detail: "Failed to detect a VCS repository for this Git workflow.",
              cause,
            }),
        ),
      );
    }),
    hasCommit: Effect.fn("GitWorkflowService.hasCommit")(function (input) {
      return ensureGitCommand("GitWorkflowService.hasCommit", input.cwd).pipe(
        Effect.andThen(
          git.execute({
            operation: "GitWorkflowService.hasCommit",
            cwd: input.cwd,
            args: ["rev-parse", "--verify", `${input.refName}^{commit}`],
            allowNonZeroExit: true,
          }),
        ),
        Effect.map((result) => result.exitCode === 0),
      );
    }),
    hasRefNamed: Effect.fn("GitWorkflowService.hasRefNamed")(function (input) {
      // Pattern characters would widen the ref match.
      return /[*?[\\]/.test(input.refName)
        ? Effect.succeed(false)
        : ensureGitCommand("GitWorkflowService.hasRefNamed", input.cwd).pipe(
            Effect.andThen(
              git.execute({
                operation: "GitWorkflowService.hasRefNamed",
                cwd: input.cwd,
                args: [
                  "for-each-ref",
                  "--count=1",
                  "--format=%(refname)",
                  `refs/**/${input.refName}`,
                ],
              }),
            ),
            Effect.map((result) => result.stdout.trim().length > 0),
          );
    }),
    status: Effect.fn("GitWorkflowService.status")(function (input) {
      return detectGitRepositoryForStatus("GitWorkflowService.status", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.status(input) : Effect.succeed(nonRepositoryStatus()),
        ),
      );
    }),
    localStatus: Effect.fn("GitWorkflowService.localStatus")(function (input, options) {
      return detectGitRepositoryForStatus("GitWorkflowService.localStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository
            ? gitManager.localStatus(input, options)
            : Effect.succeed(nonRepositoryLocalStatus()),
        ),
      );
    }),
    currentBranch: Effect.fn("GitWorkflowService.currentBranch")(function* (cwd) {
      if (!(yield* detectGitRepositoryForStatus("GitWorkflowService.currentBranch", cwd))) {
        return null;
      }
      const result = yield* git.execute({
        operation: "GitWorkflowService.currentBranch",
        cwd,
        args: ["symbolic-ref", "--quiet", "HEAD"],
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      });
      if (result.exitCode === 0) {
        return trimAsciiWhitespace(result.stdout).replace(/^refs\/heads\//, "") || null;
      }
      if (result.exitCode === 1) return null;
      return yield* new GitCommandError({
        operation: "GitWorkflowService.currentBranch",
        command: "git symbolic-ref",
        cwd,
        argumentCount: 3,
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
        detail: "Failed to read the checked-out branch.",
      });
    }),
    upstreamDivergence: Effect.fn("GitWorkflowService.upstreamDivergence")(function* (cwd) {
      const details = yield* git.statusDetailsRemote(cwd, { refreshUpstream: false });
      return details.hasUpstream && details.branch !== null
        ? {
            refName: details.branch,
            aheadCount: details.aheadCount,
            behindCount: details.behindCount,
            details,
          }
        : null;
    }),
    remoteStatus: Effect.fn("GitWorkflowService.remoteStatus")(function (input, options) {
      return detectGitRepositoryForStatus("GitWorkflowService.remoteStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.remoteStatus(input, options) : Effect.succeed(null),
        ),
      );
    }),
    invalidateLocalStatus: gitManager.invalidateLocalStatus,
    invalidateRemoteStatus: gitManager.invalidateRemoteStatus,
    readStatusRefreshRefs: git.readStatusRefreshRefs,
    readStatusPoll: git.readStatusPoll,
    readRefSnapshot: git.readRefSnapshot,
    invalidateStatus: gitManager.invalidateStatus,
    headPath: Effect.fn("GitWorkflowService.headPath")(function* (cwd) {
      // Clients keep watching threads whose worktree was removed; spawning there fails noisily.
      if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) return null;
      return yield* git
        .execute({
          operation: "GitWorkflowService.headPath",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          Effect.orElseSucceed(() => null),
        );
    }),
    pullCurrentBranch: Effect.fn("GitWorkflowService.pullCurrentBranch")(function (cwd) {
      return withPullCheckoutLease(
        "GitWorkflowService.pullCurrentBranch",
        cwd,
        git.pullCurrentBranch(cwd),
      );
    }),
    autoPullDefaultBranch: Effect.fn("GitWorkflowService.autoPullDefaultBranch")(
      function (cwd, expectedBranch) {
        return withPullCheckoutLease(
          "GitWorkflowService.autoPullDefaultBranch",
          cwd,
          Effect.gen(function* () {
            const local = yield* git.statusDetailsLocal(cwd, {
              includeNumstat: false,
              fullStatCheck: true,
            });
            if (
              !local.isRepo ||
              local.branch !== expectedBranch ||
              !local.hasUpstream ||
              local.aheadCount > 0 ||
              local.behindCount <= 0
            )
              return "checkout-changed" as const;
            if (!local.isDefaultBranch) return "not-on-default-branch" as const;
            if (local.hasWorkingTreeChanges) return "working-tree-changes" as const;
            return yield* git.pullCurrentBranch(cwd);
          }),
        );
      },
    ),
    runStackedAction: Effect.fn("GitWorkflowService.runStackedAction")(function (input, options) {
      return ensureGit("GitWorkflowService.runStackedAction", input.cwd).pipe(
        Effect.flatMap((handle) => checkoutRoot(handle.repository.rootPath)),
        Effect.flatMap((cwd) =>
          withGitActionLease(cwd, (withLocalChanges) =>
            gitManager.runStackedAction(input, { ...options, withLocalChanges }),
          ),
        ),
      );
    }),
    resolvePullRequest: routeGitManager(
      "GitWorkflowService.resolvePullRequest",
      gitManager.resolvePullRequest,
    ),
    preparePullRequestThread: Effect.fn("GitWorkflowService.preparePullRequestThread")(
      function (input, options) {
        return ensureGit("GitWorkflowService.preparePullRequestThread", input.cwd).pipe(
          Effect.flatMap((handle) =>
            input.mode === "local"
              ? withCheckoutLease(
                  handle.repository.rootPath,
                  (options?.beforeCheckout ?? Effect.void).pipe(
                    Effect.andThen(gitManager.preparePullRequestThread(input)),
                  ),
                )
              : gitManager.preparePullRequestThread(input),
          ),
        );
      },
    ),
    listRefs: Effect.fn("GitWorkflowService.listRefs")(function (input) {
      return detectGitRepositoryForCommand("GitWorkflowService.listRefs", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? git.listRefs(input) : Effect.succeed(nonRepositoryListRefs()),
        ),
      );
    }),
    createWorktree: Effect.fn("GitWorkflowService.createWorktree")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.createWorktree", input.cwd).pipe(
        Effect.andThen(gitManager.createWorktree(input, options)),
      );
    }),
    prepareWorktreeCheckout: gitManager.prepareWorktreeCheckout,
    updateWorktreeSubmodules: Effect.fn("GitWorkflowService.updateWorktreeSubmodules")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.updateWorktreeSubmodules", input.cwd).pipe(
          Effect.andThen(gitManager.updateWorktreeSubmodules(input)),
        );
      },
    ),
    listLocalBranchNames: Effect.fn("GitWorkflowService.listLocalBranchNames")(function (cwd) {
      return ensureGitCommand("GitWorkflowService.listLocalBranchNames", cwd).pipe(
        Effect.andThen(git.listLocalBranchNames(cwd)),
      );
    }),
    fetchRemote: Effect.fn("GitWorkflowService.fetchRemote")(function (input) {
      return ensureGitCommand("GitWorkflowService.fetchRemote", input.cwd).pipe(
        Effect.andThen(git.fetchRemote(input)),
      );
    }),
    remoteExists: Effect.fn("GitWorkflowService.remoteExists")(function (input) {
      return ensureGitCommand("GitWorkflowService.remoteExists", input.cwd).pipe(
        Effect.andThen(git.remoteExists(input)),
      );
    }),
    remoteBranchExists: Effect.fn("GitWorkflowService.remoteBranchExists")(function (input) {
      return ensureGitCommand("GitWorkflowService.remoteBranchExists", input.cwd).pipe(
        Effect.andThen(git.remoteBranchExists(input)),
      );
    }),
    resolvePrimaryRemoteName: Effect.fn("GitWorkflowService.resolvePrimaryRemoteName")(
      function (cwd) {
        return ensureGitCommand("GitWorkflowService.resolvePrimaryRemoteName", cwd).pipe(
          Effect.andThen(git.resolvePrimaryRemoteName(cwd)),
        );
      },
    ),
    resolvePublishedBranchRef: Effect.fn("GitWorkflowService.resolvePublishedBranchRef")(
      function (cwd, branch) {
        return ensureGitCommand("GitWorkflowService.resolvePublishedBranchRef", cwd).pipe(
          Effect.andThen(git.resolvePublishedBranchRef(cwd, branch)),
        );
      },
    ),
    resolveRemoteTrackingCommit: Effect.fn("GitWorkflowService.resolveRemoteTrackingCommit")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.resolveRemoteTrackingCommit", input.cwd).pipe(
          Effect.andThen(git.resolveRemoteTrackingCommit(input)),
        );
      },
    ),
    resolveWorktreeBaseRemote: Effect.fn("GitWorkflowService.resolveWorktreeBaseRemote")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.resolveWorktreeBaseRemote", input.cwd).pipe(
          Effect.andThen(git.resolveWorktreeBaseRemote(input)),
        );
      },
    ),
    fetchWorktreeBaseCommit: Effect.fn("GitWorkflowService.fetchWorktreeBaseCommit")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.fetchWorktreeBaseCommit", input.cwd).pipe(
          Effect.andThen(git.fetchWorktreeBaseCommit(input)),
        );
      },
    ),
    resolveDefaultBranchName: Effect.fn("GitWorkflowService.resolveDefaultBranchName")(
      function (cwd, remoteName) {
        return ensureGitCommand("GitWorkflowService.resolveDefaultBranchName", cwd).pipe(
          Effect.andThen(git.resolveDefaultBranchName(cwd, remoteName)),
        );
      },
    ),
    // A bare project has no work tree to resolve; the driver checks the worktree belongs to `cwd`.
    removeWorktree: git.removeWorktree,
    pruneWorktrees: Effect.fn("GitWorkflowService.pruneWorktrees")(function (input) {
      return ensureGitCommand("GitWorkflowService.pruneWorktrees", input.cwd).pipe(
        Effect.andThen(git.pruneWorktrees(input)),
      );
    }),
    deleteLocalBranch: Effect.fn("GitWorkflowService.deleteLocalBranch")(function (input) {
      return ensureGitCommand("GitWorkflowService.deleteLocalBranch", input.cwd).pipe(
        Effect.andThen(git.deleteLocalBranch(input)),
      );
    }),
    createRef: Effect.fn("GitWorkflowService.createRef")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.createRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          input.switchRef
            ? withCheckoutLease(
                handle.repository.rootPath,
                (options?.beforeCheckout ?? Effect.void).pipe(Effect.andThen(git.createRef(input))),
              )
            : git.createRef(input),
        ),
      );
    }),
    switchRef: Effect.fn("GitWorkflowService.switchRef")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.switchRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          withCheckoutLease(
            handle.repository.rootPath,
            (options?.beforeCheckout ?? Effect.void).pipe(
              Effect.andThen(Effect.scoped(git.switchRef(input))),
            ),
          ),
        ),
      );
    }),
    renameBranch: Effect.fn("GitWorkflowService.renameBranch")(function (input) {
      return ensureGit("GitWorkflowService.renameBranch", input.cwd).pipe(
        Effect.andThen(git.renameBranch(input)),
      );
    }),
    discardFiles: Effect.fn("GitWorkflowService.discardFiles")(function* (input) {
      const operation = "GitWorkflowService.discardFiles";
      const handle = yield* ensureGitCommand(operation, input.cwd);
      const repoRoot = handle.repository.rootPath;
      const leaseRoot = yield* checkoutRoot(repoRoot);
      return yield* withGitCheckoutLease(
        leaseRoot,
        Effect.gen(function* () {
          const headSha = yield* readHeadSha(repoRoot);
          const uniquePaths = [...new Set(input.filePaths)];
          const resolvedPaths = yield* Effect.forEach(uniquePaths, (rawPath) =>
            normalizeRepoRelativePath(pathService, repoRoot, rawPath, operation, input.cwd),
          );

          const undoEntries: DiffUndoEntry[] = [];
          const discardedPaths: string[] = [];

          for (const { repoRelativePath, absolutePath } of resolvedPaths) {
            const inHead =
              headSha !== null &&
              (yield* git.execute({
                operation,
                cwd: repoRoot,
                args: ["cat-file", "-e", `HEAD:${repoRelativePath}`],
                allowNonZeroExit: true,
              })).exitCode === 0;

            if (inHead) {
              const cachedDiff = yield* git.execute({
                operation,
                cwd: repoRoot,
                args: ["diff", "--cached", "--binary", "--", repoRelativePath],
              });
              const worktreeDiff = yield* git.execute({
                operation,
                cwd: repoRoot,
                args: ["diff", "--binary", "--", repoRelativePath],
              });
              yield* git.execute({
                operation,
                cwd: repoRoot,
                args: ["restore", "--staged", "--worktree", "--", repoRelativePath],
              });
              if (cachedDiff.stdout.length > 0 || worktreeDiff.stdout.length > 0) {
                undoEntries.push({
                  kind: "tracked-file",
                  filePath: repoRelativePath,
                  cachedPatch: cachedDiff.stdout,
                  worktreePatch: worktreeDiff.stdout,
                });
              }
              discardedPaths.push(repoRelativePath);
              continue;
            }

            const inIndex =
              (yield* git.execute({
                operation,
                cwd: repoRoot,
                args: ["ls-files", "--error-unmatch", "--", repoRelativePath],
                allowNonZeroExit: true,
              })).exitCode === 0;

            const existsOnDisk = yield* fileSystem
              .exists(absolutePath)
              .pipe(Effect.orElseSucceed(() => false));

            if (existsOnDisk) {
              const stat = yield* fileSystem
                .stat(absolutePath)
                .pipe(Effect.orElseSucceed(() => null));
              if (
                stat !== null &&
                stat.type === "File" &&
                Number(stat.size) <= DIFF_UNDO_MAX_UNTRACKED_BYTES
              ) {
                const content = yield* fileSystem
                  .readFile(absolutePath)
                  .pipe(Effect.orElseSucceed(() => null));
                if (content !== null) {
                  undoEntries.push({
                    kind: "untracked-file",
                    filePath: repoRelativePath,
                    content,
                    mode: stat.mode,
                    wasStaged: inIndex,
                  });
                }
              }
            }

            if (inIndex) {
              yield* git.execute({
                operation,
                cwd: repoRoot,
                args: ["rm", "-f", "--cached", "--", repoRelativePath],
              });
            }

            if (existsOnDisk) {
              yield* fileSystem.remove(absolutePath, { recursive: true, force: true }).pipe(
                Effect.mapError(
                  (cause) =>
                    new GitCommandError({
                      operation,
                      command: "rm",
                      cwd: repoRoot,
                      detail: `Failed to remove untracked file ${repoRelativePath}.`,
                      cause,
                    }),
                ),
              );
            }
            discardedPaths.push(repoRelativePath);
          }

          const undoToken = yield* recordUndoSnapshot(leaseRoot, headSha, undoEntries);
          return {
            discardedPaths,
            ...(undoToken === undefined ? {} : { undoToken }),
          };
        }),
      );
    }),
    applyHunkAction: Effect.fn("GitWorkflowService.applyHunkAction")(function* (input) {
      const operation = "GitWorkflowService.applyHunkAction";
      const handle = yield* ensureGitCommand(operation, input.cwd);
      const repoRoot = handle.repository.rootPath;
      const leaseRoot = yield* checkoutRoot(repoRoot);
      return yield* withGitCheckoutLease(
        leaseRoot,
        Effect.gen(function* () {
          const { repoRelativePath } = yield* normalizeRepoRelativePath(
            pathService,
            repoRoot,
            input.filePath,
            operation,
            input.cwd,
          );
          const headSha = yield* readHeadSha(repoRoot);

          const runApply = (args: ReadonlyArray<string>, staleMessage: string) =>
            git
              .execute({
                operation,
                cwd: repoRoot,
                args,
                stdin: input.patch,
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.flatMap((result) =>
                  result.exitCode === 0
                    ? Effect.void
                    : Effect.fail(
                        new GitCommandError({
                          operation,
                          command: `git ${args.join(" ")}`,
                          cwd: repoRoot,
                          exitCode: result.exitCode,
                          detail: staleMessage,
                        }),
                      ),
                ),
              );

          if (input.action === "stage") {
            yield* runApply(
              ["apply", "--cached", "--unidiff-zero"],
              `Could not stage hunk in ${repoRelativePath}. The file may have changed on disk; refresh the diff and try again.`,
            );
            return {
              action: input.action,
              filePath: repoRelativePath,
            };
          }

          if (input.action === "unstage") {
            yield* runApply(
              ["apply", "--reverse", "--cached", "--unidiff-zero"],
              `Could not unstage hunk in ${repoRelativePath}. The index may have changed; refresh the diff and try again.`,
            );
            return {
              action: input.action,
              filePath: repoRelativePath,
            };
          }

          let applyMode: "worktree" | "index" | "cached" = "worktree";
          if (input.cached === true) {
            applyMode = "cached";
            yield* runApply(
              ["apply", "--reverse", "--cached", "--unidiff-zero"],
              `Could not revert staged hunk in ${repoRelativePath}. Refresh the diff and try again.`,
            );
          } else {
            const indexCheck = yield* git.execute({
              operation,
              cwd: repoRoot,
              args: ["apply", "--check", "--reverse", "--index", "--unidiff-zero"],
              stdin: input.patch,
              allowNonZeroExit: true,
            });
            if (indexCheck.exitCode === 0) {
              applyMode = "index";
              yield* runApply(
                ["apply", "--reverse", "--index", "--unidiff-zero"],
                `Could not revert hunk in ${repoRelativePath}. The file changed on disk since this diff loaded; refresh and try again.`,
              );
            } else {
              yield* runApply(
                ["apply", "--reverse", "--unidiff-zero"],
                `Could not revert hunk in ${repoRelativePath}. The file changed on disk since this diff loaded; refresh and try again.`,
              );
            }
          }

          const undoToken = yield* recordUndoSnapshot(leaseRoot, headSha, [
            {
              kind: "hunk-revert",
              filePath: repoRelativePath,
              patch: input.patch,
              applyMode,
            },
          ]);
          return {
            action: input.action,
            filePath: repoRelativePath,
            ...(undoToken === undefined ? {} : { undoToken }),
          };
        }),
      );
    }),
    undoDiffAction: Effect.fn("GitWorkflowService.undoDiffAction")(function* (input) {
      const operation = "GitWorkflowService.undoDiffAction";
      const handle = yield* ensureGitCommand(operation, input.cwd);
      const repoRoot = handle.repository.rootPath;
      const leaseRoot = yield* checkoutRoot(repoRoot);
      return yield* withGitCheckoutLease(
        leaseRoot,
        Effect.gen(function* () {
          pruneUndoSnapshots(yield* Clock.currentTimeMillis);
          const snapshot = undoSnapshots.get(input.undoToken);
          if (snapshot === undefined || snapshot.checkoutRoot !== leaseRoot) {
            return yield* new GitCommandError({
              operation,
              command: "git apply",
              cwd: repoRoot,
              detail: "Undo is no longer available for this change.",
            });
          }

          const currentHeadSha = yield* readHeadSha(repoRoot);
          if (currentHeadSha !== snapshot.headSha) {
            undoSnapshots.delete(input.undoToken);
            return yield* new GitCommandError({
              operation,
              command: "git apply",
              cwd: repoRoot,
              detail: "Undo expired because the repository HEAD changed.",
            });
          }

          const restoredPaths: string[] = [];

          for (const entry of snapshot.entries) {
            if (entry.kind === "tracked-file") {
              if (entry.cachedPatch.length > 0) {
                const check = yield* git.execute({
                  operation,
                  cwd: repoRoot,
                  args: ["apply", "--check", "--index", "--unidiff-zero"],
                  stdin: entry.cachedPatch,
                  allowNonZeroExit: true,
                });
                if (check.exitCode !== 0) {
                  return yield* new GitCommandError({
                    operation,
                    command: "git apply --index",
                    cwd: repoRoot,
                    exitCode: check.exitCode,
                    detail: `Could not undo discard for ${entry.filePath} because newer edits conflict with the saved patch.`,
                  });
                }
                yield* git.execute({
                  operation,
                  cwd: repoRoot,
                  args: ["apply", "--index", "--unidiff-zero"],
                  stdin: entry.cachedPatch,
                });
              }
              if (entry.worktreePatch.length > 0) {
                const check = yield* git.execute({
                  operation,
                  cwd: repoRoot,
                  args: ["apply", "--check", "--unidiff-zero"],
                  stdin: entry.worktreePatch,
                  allowNonZeroExit: true,
                });
                if (check.exitCode !== 0) {
                  return yield* new GitCommandError({
                    operation,
                    command: "git apply",
                    cwd: repoRoot,
                    exitCode: check.exitCode,
                    detail: `Could not undo discard for ${entry.filePath} because newer edits conflict with the saved patch.`,
                  });
                }
                yield* git.execute({
                  operation,
                  cwd: repoRoot,
                  args: ["apply", "--unidiff-zero"],
                  stdin: entry.worktreePatch,
                });
              }
              restoredPaths.push(entry.filePath);
              continue;
            }

            if (entry.kind === "untracked-file") {
              const { absolutePath } = yield* normalizeRepoRelativePath(
                pathService,
                repoRoot,
                entry.filePath,
                operation,
                input.cwd,
              );
              const exists = yield* fileSystem
                .exists(absolutePath)
                .pipe(Effect.orElseSucceed(() => false));
              if (exists) {
                return yield* new GitCommandError({
                  operation,
                  command: "write",
                  cwd: repoRoot,
                  detail: `Could not restore ${entry.filePath} because a file already exists at that path.`,
                });
              }
              yield* fileSystem
                .makeDirectory(pathService.dirname(absolutePath), { recursive: true })
                .pipe(
                  Effect.andThen(fileSystem.writeFile(absolutePath, entry.content)),
                  Effect.andThen(
                    entry.mode === undefined
                      ? Effect.void
                      : fileSystem.chmod(absolutePath, entry.mode & 0o777).pipe(Effect.ignore),
                  ),
                  Effect.mapError(
                    (cause) =>
                      new GitCommandError({
                        operation,
                        command: "write",
                        cwd: repoRoot,
                        detail: `Failed to restore ${entry.filePath}.`,
                        cause,
                      }),
                  ),
                );
              if (entry.wasStaged) {
                yield* git.execute({
                  operation,
                  cwd: repoRoot,
                  args: ["add", "--", entry.filePath],
                });
              }
              restoredPaths.push(entry.filePath);
              continue;
            }

            const applyArgs =
              entry.applyMode === "cached"
                ? ["apply", "--cached", "--unidiff-zero"]
                : entry.applyMode === "index"
                  ? ["apply", "--index", "--unidiff-zero"]
                  : ["apply", "--unidiff-zero"];
            const check = yield* git.execute({
              operation,
              cwd: repoRoot,
              args: [applyArgs[0]!, "--check", ...applyArgs.slice(1)],
              stdin: entry.patch,
              allowNonZeroExit: true,
            });
            if (check.exitCode !== 0) {
              return yield* new GitCommandError({
                operation,
                command: `git ${applyArgs.join(" ")}`,
                cwd: repoRoot,
                exitCode: check.exitCode,
                detail: `Could not undo hunk revert in ${entry.filePath} because newer edits conflict with the saved patch.`,
              });
            }
            yield* git.execute({
              operation,
              cwd: repoRoot,
              args: applyArgs,
              stdin: entry.patch,
            });
            restoredPaths.push(entry.filePath);
          }

          undoSnapshots.delete(input.undoToken);
          return { restoredPaths };
        }),
      );
    }),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const gitManager = yield* GitManager.GitManager;
  return yield* makeWithGitManager(gitManager);
});

export const layer = Layer.effect(GitWorkflowService, make);

/**
 * Git-only workflow layer backed directly by `GitVcsDriver` without requiring `GitManager`
 * (pull-request / stacked-action operations fail if called).
 */
export const layerGitOnly = Layer.effect(
  GitWorkflowService,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const unsupported = (op: string) => Effect.die(`GitWorkflowService.layerGitOnly: ${op}`);
    return yield* makeWithGitManager({
      status: () => unsupported("status"),
      localStatus: () => unsupported("localStatus"),
      remoteStatus: () => unsupported("remoteStatus"),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
      resolvePullRequest: () => unsupported("resolvePullRequest"),
      preparePullRequestThread: () => unsupported("preparePullRequestThread"),
      runStackedAction: () => unsupported("runStackedAction"),
      createWorktree: (input, options) => git.createWorktree(input, options),
      prepareWorktreeCheckout: git.prepareWorktreeCheckout,
      updateWorktreeSubmodules: (input) => git.updateWorktreeSubmodules(input.worktreePath),
    });
  }),
);
