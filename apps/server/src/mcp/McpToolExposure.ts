import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { PLUGIN_CATALOG_PREFIX, normalizePluginId } from "./pluginMounts.ts";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";
/** Gateway-routed upstream tools T3 serves itself, as `mcp__<server>__<tool>`. */
export const EXTERNAL_TOOL_PREFIX = "mcp__";
/** The one tools/list entry standing in for every external MCP server a session reaches. */
export const EXTERNAL_CATALOG_TOOL = "mcp_catalog";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

// Listed because output requests name it: an agent with its own `tool_search` only finds listed tools.
const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  ...DIRECT_TOOLS,
  TOOL_CALL,
  "t3_submit_output",
]);

const BOT_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "refresh_bots",
  "bot_todo_upsert",
  "bot_todo_complete",
  "bot_todo_list",
  "t3_project_list",
  "t3_thread_list",
  "t3_thread_launch",
  "t3_thread_read",
  "t3_thread_send",
]);

const MAX_RESULTS = 10;
const MAX_SCOPE_RESULTS = 25;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ToolSearchResult {
  readonly tools: ReadonlyArray<ListedTool>;
  /** Present when more tools matched than the caps let through. */
  readonly notice?: string;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
  readonly pluginId?: string;
  readonly pluginTitle?: string;
  readonly server?: string;
}

