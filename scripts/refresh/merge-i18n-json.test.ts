import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { mergeI18nTranslations } from "./merge-i18n-json.ts";

describe("merge-i18n-json", () => {
  it("merges disjoint additions, deletions, and ICU array values while preferring Refresh on same-key conflict", () => {
    const base = {
      keep: "Keep",
      upstreamEdited: ["Old ", ["name"]],
      refreshRemoved: "T3 Code",
      upstreamRemoved: "Deprecated",
      bothEdited: "Base",
    };
    const ours = {
      keep: "Keep",
      upstreamEdited: ["Old ", ["name"]],
      upstreamRemoved: "Deprecated",
      bothEdited: "Refresh copy",
      refreshAdded: "Refresh",
    };
    const theirs = {
      keep: "Keep",
      upstreamEdited: ["New ", ["name"]],
      refreshRemoved: "T3 Code",
      bothEdited: "Upstream copy",
      upstreamAdded: "Upstream feature",
    };

    const result = mergeI18nTranslations(base, ours, theirs);
    expect(result).toEqual({
      merged: {
        keep: "Keep",
        upstreamEdited: ["New ", ["name"]],
        bothEdited: "Refresh copy",
        refreshAdded: "Refresh",
        upstreamAdded: "Upstream feature",
      },
      conflicts: ["bothEdited"],
    });
  });

  it.live("resolves adjacent-line JSON insertions cleanly inside a real git merge", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const node = yield* HostProcess.ExecutablePath;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-i18n-merge-" });
      const hostEnv = yield* HostProcess.Environment;
      const env = {
        ...Object.fromEntries(Object.entries(hostEnv).filter(([key]) => !key.startsWith("GIT_"))),
        HOME: root,
        XDG_CONFIG_HOME: root,
        GIT_CONFIG_GLOBAL: path.join(root, ".gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const run = Effect.fnUntraced(function* (executable: string, args: ReadonlyArray<string>) {
        const child = yield* spawner.spawn(
          ChildProcess.make(executable, args, { cwd: root, env, stderr: "inherit" }),
        );
        const stdout = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
        return { stdout, exitCode: yield* child.exitCode };
      }, Effect.scoped);
      const git = (...args: string[]) =>
        run("git", args).pipe(
          Effect.map(({ stdout, exitCode }) => {
            expect(exitCode, `git ${args.join(" ")}`).toBe(0);
            return stdout.trim();
          }),
        );

      const driverScript = path.resolve(import.meta.dirname, "merge-i18n-json.ts");
      const translationPath = "apps/web/src/i18n/translations/en.json";

      yield* git("init", "--quiet", "-b", "main");
      yield* git("config", "user.name", "Fixture");
      yield* git("config", "user.email", "fixture@example.invalid");
      yield* git("config", "merge.refresh-i18n-json.driver", `${node} ${driverScript} %O %A %B`);
      yield* fs.makeDirectory(path.join(root, ".git", "info"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, ".git", "info", "attributes"),
        "apps/*/src/i18n/translations/*.json merge=refresh-i18n-json\n",
      );

      yield* fs.makeDirectory(path.join(root, path.dirname(translationPath)), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, translationPath),
        `${JSON.stringify({ shared: "Shared" }, null, 2)}\n`,
      );
      yield* git("add", translationPath);
      yield* git("commit", "--quiet", "-m", "Base");

      yield* git("checkout", "--quiet", "-b", "upstream");
      yield* fs.writeFileString(
        path.join(root, translationPath),
        `${JSON.stringify({ shared: "Shared", upstreamHash: "From upstream" }, null, 2)}\n`,
      );
      yield* git("commit", "--quiet", "-am", "Upstream adds key");

      yield* git("checkout", "--quiet", "main");
      yield* fs.writeFileString(
        path.join(root, translationPath),
        `${JSON.stringify({ shared: "Shared", refreshHash: "From Refresh" }, null, 2)}\n`,
      );
      yield* git("commit", "--quiet", "-am", "Refresh adds adjacent key");

      yield* git("merge", "--no-edit", "upstream");
      const merged = JSON.parse(yield* fs.readFileString(path.join(root, translationPath)));
      expect(merged).toEqual({
        shared: "Shared",
        refreshHash: "From Refresh",
        upstreamHash: "From upstream",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
