// oxlint-disable effecttsgo/node-builtin-import -- the upstream MCP server is a plain node:http server the gateway reaches over a real socket
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpGatewayHttp from "./McpGatewayHttp.ts";
import * as McpGatewayToolIndex from "./McpGatewayToolIndex.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { connectStdio, makeStdioRoute } from "./StdioMcp.ts";
import { spawnNative } from "../process/launchedChild.ts";
import { agentTools } from "./resolveAgentTools.ts";

// Live clock throughout: the sign-in's expiry and the handler's refresh check must agree.

interface UpstreamHit {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

/**
 * An OAuth-protected MCP server: JSON for most methods, SSE for tools/call. A call to the tool
 * `slow` sends one event and holds the stream until released or the caller goes away.
 */
const mockUpstream = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly base: string;
        readonly hits: Array<UpstreamHit>;
        /** Access tokens /mcp refuses as if the upstream revoked them. */
        readonly refused: Set<string>;
        /** Mutable behavior switches: stalls, gates, failures and listings per path. */
        readonly behavior: {
          readonly stallInitializePaths: Set<string>;
          readonly stallToolsListPaths: Set<string>;
          readonly gateInitializePaths: Set<string>;
          readonly brokenPaths: Set<string>;
          readonly listedToolNames: Map<string, Array<string>>;
        };
        /** Concurrent MCP posts in flight, and the most observed at once. */
        readonly stats: { inflight: number; maxInflight: number };
        /** Initialize requests that arrived per gated path while their responses are held. */
        readonly initArrivals: Map<string, number>;
        /** Resolves when the given number of distinct gated paths have been reached. */
        readonly arrivedAt: (count: number) => Promise<void>;
        /** Answers every initialize the gate currently holds. */
        readonly releaseGated: () => void;
        /** Resolves when a held stream's caller disconnects. */
        readonly heldClosed: Promise<void>;
        /** Resolves when a stalled call reached the upstream. */
        readonly stallArrived: Promise<void>;
        readonly releaseHeld: () => void;
        readonly close: () => void;
      }>((resolve) => {
        const hits: Array<UpstreamHit> = [];
        const refused = new Set<string>();
        const behavior = {
          stallInitializePaths: new Set<string>(),
          stallToolsListPaths: new Set<string>(),
          gateInitializePaths: new Set<string>(),
          brokenPaths: new Set<string>(),
          /** Tool names one path answers for tools/list, replacing the `echo` default. */
          listedToolNames: new Map<string, Array<string>>(),
        };
        const stats = { inflight: 0, maxInflight: 0 };
        const initArrivals = new Map<string, number>();
        const gated: Array<{ readonly response: NodeHttp.ServerResponse; readonly id: number }> =
          [];
        const watch: { count: number; done: () => void } = { count: 0, done: () => undefined };
        const noteArrival = (path: string) => {
          initArrivals.set(path, (initArrivals.get(path) ?? 0) + 1);
          if (initArrivals.size === watch.count) watch.done();
        };
        const arrivedAt = (count: number) =>
          new Promise<void>((done) => {
            watch.count = count;
            watch.done = done;
            if (initArrivals.size >= count) done();
          });
        let held: NodeHttp.ServerResponse | undefined;
        const stalled: Array<NodeHttp.ServerResponse> = [];
        let markClosed: () => void = () => undefined;
        const heldClosed = new Promise<void>((done) => (markClosed = done));
        let markStalled: () => void = () => undefined;
        const stallArrived = new Promise<void>((done) => (markStalled = done));
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const json = (status: number, value: unknown, headers = {}) => {
              response.writeHead(status, { "content-type": "application/json", ...headers });
              response.end(JSON.stringify(value));
            };
            const path = (request.url ?? "").split("?")[0] ?? "";
            if (path.startsWith("/.well-known/oauth-protected-resource")) {
              const resource = path.slice("/.well-known/oauth-protected-resource".length) || "/mcp";
              return json(200, { resource: `${base}${resource}`, authorization_servers: [base] });
            }
            if (path === "/.well-known/oauth-authorization-server") {
              return json(200, {
                issuer: base,
                authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`,
                registration_endpoint: `${base}/register`,
              });
            }
            if (path === "/register") return json(201, { client_id: "registered" });
            if (path === "/token") {
              const form = new URLSearchParams(body);
              return form.get("grant_type") === "refresh_token"
                ? json(200, { access_token: "second", expires_in: 3600 })
                : json(200, { access_token: "first", expires_in: 3600, refresh_token: "r" });
            }
            hits.push({ path, headers: request.headers, body });
            // A closing MCP client ends its session with a bodiless DELETE.
            if (request.method === "DELETE") {
              response.writeHead(200);
              return response.end();
            }
            if (path === "/moved") {
              response.writeHead(302, { location: `${base}/elsewhere` });
              return response.end();
            }
            if (!path.startsWith("/mcp")) return json(404, {});
            const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
            if (refused.has(token)) {
              return json(
                401,
                { error: "invalid_token" },
                {
                  "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
                },
              );
            }
            stats.inflight += 1;
            stats.maxInflight = Math.max(stats.maxInflight, stats.inflight);
            response.on("close", () => (stats.inflight -= 1));
            if (behavior.brokenPaths.has(path)) return json(500, {});
            const message = JSON.parse(body) as {
              id?: number;
              method: string;
              params?: {
                name?: string;
                protocolVersion?: string;
                arguments?: { listChanged?: boolean };
              };
            };
            if (message.method === "initialize" && behavior.stallInitializePaths.has(path)) {
              // Answers nothing: the caller's deadline is what ends this.
              stalled.push(response);
              return;
            }
            if (message.method === "initialize" && behavior.gateInitializePaths.has(path)) {
              // Held until released: the arrival, not the clock, is the observable milestone.
              noteArrival(path);
              gated.push({ response, id: message.id ?? 0 });
              return;
            }
            if (message.id === undefined) {
              response.writeHead(202);
              return response.end();
            }
            const event = (value: unknown) => `event: message\ndata: ${JSON.stringify(value)}\n\n`;
            if (message.method === "tools/call" && message.params?.name === "stall") {
              // Answers nothing until the caller goes away.
              held = response;
              markStalled();
              response.on("close", () => markClosed());
              return;
            }
            if (message.method === "tools/call") {
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.write(
                event({
                  jsonrpc: "2.0",
                  method: "notifications/progress",
                  params: { progress: 1 },
                }),
              );
              if (message.params?.arguments?.listChanged === true) {
                response.write(
                  event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }),
                );
              }
              if (message.params?.name === "slow") {
                held = response;
                response.on("close", () => markClosed());
                return;
              }
              response.end(
                event({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { content: [{ type: "text", text: "done" }] },
                }),
              );
              return;
            }
            if (message.method === "tools/list") {
              if (behavior.stallToolsListPaths.has(path)) {
                stalled.push(response);
                return;
              }
              const names = behavior.listedToolNames.get(path) ?? ["echo"];
              return json(200, {
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  tools: names.map((name) => ({
                    name,
                    description: "Echo the given text back.",
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  })),
                },
              });
            }
            return json(
              200,
              {
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "mock-logs", version: "1.0.0" },
                },
              },
              { "mcp-session-id": "upstream-session", "set-cookie": "upstream=1" },
            );
          });
        });
        server.listen(0, "127.0.0.1", () =>
          resolve({
            base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
            hits,
            refused,
            behavior,
            stats,
            heldClosed,
            stallArrived,
            initArrivals,
            arrivedAt,
            releaseGated: () => {
              // One gate round: later initializes on these paths answer directly.
              behavior.gateInitializePaths.clear();
              for (const { response, id } of gated.splice(0)) {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      protocolVersion: "2025-06-18",
                      capabilities: { tools: {} },
                      serverInfo: { name: "mock", version: "0" },
                    },
                  }),
                );
              }
            },
            releaseHeld: () => held?.end(),
            close: () => {
              held?.destroy();
              for (const response of stalled) response.destroy();
              for (const { response } of gated) response.destroy();
              server.close();
            },
          }),
        );
      }),
  ),
  (server) => Effect.sync(server.close),
);

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const threadAntigravity = ThreadId.make("thread-antigravity");
const claude = ProviderInstanceId.make("claudeAgent");
const antigravity = ProviderInstanceId.make("antigravity");

const scopeOf = (
  threadId: ThreadId,
  providerSessionId: string,
  providerInstanceId = claude,
): McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("environment:gateway-test"),
  requestNamespace: providerSessionId,
  thread: { threadId, providerSessionId, providerInstanceId },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 0,
});

/** Session bearers as the registry would resolve them. */
const sessions = new Map<string, McpThreadInvocationScope>([
  ["session-a", scopeOf(threadA, "credential-a")],
  ["session-b", scopeOf(threadB, "credential-b")],
  ["session-antigravity", scopeOf(threadAntigravity, "credential-antigravity", antigravity)],
  // Still resolves, but thread A has since been given credential-a.
  ["session-a-old", scopeOf(threadA, "credential-a-old")],
]);

const registry = Layer.succeed(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.McpSessionRegistry.of({
    issue: () => Effect.die("unused"),
    resolve: (token) => Effect.succeed(sessions.get(token)),
    touch: () => Effect.void,
    revokeProviderSession: () => Effect.void,
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  }),
);

const makeShared = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerEventSink = EventSink.layer.pipe(Layer.provideMerge(layerStores));
  return Layer.mergeAll(
    McpGateway.layer.pipe(
      Layer.provideMerge(McpClientOAuth.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-gateway-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
    layerEventSink,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  );
};

const seedThreads = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make("project:gateway-test");
  const modelSelection = { instanceId: claude, model: "claude-test" };
  const threadCreated = (threadId: ThreadId, providerInstanceId = claude) => ({
    id: EventId.make(`event:create:${threadId}`),
    type: "thread.created" as const,
    threadId,
    occurredAt: now,
    payload: {
      id: threadId,
      projectId,
      title: threadId,
      providerInstanceId,
      modelSelection: { ...modelSelection, instanceId: providerInstanceId },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* sink.write({
    commandId: CommandId.make("command:seed:gateway-threads"),
    events: [
      threadCreated(threadA),
      threadCreated(threadB),
      threadCreated(threadAntigravity, antigravity),
      {
        id: EventId.make("event:run:thread-a"),
        type: "run.updated",
        threadId: threadA,
        runId: RunId.make("run-a"),
        providerInstanceId: claude,
        driver: ProviderDriverKind.make("claudeAgent"),
        occurredAt: now,
        payload: {
          id: RunId.make("run-a"),
          threadId: threadA,
          ordinal: 1,
          providerInstanceId: claude,
          modelSelection,
          providerThreadId: ProviderThreadId.make("provider-thread-a"),
          userMessageId: MessageId.make("message:thread-a"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
});

/** The relay as settings currently configure it: these servers. */
const handlerFor = (
  services: Context.Context<
    | McpGateway.McpGateway
    | McpClientOAuth.McpClientOAuth
    | ProjectionStore.ProjectionStoreV2
    | EventSink.EventSinkV2
    | IdAllocator.IdAllocatorV2
  >,
  options: { readonly servers: ReadonlyArray<ResolvedMcpServer> },
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const layerServices = Layer.succeedContext(services);
      return HttpRouter.toWebHandler(
        McpGatewayHttp.layer.pipe(
          Layer.provide(layerServices),
          Layer.provide(registry),
          Layer.provide(McpSignInNotices.layer.pipe(Layer.provide(layerServices))),
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              mcpServers: Object.fromEntries(
                options.servers.map((server) => [
                  server.name,
                  { enabled: true, transport: server.transport },
                ]),
              ),
            }),
          ),
        ),
        { disableLogger: true },
      );
    }),
    ({ dispose }) => Effect.promise(dispose),
  );

/** The tool index as settings currently configure it, built over the test's own services. */
const toolIndexFor = (
  services: Context.Context<
    | McpGateway.McpGateway
    | McpClientOAuth.McpClientOAuth
    | ProjectionStore.ProjectionStoreV2
    | EventSink.EventSinkV2
    | IdAllocator.IdAllocatorV2
  >,
  servers: ReadonlyArray<ResolvedMcpServer>,
) => {
  const layerServices = Layer.succeedContext(services);
  const deps = Layer.mergeAll(
    layerServices,
    ServerSettings.ServerSettingsService.layerTest({
      mcpServers: Object.fromEntries(
        servers.map((server) => [server.name, { enabled: true, transport: server.transport }]),
      ),
    }),
    McpSignInNotices.layer.pipe(Layer.provide(layerServices)),
  );
  return Layer.build(McpGatewayToolIndex.layer.pipe(Layer.provide(deps))).pipe(
    Effect.map((built) => Context.get(built, McpGatewayToolIndex.McpGatewayToolIndex)),
  );
};

const rpc = (method: string, id = 1, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

/** The resolved server of this name; setup signs its OAuth servers into the same services. */
const upstreamServer = (servers: ReadonlyArray<ResolvedMcpServer>, name: string) => {
  const server = servers.find((candidate) => candidate.name === name);
  if (server === undefined) throw new Error(`missing server ${name}`);
  return server;
};

const signIn = Effect.fn("signIn")(function* (server: ResolvedMcpServer) {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const approved = new URL((yield* oauth.start(server)).authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "c");
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  yield* oauth.complete(server, callback.toString());
});

const setup = Effect.gen(function* () {
  const upstream = yield* mockUpstream;
  const services = yield* Layer.build(makeShared());
  yield* seedThreads.pipe(Effect.provide(services));
  const logs: ResolvedMcpServer = {
    name: "logs",
    transport: {
      type: "http",
      url: `${upstream.base}/mcp`,
      headers: [{ name: "X-Team", value: "core", sensitive: false }],
      oauth: { clientId: "registered", clientSecret: { value: "client-secret", sensitive: true } },
    },
  };
  const unsigned: ResolvedMcpServer = {
    name: "docs",
    transport: { type: "http", url: `${upstream.base}/mcp`, headers: [] },
  };
  const local: ResolvedMcpServer = {
    name: "files",
    transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
  };
  yield* signIn(logs).pipe(Effect.provide(services));
  const gateway = Context.get(services, McpGateway.McpGateway);
  const servers = [unsigned, local, logs];
  const route = (enabled = true, toolExposure?: boolean) =>
    gateway.route({
      enabled,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      toolExposure,
      tools: agentTools(servers, []),
    });
  return { upstream, services, gateway, route, logs, servers };
});

const call = (
  handler: (request: Request) => Promise<Response>,
  path: string,
  init: {
    readonly bearer?: string;
    readonly body?: string | ReadableStream<Uint8Array>;
    readonly headers?: object;
    readonly signal?: AbortSignal;
  } = {},
) =>
  Effect.promise(() =>
    handler(
      new Request(`http://t3.local${path}`, {
        method: "POST",
        body: init.body ?? rpc("initialize"),
        // A streamed body has no Content-Length, which is what the size cap must not rely on.
        ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(init.bearer === undefined ? {} : { authorization: `Bearer ${init.bearer}` }),
          ...init.headers,
        },
      } as RequestInit),
    ),
  );

