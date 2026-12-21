import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

const PluginSidebarPinOverridesSchema = Schema.Record(Schema.String, Schema.Boolean);
export type PluginSidebarPinOverrides = typeof PluginSidebarPinOverridesSchema.Type;

const PLUGIN_SIDEBAR_PIN_OVERRIDES_KEY = "refresh.pluginSidebarPinOverrides";
const LEGACY_PLUGIN_SIDEBAR_PIN_OVERRIDES_KEY = "t3code.pluginSidebarPinOverrides";
const DEFAULT_PIN_OVERRIDES: PluginSidebarPinOverrides = {};

function migrateLegacyPinOverrides(): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (localStorage.getItem(PLUGIN_SIDEBAR_PIN_OVERRIDES_KEY) !== null) return;
    const legacy = localStorage.getItem(LEGACY_PLUGIN_SIDEBAR_PIN_OVERRIDES_KEY);
    if (legacy === null) return;
    localStorage.setItem(PLUGIN_SIDEBAR_PIN_OVERRIDES_KEY, legacy);
    localStorage.removeItem(LEGACY_PLUGIN_SIDEBAR_PIN_OVERRIDES_KEY);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

export function usePluginSidebarPinOverrides() {
  migrateLegacyPinOverrides();
  return useLocalStorage(
    PLUGIN_SIDEBAR_PIN_OVERRIDES_KEY,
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
