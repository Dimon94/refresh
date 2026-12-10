import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import { resolveLegacyDatabase, snapshotWorkerSource, unavailableLockModule } from "./snapshot.mjs";

// The SSH device bootstrap ships this factory to hosts without a Refresh install.
function makeRefreshHome(
  fs,
  os,
  path,
  childProcess,
  workerSource,
  runtime,
  moduleFrom,
  resolveDatabase,
) {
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
  function mappedPath(entry, { real, target }) {
    const relative = path.relative(real, entry);
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      return path.join(target, relative);
    }
  }

  function resolveTraversingLink(entry, link, requested) {
    let real;
    try {
      real = fs.realpathSync.native(entry);
    } catch (error) {
      if (error.code !== "ENOENT" || path.isAbsolute(link)) throw error;
      const linkParent = path.dirname(entry) + path.sep + path.dirname(link);
      const realParent = fs.realpathSync.native(linkParent);
      if (realParent !== fs.realpathSync.native(path.dirname(requested))) {
        throw error;
      }
      return { requested, real: path.join(realParent, path.basename(requested)) };
    }
    try {
      if (fs.realpathSync.native(requested) === real) return { requested, real };
    } catch {
      // The original link resolved successfully. The lexical path is only a comparison.
    }
    return { requested: undefined, real };
  }

  function copyWritableDirectory(source, target, excludeDatabases, layout, parents = new Set()) {
    if (parents.has(source)) throw new Error(`Circular legacy storage link at ${source}.`);
    const links = [];
    const here = { real: source, target };
    fs.cpSync(source, target, {
      ...copyOptions,
      filter: (entry, destination) => {
        if (layout.capturedJournals.has(entry)) return false;
        if (excludeDatabases && path.dirname(entry) === source) {
          const name = path.basename(entry);
          if (databaseFiles.has(name)) return false;
          const isSuperJournal = databaseNames.some(
            (database) =>
              name.startsWith(database) &&
              /^-mj[0-9A-F]{6}9[0-9A-F]{2}$/.test(name.slice(database.length)),
          );
          if (
            isSuperJournal &&
            fs.lstatSync(entry, { throwIfNoEntry: false })?.isFile() !== false
          ) {
            return false;
          }
        }
        const captured = layout.databaseTargets.get(entry);
        if (captured !== undefined && captured !== destination) {
          links.push({ real: entry, destination, mapped: captured });
          return false;
        }
        if (!fs.lstatSync(entry).isSymbolicLink()) return true;
        const link = fs.readlinkSync(entry);
        let requested = path.resolve(path.dirname(entry), link);
        let real;
        // A parent traversal can change meaning after following an intermediate link.
        if (/[/\\]\.\.(?:[/\\]|$)/.test(link)) {
          ({ requested, real } = resolveTraversingLink(entry, link, requested));
        }
        const inside = requested === undefined ? undefined : mappedPath(requested, here);
        if (inside !== undefined && !path.isAbsolute(link)) return true;
        real ??= inside === undefined ? fs.realpathSync.native(entry) : entry;
        const mapped =
          layout.databaseTargets.get(requested) ??
          inside ??
          layout.databaseTargets.get(real) ??
          (requested === undefined
            ? undefined
            : layout.writableScopes
                .map((scope) => mappedPath(requested, scope))
                .find((candidate) => candidate !== undefined)) ??
          [here, ...layout.scopes]
            .map((scope) => mappedPath(real, scope))
            .find((candidate) => candidate !== undefined);
        links.push({ real, destination, mapped });
        return false;
      },
    });

    const nextParents = new Set([...parents, source]);
    for (const { real, destination, mapped } of links) {
      if (mapped !== undefined) {
        const link = path.relative(path.dirname(destination), mapped) || ".";
        const type = fs.statSync(real, { throwIfNoEntry: false })?.isDirectory() ? "dir" : "file";
        fs.symlinkSync(link, destination, type);
      } else {
        if (fs.statSync(real).isDirectory()) {
          copyWritableDirectory(real, destination, false, layout, nextParents);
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
        const source = fs.realpathSync.native(legacySourceDir);
        operations.directoryExists(source);
        const directories = [...writableDirectories].flatMap((name) => {
          const entry = path.join(source, name);
          if (fs.lstatSync(entry, { throwIfNoEntry: false }) === undefined) return [];
          const real = fs.realpathSync.native(entry);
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
        const databases = databaseDirectories.flatMap((directory) =>
          databaseNames.map((name) => {
            const entry = path.join(source, directory, name);
            const database = resolveDatabase(fs, entry);
            if (database !== null) {
              fs.mkdirSync(path.join(copy, directory), { recursive: true, mode: 0o700 });
            }
            return {
              entry,
              source: database?.path ?? null,
              identity: database?.identity ?? null,
              target: path.join(copy, directory, name),
            };
          }),
        );
        if (databases.some(({ source }) => source !== null)) {
          snapshotDatabases(databases, staging, installLockModule);
        }
        fs.cpSync(source, copy, {
          ...copyOptions,
          filter: (entry) =>
            path.dirname(entry) !== source || !writableDirectories.has(path.basename(entry)),
        });
        const databaseTargets = new Map();
        for (const { entry, source, target } of databases) {
          if (source === null) continue;
          if (!databaseTargets.has(source)) databaseTargets.set(source, target);
          databaseTargets.set(entry, target);
        }
        const layout = {
          databaseTargets,
          capturedJournals: new Set(
            [...databaseTargets.keys()].flatMap((name) =>
              ["-wal", "-shm", "-journal"].map((suffix) => name + suffix),
            ),
          ),
          scopes: [...directories, { real: source, target: copy }],
          writableScopes: directories.flatMap(({ name, real, target }) => [
            { real: path.join(source, name), target },
            { real, target },
          ]),
        };
        for (const { real, target, databases } of directories) {
          copyWritableDirectory(real, target, databases, layout);
        }
        for (const { entry, source, identity } of databases) {
          const current = resolveDatabase(fs, entry);
          if ((current?.path ?? null) !== source || (current?.identity ?? null) !== identity) {
            throw new Error(`The legacy database inventory changed at ${entry}.`);
          }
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
  resolveLegacyDatabase,
);

export async function ensureInitializedHome(resolution) {
  return ensureInitializedHomeSync(resolution);
}

export const refreshHomeScript = () =>
  `(${makeRefreshHome.toString()})(require('node:fs'), require('node:os'), require('node:path'), require('node:child_process'), ` +
  `${JSON.stringify(snapshotWorkerSource)}, { sea: false, unavailableLockModule: ${unavailableLockModule} }, ` +
  `require('node:path').resolve('__refresh-home__.cjs'), ${resolveLegacyDatabase.toString()})`;