/** Opens a held tools/call stream and returns its reader once the first event arrived. */
const openHeldStream = Effect.fn("openHeldStream")(function* (
  handler: (request: Request) => Promise<Response>,
  signal?: AbortSignal,
) {
  const response = yield* call(handler, "/mcp/up/logs", {
    bearer: "session-a",
    body: rpc("tools/call", 3, { name: "slow" }),
    headers: { "mcp-session-id": "upstream-session" },
    ...(signal === undefined ? {} : { signal }),
  });
  const reader = response.body!.getReader();
  const first = yield* Effect.promise(() => reader.read());
  return { reader, first: new TextDecoder().decode(first.value) };
});

it.live("points every agent at the gateway while it is on", () =>
  Effect.gen(function* () {
    const { route, upstream, gateway } = yield* setup;
    {
      const tools = yield* route();
      const routed = tools.servers.find((server) => server.name === "logs");
      assert.deepStrictEqual(routed?.transport, {
        type: "http",
        url: "http://127.0.0.1:3773/mcp/up/logs",
        headers: [{ name: "Authorization", value: "Bearer session-a", sensitive: true }],
      });
      // Provider config never sees the upstream's address, token, client secret or headers.
      const config = JSON.stringify(routed);
      for (const secret of ["first", "client-secret", upstream.base, "X-Team"]) {
        assert.notInclude(config, secret);
      }
      // Servers T3 holds no sign-in for keep their own; stdio servers stay direct.
      const docs = tools.servers.find((server) => server.name === "docs")?.transport;
      assert.strictEqual(docs?.type === "http" ? docs.url : undefined, `${upstream.base}/mcp`);
      assert.strictEqual(
        tools.servers.find((server) => server.name === "files")?.transport.type,
        "stdio",
      );
    }
    // A server T3 hasn't signed in to keeps its client, but never the secret from settings.
    const unrouted = yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadB,
      credentialId: "credential-b",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-b",
      tools: agentTools(
        [
          {
            name: "mail",
            transport: {
              type: "http",
              url: `${upstream.base}/mcp`,
              headers: [],
              oauth: { clientId: "mine", clientSecret: { value: "mail-secret", sensitive: true } },
            },
          },
        ],
        [],
      ),
    });
    assert.notInclude(JSON.stringify(unrouted), "mail-secret");
    // Nor one T3 can't relay at all, such as plain HTTP off this machine.
    const unrelayable = yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadB,
      credentialId: "credential-b",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-b",
      tools: agentTools(
        [
          {
            name: "plain",
            transport: {
              type: "http",
              url: "http://mcp.example/mcp",
              headers: [],
              oauth: { clientId: "mine", clientSecret: { value: "plain-secret", sensitive: true } },
            },
          },
        ],
        [],
      ),
    });
    assert.notInclude(JSON.stringify(unrelayable), "plain-secret");
    assert.include(JSON.stringify(unrouted), '"clientId":"mine"');
    assert.include(JSON.stringify(yield* route(false)), upstream.base);
  }).pipe(Effect.scoped),
);

