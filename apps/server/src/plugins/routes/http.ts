import {
  ActivePluginsResponse,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  PLUGIN_API_ROUTE_PREFIX,
  PLUGIN_CATALOG_EVENTS_ROUTE,
  PluginConfigWriteRequest,
  PluginIconOverrideRequest,
  PluginIconSuggestRequest,
  PluginRenderFailure,
  pluginConfigEndpointPath,
  pluginHostActionPath,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Mime from "effect/http/Mime";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import { eventStreamResponse } from "../../eventStreamResponse.ts";
import { API_MAX_BODY_BYTES, authenticateRawRouteWithScope } from "../../http.ts";
import type { PluginRouteHostContext } from "../contracts.ts";
import * as PluginHost from "../host/PluginHost.ts";

class PluginHandlerError extends Schema.TaggedError<
  PluginHandlerError,
  { readonly brand: unique symbol }
>()("PluginHandlerError", { cause: Schema.Defect() }) {}

const notFound = HttpServerResponse.empty({ status: 404 });
const contentHeaders = {
  "cache-control": "no-store",
  "content-security-policy": "sandbox",
  "x-content-type-options": "nosniff",
};

const conflict = (detail: string) =>
  HttpServerResponse.jsonUnsafe({ detail }, { status: 409, headers: contentHeaders });

const gate0Go = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ decision: Schema.Literal("go") })),
);
const utf8 = new TextDecoder();

const listPlugins = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  const host = yield* PluginHost.PluginHost;
  return HttpServerResponse.jsonUnsafe(yield* host.list, { headers: contentHeaders });
});

const encodeCatalog = Schema.encodeEffect(Schema.fromJsonString(ActivePluginsResponse));
const streamPluginCatalog = Effect.gen(function* () {
  const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  const sessions = yield* SessionStore.SessionStore;
  const host = yield* PluginHost.PluginHost;
  const invalidated = sessions
    .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
    .pipe(Effect.ignore({ log: true }));
  return eventStreamResponse(
    host.catalogChanges.pipe(Stream.interruptWhen(invalidated)),
    encodeCatalog,
  );
});

const dispatchPlugin = Effect.fn("PluginHttp.dispatchPlugin")(function* (
  pendingGo: Cache.Cache<string, true>,
) {
  const session = yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId, "*": subPath = "" } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const matched = yield* host.findRoute(pluginId, subPath);
  if (matched === undefined) return notFound;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const webRequest = yield* HttpServerRequest.toWeb(request);
  const opportunityId =
    session.localApprovalSession && pluginId === "venture-os" ? matched.match.params.id : undefined;
  let body: ArrayBuffer | undefined;
  let hostContext: PluginRouteHostContext | undefined;
  if (
    opportunityId !== undefined &&
    request.method === "POST" &&
    matched.pattern === "opportunities/:id/decide"
  ) {
    const buffered = yield* request.arrayBuffer.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
      Effect.option,
    );
    if (Option.isNone(buffered)) {
      return HttpServerResponse.empty({ status: 413, headers: contentHeaders });
    }
    body = buffered.value;
    const available = yield* Cache.invalidateWhen(
      pendingGo,
      `${session.sessionId}:${opportunityId}`,
      () => true,
    );
    if (available && Option.isSome(gate0Go(utf8.decode(body)))) {
      hostContext = { gate0Approval: { opportunityId, action: "gate0.go" } };
    }
  }
  const response = yield* Effect.tryPromise({
    try: async () => {
      const headers = new Headers(webRequest.headers);
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("dpop");
      const pluginRequest = new Request(webRequest, {
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      const response = await (hostContext
        ? matched.handler(pluginRequest, matched.match, hostContext)
        : matched.handler(pluginRequest, matched.match));
      return HttpServerResponse.setHeaders(HttpServerResponse.fromWeb(response), contentHeaders);
    },
    catch: (cause) => new PluginHandlerError({ cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Refresh plugin HTTP handler failed", { pluginId, cause }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 500 })),
      ),
    ),
  );
  if (
    opportunityId !== undefined &&
    request.method === "GET" &&
    matched.pattern === "opportunities/:id" &&
    response.status === 200
  ) {
    yield* Cache.set(pendingGo, `${session.sessionId}:${opportunityId}`, true);
  }
  return response;
});

const serveClientFile = Effect.gen(function* () {
  const { method } = yield* HttpServerRequest.HttpServerRequest;
  if (method !== "GET" && method !== "HEAD") return notFound;
  yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  const { pluginId, "*": assetPath } = yield* HttpRouter.params;
  if (pluginId === undefined || assetPath === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const file = yield* host.resolveClientFile(pluginId, assetPath);
  if (file === undefined) return notFound;
  const contentType = Option.getOrElse(Mime.getType(file), () => "application/octet-stream");
  return yield* HttpServerResponse.file(file, { contentType, headers: contentHeaders }).pipe(
    Effect.orElseSucceed(() => notFound),
  );
});

const manageConfig = Effect.fn("PluginHost.manageConfig")(function* (write: boolean) {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const body = write
    ? yield* HttpServerRequest.schemaBodyJson(PluginConfigWriteRequest).pipe(Effect.option)
    : Option.none();
  if (write && Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });
  return yield* host.config(pluginId, Option.getOrUndefined(body)?.values).pipe(
    Effect.map((values) =>
      values === undefined
        ? notFound
        : HttpServerResponse.jsonUnsafe({ pluginId, values }, { headers: contentHeaders }),
    ),
    Effect.catchTags({
      InvalidPluginConfig: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
      PluginStateBusyError: (error) => Effect.succeed(conflict(error.message)),
    }),
  );
});

const setEnabled = Effect.fn("PluginHost.manageEnablement")(function* (enabled: boolean) {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  return yield* host.setEnabled(pluginId, enabled).pipe(
    Effect.as(HttpServerResponse.empty({ status: 204 })),
    Effect.catchTags({
      PluginLoadError: (error) => Effect.succeed(conflict(error.message)),
      PluginStateBusyError: (error) => Effect.succeed(conflict(error.message)),
    }),
  );
});

const reportRenderFailure = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const failure = yield* HttpServerRequest.schemaBodyJson(PluginRenderFailure).pipe(Effect.option);
  if (Option.isNone(failure)) return HttpServerResponse.empty({ status: 400 });
  const host = yield* PluginHost.PluginHost;
  return yield* host
    .reportRenderFailure(pluginId, failure.value)
    .pipe(
      Effect.as(HttpServerResponse.empty({ status: 204 })),
      Effect.catchTags({ PluginLoadError: () => Effect.succeed(notFound) }),
    );
});

