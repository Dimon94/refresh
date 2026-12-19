import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as PluginTools from "../../../plugins/tools/PluginTools.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpGatewayToolIndex from "../../McpGatewayToolIndex.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { resolveThreadPluginMounts } from "../../pluginMounts.ts";
import { ToolSearchToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ToolSearchToolkit, {
  tool_search: McpToolAccess.readsAsCaller(({ query, scope }) =>
    Effect.gen(function* () {
      const caller = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((current) =>
          McpInvocationContext.requireThreadScope(current, "tool_search"),
        ),
      );
      const exposure = yield* McpToolExposure.McpToolExposure;
      const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
      const plugins = yield* Effect.serviceOption(PluginTools.PluginTools);
      // With no way to resolve the thread's mounts the gate closes: every plugin tool
      // stays undiscoverable rather than leaking through a half-wired server.
      const mounted =
        settings._tag === "Some" && projections._tag === "Some"
          ? (yield* resolveThreadPluginMounts({
              settings: settings.value,
              projections: projections.value,
              activePluginIds: () =>
                plugins._tag === "Some"
                  ? [
                      ...new Set(
                        Array.from(
                          Ref.getUnsafe(plugins.value.registry).values(),
                          (entry) => entry.pluginId,
                        ),
                      ),
                    ]
                  : [],
            })).mounted
          : new Set<string>();
      const indexOption = yield* Effect.serviceOption(McpGatewayToolIndex.McpGatewayToolIndex);
      const externalTools =
        indexOption._tag === "Some"
          ? (yield* indexOption.value.index(caller)).tools.map(
              ({ name, description, inputSchema, server }) => ({
                name,
                description,
                inputSchema,
                server,
              }),
            )
          : [];
      // Plugin tools answer only to their mounts: an unmounted plugin is undiscoverable
      // here, invisible in tools/list, and uncallable in tools/call and tool_call alike.
      return {
        tools: yield* exposure.search(caller.thread.providerSessionId, query, {
          mode: caller.toolExposure,
          ...(scope !== undefined ? { scope } : {}),
          mountedPluginIds: mounted,
          externalTools,
        }),
      };
    }),
  ),
});