it.live("relays a routed session to its upstream with T3's token added only there", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });

    const initialized = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      headers: { cookie: "t3=session", "mcp-protocol-version": "2025-06-18" },
    });
    assert.strictEqual(initialized.status, 200);
    assert.strictEqual(initialized.headers.get("mcp-session-id"), "upstream-session");
    assert.isNull(initialized.headers.get("set-cookie"));
    const [hit] = upstream.hits;
    assert.strictEqual(hit?.headers.authorization, "Bearer first");
    assert.strictEqual(hit?.headers["x-team"], "core");
    assert.strictEqual(hit?.headers["mcp-protocol-version"], "2025-06-18");
    assert.isUndefined(hit?.headers.cookie);
    assert.notInclude(JSON.stringify(upstream.hits), "session-a");

    // Streams pass through verbatim, notifications included.
    const called = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 2),
      headers: { "mcp-session-id": "upstream-session" },
    });
    assert.strictEqual(called.headers.get("content-type"), "text/event-stream");
    const events = yield* Effect.promise(() => called.text());
    assert.include(events, "notifications/progress");
    assert.include(events, '"text":"done"');
    assert.strictEqual(upstream.hits[1]?.headers["mcp-session-id"], "upstream-session");

    // Events arrive as the upstream sends them, before it finishes.
    const held = yield* openHeldStream(handler);
    assert.include(held.first, "notifications/progress");
    upstream.releaseHeld();
    assert.isTrue((yield* Effect.promise(() => held.reader.read())).done);

    // A token the upstream revoked early is refreshed once and the call retried.
    upstream.refused.add("first");
    const retried = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(retried.status, 200);
    assert.deepStrictEqual(
      upstream.hits.slice(-2).map((entry) => entry.headers.authorization),
      ["Bearer first", "Bearer second"],
    );
  }).pipe(Effect.scoped),
);

it.live("unwraps the literal quotes Antigravity puts around argument keys", () =>
  Effect.gen(function* () {
    const { gateway, route, services, upstream, servers } = yield* setup;
    yield* route();
    yield* gateway.route({
      enabled: true,
      providerInstanceId: antigravity,
      threadId: threadAntigravity,
      credentialId: "credential-antigravity",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-antigravity",
      tools: agentTools(servers, []),
    });
    const { handler } = yield* handlerFor(services, { servers });
    // Arguments as agy 1.6.4 sends them: declared properties are clean, free-form keys are not.
    const called = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/call", 2, {
        name: "record_metrics",
        arguments: {
          data: { '"floorplancad-2"': { '"mAP50-95"': 3.5181, '"mAP50@0.25"': 3.7356 } },
        },
      }),
    });
    assert.strictEqual(called.status, 200);
    assert.deepStrictEqual(JSON.parse(upstream.hits[0]!.body).params.arguments, {
      data: { "floorplancad-2": { "mAP50-95": 3.5181, "mAP50@0.25": 3.7356 } },
    });

    // A key that really has quotes arrives wrapped once more; keys that would collide, string
    // values and large numbers stay as sent.
    const send = (bearer: string, data: string) =>
      call(handler, "/mcp/up/logs", {
        bearer,
        body: `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"record_metrics","arguments":{"data":${data}}}}`,
      });
    const quoted = String.raw`[{"\"\\\"q\\\"\"":12345678901234567890},{"a":1,"\"a\"":"\"v\""}]`;
    yield* send("session-antigravity", quoted);
    assert.include(
      upstream.hits[1]!.body,
      String.raw`[{"\"q\"":12345678901234567890},{"a":1,"\"a\"":"\"v\""}]`,
    );
    // Other agents' keys are their own.
    yield* send("session-a", quoted);
    assert.include(upstream.hits[2]!.body, quoted);
  }).pipe(Effect.scoped),
);

