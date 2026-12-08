// Pure synchronous path layout helpers shared across sync and Effect callers.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

export const PLUGINS_DIR_NAME = "plugins";
export const PLUGIN_REGISTRY_FILE_NAME = "registry.json";
export const PLUGIN_INSTALLED_DIR_NAME = "installed";
export const PLUGINS_DATA_DIR_NAME = "plugins-data";
export const PLUGIN_SQLITE_FILE_NAME = "plugin.sqlite";
export const PLUGIN_CONFIG_FILE_NAME = "config.json";

export function pluginsRootDir(stateDir: string): string {
  return NodePath.join(stateDir, PLUGINS_DIR_NAME);
}

export function pluginRegistryPath(stateDir: string): string {
  return NodePath.join(pluginsRootDir(stateDir), PLUGIN_REGISTRY_FILE_NAME);
}

export function pluginInstallDir(stateDir: string): string {
  return NodePath.join(pluginsRootDir(stateDir), PLUGIN_INSTALLED_DIR_NAME);
}

export function pluginPackageDir(stateDir: string, pluginId: string): string {
  return NodePath.join(pluginInstallDir(stateDir), pluginId);
}

export function pluginsDataRootDir(stateDir: string): string {
  return NodePath.join(stateDir, PLUGINS_DATA_DIR_NAME);
}

export function pluginDataDir(stateDir: string, pluginId: string): string {
  return NodePath.join(pluginsDataRootDir(stateDir), pluginId);
}

export function pluginSqlitePath(stateDir: string, pluginId: string): string {
  return NodePath.join(pluginDataDir(stateDir, pluginId), PLUGIN_SQLITE_FILE_NAME);
}

export function pluginConfigPath(stateDir: string, pluginId: string): string {
  return NodePath.join(pluginDataDir(stateDir, pluginId), PLUGIN_CONFIG_FILE_NAME);
}
