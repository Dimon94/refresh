import {
  type PluginInstallRecord,
  PluginNotImplementedError,
  type PluginRegistryDocument,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
    ) => Effect.Effect<() => void, PluginNotImplementedError>;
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

export const watchPluginRegistry = Effect.fn("PluginRegistryStore.watch")(function* (
  _stateDir: string,
  _onChange: (event: PluginRegistryChangeEvent) => void,
): Effect.fn.Return<() => void, PluginNotImplementedError> {
  return yield* new PluginNotImplementedError({ operation: "PluginRegistryStore.watch" });
});

export const layerStub = Layer.succeed(
  PluginRegistryStore,
  PluginRegistryStore.of({
    read: readPluginRegistry,
    write: writePluginRegistry,
    watch: watchPluginRegistry,
  }),
);
