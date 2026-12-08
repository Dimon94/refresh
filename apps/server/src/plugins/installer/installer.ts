import {
  type PluginInstallRecord,
  type PluginSource,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../../config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import { validateManifest } from "../host/manifest.ts";
import { readRegistry, writeRegistry } from "../host/registryFile.ts";
import {
  pluginDataDir,
  pluginInstallDir,
  pluginPackageDir,
  pluginsDataRootDir,
  pluginsRootDir,
} from "../paths.ts";

class PluginSourceError extends Schema.TaggedError<PluginSourceError>()("PluginSourceError", {
  kind: Schema.Literals(["npm", "tarball", "github"]),
}) {
  override get message() {
    return `Plugin source "${this.kind}" is unsupported. Provide a local plugin directory.`;
  }
}

class PluginManifestError extends Schema.TaggedError<PluginManifestError>()("PluginManifestError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

class PluginDependencyInstallError extends Schema.TaggedError<PluginDependencyInstallError>()(
  "PluginDependencyInstallError",
  { pluginId: Schema.String, exitCode: Schema.Int },
) {
  override get message() {
    return `Dependency installation for "${this.pluginId}" failed (pnpm install exited with code ${this.exitCode}).`;
  }
}

const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodePackageIdentity = Schema.decodeUnknownEffect(
  Schema.Struct({ name: TrimmedNonEmptyString, version: TrimmedNonEmptyString }),
);

export const resolveInstallHome = Effect.fn("PluginInstaller.resolveHome")(function* (
  baseDir?: string,
) {
  const home = yield* resolveBaseDir(baseDir);
  const devUrl = Option.getOrUndefined(yield* Config.option(Config.URL("VITE_DEV_SERVER_URL")));
  const { stateDir } = yield* ServerConfig.deriveServerPaths(home.baseDir, devUrl, {
    baseDirIsExplicit: home.isExplicit,
  });
  return { home, stateDir };
});

export const acquirePluginInstallLock = Effect.fn("PluginInstaller.acquireLock")(function* (
  baseDir: string,
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockPath = path.join(baseDir, `.${path.basename(stateDir)}-plugin-install.lock`);
  yield* Effect.acquireRelease(fs.makeDirectory(lockPath), () =>
    fs.remove(lockPath, { recursive: true }).pipe(Effect.orDie),
  );
});

export const moveInstalledPackage = Effect.fn("PluginInstaller.moveInstalledPackage")(function* (
  packageDir: string,
  destination: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.rename(packageDir, destination).pipe(
    Effect.as(true),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.fail(error),
    }),
  );
});

export const listInstalledPlugins = Effect.fn("PluginInstaller.list")(function* (baseDir?: string) {
  const { stateDir } = yield* resolveInstallHome(baseDir);
  return (yield* readRegistry(stateDir)).plugins;
});

export const installPlugin = Effect.fn("PluginInstaller.add")(function* (
  source: PluginSource,
  opts: { readonly hostVersion: string; readonly acceptRisk?: boolean },
  baseDir?: string,
) {
  if (source.kind !== "local") return yield* new PluginSourceError({ kind: source.kind });

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceDir = yield* fs.realPath(source.path);
  const pkg = yield* fs
    .readFileString(path.join(sourceDir, "package.json"))
    .pipe(Effect.flatMap(decodePackageJson));
  const strict = validateManifest(pkg, opts.hostVersion);
  const validation =
    !strict.ok && opts.acceptRisk
      ? validateManifest(pkg, opts.hostVersion, { acceptRisk: true })
      : strict;
  if (!validation.ok) return yield* new PluginManifestError({ reason: validation.reason });

  const { id } = validation.manifest;
  const { name: packageName, version } = yield* decodePackageIdentity(pkg);
  const record: PluginInstallRecord = {
    id,
    packageName,
    version,
    source: { ...source, path: sourceDir },
    status: "enabled",
    ...(!strict.ok ? { acceptedRisk: true } : {}),
  };

  const { home, stateDir } = yield* resolveInstallHome(baseDir);
  yield* ServerConfig.initializeRefreshHome(home);

  // Stage on the same filesystem so publishing and restoring a package are renames.
  let keepStaging = false;
  const staging = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ directory: home.baseDir, prefix: ".plugin-stage-" }),
    (dir) => (keepStaging ? Effect.void : fs.remove(dir, { recursive: true }).pipe(Effect.orDie)),
  );
  const candidate = path.join(staging, "package");
  if (source.link) {
    yield* fs.symlink(sourceDir, candidate);
  } else {
    yield* fs.copy(sourceDir, candidate);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make("pnpm", ["install", "--ignore-workspace"], { cwd: candidate }),
    );
    if (exitCode !== 0) return yield* new PluginDependencyInstallError({ pluginId: id, exitCode });
  }

  yield* acquirePluginInstallLock(home.baseDir, stateDir);

  const undo: Array<ReturnType<typeof fs.remove>> = [];
  const createDirectory = Effect.fn("PluginInstaller.createDirectory")(function* (dir: string) {
    const created = yield* fs.makeDirectory(dir, { mode: 0o700 }).pipe(
      Effect.as(true),
      Effect.catchTags({
        PlatformError: Effect.fnUntraced(function* (error) {
          if (error.reason._tag !== "AlreadyExists" || (yield* fs.stat(dir)).type !== "Directory") {
            return yield* error;
          }
          return false;
        }),
      }),
    );
    if (created) undo.push(fs.remove(dir));
  });

  const packageDir = pluginPackageDir(stateDir, id);
  const backup = path.join(staging, "previous");
  yield* Effect.gen(function* () {
    const registry = yield* readRegistry(stateDir);
    yield* createDirectory(stateDir);
    yield* createDirectory(pluginsRootDir(stateDir));
    yield* createDirectory(pluginInstallDir(stateDir));
    yield* createDirectory(pluginsDataRootDir(stateDir));
    yield* createDirectory(pluginDataDir(stateDir, id));

    const replaced = yield* moveInstalledPackage(packageDir, backup);
    if (replaced) undo.push(fs.rename(backup, packageDir));
    yield* fs.rename(candidate, packageDir);
    undo.push(fs.remove(packageDir, { recursive: true }));

    yield* writeRegistry(stateDir, [
      ...registry.plugins.filter((plugin) => plugin.id !== id),
      record,
    ]);
  }).pipe(
    Effect.onError(() =>
      Effect.forEach(undo.reverse(), (rollback) => rollback, { discard: true }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            keepStaging = true;
          }),
        ),
        Effect.orDie,
      ),
    ),
    Effect.uninterruptible,
  );
  return record;
}, Effect.scoped);
