import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import { snapshotWorkerSource, unavailableLockModule } from "./snapshot.mjs";

// The SSH device bootstrap ships this factory to hosts without a Refresh install.
function makeRefreshHome(fs, os, path, childProcess, workerSource, runtime, moduleFrom) {
  const databaseNames = ["state.sqlite", "statev2.sqlite"];
  const databaseFiles = new Set(
    databaseNames.flatMap((name) => [name, `${name}-wal`, `${name}-shm`, `${name}-journal`]),
  );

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
      if (isExplicit || !operations.directoryExists(legacySourceDir)) {
        const created = fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
        return created === undefined ? existing : { state: "fresh", baseDir };
      }

      const staging = fs.mkdtempSync(path.join(path.dirname(baseDir), ".refresh-migrate-"));
      try {
        const copy = path.join(staging, "home");
        const source = fs.realpathSync(legacySourceDir);
        const userdata = path.join(source, "userdata");
        const snapshotPaths = databaseNames.flatMap((name) => {
          const sourcePath = path.join(userdata, name);
          return fs.statSync(sourcePath, { throwIfNoEntry: false }) === undefined
            ? []
            : [[fs.realpathSync(sourcePath), path.join(copy, "userdata", name)]];
        });
        if (snapshotPaths.length > 0) {
          fs.mkdirSync(path.join(copy, "userdata"), { recursive: true, mode: 0o700 });
          try {
            snapshotDatabases(snapshotPaths, staging, installLockModule);
          } catch (cause) {
            throw new Error(
              "Could not snapshot the legacy Refresh databases. The migration can be retried. " +
                "Close the legacy instance before retrying. For a read-only backup, retry from a " +
                "private writable copy of the complete offline home, including its database journals. " +
                cause.message,
              { cause },
            );
          }
        }
        fs.cpSync(source, copy, {
          recursive: true,
          dereference: true,
          preserveTimestamps: true,
          force: false,
          filter: (entry) =>
            (path.dirname(entry) !== userdata || !databaseFiles.has(path.basename(entry))) &&
            (!fs.lstatSync(entry).isSymbolicLink() || fs.existsSync(entry)),
        });
        if (operations.directoryExists(baseDir)) return existing;
        try {
          fs.renameSync(copy, baseDir);
        } catch (error) {
          if (operations.directoryExists(baseDir)) return existing;
          throw error;
        }
        return { state: "migrated", baseDir, copiedFrom: legacySourceDir };
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    },
  };
  return operations;
}

export const { resolveRefreshHome, ensureInitializedHomeSync } = makeRefreshHome(
  NodeFS,
  NodeOS,
  NodePath,
  NodeChildProcess,
  snapshotWorkerSource,
  { sea: NodeSea.isSea(), unavailableLockModule },
  typeof __filename === "string"
    ? NodePath.resolve(NodePath.dirname(__filename), "../../server/package.json")
    : new URL(import.meta.url),
);

export async function ensureInitializedHome(resolution) {
  return ensureInitializedHomeSync(resolution);
}

export const refreshHomeScript = () =>
  `(${makeRefreshHome.toString()})(require('node:fs'), require('node:os'), require('node:path'), require('node:child_process'), ` +
  `${JSON.stringify(snapshotWorkerSource)}, { sea: false, unavailableLockModule: ${unavailableLockModule} }, ` +
  `require('node:path').resolve('__refresh-home__.cjs'))`;