it.live("refuses every request it can't tie to the routed session and current settings", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, logs } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    const status = (
      relay: (request: Request) => Promise<Response>,
      path: string,
      init?: Parameters<typeof call>[2],
    ) => call(relay, path, init).pipe(Effect.map((response) => response.status));

    const unauthenticated = yield* call(handler, "/mcp/up/logs");
    assert.strictEqual(unauthenticated.status, 401);
    // No resource metadata: the agent must not start its own sign-in against the upstream.
    assert.notInclude(unauthenticated.headers.get("www-authenticate") ?? "", "resource_metadata");
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "made-up" }), 401);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "session-b" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "session-a-old" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/docs", { bearer: "session-a" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/files", { bearer: "session-a" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs/extra", { bearer: "session-a" }), 404);
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", {
        bearer: "session-a",
        headers: { origin: "https://evil.example" },
      }),
      403,
    );
    // An upstream session this credential never opened is answered as expired.
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", {
        bearer: "session-a",
        headers: { "mcp-session-id": "someone-elses" },
      }),
      404,
    );
    // The server removed, or moved since the route was made: nothing gets through.
    const { handler: removed } = yield* handlerFor(services, {
      servers: servers.filter((server) => server.name !== "logs"),
    });
    assert.strictEqual(yield* status(removed, "/mcp/up/logs", { bearer: "session-a" }), 404);
    const { handler: moved } = yield* handlerFor(services, {
      servers: [
        { ...logs, transport: { type: "http", url: `${upstream.base}/other`, headers: [] } },
      ],
    });
    assert.strictEqual(yield* status(moved, "/mcp/up/logs", { bearer: "session-a" }), 404);
    // Same address and client, rotated credentials: a header or the client secret.
    if (logs.transport.type !== "http") throw new Error("logs is an HTTP server");
    const rotated = [
      { ...logs.transport, headers: [{ name: "X-Team", value: "other", sensitive: false }] },
      {
        ...logs.transport,
        oauth: { clientId: "registered", clientSecret: { value: "rotated", sensitive: true } },
      },
    ];
    for (const transport of rotated) {
      const { handler: changed } = yield* handlerFor(services, {
        servers: [{ ...logs, transport }],
      });
      assert.strictEqual(yield* status(changed, "/mcp/up/logs", { bearer: "session-a" }), 404);
    }
    // A body past the cap is refused while reading, even without Content-Length.
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 9; index += 1) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", { bearer: "session-a", body: oversized }),
      413,
    );
    assert.deepStrictEqual(upstream.hits, []);
  }).pipe(Effect.scoped),
);

it.live("ends open streams when the credential is revoked or settings change", () =>
  Effect.gen(function* () {
    const { route, services, gateway, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });

    const revoked = yield* openHeldStream(handler);
    yield* gateway.revokeCredential("credential-a");
    assert.isTrue((yield* Effect.promise(() => revoked.reader.read())).done);
    assert.strictEqual((yield* call(handler, "/mcp/up/logs", { bearer: "session-a" })).status, 404);

    yield* route();
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const changed = yield* openHeldStream(handler);
    yield* gateway.policyChanged(DEFAULT_SERVER_SETTINGS).pipe(Effect.provide(services));
    assert.isTrue((yield* Effect.promise(() => changed.reader.read())).done);

    // A sign-out ends only that server's relays.
    const kept = yield* openHeldStream(handler);
    yield* gateway.serverChanged("docs");
    const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");
    assert.isTrue(yield* relay!.active);
    yield* gateway.serverChanged("logs");
    assert.isFalse(yield* relay!.active);
    assert.isTrue((yield* Effect.promise(() => kept.reader.read())).done);
  }).pipe(Effect.scoped),
);

it.live("cancels the upstream call when the agent hangs up", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const held = yield* openHeldStream(handler);
    yield* Effect.promise(() => held.reader.cancel());
    yield* Effect.promise(() => upstream.heldClosed);
  }).pipe(Effect.scoped),
);

it.live("never follows an upstream redirect with the token", () =>
  Effect.gen(function* () {
    const { services, gateway, upstream } = yield* setup;
    const moved: ResolvedMcpServer = {
      name: "moved",
      transport: { type: "http", url: `${upstream.base}/moved`, headers: [] },
    };
    yield* signIn(moved).pipe(Effect.provide(services));
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      tools: agentTools([moved], []),
    });
    const { handler } = yield* handlerFor(services, { servers: [moved] });
    const response = yield* call(handler, "/mcp/up/moved", { bearer: "session-a" });
    assert.strictEqual(response.status, 502);
    assert.isNull(response.headers.get("location"));
    assert.deepStrictEqual(
      upstream.hits.map((entry) => entry.path),
      ["/moved"],
    );
  }).pipe(Effect.scoped),
);

it.live("ends routes and dispatches already waiting when the thread's route goes away", () =>
  Effect.gen(function* () {
    const { route, services, gateway, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });

    // A tool switch or other detach forgets the thread's route, open streams included.
    const open = yield* openHeldStream(handler);
    yield* gateway.forgetThread(threadA);
    assert.isTrue((yield* Effect.promise(() => open.reader.read())).done);

    // A call the upstream hasn't answered yet is cancelled there, and refused here.
    yield* route();
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const waiting = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 4, { name: "stall" }),
      headers: { "mcp-session-id": "upstream-session" },
    }).pipe(Effect.forkChild);
    yield* Effect.promise(() => upstream.stallArrived);
    yield* gateway.revokeCredential("credential-a");
    assert.strictEqual((yield* Fiber.join(waiting)).status, 404);
    yield* Effect.promise(() => upstream.heldClosed);
  }).pipe(Effect.scoped),
);

it.live("asks for a sign-in when a routed grant is lost, and recovers without a restart", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, logs, gateway } = yield* setup;
    const projections = Context.get(services, ProjectionStore.ProjectionStoreV2);
    const notices = projections
      .getThreadRecords(threadA, ["turnItems"])
      .pipe(
        Effect.map((records) => records.turnItems.filter((item) => item.type === "system_notice")),
      );
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    upstream.refused.add("first");
    upstream.refused.add("second");

    // A failed handshake is the provider's startup failure: no notice from the relay, but the
    // gateway tells the adapter, which shows the card.
    const startup = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(startup.status, 401);
    assert.deepStrictEqual(yield* notices, []);
    assert.isTrue(yield* gateway.signInRequired(threadA, "logs"));

    // A call mid-turn has no adapter to report it, so the relay posts the card itself.
    const lost = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 5),
      headers: { "mcp-session-id": "upstream-session" },
    });
    assert.strictEqual(lost.status, 401);
    const [notice] = yield* notices;
    assert.deepInclude(notice ?? {}, {
      type: "system_notice",
      mcpSignIn: { server: "logs" },
    });

    // Signing in again through T3 serves the same routed session on its next request.
    upstream.refused.clear();
    yield* signIn(logs).pipe(Effect.provide(services));
    const recovered = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(recovered.status, 200);
    assert.isFalse(yield* gateway.signInRequired(threadA, "logs"));
  }).pipe(Effect.scoped),
);

