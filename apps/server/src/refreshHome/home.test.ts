import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ensureInitializedHome, resolveRefreshHome } from "./home.mjs";

const withHome = Effect.fn("test.refreshHome")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-home-" });
  return { fs, join, home, legacy: join(home, ".t3"), target: join(home, ".refresh") };
});

describe("Refresh home", () => {
  it.effect(
    "copies relocated userdata once and preserves both legacy bytes and later Refresh writes",
    () =>
      Effect.gen(function* () {
        const { fs, join, home, legacy, target } = yield* withHome();
        const bytes = new Uint8Array([0, 0xff, 0x41, 0x80]);
        const relative = join("userdata", "settings.json");
        const relocated = join(home, "relocated");
        yield* fs.makeDirectory(relocated);
        yield* fs.makeDirectory(legacy);
        yield* fs.symlink(relocated, join(legacy, "userdata"));
        yield* fs.symlink(join(legacy, "rotated-log"), join(legacy, "previous-log"));
        yield* fs.writeFile(join(legacy, relative), bytes);
        yield* fs.symlink("settings.json", join(relocated, "settings-alias"));
        yield* fs.symlink(join(legacy, relative), join(relocated, "settings-absolute-alias"));
        const worktree = join(legacy, "worktrees", "project");
        yield* fs.makeDirectory(worktree, { recursive: true });
        yield* fs.writeFileString(join(worktree, "entry"), "contents");
        yield* fs.symlink("entry", join(worktree, "alias"));
        yield* fs.writeFileString(join(relocated, "state.sqlite-mjABCDEF012"), "regular file");
        yield* fs.writeFileString(join(relocated, "state.sqlite-mjABCDEF912"), "transient journal");
        yield* fs.makeDirectory(join(relocated, "statev2.sqlite-mjABCDEF912"));
        yield* fs.writeFileString(join(relocated, "statev2.sqlite-mjABCDEF912", "entry"), "keep");
        const resolution = resolveRefreshHome({ HOME: home });

        expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
          state: "migrated",
          baseDir: target,
          copiedFrom: legacy,
        });
        expect(Array.from(yield* fs.readFile(join(target, relative)))).toEqual(Array.from(bytes));
        expect(Array.from(yield* fs.readFile(join(legacy, relative)))).toEqual(Array.from(bytes));
        yield* fs.writeFileString(join(target, relative), "new Refresh state");
        expect(yield* fs.readLink(join(target, "userdata", "settings-alias"))).toBe(
          "settings.json",
        );
        expect(yield* fs.readFileString(join(target, "userdata", "settings-alias"))).toBe(
          "new Refresh state",
        );
        expect(yield* fs.readFileString(join(target, "userdata", "settings-absolute-alias"))).toBe(
          "new Refresh state",
        );
        expect(yield* fs.readLink(join(target, "worktrees", "project", "alias"))).toBe("entry");
        expect(yield* fs.readFileString(join(target, "userdata", "state.sqlite-mjABCDEF012"))).toBe(
          "regular file",
        );
        expect(yield* fs.exists(join(target, "userdata", "state.sqlite-mjABCDEF912"))).toBe(false);
        expect(
          yield* fs.readFileString(join(target, "userdata", "statev2.sqlite-mjABCDEF912", "entry")),
        ).toBe("keep");

        expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
          state: "existing",
          baseDir: target,
        });
        expect(yield* fs.readFileString(join(target, relative))).toBe("new Refresh state");
        expect(Array.from(yield* fs.readFile(join(legacy, relative)))).toEqual(Array.from(bytes));
        expect((yield* fs.readDirectory(home)).sort()).toEqual([".refresh", ".t3", "relocated"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["userdata", "database"] as const)(
    "keeps the destination unpublished until the linked %s is back online",
    (linkKind) =>
      Effect.gen(function* () {
        const { fs, join, home, legacy, target } = yield* withHome();
        const disk = join(home, "disk");
        const offline = join(home, "offline");
        const userdata = join(legacy, "userdata");
        yield* fs.makeDirectory(disk);
        yield* fs.makeDirectory(legacy);
        {
          using db = new NodeSqlite.DatabaseSync(join(disk, "statev2.sqlite"));
          db.exec("CREATE TABLE data (version INTEGER); INSERT INTO data VALUES (7);");
        }
        if (linkKind === "userdata") {
          yield* fs.symlink(disk, userdata);
        } else {
          yield* fs.makeDirectory(userdata);
          yield* fs.symlink(join(disk, "statev2.sqlite"), join(userdata, "statev2.sqlite"));
        }
        yield* fs.makeDirectory(join(legacy, "device"));
        yield* fs.symlink(
          join("..", "userdata", "statev2.sqlite"),
          join(legacy, "device", "active-db"),
        );
        yield* fs.makeDirectory(join(legacy, "dev"));
        yield* fs.symlink(disk, join(legacy, "dev", "archive"));
        yield* fs.symlink(
          join("..", "dev", "archive", "statev2.sqlite"),
          join(legacy, "device", "archived-db"),
        );
        yield* fs.rename(disk, offline);
        const resolution = resolveRefreshHome({ HOME: home });
        yield* Effect.promise(() =>
          expect(ensureInitializedHome(resolution)).rejects.toThrow("The migration can be retried"),
        );
        expect((yield* fs.readDirectory(home)).sort()).toEqual([".t3", "offline"]);
        yield* fs.rename(offline, disk);
        expect((yield* Effect.promise(() => ensureInitializedHome(resolution))).state).toBe(
          "migrated",
        );
        using db = new NodeSqlite.DatabaseSync(join(target, "userdata", "statev2.sqlite"));
        expect(db.prepare("SELECT version FROM data").get()?.version).toBe(7);
        db.exec("UPDATE data SET version = 8;");
        using alias = new NodeSqlite.DatabaseSync(join(target, "device", "active-db"), {
          readOnly: true,
        });
        expect(alias.prepare("SELECT version FROM data").get()?.version).toBe(8);
        using archived = new NodeSqlite.DatabaseSync(join(target, "device", "archived-db"), {
          readOnly: true,
        });
        using direct = new NodeSqlite.DatabaseSync(
          join(target, "dev", "archive", "statev2.sqlite"),
          { readOnly: true },
        );
        expect(archived.prepare("SELECT version FROM data").get()?.version).toBe(8);
        expect(direct.prepare("SELECT version FROM data").get()?.version).toBe(8);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retries a busy WAL and migrates both databases without changing the source", () =>
    Effect.gen(function* () {
      const { fs, join, home, legacy, target } = yield* withHome();
      const userdata = join(legacy, "userdata");
      yield* fs.makeDirectory(userdata, { recursive: true });
      const rollbackPath = join(userdata, "state.sqlite");
      {
        using v1 = new NodeSqlite.DatabaseSync(rollbackPath);
        v1.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE data (version INTEGER);
          INSERT INTO data VALUES (1);
        `);
      }
      const resolution = resolveRefreshHome({ HOME: home });
      const currentPath = join(userdata, "statev2.sqlite");
      {
        using v2 = new NodeSqlite.DatabaseSync(currentPath);
        v2.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE data (version INTEGER);
          PRAGMA wal_checkpoint(TRUNCATE);
          INSERT INTO data VALUES (2);
          BEGIN IMMEDIATE;
          UPDATE data SET version = 99;
        `);
        yield* Effect.promise(() =>
          expect(ensureInitializedHome(resolution)).rejects.toThrow("The migration can be retried"),
        );
        expect(yield* fs.readDirectory(home)).toEqual([".t3"]);
        v2.exec("ROLLBACK;");
      }
      const sourceFiles = yield* fs.readDirectory(userdata);
      const originalV1 = yield* fs.readFile(rollbackPath);
      const originalV2 = yield* fs.readFile(currentPath);
      expect((yield* Effect.promise(() => ensureInitializedHome(resolution))).state).toBe(
        "migrated",
      );
      expect((yield* fs.readDirectory(userdata)).sort()).toEqual(sourceFiles.sort());
      expect(yield* fs.readFile(rollbackPath)).toEqual(originalV1);
      expect(yield* fs.readFile(currentPath)).toEqual(originalV2);
      const replica = join(target, "userdata");
      expect((yield* fs.readDirectory(replica)).sort()).toEqual(["state.sqlite", "statev2.sqlite"]);
      using copyV1 = new NodeSqlite.DatabaseSync(join(replica, "state.sqlite"), { readOnly: true });
      using copyV2 = new NodeSqlite.DatabaseSync(join(replica, "statev2.sqlite"));
      expect(copyV1.prepare("SELECT version FROM data").get()?.version).toBe(1);
      expect(copyV2.prepare("SELECT version FROM data").get()?.version).toBe(2);
      copyV2.exec("UPDATE data SET version = 3;");
      expect(yield* fs.readFile(currentPath)).toEqual(originalV2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("creates an empty default home and reuses it even if a legacy home appears later", () =>
    Effect.gen(function* () {
      const { fs, join, home, legacy, target } = yield* withHome();
      const resolution = resolveRefreshHome({ HOME: home });

      expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
        state: "fresh",
        baseDir: target,
      });
      expect(yield* fs.readDirectory(target)).toEqual([]);
      yield* fs.makeDirectory(legacy);
      yield* fs.writeFileString(join(legacy, "legacy"), "original");

      expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
        state: "existing",
        baseDir: target,
      });
      expect(yield* fs.readDirectory(target)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "selects --base-dir, REFRESH_HOME, then T3CODE_HOME without importing legacy state",
    () =>
      Effect.gen(function* () {
        const { fs, join, home, legacy } = yield* withHome();
        yield* fs.makeDirectory(legacy);
        yield* fs.writeFileString(join(legacy, "legacy"), "original");
        const t3Home = { HOME: home, T3CODE_HOME: "~/t3-selected" };
        const refreshHome = { ...t3Home, REFRESH_HOME: "~/refresh-selected" };
        const resolutions = [
          [resolveRefreshHome(refreshHome, "~/cli-selected"), "cli-selected"],
          [resolveRefreshHome(refreshHome), "refresh-selected"],
          [resolveRefreshHome(t3Home), "t3-selected"],
        ] as const;

        for (const [resolution, directory] of resolutions) {
          const target = join(home, directory);
          expect(resolution).toEqual({
            baseDir: target,
            isExplicit: true,
            legacySourceDir: legacy,
          });
          expect(yield* Effect.promise(() => ensureInitializedHome(resolution))).toEqual({
            state: "fresh",
            baseDir: target,
          });
          expect(yield* fs.readDirectory(target)).toEqual([]);
        }
        expect((yield* fs.readDirectory(home)).sort()).toEqual([
          ".t3",
          "cli-selected",
          "refresh-selected",
          "t3-selected",
        ]);
        expect(yield* fs.readFileString(join(legacy, "legacy"))).toBe("original");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
