import {
  type HomeInitResult,
  type HomeResolution,
  type PluginBootReport,
  type PluginInstallRecord,
  PluginNotImplementedError,
  type PluginSource,
  type RefreshPluginManifest,
  type UpstreamBaseline,
} from "@t3tools/contracts";

export interface PluginServerContext {
  readonly pluginId: string;
  readonly dataDir: string;
  readonly sqlitePath: string;
  registerHttpRoute(subPath: string, handler: (req: Request) => Promise<Response> | Response): void;
  onDispose(fn: () => Promise<void> | void): void;
}

export type ValidateManifestResult =
  | { readonly ok: true; readonly manifest: RefreshPluginManifest }
  | { readonly ok: false; readonly reason: string };

export interface RemovePluginResult {
  readonly removed: true;
  readonly dataDirPreserved: string;
}

export type VerifyUpstreamBaselineResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly unregistered: ReadonlyArray<string>;
      readonly missingExitCondition: ReadonlyArray<string>;
    };

export function validateManifest(
  _pkgJson: unknown,
  _hostVersion: string,
  _opts?: { readonly acceptRisk?: boolean },
): ValidateManifestResult {
  throw new PluginNotImplementedError({ operation: "validateManifest" });
}

export function bootPlugins(_hostVersion: string): Promise<PluginBootReport> {
  return Promise.reject(new PluginNotImplementedError({ operation: "bootPlugins" }));
}

export function setPluginEnabled(
  _pluginId: string,
  _enabled: boolean,
  _hostVersion: string,
): Promise<PluginInstallRecord> {
  return Promise.reject(new PluginNotImplementedError({ operation: "setPluginEnabled" }));
}

export function addPlugin(
  _source: PluginSource,
  _opts: { readonly hostVersion: string; readonly acceptRisk?: boolean },
): Promise<PluginInstallRecord> {
  return Promise.reject(new PluginNotImplementedError({ operation: "addPlugin" }));
}

export function removePlugin(_pluginId: string): Promise<RemovePluginResult> {
  return Promise.reject(new PluginNotImplementedError({ operation: "removePlugin" }));
}

export function listPlugins(): Promise<ReadonlyArray<PluginInstallRecord>> {
  return Promise.reject(new PluginNotImplementedError({ operation: "listPlugins" }));
}

export function resolveRefreshHome(
  _env: Record<string, string | undefined>,
  _cliBaseDir?: string,
): HomeResolution {
  throw new PluginNotImplementedError({ operation: "resolveRefreshHome" });
}

export function ensureInitializedHome(_resolution: HomeResolution): Promise<HomeInitResult> {
  return Promise.reject(new PluginNotImplementedError({ operation: "ensureInitializedHome" }));
}

export function verifyUpstreamBaseline(
  _baseline: UpstreamBaseline,
  _modifiedUpstreamPaths: ReadonlyArray<string>,
): VerifyUpstreamBaselineResult {
  throw new PluginNotImplementedError({ operation: "verifyUpstreamBaseline" });
}
