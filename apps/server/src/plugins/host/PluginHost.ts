// @effect-diagnostics nodeBuiltinImport:off
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ActivePluginDescriptor,
  type ActivePluginsResponse,
  type PluginBootReport,
  type PluginInstallRecord,
  type PluginSafeModeDisabledRecord,
  type RefreshPluginManifest,
  pluginClientRoutePath,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import type { PluginServerContext } from "../contracts.ts";
import * as HostVersion from "../hostVersion.ts";
import { pluginDataDir, pluginPackageDir, pluginSqlitePath } from "../paths.ts";
import { isPackageRelativePath, isPluginId, validateManifest } from "./manifest.ts";
import { readRegistry, writeRegistry } from "./registryFile.ts";

type RouteHandler = Parameters<PluginServerContext["registerHttpRoute"]>[1];
type Dispose = Parameters<PluginServerContext["onDispose"]>[0];

type ClientPackage = {
  readonly packageRoot: string;
  readonly entry: string;
  readonly serverPath?: string | undefined;
};

class PluginLoadError extends Schema.TaggedError<
  PluginLoadError,
  { readonly brand: unique symbol }
>()("PluginLoadError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

type ActivePlugin = {
  readonly record: PluginInstallRecord;
  readonly manifest: RefreshPluginManifest;
  readonly routes: ReadonlyMap<string, RouteHandler>;
  readonly client: ClientPackage | undefined;
};

const emptyReport: PluginBootReport = { active: [], disabled: [], safeModeDisabled: [] };
const decodePackageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class PluginHost extends Context.Service<
  PluginHost,
  {
    readonly boot: Effect.Effect<PluginBootReport>;
    readonly list: Effect.Effect<ActivePluginsResponse>;
    readonly findRoute: (
      pluginId: string,
      subPath: string,
    ) => Effect.Effect<RouteHandler | undefined>;
    readonly resolveClientFile: (
      pluginId: string,
      assetPath: string,
    ) => Effect.Effect<string | undefined>;
  }
>()("t3/plugins/host/PluginHost") {}

const activationTimeout = "5 seconds";
const cleanupTimeout = "1 second";

const errorMessage = (error: unknown) => {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Plugin code failed.";
};

const make = Effect.fn("PluginHost.make")(function* (stateDir: string, hostVersion: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const snapshot = yield* Ref.make<{
    readonly active: ReadonlyMap<string, ActivePlugin>;
    readonly plugins: ReadonlyArray<ActivePluginDescriptor>;
  }>({ active: new Map(), plugins: [] });

  const isWithin = (root: string, file: string) => {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  const resolvePackageFile = Effect.fn("PluginHost.resolvePackageFile")(function* (
    root: string,
    relative: string,
  ) {
    const file = yield* fs.realPath(path.resolve(root, relative));
    if (!isWithin(root, file) || (yield* fs.stat(file)).type !== "File") {
      return yield* new PluginLoadError({
        detail: "Plugin entry or asset is outside its package or is not a file.",
      });
    }
    return file;
  });

  const disposeCallbacks = (pluginId: string, callbacks: ReadonlyArray<Dispose>) =>
    Effect.forEach(
      [...callbacks].reverse(),
      (callback) =>
        Effect.tryPromise({
          try: async () => callback(),
          catch: (error) => new PluginLoadError({ detail: errorMessage(error) }),
        }).pipe(
          Effect.timeout(cleanupTimeout),
          Effect.catch((error) =>
            Effect.logWarning("Plugin cleanup failed", { pluginId, error: error.message }),
          ),
        ),
      { discard: true },
    );

  const activatePlugin = Effect.fn("PluginHost.activatePlugin")(function* (
    record: PluginInstallRecord,
    manifest: RefreshPluginManifest,
    packageRoot: string,
  ) {
    const serverPath =
      manifest.server === undefined
        ? undefined
        : yield* resolvePackageFile(packageRoot, manifest.server);
    const entry = manifest.client?.replace(/^\.\//, "");
    if (entry !== undefined) yield* resolvePackageFile(packageRoot, entry);

    const dataDir = pluginDataDir(stateDir, record.id);
    yield* fs.makeDirectory(dataDir, { recursive: true, mode: 0o700 });
    let registering = true;
    const routes = new Map<string, RouteHandler>();
    const callbacks: Dispose[] = [];
    const ctx: PluginServerContext = Object.freeze({
      pluginId: record.id,
      dataDir,
      sqlitePath: pluginSqlitePath(stateDir, record.id),
      registerHttpRoute(subPath: string, handler: RouteHandler) {
        if (!registering) return;
        const route = subPath.replace(/^\/+/, "").replace(/^\.\//, "");
        if (route !== "" && !isPackageRelativePath(route)) {
          throw new Error("Invalid plugin HTTP route path.");
        }
        if (routes.has(route)) throw new Error(`Duplicate plugin HTTP route: ${subPath}`);
        routes.set(route, handler);
      },
      onDispose(callback: Dispose) {
        if (registering) callbacks.push(callback);
      },
    });
    if (serverPath !== undefined) {
      yield* Effect.uninterruptibleMask((restore) =>
        restore(
          Effect.tryPromise({
            try: async () => {
              const module: { readonly activate?: (context: PluginServerContext) => unknown } =
                await import(NodeURL.pathToFileURL(serverPath).href);
              if (!registering) return;
              if (typeof module.activate !== "function") {
                throw new Error("Plugin server module must export activate(ctx).");
              }
              await module.activate(ctx);
            },
            catch: (error) => new PluginLoadError({ detail: errorMessage(error) }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: activationTimeout,
              orElse: () =>
                Effect.fail(
                  new PluginLoadError({
                    detail: `Plugin activation timed out after ${activationTimeout}.`,
                  }),
                ),
            }),
          ),
        ).pipe(
          Effect.onExit((exit) => {
            registering = false;
            // Failed activation never publishes its staged routes.
            const cleanup = disposeCallbacks(record.id, callbacks);
            return exit._tag === "Success" ? Scope.addFinalizer(scope, cleanup) : cleanup;
          }),
        ),
      );
    }

    const client = entry === undefined ? undefined : { packageRoot, entry, serverPath };
    return { record, manifest, routes, client } satisfies ActivePlugin;
  });

  const load = Effect.fn("PluginHost.load")(function* (record: PluginInstallRecord) {
    if (!isPluginId(record.id)) {
      return yield* new PluginLoadError({ detail: "Invalid registered plugin identifier." });
    }
    const packageRoot = yield* fs.realPath(pluginPackageDir(stateDir, record.id));
    const pkg = yield* fs.readFileString(path.join(packageRoot, "package.json"));
    const pkgJson = yield* decodePackageJson(pkg).pipe(
      Effect.mapError(
        () => new PluginLoadError({ detail: "Plugin package.json is not valid JSON." }),
      ),
    );
    const result = validateManifest(pkgJson, hostVersion);
    if (!result.ok) return yield* new PluginLoadError({ detail: result.reason });
    if (result.manifest.id !== record.id) {
      return yield* new PluginLoadError({
        detail: "Plugin manifest id does not match its install record.",
      });
    }
    return yield* activatePlugin(record, result.manifest, packageRoot);
  });

  const boot = yield* Effect.cached(
    Effect.gen(function* () {
      const registry = yield* readRegistry(stateDir);
      const active = new Map<string, ActivePlugin>();
      const disabled: PluginInstallRecord[] = [];
      const safeModeDisabled: PluginSafeModeDisabledRecord[] = [];
      const plugins: ActivePluginDescriptor[] = [];
      const changed = new Map<string, PluginInstallRecord>();

      for (const record of registry.plugins) {
        if (record.status === "disabled") {
          disabled.push(record);
          continue;
        }

        if (record.status === "enabled") {
          const loaded = yield* load(record).pipe(Effect.result);
          if (loaded._tag === "Success") {
            const plugin = loaded.success;
            active.set(record.id, plugin);
            plugins.push({
              pluginId: record.id,
              title: plugin.manifest.title,
              slots: plugin.manifest.slots,
              status: "enabled",
              ...(plugin.manifest.icon === undefined ? {} : { icon: plugin.manifest.icon }),
              ...(plugin.manifest.configSchema === undefined
                ? {}
                : { configSchema: plugin.manifest.configSchema }),
              ...(plugin.client === undefined
                ? {}
                : {
                    clientUrl: pluginClientRoutePath(
                      record.id,
                      plugin.client.entry.split("/").map(encodeURIComponent).join("/"),
                    ),
                  }),
            });
            continue;
          }
          const reason = loaded.failure.message;
          changed.set(record.id, { ...record, status: "safe_disabled", lastError: reason });
          yield* Effect.logWarning("Refresh plugin entered safe mode", {
            pluginId: record.id,
            reason,
          });
        }

        const safeRecord = changed.get(record.id) ?? record;
        const reason = safeRecord.lastError ?? "Plugin was previously disabled in safe mode.";
        safeModeDisabled.push({ ...safeRecord, reason });
        plugins.push({
          pluginId: record.id,
          title: record.packageName,
          slots: [],
          status: "safe_disabled",
          lastError: reason,
        });
      }

      if (changed.size > 0) {
        yield* writeRegistry(
          stateDir,
          registry.plugins.map((record) => changed.get(record.id) ?? record),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to persist Refresh plugin safe mode", {
              error: error.message,
            }),
          ),
        );
      }
      yield* Ref.set(snapshot, { active, plugins });
      return {
        active: Array.from(active.values(), (plugin) => plugin.record),
        disabled,
        safeModeDisabled,
      };
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch((error) =>
        Effect.logWarning("Failed to read Refresh plugin registry", { error: error.message }).pipe(
          Effect.as(emptyReport),
        ),
      ),
    ),
  );

  const findRoute = Effect.fn("PluginHost.findRoute")(function* (
    pluginId: string,
    subPath: string,
  ) {
    return (yield* Ref.get(snapshot)).active.get(pluginId)?.routes.get(subPath);
  });

  const resolveClientFile = Effect.fn("PluginHost.resolveClientFile")(function* (
    pluginId: string,
    assetPath: string,
  ) {
    const client = (yield* Ref.get(snapshot)).active.get(pluginId)?.client;
    if (
      !client ||
      !isPackageRelativePath(assetPath) ||
      assetPath
        .split("/")
        .some((part) => part.startsWith(".") || part === "node_modules" || part === "package.json")
    )
      return;
    const entryDir = path.dirname(client.entry);
    if (
      !isWithin(
        path.resolve(client.packageRoot, entryDir),
        path.resolve(client.packageRoot, assetPath),
      )
    )
      return;
    const file = yield* resolvePackageFile(client.packageRoot, assetPath).pipe(Effect.option);
    if (
      Option.isNone(file) ||
      file.value === client.serverPath ||
      !isWithin(path.resolve(client.packageRoot, entryDir), file.value)
    )
      return;
    return file.value;
  });

  return PluginHost.of({
    boot,
    list: Ref.get(snapshot).pipe(Effect.map(({ plugins }) => ({ hostVersion, plugins }))),
    findRoute,
    resolveClientFile,
  });
});

export const layer = Layer.effect(
  PluginHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const version = yield* HostVersion.RefreshHostVersion;
    return yield* make(config.stateDir, version.version);
  }),
);

export function bootPlugins(hostVersion: string): Promise<PluginBootReport> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const refreshHome = Option.getOrUndefined(
        yield* Config.option(Config.String("REFRESH_HOME")),
      );
      const t3Home = Option.getOrUndefined(yield* Config.option(Config.String("T3CODE_HOME")));
      const explicit = refreshHome?.trim() || t3Home?.trim() || undefined;
      const baseDir = yield* resolveBaseDir(explicit ?? "~/.refresh");
      const devUrl = Option.getOrUndefined(yield* Config.option(Config.URL("VITE_DEV_SERVER_URL")));
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
        baseDirIsExplicit: explicit !== undefined,
      });
      const host = yield* make(paths.stateDir, hostVersion);
      return yield* host.boot;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}