export interface SearchOptions {
  readonly mode?: McpToolExposureMode | undefined;
  /** Browse one plugin's mounted tools instead of keyword matching: `plugin:<id>`. */
  readonly scope?: string | undefined;
  /**
   * Per-request mount gate by exact plugin id: plugin tools whose id is absent are
   * invisible to the search, so an unmounted plugin is undiscoverable as well as
   * unlisted and uncallable. Exact ids, never name prefixes — `venture` mounting must
   * not leak `venture-os` tools.
   */
  readonly mountedPluginIds?: ReadonlySet<string> | undefined;
  /**
   * The thread's indexed external MCP tools, already gated to its routes; searched
   * alongside the static set.
   */
  readonly externalTools?: ReadonlyArray<SearchableTool> | undefined;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: SearchOptions,
    ) => Effect.Effect<ToolSearchResult>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
      isBot?: boolean,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (tool: SearchableTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  const pluginId = tool.pluginId?.toLowerCase();
  const normalizedPluginId =
    tool.pluginId === undefined ? undefined : normalizePluginId(tool.pluginId);
  const pluginTitle = tool.pluginTitle?.toLowerCase();
  const server = tool.server?.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (
      (pluginId !== undefined && (pluginId === term || normalizedPluginId === term)) ||
      server === term
    ) {
      total += 6;
    } else if (
      (pluginId !== undefined &&
        (pluginId.includes(term) || normalizedPluginId?.includes(term) === true)) ||
      server?.includes(term) === true
    ) {
      total += 4;
    } else if (pluginTitle !== undefined && pluginTitle.includes(term)) total += 2;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

/**
 * Search terms: ASCII word tokens plus contiguous CJK runs. Splitting per character
 * drowned hits in noise; a run must appear verbatim, so "域名" matches "域名注册查询"
 * while single characters alone never score.
 */
const tokenize = (query: string): Array<string> => {
  const lower = query.toLowerCase();
  const ascii = lower.split(/[^a-z0-9_㐀-䶿一-鿿豈-﫿]+/u).filter(Boolean);
  const terms: Array<string> = [];
  for (const token of ascii) {
    if (/^[a-z0-9_]+$/u.test(token)) {
      terms.push(token);
      continue;
    }
    const runs = token.match(/[㐀-䶿一-鿿豈-﫿]+/gu) ?? [];
    for (const run of runs) {
      if (run.length >= 2) terms.push(run);
    }
    const remainder = token.replace(/[㐀-䶿一-鿿豈-﫿]+/gu, "");
    if (/^[a-z0-9_]+$/u.test(remainder) && remainder.length > 0) terms.push(remainder);
  }
  return terms;
};

const startsWithTerm = (tool: Pick<SearchableTool, "name">, terms: ReadonlyArray<string>) =>
  terms.some((term) => tool.name.toLowerCase().startsWith(term));

const searchResult = (tools: ReadonlyArray<ListedTool>, matched: number): ToolSearchResult => {
  const omitted = matched - tools.length;
  if (omitted === 0) return { tools };
  return {
    tools,
    notice: `More tools matched than shown (${omitted} omitted). Search a more specific name.`,
  };
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const proxyResults = (found: ReadonlyArray<SearchableTool>): Array<ListedTool> => {
  const results: Array<ListedTool> = [];
  for (const tool of found) {
    const withSchema: ListedTool = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
    if (utf8Bytes({ tools: [...results, withSchema] }) <= MAX_PROXY_SCHEMA_BYTES) {
      results.push(withSchema);
      continue;
    }
    const compact: ListedTool = { name: tool.name, description: tool.description };
    if (utf8Bytes({ tools: [...results, compact] }) <= MAX_PROXY_SCHEMA_BYTES) {
      results.push(compact);
      continue;
    }
    if (results.length === 0) {
      results.push({
        name: tool.name,
        description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
      });
    }
    break;
  }
  return results;
};

const scopedPluginId = (scope: string): string | undefined => {
  const trimmed = scope.trim();
  if (!trimmed.startsWith("plugin:")) return undefined;
  const id = trimmed.slice("plugin:".length);
  return id.length > 0 ? id : undefined;
};

const MAX_CATALOG_SERVERS = 8;
export const MAX_CATALOG_DESCRIPTION_BYTES = 600;

/**
 * The single tools/list entry standing in for a session's external MCP servers. O(1) size:
 * names are truncated and dropped from the tail until the description fits the byte budget,
 * no matter how many servers the session reaches.
 */
export const externalCatalogEntry = (
  servers: ReadonlyArray<string>,
): { readonly name: string; readonly description: string; readonly inputSchema: unknown } => {
  const names = servers.map((server) => server.slice(0, 40));
  const more =
    servers.length > MAX_CATALOG_SERVERS ? ` … +${servers.length - MAX_CATALOG_SERVERS} more` : "";
  const describe = (shown: string) =>
    `External MCP servers you can reach through tool_search: ${shown}${more}. Browse with tool_search scope "mcp" for all servers or "mcp:<server>" for one server's tools.`;
  let shown = names.slice(0, MAX_CATALOG_SERVERS).join(", ");
  while (
    names.length > 0 &&
    Buffer.byteLength(describe(shown), "utf8") > MAX_CATALOG_DESCRIPTION_BYTES
  ) {
    names.pop();
    shown = names.join(", ");
  }
  return {
    name: EXTERNAL_CATALOG_TOOL,
    description: describe(shown),
    inputSchema: { type: "object", properties: {} },
  };
};

type SearchableToolsSource =
  | ReadonlyArray<SearchableTool>
  | Effect.Effect<ReadonlyArray<SearchableTool>>
  | (() => ReadonlyArray<SearchableTool> | Effect.Effect<ReadonlyArray<SearchableTool>>);

export const make = (
  tools: SearchableToolsSource,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const readTools = Effect.suspend(() => {
    const value = typeof tools === "function" ? tools() : tools;
    return Effect.isEffect(value) ? value : Effect.succeed(value);
  });
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const visible = [
        ...(yield* readTools).filter(
          (tool) =>
            tool.name !== TOOL_SEARCH &&
            tool.name !== TOOL_CALL &&
            !tool.name.startsWith(PLUGIN_CATALOG_PREFIX) &&
            (tool.isEnabled === undefined || tool.isEnabled()) &&
            (tool.pluginId === undefined ||
              options?.mountedPluginIds === undefined ||
              options.mountedPluginIds.has(tool.pluginId)),
        ),
        ...(options?.externalTools ?? []),
      ].filter((tool) => tool.name !== EXTERNAL_CATALOG_TOOL);
      const trimmedScope = options?.scope?.trim();
      if (trimmedScope === "mcp") {
        const counts = new Map<string, number>();
        for (const tool of visible) {
          if (tool.server !== undefined) {
            counts.set(tool.server, (counts.get(tool.server) ?? 0) + 1);
          }
        }
        const servers = [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return searchResult(
          servers.slice(0, MAX_SCOPE_RESULTS).map(([server, count]) => ({
            name: `mcp:${server}`,
            description: `${count} tools. Browse with tool_search scope "mcp:${server}".`,
          })),
          servers.length,
        );
      }
      const scopeServer =
        trimmedScope !== undefined && trimmedScope.startsWith("mcp:")
          ? trimmedScope.slice("mcp:".length)
          : undefined;
      const scopeId = options?.scope === undefined ? undefined : scopedPluginId(options.scope);
      let found: ReadonlyArray<SearchableTool>;
      let matched: number;
      if (scopeServer !== undefined && scopeServer.length > 0) {
        const scoped = visible.filter((tool) => tool.server === scopeServer);
        found = scoped.slice(0, MAX_SCOPE_RESULTS);
        matched = scoped.length;
      } else if (scopeId !== undefined) {
        const scoped = visible.filter((tool) => tool.pluginId === scopeId);
        found = scoped.slice(0, MAX_SCOPE_RESULTS);
        matched = scoped.length;
      } else {
        const terms = tokenize(query);
        if (
          options?.mode === "deferred-proxy" &&
          terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
        ) {
          terms.push("schedule_task");
        }
        const matches = visible
          .map((tool) => ({
            tool,
            score: score(tool, terms),
            prefixed: startsWithTerm(tool, terms),
          }))
          .filter((match) => match.score > 0)
          .sort((a, b) => b.score - a.score || Number(b.prefixed) - Number(a.prefixed));
        found = matches.slice(0, MAX_RESULTS).map((match) => match.tool);
        matched = matches.length;
      }
      if (options?.mode === "deferred-proxy") {
        return searchResult(proxyResults(found), matched);
      }
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return searchResult(
        found.map(({ name, description }) => ({ name, description })),
        matched,
      );
    }),
    isListed: (providerSessionId, tool, mode = "deferred", isBot = false) =>
      tool === EXTERNAL_CATALOG_TOOL ||
      tool.startsWith(PLUGIN_CATALOG_PREFIX) ||
      (isBot && BOT_DIRECT_TOOLS.has(tool)) ||
      (mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true),
  });
};
