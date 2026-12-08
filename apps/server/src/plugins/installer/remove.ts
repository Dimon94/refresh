import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { setPluginEnabled } from "../enablement/setPluginEnabled.ts";
import { isPluginId } from "../host/manifest.ts";
import { readRegistry, writeRegistry } from "../host/registryFile.ts";
import { resolveRefreshHostVersion } from "../hostVersion.ts";
import { pluginDataDir, pluginPackageDir } from "../paths.ts";
import { acquirePluginInstallLock, moveInstalledPackage, resolveInstallHome } from "./installer.ts";

class InvalidPluginIdError extends Schema.TaggedError<
  InvalidPluginIdError,
  { readonly brand: unique symbol }
>()("InvalidPluginIdError", {}) {
  override get message() {
    return "Invalid plugin identifier.";
  }
}

class PluginNotInstalledError extends Schema.TaggedError<
  PluginNotInstalledError,
  { readonly brand: unique symbol }
>()("PluginNotInstalledError", { pluginId: Schema.String }) {
  override get message() {
    return `Plugin "${this.pluginId}" is not installed.`;
  }
}

export const removeInstalledPlugin = Effect.fn("PluginInstaller.remove")(function* (
  pluginId: string,
  baseDir?: string,
) {
  if (!isPluginId(pluginId)) return yield* new InvalidPluginIdError();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { home, stateDir } = yield* resolveInstallHome(baseDir);
  yield* acquirePluginInstallLock(home.baseDir, stateDir).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.fail(new PluginNotInstalledError({ pluginId }))
          : Effect.fail(error),
    }),
  );

  const { plugins } = yield* readRegistry(stateDir);
  const record = plugins.find((plugin) => plugin.id === pluginId);
  if (record === undefined) return yield* new PluginNotInstalledError({ pluginId });
  if (record.status === "enabled") {
    yield* setPluginEnabled(pluginId, false, resolveRefreshHostVersion(), baseDir);
  }

  // Retain the staged package if a failed registry write also prevents its restoration.
  let keepStaging = false;
  const staging = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ directory: home.baseDir, prefix: ".plugin-remove-" }),
    (dir) => (keepStaging ? Effect.void : fs.remove(dir, { recursive: true }).pipe(Effect.orDie)),
  );
  const packageDir = pluginPackageDir(stateDir, pluginId);
  const backup = path.join(staging, "package");
  yield* Effect.gen(function* () {
    const moved = yield* moveInstalledPackage(packageDir, backup);
    yield* readRegistry(stateDir).pipe(
      Effect.flatMap(({ plugins }) =>
        writeRegistry(
          stateDir,
          plugins.filter((plugin) => plugin.id !== pluginId),
        ),
      ),
      Effect.onError(() =>
        moved
          ? fs.rename(backup, packageDir).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  keepStaging = true;
                }),
              ),
              Effect.orDie,
            )
          : Effect.void,
      ),
    );
  }).pipe(Effect.uninterruptible);

  return { removed: true, dataDirPreserved: pluginDataDir(stateDir, pluginId) } as const;
}, Effect.scoped);