it.live("serves signed-in servers through T3 when the session lists tools progressively", () =>
  Effect.gen(function* () {
    const { route, services, gateway, upstream, servers } = yield* setup;
    const tools = yield* route(true, true);
    assert.isUndefined(tools.servers.find((server) => server.name === "logs"));
    assert.strictEqual(tools.servers.find((server) => server.name === "docs")?.name, "docs");
    assert.strictEqual(tools.servers.find((server) => server.name === "files")?.name, "files");

    const { handler } = yield* handlerFor(services, { servers });
    const relayed = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(relayed.status, 404);

    // The provider config stays this small no matter how many upstreams aggregate.
    const extras: Array<ResolvedMcpServer> = [];
    for (let index = 0; index < 10; index += 1) {
      const extra: ResolvedMcpServer = {
        name: `s${index}`,
        transport: {
          type: "http",
          url: `${upstream.base}/mcp/n${index}`,
          headers: [],
          oauth: { clientId: "registered" },
        },
      };
      yield* signIn(extra).pipe(Effect.provide(services));
      extras.push(extra);
    }
    const wide = yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      toolExposure: true,
      tools: agentTools([...servers, ...extras], []),
    });
    for (const extra of extras) {
      assert.isUndefined(wide.servers.find((server) => server.name === extra.name));
    }
  }).pipe(Effect.scoped),
);

it.live("indexes and calls an aggregated upstream with T3's token", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route(true, true);
    const toolIndex = yield* toolIndexFor(services, servers);
    const scope = scopeOf(threadA, "credential-a");

    const indexed = yield* toolIndex.index(scope);
    assert.deepStrictEqual(indexed.servers, [{ server: "logs", state: "ready", toolCount: 1 }]);
    const echo = indexed.tools.find((tool) => tool.name === "mcp__logs__echo");
    assert.strictEqual(echo?.server, "logs");
    assert.strictEqual(echo?.upstreamName, "echo");

    // T3's token and the configured headers reach the upstream; the session bearer never does.
    const listHit = upstream.hits.find((hit) => hit.body.includes("tools/list"));
    assert.strictEqual(listHit?.headers.authorization, "Bearer first");
    assert.strictEqual(listHit?.headers["x-team"], "core");
    assert.notInclude(JSON.stringify(upstream.hits), "session-a");

    const result = yield* toolIndex.call(scope, "mcp__logs__echo", { text: "hi" });
    const [part] = result.content;
    assert.strictEqual(part?.type === "text" ? part.text : undefined, "done");

    // Within the TTL a second index is served from the cache alone.
    const listHits = () => upstream.hits.filter((hit) => hit.body.includes("tools/list")).length;
    const before = listHits();
    yield* toolIndex.index(scope);
    assert.strictEqual(listHits(), before);

    // Another credential never routed these servers: nothing indexed, nothing callable.
    const other = scopeOf(threadB, "credential-b");
    assert.deepStrictEqual((yield* toolIndex.index(other)).tools, []);
    const missing = yield* Effect.flip(toolIndex.call(other, "mcp__logs__echo", { text: "hi" }));
    assert.isTrue(missing instanceof Cause.NoSuchElementError);
  }).pipe(Effect.scoped),
);

it.live("answers sign-in-required for a revoked grant", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, gateway } = yield* setup;
    yield* route(true, true);
    const toolIndex = yield* toolIndexFor(services, servers);
    const scope = scopeOf(threadA, "credential-a");
    yield* toolIndex.index(scope);

    // Both the stored token and its refresh come back as revoked.
    upstream.refused.add("first");
    upstream.refused.add("second");
    const result = yield* toolIndex.call(scope, "mcp__logs__echo", { text: "hi" });
    assert.strictEqual(result.isError, true);
    const [part] = result.content;
    const text = part?.type === "text" ? part.text : "";
    assert.include(text, "Sign in to logs");
    assert.isTrue(yield* gateway.signInRequired(threadA, "logs"));
  }).pipe(Effect.scoped),
);

it.live("invalidates only the notified upstream's cache on tools/list_changed", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, gateway } = yield* setup;
    yield* route(true, true);
    const traces: ResolvedMcpServer = {
      name: "traces",
      transport: {
        type: "http",
        url: `${upstream.base}/mcp-traces`,
        headers: [],
        oauth: { clientId: "registered" },
      },
    };
    yield* signIn(traces).pipe(Effect.provide(services));
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      toolExposure: true,
      tools: agentTools([...servers, traces], []),
    });
    const toolIndex = yield* toolIndexFor(services, [...servers, traces]);
    const scope = scopeOf(threadA, "credential-a");

    const indexed = yield* toolIndex.index(scope);
    assert.deepStrictEqual(
      indexed.servers.map((server) => server.state),
      ["ready", "ready"],
    );
    assert.isDefined(indexed.tools.find((tool) => tool.name === "mcp__logs__echo"));
    assert.isDefined(indexed.tools.find((tool) => tool.name === "mcp__traces__echo"));
    const listHitsFor = (path: string) =>
      upstream.hits.filter((hit) => hit.path === path && hit.body.includes("tools/list")).length;
    assert.strictEqual(listHitsFor("/mcp"), 1);
    assert.strictEqual(listHitsFor("/mcp-traces"), 1);

    // The notification travels on the call's stream; only that upstream lists anew.
    const result = yield* toolIndex.call(scope, "mcp__logs__echo", {
      text: "hi",
      listChanged: true,
    });
    assert.strictEqual(result.isError, undefined);
    yield* toolIndex.index(scope);
    assert.strictEqual(listHitsFor("/mcp"), 2);
    assert.strictEqual(listHitsFor("/mcp-traces"), 1);

    // Without a notification the TTL still serves both.
    yield* toolIndex.index(scope);
    assert.strictEqual(listHitsFor("/mcp"), 2);
    assert.strictEqual(listHitsFor("/mcp-traces"), 1);
  }).pipe(Effect.scoped),
);

it.live("tools/list refetches only the notified upstream, replacing its cached tools", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, gateway } = yield* setup;
    yield* route(true, true);
    const traces: ResolvedMcpServer = {
      name: "traces",
      transport: {
        type: "http",
        url: `${upstream.base}/mcp-traces`,
        headers: [],
        oauth: { clientId: "registered" },
      },
    };
    yield* signIn(traces).pipe(Effect.provide(services));
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      toolExposure: true,
      tools: agentTools([...servers, traces], []),
    });
    const toolIndex = yield* toolIndexFor(services, [...servers, traces]);
    const scope = scopeOf(threadA, "credential-a");

    yield* toolIndex.index(scope);
    const listHitsFor = (path: string) =>
      upstream.hits.filter((hit) => hit.path === path && hit.body.includes("tools/list")).length;
    assert.strictEqual(listHitsFor("/mcp"), 1);
    assert.strictEqual(listHitsFor("/mcp-traces"), 1);

    // Before anything invalidates, what tools/list serves never contacts an upstream.
    const cold = yield* toolIndex.listed(scope);
    assert.isDefined(cold.find((tool) => tool.name === "mcp__logs__echo"));
    assert.strictEqual(listHitsFor("/mcp"), 1);
    assert.strictEqual(listHitsFor("/mcp-traces"), 1);

    // The notification invalidates logs; the next listing refetches it alone and serves the
    // upstream's replacement name while traces stays cached.
    upstream.behavior.listedToolNames.set("/mcp", ["echo-v2"]);
    const result = yield* toolIndex.call(scope, "mcp__logs__echo", {
      text: "hi",
      listChanged: true,
    });
    assert.strictEqual(result.isError, undefined);
    const listed = yield* toolIndex.listed(scope);
    assert.strictEqual(listHitsFor("/mcp"), 2);
    assert.strictEqual(listHitsFor("/mcp-traces"), 1);
    assert.isDefined(listed.find((tool) => tool.name === "mcp__logs__echo-v2"));
    assert.isUndefined(listed.find((tool) => tool.name === "mcp__logs__echo"));
    assert.isDefined(listed.find((tool) => tool.name === "mcp__traces__echo"));

    // Once refetched, the listing serves from the cache alone again.
    yield* toolIndex.listed(scope);
    assert.strictEqual(listHitsFor("/mcp"), 2);
    assert.strictEqual(listHitsFor("/mcp-traces"), 1);
  }).pipe(Effect.scoped),
);

