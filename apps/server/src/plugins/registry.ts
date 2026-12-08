import {
  type PluginInstallRecord,
  PluginNotImplementedError,
  type PluginRegistryDocument,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { readRegistry } from "./host/registryFile.ts";
import { PLUGIN_REGISTRY_FILE_NAME, pluginRegistryPath, pluginsRootDir } from "./paths.ts";

export interface PluginRegistryChangeEvent {
  readonly registryPath: string;
  readonly updatedAt: string;
  readonly plugins: ReadonlyArray<PluginInstallRecord>;
}

export class PluginRegistryStore extends Context.Service<
  PluginRegistryStore,
  {
    readonly read: (
      stateDir: string,
    ) => Effect.Effect<PluginRegistryDocument, PluginNotImplementedError>;
    readonly write: (
      stateDir: string,
      document: PluginRegistryDocument,
    ) => Effect.Effect<void, PluginNotImplementedError>;
    readonly watch: (
      stateDir: string,
      onChange: (event: PluginRegistryChangeEvent) => void,
    ) => ReturnType<typeof watchPluginRegistry>;
  }
>()("t3/plugins/registry/PluginRegistryStore") {}

export const readPluginRegistry = Effect.fn("PluginRegistryStore.read")(function* (
  _stateDir: string,
): Effect.fn.Return<PluginRegistryDocument, PluginNotImplementedError> {
  return yield* new PluginNotImplementedError({ operation: "PluginRegistryStore.read" });
});

export const writePluginRegistry = Effect.fn("PluginRegistryStore.write")(function* (
  _stateDir: string,
  _document: PluginRegistryDocument,
): Effect.fn.Return<void, PluginNotImplementedError> {
  return yield* new PluginNotImplementedError({ operation: "PluginRegistryStore.write" });
});

export const watchPluginDirectory = Effect.fn("PluginRegistryStore.watchDirectory")(function* <R>(
  directory: string,
  onChange: (name: string) => Effect.Effect<void, never, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const ready = yield* Deferred.make<void, PlatformError.PlatformError>();
  const watcher = yield* fs
    .watch(directory, { onReady: () => Deferred.doneUnsafe(ready, Effect.void) })
    .pipe(
      Stream.runForEach((event) => onChange(path.basename(event.path))),
      Effect.catch((error) =>
        Deferred.fail(ready, error).pipe(
          Effect.andThen(
            Effect.logWarning("Refresh plugin directory watch failed", { directory, error }),
          ),
        ),
      ),
      Effect.ensuring(Deferred.succeed(ready, undefined)),
      Effect.forkIn(scope, { startImmediately: true }),
    );
  yield* Deferred.await(ready);
  return () => watcher.interruptUnsafe();
});

export const watchPluginRegistry = Effect.fn("PluginRegistryStore.watch")(function* (
  stateDir: string,
  onChange: (event: PluginRegistryChangeEvent) => void,
) {
  return yield* watchPluginDirectory(pluginsRootDir(stateDir), (name) =>
    name === PLUGIN_REGISTRY_FILE_NAME
      ? readRegistry(stateDir).pipe(
          Effect.flatMap(({ updatedAt, plugins }) =>
            Effect.sync(() =>
              onChange({ registryPath: pluginRegistryPath(stateDir), updatedAt, plugins }),
            ),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to read Refresh plugin registry change", { error }),
          ),
        )
      : Effect.void,
  );
});

export const layerStub = Layer.succeed(
  PluginRegistryStore,
  PluginRegistryStore.of({
    read: readPluginRegistry,
    write: writePluginRegistry,
    watch: watchPluginRegistry,
  }),
);
