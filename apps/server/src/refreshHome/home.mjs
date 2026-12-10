import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import { snapshotWorkerSource, unavailableLockModule } from "./snapshot.mjs";

// The SSH device bootstrap ships this factory to hosts without a Refresh install.
function makeRefreshHome(fs, os, path, childProcess, workerSource, runtime, moduleFrom) {
  const databaseDirectories = ["userdata", "dev"];
  const writableDirectories = new Set([...databaseDirectories, "device"]);
  const databaseNames = ["state.sqlite", "statev2.sqlite"];
  const databaseFiles = new Set(
    databaseNames.flatMap((name) => [name, `${name}-wal`, `${name}-shm`, `${name}-journal`]),
  );
  const copyOptions = {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    force: false,
  };
  const isDatabaseFile = (name) =>
    databaseFiles.has(name) ||
    databaseNames.some(
      (database) =>
        name.startsWith(database) && /^-mj[0-9a-f]{9}$/i.test(name.slice(database.length)),
    );

  function copyWritableDirectory(source, target, excludeDatabases, parents = new Set()) {
    if (parents.has(source)) throw new Error(`Circular legacy storage link at ${source}.`);
    const links = [];
    fs.cpSync(source, target, {
      ...copyOptions,
      filter: (entry, destination) => {
        if (
          excludeDatabases &&
          path.dirname(entry) === source &&
          isDatabaseFile(path.basename(entry))
        ) {
          return false;
        }
        if (!fs.lstatSync(entry).isSymbolicLink()) return true;
        const link = fs.readlinkSync(entry);
        const fromRoot = path.relative(source, path.resolve(path.dirname(entry), link));
        const staysInside =
          fromRoot !== ".." && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot);
        if (staysInside && !path.isAbsolute(link)) return true;
        links.push({ entry, destination, fromRoot: staysInside ? fromRoot : undefined });
        return false;
      },
    });

    const nextParents = new Set([...parents, source]);
    for (const { entry, destination, fromRoot } of links) {
      if (fromRoot !== undefined) {
        const link = path.relative(path.dirname(destination), path.join(target, fromRoot)) || ".";
        const type = fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory() ? "dir" : "file";
        fs.symlinkSync(link, destination, type);
      } else {
        const real = fs.realpathSync(entry);
        if (fs.statSync(real).isDirectory()) {
          copyWritableDirectory(real, destination, false, nextParents);
        } else {
          fs.cpSync(real, destination, copyOptions);
        }
      }
    }
  }

  function snapshotDatabases(files, staging, installLockModule) {
    const run = (moduleFrom) => {
      const request = JSON.stringify({
        files,
        moduleFrom,
        rawDir: path.join(staging, "sqlite-raw"),
      });
      const args = runtime.sea
        ? ["__refresh-home-snapshot", request]
        : ["--experimental-sqlite", "-e", workerSource, request];
      return childProcess.spawnSync(process.execPath, args, {
        encoding: "utf8",
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        windowsHide: true,
      });
    };
    let result = run(moduleFrom);
    if (result.status === runtime.unavailableLockModule && installLockModule !== undefined) {
      result = run(installLockModule(staging));
    }
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        result.stderr.trim() || `Snapshot worker stopped (${result.signal ?? result.status}).`,
      );
    }
  }

  const operations = {
    resolveRefreshHome(env, cliBaseDir, options = {}) {
      const paths = options.paths ?? path;
      const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
      const explicit = [cliBaseDir, env.REFRESH_HOME, env.T3CODE_HOME]
        .map((value) => value?.trim())
        .find(Boolean);
      const resolved =
        explicit === "~"
          ? home
          : explicit && /^~[/\\]/.test(explicit)
            ? paths.join(home, explicit.slice(2))
            : explicit;
      return {
        baseDir:
          resolved === undefined
            ? paths.join(home, ".refresh")
            : paths.resolve(options.cwd ?? ".", resolved),
        isExplicit: explicit !== undefined,
        legacySourceDir: paths.join(home, ".t3"),
      };
    },

    directoryExists(target) {
      const stat = fs.statSync(target, { throwIfNoEntry: false });
      if (stat === undefined) return false;
      if (!stat.isDirectory()) throw new Error(`Expected a directory at ${target}`);
      return true;
    },

    ensureInitializedHomeSync({ baseDir, isExplicit, legacySourceDir }, installLockModule) {
      const existing = { state: "existing", baseDir };
      if (operations.directoryExists(baseDir)) return existing;
      if (isExplicit || fs.lstatSync(legacySourceDir, { throwIfNoEntry: false }) === undefined) {
        const created = fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
        return created === undefined ? existing : { state: "fresh", baseDir };
      }

      const staging = fs.mkdtempSync(path.join(path.dirname(baseDir), ".refresh-migrate-"));
      try {
        const copy = path.join(staging, "home");
        const source = fs.realpathSync(legacySourceDir);
        operations.directoryExists(source);
        const directories = [...writableDirectories].flatMap((name) => {
          const entry = path.join(source, name);
          if (fs.lstatSync(entry, { throwIfNoEntry: false }) === undefined) return [];
          const real = fs.realpathSync(entry);
          operations.directoryExists(real);
          return [
            {
              name,
              real,
              target: path.join(copy, name),
              databases: databaseDirectories.includes(name),
            },
          ];
        });
        const snapshotPaths = [];
        for (const { real, target, databases } of directories) {
          if (!databases) continue;
          for (const name of databaseNames) {
            const entry = path.join(real, name);
            if (fs.lstatSync(entry, { throwIfNoEntry: false }) !== undefined) {
              const database = fs.realpathSync(entry);
              if (!fs.statSync(database).isFile())
                throw new Error(`Expected a database at ${entry}.`);
              fs.mkdirSync(target, { recursive: true, mode: 0o700 });
              snapshotPaths.push([database, path.join(target, name)]);
            }
          }
        }
        if (snapshotPaths.length > 0) {
          snapshotDatabases(snapshotPaths, staging, installLockModule);
        }
        fs.cpSync(source, copy, {
          ...copyOptions,
          filter: (entry) =>
            path.dirname(entry) !== source || !writableDirectories.has(path.basename(entry)),
        });
        for (const { real, target, databases } of directories) {
          copyWritableDirectory(real, target, databases);
        }
        if (operations.directoryExists(baseDir)) return existing;
        try {
          fs.renameSync(copy, baseDir);
        } catch (error) {
          if (operations.directoryExists(baseDir)) return existing;
          throw error;
        }
        return { state: "migrated", baseDir, copiedFrom: legacySourceDir };
      } catch (cause) {
        throw new Error(
          "Could not migrate the legacy Refresh home. The migration can be retried. " +
            "Check that the legacy storage is available and close the legacy instance before retrying. " +
            "For a read-only backup, retry from a private writable copy of the complete offline home, " +
            "including its database journals. " +
            cause.message,
          { cause },
        );
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    },
  };
  return operations;
}

// Windows packages server dependencies in a separate archive beside app.asar.
const desktopServerArchive = process.resourcesPath
  ? NodePath.join(process.resourcesPath, "server.asar")
  : undefined;
export const { resolveRefreshHome, ensureInitializedHomeSync } = makeRefreshHome(
  NodeFS,
  NodeOS,
  NodePath,
  NodeChildProcess,
  snapshotWorkerSource,
  { sea: NodeSea.isSea(), unavailableLockModule },
  typeof __filename === "string"
    ? desktopServerArchive && NodeFS.existsSync(desktopServerArchive)
      ? NodePath.join(desktopServerArchive, "apps/server/package.json")
      : NodePath.resolve(NodePath.dirname(__filename), "../../server/package.json")
    : new URL(import.meta.url),
);

export async function ensureInitializedHome(resolution) {
  return ensureInitializedHomeSync(resolution);
}

export const refreshHomeScript = () =>
  `(${makeRefreshHome.toString()})(require('node:fs'), require('node:os'), require('node:path'), require('node:child_process'), ` +
  `${JSON.stringify(snapshotWorkerSource)}, { sea: false, unavailableLockModule: ${unavailableLockModule} }, ` +
  `require('node:path').resolve('__refresh-home__.cjs'))`;