it.live("refreshes the listing when the credential generation rotates", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route(true, true);
    const toolIndex = yield* toolIndexFor(services, servers);
    const scope = scopeOf(threadA, "credential-a");
    yield* toolIndex.index(scope);
    const listHits = () =>
      upstream.hits.filter((hit) => hit.path === "/mcp" && hit.body.includes("tools/list")).length;
    assert.strictEqual(listHits(), 1);
    yield* toolIndex.index(scope);
    assert.strictEqual(listHits(), 1);

    // The grant rotates underneath the index: what the first token listed is not the second's.
    const oauth = Context.get(services, McpClientOAuth.McpClientOAuth);
    const first = yield* oauth.accessToken(upstreamServer(servers, "logs"));
    assert.strictEqual(first, "first");
    const rotated = yield* oauth.accessToken(upstreamServer(servers, "logs"), first);
    assert.strictEqual(rotated, "second");

    yield* toolIndex.index(scope);
    assert.strictEqual(listHits(), 2);
    const rotationHit = upstream.hits.findLast(
      (hit) => hit.path === "/mcp" && hit.body.includes("tools/list"),
    );
    assert.strictEqual(rotationHit?.headers.authorization, "Bearer second");
  }).pipe(Effect.scoped),
);

it.live("re-resolves a call under the rotated credential generation", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route(true, true);
    const toolIndex = yield* toolIndexFor(services, servers);
    const scope = scopeOf(threadA, "credential-a");
    yield* toolIndex.index(scope);
    const listHits = () =>
      upstream.hits.filter((hit) => hit.path === "/mcp" && hit.body.includes("tools/list")).length;
    assert.strictEqual(listHits(), 1);

    const oauth = Context.get(services, McpClientOAuth.McpClientOAuth);
    const first = yield* oauth.accessToken(upstreamServer(servers, "logs"));
    const rotated = yield* oauth.accessToken(upstreamServer(servers, "logs"), first);
    assert.strictEqual(rotated, "second");

    // Resolution misses the first generation's entry, so the call lists again before it.
    const result = yield* toolIndex.call(scope, "mcp__logs__echo", { text: "hi" });
    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(listHits(), 2);
    const [part] = result.content;
    assert.strictEqual(part?.type === "text" ? part.text : undefined, "done");
  }).pipe(Effect.scoped),
);

it.live("times out initialization and listing inside the same upstream budget", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, gateway } = yield* setup;
    yield* route(true, true);
    upstream.behavior.stallInitializePaths.add("/mcp-slow-init");
    upstream.behavior.stallToolsListPaths.add("/mcp-slow-list");
    const stalled: Array<ResolvedMcpServer> = [];
    for (const [name, path] of [
      ["slowinit", "/mcp-slow-init"],
      ["slowlist", "/mcp-slow-list"],
    ] as const) {
      const server: ResolvedMcpServer = {
        name,
        transport: {
          type: "http",
          url: `${upstream.base}${path}`,
          headers: [],
          oauth: { clientId: "registered" },
        },
      };
      yield* signIn(server).pipe(Effect.provide(services));
      stalled.push(server);
    }
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      toolExposure: true,
      tools: agentTools([...servers, ...stalled], []),
    });
    const toolIndex = yield* toolIndexFor(services, [...servers, ...stalled]);
    const scope = scopeOf(threadA, "credential-a");

    const indexed = yield* toolIndex.index(scope);
    assert.deepStrictEqual(
      Object.fromEntries(indexed.servers.map((server) => [server.server, server.state])),
      { logs: "ready", slowinit: "unavailable", slowlist: "unavailable" },
    );
  }).pipe(Effect.scoped),
);

it.live("fetches at most four upstreams at once", () =>
  Effect.gen(function* () {
    const { services, upstream, gateway } = yield* setup;
    const extras: Array<ResolvedMcpServer> = [];
    for (let index = 0; index < 6; index += 1) {
      const extra: ResolvedMcpServer = {
        name: `c${index}`,
        transport: {
          type: "http",
          url: `${upstream.base}/mcp-c${index}`,
          headers: [],
          oauth: { clientId: "registered" },
        },
      };
      yield* signIn(extra).pipe(Effect.provide(services));
      extras.push(extra);
    }
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      toolExposure: true,
      tools: agentTools(extras, []),
    });
    const toolIndex = yield* toolIndexFor(services, extras);
    const scope = scopeOf(threadA, "credential-a");

    upstream.stats.maxInflight = 0;
    for (const extra of extras) {
      if (extra.transport.type === "http") {
        upstream.behavior.gateInitializePaths.add(new URL(extra.transport.url).pathname);
      }
    }

    const fiber = yield* Effect.forkChild(toolIndex.index(scope));
    // Only four can be in flight under the cap; the other two wait for a released slot.
    yield* Effect.promise(() => upstream.arrivedAt(4));
    upstream.releaseGated();
    const indexed = yield* Fiber.join(fiber);
    assert.strictEqual(indexed.tools.length, 6);
    assert.isAtMost(upstream.stats.maxInflight, 4);
    assert.isAtLeast(upstream.stats.maxInflight, 2);
  }).pipe(Effect.scoped),
);

it.live("isolates one upstream's failure from the others", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, gateway } = yield* setup;
    yield* route(true, true);
    upstream.behavior.brokenPaths.add("/mcp-broken");
    const broken: ResolvedMcpServer = {
      name: "broken",
      transport: {
        type: "http",
        url: `${upstream.base}/mcp-broken`,
        headers: [],
        oauth: { clientId: "registered" },
      },
    };
    yield* signIn(broken).pipe(Effect.provide(services));
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      toolExposure: true,
      tools: agentTools([...servers, broken], []),
    });
    const toolIndex = yield* toolIndexFor(services, [...servers, broken]);
    const scope = scopeOf(threadA, "credential-a");

    const indexed = yield* toolIndex.index(scope);
    assert.deepStrictEqual(
      Object.fromEntries(indexed.servers.map((server) => [server.server, server.state])),
      { logs: "ready", broken: "unavailable" },
    );
    assert.isDefined(indexed.tools.find((tool) => tool.name === "mcp__logs__echo"));
    const result = yield* toolIndex.call(scope, "mcp__logs__echo", { text: "hi" });
    assert.strictEqual(result.isError, undefined);
  }).pipe(Effect.scoped),
);

