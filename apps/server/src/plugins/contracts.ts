import {
  type HomeInitResult,
  type HomeResolution,
  type PluginInstallRecord,
  PluginNotImplementedError,
  type PluginSource,
  type RefreshPluginManifest,
} from "@t3tools/contracts";
import * as RefreshHome from "../refreshHome/home.mjs";
export { bootPlugins } from "./host/PluginHost.ts";
export { validateManifest } from "./host/manifest.ts";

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
  env: Record<string, string | undefined>,
  cliBaseDir?: string,
): HomeResolution {
  return RefreshHome.resolveRefreshHome(env, cliBaseDir);
}

export function ensureInitializedHome(resolution: HomeResolution): Promise<HomeInitResult> {
  return RefreshHome.ensureInitializedHome(resolution);
}

export {
  verifyUpstreamBaseline,
  type VerifyUpstreamBaselineResult,
} from "./baseline/verifyUpstreamBaseline.ts";
