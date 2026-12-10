import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The SSH device bootstrap ships this factory to hosts without a Refresh install.
function makeRefreshHome(fs, os, path, childProcess) {
  const databaseNames = ["state.sqlite", "statev2.sqlite"];
  const databaseFiles = new Set(
    databaseNames.flatMap((name) => [name, `${name}-wal`, `${name}-shm`, `${name}-journal`]),
  );

  function snapshotDatabases(files, fs, { DatabaseSync }, pathToFileURL) {
    const [major, minor] = process.versions.node.split(".").map(Number);
    const supportsUri = major > 23 || (major === 23 ? minor >= 10 : minor >= 15);
    for (const [sourcePath, snapshotPath] of files) {
      // With no WAL to preserve, a normal close removes SQLite's own empty sidecars.
      const readOnly = ["-wal", "-shm", "-journal"].some((suffix) =>
        fs.existsSync(`${sourcePath}${suffix}`),
      );
      const source = pathToFileURL(sourcePath);
      source.searchParams.set("mode", readOnly ? "ro" : "rw");
      // Node 22.12, supported by SSH devices, opens only literal database paths.
      if (!supportsUri) fs.statSync(sourcePath);
      const database = new DatabaseSync(supportsUri ? source.href : sourcePath, { readOnly });
      try {
        fs.closeSync(fs.openSync(snapshotPath, "wx", 0o600));
        database.prepare("VACUUM INTO ?").run(snapshotPath);
      } finally {
        database.close();
      }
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

    ensureInitializedHomeSync({ baseDir, isExplicit, legacySourceDir }) {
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
          return fs.lstatSync(sourcePath, { throwIfNoEntry: false }) === undefined
            ? []
            : [[fs.realpathSync(sourcePath), path.join(copy, "userdata", name)]];
        });
        if (snapshotPaths.length > 0) {
          fs.mkdirSync(path.join(copy, "userdata"), { recursive: true, mode: 0o700 });
          // Desktop pre-ready startup needs the result synchronously. Keep native SQLite out of main.
          const result = childProcess.spawnSync(
            process.execPath,
            [
              "--experimental-sqlite",
              "-e",
              `(${snapshotDatabases.toString()})(JSON.parse(process.argv[1]), require('node:fs'), require('node:sqlite'), require('node:url').pathToFileURL)`,
              JSON.stringify(snapshotPaths),
            ],
            {
              encoding: "utf8",
              env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
              windowsHide: true,
            },
          );
          if (result.error) throw result.error;
          if (result.status !== 0) {
            throw new Error(`Could not snapshot the legacy Refresh databases: ${result.stderr}`);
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
);

export async function ensureInitializedHome(resolution) {
  return ensureInitializedHomeSync(resolution);
}

export const refreshHomeScript = () =>
  `(${makeRefreshHome.toString()})(require('node:fs'), require('node:os'), require('node:path'), require('node:child_process'))`;