const uninstall = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  return yield* host.uninstall(pluginId, baseDir).pipe(
    Effect.as(HttpServerResponse.empty({ status: 204 })),
    Effect.catchTags({
      InvalidPluginIdError: () => Effect.succeed(notFound),
      PluginNotInstalledError: () => Effect.succeed(notFound),
      PluginStateBusyError: (error) => Effect.succeed(conflict(error.message)),
    }),
  );
});

const dispatchLayer = Layer.unwrap(
  Effect.gen(function* () {
    const pendingGo = yield* Cache.make<string, true>({
      capacity: 512,
      timeToLive: Duration.infinity,
      lookup: () => Effect.succeed(true),
    });
    const dispatch = dispatchPlugin(pendingGo);
    return Layer.mergeAll(
      HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId`, dispatch),
      HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId/*`, dispatch),
    );
  }),
);

const setIcon = Effect.fn("PluginHost.setIcon")(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const body = yield* HttpServerRequest.schemaBodyJson(PluginIconOverrideRequest).pipe(
    Effect.option,
  );
  if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });
  const host = yield* PluginHost.PluginHost;
  return yield* host.setIcon(pluginId, body.value.icon).pipe(
    Effect.as(HttpServerResponse.empty({ status: 204 })),
    Effect.catchTags({
      InvalidPluginIcon: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
      PluginLoadError: () => Effect.succeed(notFound),
      PluginStateBusyError: (error) => Effect.succeed(conflict(error.message)),
    }),
  );
});

const suggestIcon = Effect.fn("PluginHost.suggestIcon")(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const body = yield* HttpServerRequest.schemaBodyJson(PluginIconSuggestRequest).pipe(
    Effect.option,
  );
  const host = yield* PluginHost.PluginHost;
  return yield* host.suggestIcon(pluginId, Option.getOrUndefined(body)?.description).pipe(
    Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: contentHeaders })),
    Effect.catchTags({
      PluginLoadError: () => Effect.succeed(notFound),
    }),
  );
});

export const layer = Layer.mergeAll(
  HttpRouter.add("GET", PLUGIN_API_ROUTE_PREFIX, listPlugins),
  HttpRouter.add("GET", PLUGIN_CATALOG_EVENTS_ROUTE, streamPluginCatalog),
  HttpRouter.add("GET", pluginConfigEndpointPath(":pluginId"), manageConfig(false)),
  HttpRouter.add("POST", pluginConfigEndpointPath(":pluginId"), manageConfig(true)),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "enable"), setEnabled(true)),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "disable"), setEnabled(false)),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "render-failure"), reportRenderFailure),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "icon"), setIcon),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "suggest-icon"), suggestIcon),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "uninstall"), uninstall),
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId/client/*`, serveClientFile),
  dispatchLayer,
);