it("names external tools deterministically within the model's limit", () => {
  const taken = new Set<string>();
  assert.strictEqual(
    McpGatewayToolIndex.externalToolName("my server", "do.it", taken),
    "mcp__my_server__do_it",
  );

  // Past 64 characters the name shortens with a stable hash suffix.
  const longServer = "server-".repeat(20);
  const longTool = "tool-".repeat(20);
  const long = McpGatewayToolIndex.externalToolName(longServer, longTool, taken);
  assert.isAtMost(long.length, 64);
  assert.match(long, /_[0-9a-f]{8}$/);
  assert.strictEqual(McpGatewayToolIndex.externalToolName(longServer, longTool, taken), long);

  // A name already taken in the listing yields a different, still deterministic name.
  const colliding = new Set(["mcp__my_server__do_it"]);
  const avoided = McpGatewayToolIndex.externalToolName("my server", "do.it", colliding);
  assert.notStrictEqual(avoided, "mcp__my_server__do_it");
  assert.isAtMost(avoided.length, 64);
  assert.strictEqual(
    McpGatewayToolIndex.externalToolName("my server", "do.it", colliding),
    avoided,
  );
});

it.effect("limits cold starts to Claude's stdio probe and fallback despite HTTP retries", () =>
  Effect.gen(function* () {
    for (const exits of [true, false]) {
      let starts = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        () => {
          starts++;
          return {
            closed: exits,
            close() {},
            send() {},
            initialize: async () => ({}),
            ask: async () => {
              if (exits) throw new Error("exited");
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      if (!exits) {
        const request = yield* post("server/discover").pipe(Effect.forkChild);
        yield* Effect.promise(() => probing.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(request);
      }
      for (let i = 0; i < 4; i++) {
        for (const method of ["server/discover", "initialize"]) yield* post(method);
      }
      assert.equal(starts, exits ? 2 : 1);
      route.close();
    }
  }),
);

it.effect("starts a slow server again when it refuses initialize after a dropped probe", () =>
  Effect.gen(function* () {
    // A server of both protocols uses the one its first request asked for.
    for (const dual of [true, false]) {
      let starts = 0;
      let closes = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        () => {
          starts++;
          let modern = false;
          return {
            closed: false,
            close() {
              closes++;
            },
            send() {},
            initialize: async () => ({}),
            ask: async ({ method }) => {
              if (method !== "server/discover")
                return modern
                  ? { error: { code: -32022, message: "initialize is not accepted" } }
                  : { result: { capabilities: {} } };
              modern = dual;
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      const probe = yield* post("server/discover").pipe(Effect.forkChild);
      yield* Effect.promise(() => probing.promise);
      yield* Fiber.interrupt(probe);
      const response = HttpServerResponse.toWeb(yield* post("initialize"));
      assert.strictEqual(response.status, 200);
      assert.include(yield* Effect.promise(() => response.text()), '"result"');
      assert.strictEqual(starts, dual ? 2 : 1);
      assert.strictEqual(closes, dual ? 1 : 0);
      route.close();
    }
  }),
);

it.effect("replaces empty and partial tool lists when the server finishes loading", () =>
  Effect.gen(function* () {
    for (const initial of [[], [{ name: "early" }]]) {
      const full = [{ name: "early" }, { name: "late" }];
      let notify = () => {};
      let tools = initial;
      let saved: unknown;
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        (push) => {
          notify = () => push({ method: "notifications/tools/list_changed" });
          return {
            closed: false,
            close: () => {},
            send: () => {},
            initialize: async () => ({}),
            ask: async ({ method }) => ({
              result: method === "initialize" ? { capabilities: { tools: {} } } : { tools },
            }),
          };
        },
        undefined,
        () => "session",
        Effect.sync(() => {
          saved = undefined;
        }),
        30_000,
        (catalog) =>
          Effect.sync(() => {
            saved = catalog.pages['["tools/list",null]'];
          }),
      );
      const post = (method: string, id: number) =>
        route.handle(
          "POST",
          method === "initialize" ? undefined : "session",
          new TextEncoder().encode(rpc(method, id)),
        );
      yield* post("initialize", 1);
      yield* post("tools/list", 2);
      if (!initial.length) assert.isUndefined(saved);
      notify();
      tools = full;
      yield* post("tools/list", 3);
      assert.deepEqual(saved, { result: { tools: full } });
      tools = initial;
      yield* route.reset;
      yield* post("initialize", 4);
      const list = HttpServerResponse.toWeb(yield* post("tools/list", 5));
      assert.include(yield* Effect.promise(() => list.text()), "late");
      yield* route.reconnect;
      yield* post("initialize", 6);
      const reloaded = HttpServerResponse.toWeb(yield* post("tools/list", 7));
      assert.include(
        yield* Effect.promise(() => reloaded.text()),
        JSON.stringify({ tools: initial }),
      );
      route.close();
    }
  }),
);

it.effect("drops cancelled and disconnected calls during a shared stdio handshake", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const handshake = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    let sequence = 0;
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => ({
        closed: false,
        send: (message) => calls.push(message.method),
        close: () => {},
        initialize: async () => {
          started.resolve();
          await handshake.promise;
          return {};
        },
        ask: async (message) => {
          calls.push(message.id);
          return { result: {} };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => String(++sequence),
      Effect.void,
    );
    const encode = (body: string) => new TextEncoder().encode(body);
    const init = encode(rpc("initialize"));
    yield* route.handle("POST", undefined, init);
    const call = (id: number) =>
      route
        .handle("POST", "1", encode(rpc("tools/call", id)))
        .pipe(Effect.forkChild({ startImmediately: true }));
    const cancelled = yield* call(1);
    yield* Effect.promise(() => started.promise);
    const disconnected = yield* call(2);
    const active = yield* call(3);
    yield* route.handle(
      "POST",
      "1",
      encode(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 1 },
        }),
      ),
    );
    yield* Fiber.interrupt(disconnected);
    handshake.resolve();
    yield* Fiber.join(cancelled);
    yield* Fiber.join(active);
    assert.deepEqual(calls, [3]);
    yield* route.handle("DELETE", "1", undefined);
    const reopened = yield* route.handle("POST", undefined, init);
    assert.strictEqual(reopened.headers["mcp-session-id"], "2");
    const fresh = yield* route.handle("POST", undefined, init);
    assert.strictEqual(fresh.headers["mcp-session-id"], "3");
    assert.strictEqual((yield* route.handle("GET", "2", undefined)).status, 404);
    route.close();
  }),
);

it.effect("restarts exited MCP commands but holds failed starts until reconnect", () =>
  Effect.gen(function* () {
    let starts = 0;
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => {
        starts++;
        let closed = false;
        return {
          get closed() {
            return closed;
          },
          close() {
            closed = true;
          },
          send() {},
          initialize: async () => {
            if (starts === 3) throw new Error("startup failed");
            return {};
          },
          async ask() {
            closed = true;
            return { result: { content: [] } };
          },
        };
      },
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const post = (method: string) =>
      route.handle(
        "POST",
        method === "initialize" ? undefined : "session",
        Buffer.from(rpc(method)),
      );
    yield* post("initialize");
    for (const expected of [1, 2]) {
      const reply = HttpServerResponse.toWeb(yield* post("tools/call"));
      assert.include(yield* Effect.promise(() => reply.text()), "content");
      assert.equal(starts, expected);
    }
    yield* post("tools/call");
    assert.isTrue(route.failed());
    const failed = HttpServerResponse.toWeb(yield* post("tools/call"));
    assert.include(yield* Effect.promise(() => failed.text()), "Restart agent session");
    assert.equal(starts, 3);
    yield* route.reconnect;
    assert.isFalse(route.failed());
    yield* post("initialize");
    assert.equal(starts, 4);
    route.close();
  }),
);

it.effect("ends the stdio startup deadline when the handshake completes", () =>
  Effect.gen(function* () {
    const calling = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => ({
        closed: false,
        send: () => {},
        close: () => done.reject(new Error("MCP server stopped")),
        initialize: async () => ({}),
        ask: async () => {
          calling.resolve();
          await done.promise;
          return {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "finished" }] },
          };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const body = (method: string) => new TextEncoder().encode(rpc(method));
    yield* route.handle("POST", undefined, body("initialize"));
    const call = yield* route.handle("POST", "session", body("tools/call")).pipe(Effect.forkChild);
    yield* Effect.promise(() => calling.promise);
    yield* TestClock.adjust("35 seconds");
    done.resolve();
    const response = HttpServerResponse.toWeb(yield* Fiber.join(call));
    assert.include(yield* Effect.promise(() => response.text()), "finished");
    route.close();
  }),
);

it.live(
  "serves a stale catalog only to its session and shares one process for calls and refresh",
  () =>
    Effect.gen(function* () {
      const { route, services, gateway, servers } = yield* setup;
      yield* route();
      const { handler } = yield* handlerFor(services, { servers });
      const routes = yield* gateway.stdio(threadA, "credential-a");
      assert.isDefined(routes);
      const path = "/mcp/up/~files";
      let starts = 0;
      const refreshed = Promise.withResolvers<unknown>();
      const script = `
      let listening=false;
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(id===undefined)return;
        if(method==="subscriptions/listen"){ listening=true;return; }
        if(params?.name==="hold"){
          console.log(JSON.stringify({jsonrpc:"2.0",method:"notifications/tools/list_changed"}));
          return;
        }
        const result=method==="server/discover"?{capabilities:{tools:{},resources:{}}}:
          method==="tools/list"?{tools:[{name:"new"}]}:
          {content:[{type:"text",text:listening && params.name+"\\u2028a\\u2029b"}]};
        console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
      });
    `;
      const local = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        (push) => {
          starts++;
          return connectStdio(
            spawnNative(process.execPath, ["-e", script], {
              detached: true,
              stdio: ["pipe", "pipe", "ignore"],
            }),
            push,
          );
        },
        {
          stateless: true,
          handshake: { capabilities: { tools: { listChanged: true } }, instructions: "Use echo" },
          pages: {
            '["tools/list",null]': { result: { tools: [{ name: "echo" }] } },
            '["resources/templates/list",null]': { result: { resourceTemplates: [] } },
          },
        },
        () => "ours",
        Effect.void,
        30_000,
        (catalog, complete) =>
          Effect.sync(() => refreshed.resolve({ pages: catalog.pages, complete })),
      );
      routes.set("~files", local);
      yield* Effect.addFinalizer(() => Effect.sync(local.close));
      const auth = { bearer: "session-a" };
      // Settings can change while the adapter is reading the catalog, before it registers this route.
      const { handler: without } = yield* handlerFor(services, {
        servers: servers.filter((server) => server.name !== "files"),
      });
      const refused = yield* call(without, path, { ...auth, body: rpc("server/discover") });
      assert.strictEqual(refused.status, 404);
      const init = yield* call(handler, path, { ...auth, body: rpc("server/discover") });
      assert.include(yield* Effect.promise(() => init.text()), "Use echo");
      const list = yield* call(handler, path, { ...auth, body: rpc("tools/list", 2) });
      assert.include(yield* Effect.promise(() => list.text()), "echo");
      const listener = yield* call(handler, path, {
        ...auth,
        body: rpc("subscriptions/listen", 9, {
          notifications: { toolsListChanged: true, resourcesListChanged: true },
        }),
      });
      const reader = listener.body!.getReader();
      const ack = new TextDecoder().decode((yield* Effect.promise(() => reader.read())).value);
      assert.include(ack, "notifications/subscriptions/acknowledged");
      assert.include(ack, '"toolsListChanged":true');
      assert.notInclude(ack, "resourcesListChanged");
      const body = rpc("tools/call", 3, { name: "echo" });
      for (const bearer of ["session-b", "session-a-old", "outside"]) {
        assert.isAtLeast((yield* call(handler, path, { ...auth, body, bearer })).status, 400);
      }
      assert.strictEqual(
        (yield* call(handler, path, { ...auth, body, headers: { origin: "https://example.org" } }))
          .status,
        403,
      );
      assert.strictEqual(starts, 0);
      const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");
      assert.isDefined(relay);
      servers.splice(
        servers.findIndex((server) => server.name === "docs"),
        1,
      );
      yield* route();
      assert.isFalse(yield* relay.active);
      // The client can reuse its list request ID while the refresh is pending.
      for (const id of [2, 4]) {
        const response = yield* call(handler, path, {
          ...auth,
          body: rpc("tools/call", id, { name: "echo" }),
        });
        assert.include(yield* Effect.promise(() => response.text()), "echo\u2028a\u2029b");
      }
      assert.strictEqual(starts, 1);
      assert.deepEqual(yield* Effect.promise(() => refreshed.promise), {
        pages: { '["tools/list",null]': { result: { tools: [{ name: "new" }] } } },
        complete: true,
      });
      const hold = (id: number) =>
        Effect.gen(function* () {
          const pending = yield* call(handler, path, {
            ...auth,
            body: rpc("tools/call", id, { name: "hold" }),
          }).pipe(Effect.forkChild);
          const notice = yield* Effect.promise(() => reader.read());
          assert.include(
            new TextDecoder().decode(notice.value),
            "notifications/tools/list_changed",
          );
          return pending;
        });
      const cancelled = yield* hold(5);
      yield* call(handler, path, {
        ...auth,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 5 },
        }),
      });
      const response = yield* Fiber.join(cancelled);
      assert.include(yield* Effect.promise(() => response.text()), "cancelled");
      const held = yield* hold(6);
      const settings = DEFAULT_SERVER_SETTINGS;
      yield* gateway
        .policyChanged({
          ...settings,
          mcpServers: { files: { enabled: true, transport: local.transport } },
        })
        .pipe(Effect.provide(services));
      assert.isTrue(routes.has("~files"));
      yield* gateway.policyChanged(settings).pipe(Effect.provide(services));
      const stopped = yield* Fiber.join(held);
      assert.include(yield* Effect.promise(() => stopped.text()), "error");
      assert.isTrue((yield* Effect.promise(() => reader.read())).done);
      assert.strictEqual((yield* call(handler, path, { ...auth, body })).status, 404);
    }).pipe(Effect.scoped),
);
