// oxlint-disable effecttsgo/node-builtin-import -- the exposed tool names are hashed synchronously, so Effect's effectful digest doesn't fit the pure name assignment
import * as NodeCrypto from "node:crypto";

import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as McpClient from "effect/ai/McpClient";
import * as McpClientError from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import packageJson from "../../package.json" with { type: "json" };
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";
import { EXTERNAL_TOOL_PREFIX } from "./McpToolExposure.ts";

/** A fetched tool list holds this long; the call cache it feeds expires with it. */
const INDEX_TTL = Duration.minutes(10);
/** One upstream gets no longer than this to answer a tool list. */
const UPSTREAM_TIMEOUT = Duration.seconds(10);

export interface ExternalTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly server: string;
  readonly upstreamName: string;
}

export interface ExternalServerStatus {
  readonly server: string;
  readonly state: "ready" | "sign_in_required" | "unavailable";
  readonly toolCount: number;
}

const sha256Hex = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/**
 * The deterministic external name of one upstream tool: the sanitized server and tool joined
 * under the `mcp__` prefix. Past the 64-character model limit, or colliding with a name already
 * taken in this listing, it shortens with a stable content hash instead.
 */
export function externalToolName(server: string, tool: string, taken: ReadonlySet<string>): string {
  const sanitize = (part: string) => part.replace(/[^A-Za-z0-9_-]/g, "_");
  const candidate = `${EXTERNAL_TOOL_PREFIX}${sanitize(server)}__${sanitize(tool)}`;
  if (candidate.length <= 64 && !taken.has(candidate)) return candidate;
  const digest = sha256Hex(`${server}\u0000${tool}`).slice(0, 8);
  return `${candidate.slice(0, 55)}_${digest}`;
}

type Outcome<A> =
  | { readonly outcome: "ok"; readonly value: A }
  | { readonly outcome: "sign_in_required" }
  | { readonly outcome: "failed"; readonly error: McpClientError.McpClientError };

const ok = <A>(value: A): Outcome<A> => ({ outcome: "ok", value });
const signInRequired: Outcome<never> = { outcome: "sign_in_required" };
const failed = (error: McpClientError.McpClientError): Outcome<never> => ({
  outcome: "failed",
  error,
});

const isUnauthorized = (error: McpClientError.McpClientError) =>
  error.reason._tag === "HttpError" && error.reason.status === 401;

