import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

const PluginSidebarPinOverridesSchema = Schema.Record(Schema.String, Schema.Boolean);
export type PluginSidebarPinOverrides = typeof PluginSidebarPinOverridesSchema.Type;

const DEFAULT_PIN_OVERRIDES: PluginSidebarPinOverrides = {};

export function usePluginSidebarPinOverrides() {
  return useLocalStorage(
    "t3code.pluginSidebarPinOverrides",
    DEFAULT_PIN_OVERRIDES,
    PluginSidebarPinOverridesSchema,
  );
}

export function isPluginSidebarPinned(
  plugin: { readonly pluginId: string; readonly sidebarPinned?: boolean },
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  if (Object.hasOwn(overrides, plugin.pluginId)) {
    return Boolean(overrides[plugin.pluginId]);
  }
  return Boolean(plugin.sidebarPinned);
}
