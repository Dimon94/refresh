import type { ServerSettings } from "@t3tools/contracts";
import { resolveMountedPlugins } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ServerSettingsService from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const PLUGIN_TOOL_PREFIX = "plugin_";
export const PLUGIN_CATALOG_PREFIX = "plugin_catalog__";

/** `plugin_<normalized id>_<tool>`: the id part of a plugin tool name, like PluginTools registers. */
export const normalizePluginId = (pluginId: string): string =>
  pluginId.toLowerCase().replace(/[^a-z0-9]/gu, "_");

export const pluginCatalogName = (pluginId: string): string =>
  `${PLUGIN_CATALOG_PREFIX}${normalizePluginId(pluginId)}`;

/** Which plugin a `plugin_*` tool or catalog entry belongs to, comparing normalized ids. */
export const pluginNameMatches = (name: string, pluginId: string): boolean =>
  name.startsWith(`${PLUGIN_TOOL_PREFIX}${normalizePluginId(pluginId)}_`) ||
  name === pluginCatalogName(pluginId);

/**
 * Resolves the plugins mounted for the MCP request's thread, fresh on each call: overrides can
 * change mid-session, and a mount edit must reach the next list or call. A thread whose shell is
 * missing or whose settings fail to read mounts nothing — mounting is opt-in, so the safe
 * fallback is closed.
 */
export const resolveThreadPluginMounts = (options: {
  readonly settings: ServerSettingsService.ServerSettingsService["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly activePluginIds: () => ReadonlyArray<string>;
}) =>
  Effect.flatMap(Effect.serviceOption(McpInvocationContext.McpInvocationContext), (context) => {
    const thread = Option.getOrUndefined(context)?.thread;
    if (thread === undefined) {
      return Effect.succeed({ mounted: new Set<string>(), shell: null });
    }
    return Effect.zip(
      options.settings.getSettings,
      options.projections.getThreadShell(thread.threadId),
    ).pipe(
      Effect.map(([settings, shell]) => ({
        mounted: new Set(
          resolveMountedPlugins(
            settings as ServerSettings,
            shell?.projectId ?? null,
            shell?.toolOverrides,
            options.activePluginIds(),
          ),
        ),
        shell,
      })),
      Effect.orElseSucceed(() => ({ mounted: new Set<string>(), shell: null })),
    );
  });