export class McpGatewayToolIndex extends Context.Service<
  McpGatewayToolIndex,
  {
    /** The tools and per-server state of a progressive-exposure session, refetching staleness. */
    readonly index: (scope: McpThreadInvocationScope) => Effect.Effect<{
      readonly tools: ReadonlyArray<ExternalTool>;
      readonly servers: ReadonlyArray<ExternalServerStatus>;
    }>;
    /**
     * What tools/list serves: every unexpired entry as-is, plus an active refetch of the
     * routes an upstream notification invalidated. A route never indexed stays untouched —
     * listing it for the first time is the tool_search path's work, not this one's.
     */
    readonly listed: (
      scope: McpThreadInvocationScope,
    ) => Effect.Effect<ReadonlyArray<ExternalTool>>;
    /** The aggregated server names current settings allow, without contacting anything. */
    readonly servers: (scope: McpThreadInvocationScope) => Effect.Effect<ReadonlyArray<string>>;
    /** Calls the upstream tool an external name stands in for, with T3's token on the last hop. */
    readonly call: (
      scope: McpThreadInvocationScope,
      name: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<McpSchema.CallToolResult, Cause.NoSuchElementError>;
  }
>()("t3/mcp/McpGatewayToolIndex") {}

interface CacheEntry {
  readonly expiresAt: number;
  readonly tools: ReadonlyArray<McpSchema.Tool>;
}

const make = Effect.gen(function* () {
  const gateway = yield* McpGateway.McpGateway;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const notices = yield* McpSignInNotices.McpSignInNotices;
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, CacheEntry>();
  /**
   * How many times each route has been invalidated. Presence means tools/list owes the
   * upstream a refetch; a fetch records the count it started under and presence drops only
   * when it finishes without another invalidation, so a notification landing mid-refetch is
   * never mistaken for the one that fetch already answers.
   */
  const dirtyEpochs = new Map<string, number>();

  /**
   * The credential generation an entry belongs to. No credential carries a version today, so
   * the access token's hash stands in: a refreshed grant can never reuse what an older token
   * listed, and listing and call resolution key on the same identity.
   */
  const identityOf = (token: string) => sha256Hex(token);

  const routeKey = (route: McpGateway.McpGatewayRoute) =>
    `${route.upstream.name}\u0000${sha256Hex(JSON.stringify(route.upstream.transport))}`;

  // Keyed past the name: a server whose transport configuration changed indexes anew, and each
  // credential generation keeps its own entry.
  const cacheKey = (route: McpGateway.McpGatewayRoute, identity: string) =>
    `${routeKey(route)}\u0000${identity}`;

  /** Forgets every entry one route holds, whichever generation they were listed under. */
  const invalidateRoute = (route: McpGateway.McpGatewayRoute) => {
    const key = routeKey(route);
    dirtyEpochs.set(key, (dirtyEpochs.get(key) ?? 0) + 1);
    const prefix = `${key}\u0000`;
    for (const entry of cache.keys()) {
      if (entry.startsWith(prefix)) cache.delete(entry);
    }
  };

  /**
   * Whether current settings still give the thread this server at the routed address. Routes are
   * recorded when a session is prepared; settings or the thread's switches may have changed since.
   */
  const stillAllowed = Effect.fn("McpGatewayToolIndex.stillAllowed")(
    function* (threadId: ThreadId, upstream: McpGateway.McpGatewayUpstream) {
      return gatewayStillAllows(
        yield* settings.getSettings,
        yield* projections.getThreadShell(threadId),
        upstream,
      );
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  /** The aggregated routes the thread may still use: active, and allowed by current settings. */
  const allowedRoutes = Effect.fn("McpGatewayToolIndex.allowedRoutes")(function* (
    scope: McpThreadInvocationScope,
  ) {
    const allowed: Array<McpGateway.McpGatewayRoute> = [];
    for (const route of yield* gateway.aggregated(scope)) {
      if (!(yield* route.active)) continue;
      if (!(yield* stillAllowed(scope.thread.threadId, route.upstream))) continue;
      allowed.push(route);
    }
    return allowed;
  });

  /**
   * The upstream's `notifications/tools/list_changed` never reaches the MCP client: its transport
   * only matches responses to requests. Every response stream is scanned instead, and one such
   * notification forgets only this route's entries, so the next index lists it anew while other
   * upstreams keep theirs.
   */
  const watchListChanged = <E, R>(
    route: McpGateway.McpGatewayRoute,
    stream: Stream.Stream<Uint8Array, E, R>,
  ): Stream.Stream<Uint8Array, E, R> => {
    const decoder = new TextDecoder();
    let pending = "";
    let data = "";
    const scan = (chunk: Uint8Array) => {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() === "") {
          // A complete SSE event: parse it, then start the next one empty.
          if (data !== "") {
            try {
              const message: unknown = JSON.parse(data);
              if (
                typeof message === "object" &&
                message !== null &&
                (message as { readonly method?: unknown }).method ===
                  "notifications/tools/list_changed"
              ) {
                invalidateRoute(route);
              }
            } catch {
              // An incomplete message is no notification; the stream keeps flowing either way.
            }
          }
          data = "";
        } else if (line.startsWith("data:")) {
          data += line.slice(5).trimStart();
        }
      }
    };
    return Stream.tap(stream, (chunk) => Effect.sync(() => scan(chunk)));
  };

  /**
   * A client connected to the upstream with T3's token, scoped to the work it runs. The
   * configured Authorization never outlives the token; the other configured headers pass through.
   */
  const withClient = <A>(
    route: McpGateway.McpGatewayRoute,
    token: string,
    work: (client: McpClient.McpClient) => Effect.Effect<A, McpClientError.McpClientError>,
  ): Effect.Effect<A, McpClientError.McpClientError> => {
    const configured = Object.fromEntries(
      Object.entries(mcpServerVariableRecord(route.upstream.transport.headers)).filter(
        ([header]) => header.toLowerCase() !== "authorization",
      ),
    );
    const watching = HttpClient.transformResponse(http, (effect) =>
      Effect.map(effect, (response) => {
        Object.defineProperty(response, "stream", {
          value: watchListChanged(route, response.stream),
        });
        return response;
      }),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const transport = yield* McpClient.http({
          url: route.upstream.transport.url,
          protocol: McpProtocol.v2025_06_18,
          headers: { ...configured, authorization: `Bearer ${token}` },
        });
        const client = yield* McpClient.make({
          name: "t3-code",
          version: packageJson.version,
        }).pipe(Effect.provideService(McpClient.Transport, transport));
        return yield* work(client);
      }),
    ).pipe(
      Effect.provideService(HttpClient.HttpClient, watching),
      // A redirect would carry the token to an address nobody configured.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record the upstream URL.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
  };

  /**
   * Runs `work` with a usable access token, refreshing once when the upstream rejects the first
   * one. `sign_in_required` means T3 holds no usable grant, and only then is the route marked;
   * any other client failure comes back as `failed` rather than in the error channel.
   */
  const withToken = Effect.fn("McpGatewayToolIndex.withToken")(function* <A>(
    route: McpGateway.McpGatewayRoute,
    work: (token: string) => Effect.Effect<A, McpClientError.McpClientError>,
  ) {
    const attempt = (token: string) =>
      work(token).pipe(
        Effect.map((value): Outcome<A> => ok(value)),
        Effect.catch((error) =>
          Effect.succeed<Outcome<A>>(isUnauthorized(error) ? signInRequired : failed(error)),
        ),
      );
    const required = Effect.sync(() => {
      route.setSignInRequired(true);
      return signInRequired;
    });
    const token = yield* oauth.accessToken(route.upstream);
    if (token === undefined) return yield* required;
    const first = yield* attempt(token);
    if (first.outcome === "ok") route.setSignInRequired(false);
    if (first.outcome !== "sign_in_required") return first;
    // The upstream may have revoked it early: refresh once, then ask for a new sign-in.
    const next = yield* oauth.accessToken(route.upstream, token);
    if (next === undefined || next === token) return yield* required;
    const second = yield* attempt(next);
    if (second.outcome === "ok") route.setSignInRequired(false);
    if (second.outcome === "sign_in_required") return yield* required;
    return second;
  });

  /**
   * The entry key each route resolves under right now: the generation of the token the local
   * store holds. A route T3 can't sign in for resolves nothing, because the call its tools are
   * for could never carry a token either.
   */
  const keysFor = Effect.fn("McpGatewayToolIndex.keysFor")(function* (
    routes: ReadonlyArray<McpGateway.McpGatewayRoute>,
  ) {
    const keyed: Array<{ readonly route: McpGateway.McpGatewayRoute; readonly key: string }> = [];
    for (const route of routes) {
      const token = yield* oauth.accessToken(route.upstream);
      if (token === undefined) continue;
      keyed.push({ route, key: cacheKey(route, identityOf(token)) });
    }
    return keyed;
  });

  /**
   * The externally named tools of the unexpired entries alone, assigned deterministically: routes
   * in server order, each upstream's tools in its own order, sharing one `taken` set.
   */
  const resolveExposed = (
    keyed: ReadonlyArray<{ readonly route: McpGateway.McpGatewayRoute; readonly key: string }>,
    now: number,
  ): Array<{
    readonly external: ExternalTool;
    readonly route: McpGateway.McpGatewayRoute;
    readonly tool: McpSchema.Tool;
  }> => {
    const taken = new Set<string>();
    const exposed: Array<{
      readonly external: ExternalTool;
      readonly route: McpGateway.McpGatewayRoute;
      readonly tool: McpSchema.Tool;
    }> = [];
    for (const { route, key } of keyed) {
      const entry = cache.get(key);
      if (entry === undefined || now >= entry.expiresAt) continue;
      for (const tool of entry.tools) {
        const name = externalToolName(route.upstream.name, tool.name, taken);
        taken.add(name);
        exposed.push({
          external: {
            name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
            server: route.upstream.name,
            upstreamName: tool.name,
          },
          route,
          tool,
        });
      }
    }
    return exposed;
  };

  /** One server's listing, isolated so its failure never costs the others their tools. */
  const fetchOne = Effect.fn("McpGatewayToolIndex.fetchOne")(function* (
    route: McpGateway.McpGatewayRoute,
  ) {
    const outcome = yield* withToken(route, (token) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const key = cacheKey(route, identityOf(token));
        const entry = cache.get(key);
        // A dirty entry is suspect even inside its TTL: it may predate a change the
        // notification mid-fetch announced, so warmth alone never answers for it.
        if (entry !== undefined && now < entry.expiresAt && !dirtyEpochs.has(routeKey(route))) {
          return entry;
        }
        // Connect, initialize and list count as one upstream operation against one deadline.
        const fetching = withClient(route, token, (client) =>
          Effect.gen(function* () {
            const tools = yield* client.listTools();
            const fresh: CacheEntry = {
              expiresAt: (yield* Clock.currentTimeMillis) + Duration.toMillis(INDEX_TTL),
              tools,
            };
            cache.set(key, fresh);
            return fresh;
          }),
        );
        const epoch = dirtyEpochs.get(routeKey(route)) ?? 0;
        const done = yield* fetching.pipe(
          Effect.timeoutOrElse({
            duration: UPSTREAM_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new McpClientError.McpClientError({
                  reason: new McpClientError.TimeoutError({
                    operation: "initialize and tools/list",
                  }),
                }),
              ),
          }),
        );
        if ((dirtyEpochs.get(routeKey(route)) ?? 0) === epoch) dirtyEpochs.delete(routeKey(route));
        return done;
      }),
    );
    return { route, outcome };
  });

  const index = Effect.fn("McpGatewayToolIndex.index")(function* (scope: McpThreadInvocationScope) {
    const routes = yield* allowedRoutes(scope);
    const fetched = yield* Effect.forEach(routes, (route) => fetchOne(route), {
      concurrency: 4,
    });
    const taken = new Set<string>();
    const tools: Array<ExternalTool> = [];
    const servers: Array<ExternalServerStatus> = [];
    for (const { route, outcome } of fetched) {
      if (outcome.outcome !== "ok") {
        servers.push({
          server: route.upstream.name,
          state: outcome.outcome === "sign_in_required" ? "sign_in_required" : "unavailable",
          toolCount: 0,
        });
        continue;
      }
      servers.push({
        server: route.upstream.name,
        state: "ready",
        toolCount: outcome.value.tools.length,
      });
      for (const tool of outcome.value.tools) {
        const name = externalToolName(route.upstream.name, tool.name, taken);
        taken.add(name);
        tools.push({
          name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
          server: route.upstream.name,
          upstreamName: tool.name,
        });
      }
    }
    return { tools, servers };
  });

  const listed = Effect.fn("McpGatewayToolIndex.listed")(function* (
    scope: McpThreadInvocationScope,
  ) {
    const routes = yield* allowedRoutes(scope);
    const keyed = yield* keysFor(routes);
    const invalidated = keyed.filter(({ route }) => dirtyEpochs.has(routeKey(route)));
    yield* Effect.forEach(invalidated, ({ route }) => fetchOne(route), { concurrency: 4 });
    const now = yield* Clock.currentTimeMillis;
    return resolveExposed(keyed, now).map(({ external }) => external);
  });

  const servers = Effect.fn("McpGatewayToolIndex.servers")(function* (
    scope: McpThreadInvocationScope,
  ) {
    return (yield* allowedRoutes(scope)).map((route) => route.upstream.name);
  });

  const call = Effect.fn("McpGatewayToolIndex.call")(function* (
    scope: McpThreadInvocationScope,
    name: string,
    args: Record<string, unknown>,
  ) {
    const lookup = Effect.gen(function* () {
      const routes = yield* allowedRoutes(scope);
      const keyed = yield* keysFor(routes);
      const now = yield* Clock.currentTimeMillis;
      return resolveExposed(keyed, now).find((exposed) => exposed.external.name === name);
    });
    let resolved = yield* lookup;
    if (resolved === undefined) {
      yield* index(scope);
      resolved = yield* lookup;
    }
    if (resolved === undefined) return yield* new Cause.NoSuchElementError();
    const { route, tool } = resolved;

    const work = withToken(route, (token) =>
      withClient(route, token, (client) => client.callTool({ tool, arguments: args })),
    );
    // The route ending mid-call — revoked, replaced, or settings changed — answers as gone.
    const raced = yield* Effect.raceFirst(
      work.pipe(Effect.map((outcome) => ({ outcome }))),
      route.ended.pipe(Effect.as(undefined)),
    );
    if (raced === undefined) return yield* new Cause.NoSuchElementError();
    const outcome = raced.outcome;
    if (outcome.outcome === "ok") return outcome.value;
    if (outcome.outcome === "sign_in_required") {
      yield* notices.announce(scope.thread.threadId, route.upstream.name);
      return new McpSchema.CallToolResult({
        isError: true,
        content: [
          { type: "text", text: `Sign in to ${route.upstream.name} in Refresh, then try again.` },
        ],
      });
    }
    // The upstream's tool list may have changed with whatever broke here.
    invalidateRoute(route);
    yield* Effect.logWarning("mcp-gateway.index-call-failed", {
      threadId: scope.thread.threadId,
      server: route.upstream.name,
      reason: outcome.error.reason._tag,
    });
    return new McpSchema.CallToolResult({
      isError: true,
      content: [
        { type: "text", text: `${route.upstream.name} couldn't be reached or rejected the call.` },
      ],
    });
  });

  return McpGatewayToolIndex.of({ index, listed, servers, call });
});

export const layer = Layer.effect(McpGatewayToolIndex, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
