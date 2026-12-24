import {
  ActivePluginsResponse,
  PLUGIN_API_ROUTE_PREFIX,
  PLUGIN_CATALOG_EVENTS_ROUTE,
  PLUGIN_HOST_INSTALL_ROUTE,
  PluginConfigWriteRequest,
  PluginIconOverrideRequest,
  PluginIconSuggestRequest,
  PluginInstallRequest,
  type PluginInstallErrorResponse,
  type PluginInstallResponse,
  PluginRenderFailure,
  pluginConfigEndpointPath,
  pluginHostActionPath,
} from "@t3tools/contracts/plugins";
import { AuthOrchestrationReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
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

const installError = (status: number, payload: PluginInstallErrorResponse) =>
  HttpServerResponse.jsonUnsafe(payload, { status, headers: contentHeaders });

const install = Effect.fn("PluginHost.install")(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const body = yield* HttpServerRequest.schemaBodyJson(PluginInstallRequest).pipe(Effect.option);
  if (Option.isNone(body)) {
    return installError(400, {
      detail: "Invalid plugin install request. Expected a non-empty plugin spec.",
      code: "invalid_request",
    });
  }
  const host = yield* PluginHost.PluginHost;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  return yield* host.install(body.value, baseDir).pipe(
    Effect.map((plugin) =>
      HttpServerResponse.jsonUnsafe({ plugin } satisfies PluginInstallResponse, {
        headers: contentHeaders,
      }),
    ),
    Effect.catchTags({
      PluginSourceError: (error) =>
        Effect.succeed(installError(400, { detail: error.message, code: "invalid_source" })),
      PluginManifestError: (error) =>
        Effect.succeed(
          error.incompatible
            ? installError(409, {
                detail: error.message,
                code: "incompatible_host_version",
                incompatible: true,
              })
            : installError(422, { detail: error.message, code: "invalid_manifest" }),
        ),
      PluginDependencyInstallError: (error) =>
        Effect.succeed(
          installError(502, { detail: error.message, code: "dependency_install_failed" }),
        ),
      PluginStateBusyError: (error) =>
        Effect.succeed(installError(409, { detail: error.message, code: "plugin_state_busy" })),
      ConfigError: (error) =>
        Effect.succeed(installError(500, { detail: error.message, code: "install_failed" })),
      RefreshHomeInitializationError: (error) =>
        Effect.succeed(installError(500, { detail: error.message, code: "install_failed" })),
      PlatformError: (error) =>
        Effect.succeed(installError(500, { detail: error.message, code: "install_failed" })),
      SchemaError: (error) =>
        Effect.succeed(installError(500, { detail: error.message, code: "install_failed" })),
    }),
  );
});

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

const dispatchPlugin = Effect.fn("PluginHttp.dispatchPlugin")(function* () {
  const session = yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId, "*": subPath = "" } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const matched = yield* host.findRoute(pluginId, subPath);
  if (matched === undefined) return notFound;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const webRequest = yield* HttpServerRequest.toWeb(request);
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? Option.none<ArrayBuffer>()
      : yield* request.arrayBuffer.pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(API_MAX_BODY_BYTES),
          ),
          Effect.option,
        );
  if (request.method !== "GET" && request.method !== "HEAD" && Option.isNone(body)) {
    return HttpServerResponse.empty({ status: 413, headers: contentHeaders });
  }
  const hostContext: PluginRouteHostContext = {
    sessionId: session.sessionId,
    ...(session.localApprovalSession === true ? { localApprovalSession: true as const } : {}),
  };
  return yield* Effect.tryPromise({
    try: async () => {
      const headers = new Headers(webRequest.headers);
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("dpop");
      const pluginRequest = new Request(webRequest, {
        headers,
        ...(Option.isSome(body) && body.value.byteLength > 0 ? { body: body.value } : {}),
      });
      const response = await matched.handler(pluginRequest, matched.match, hostContext);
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

const dispatchLayer = Layer.mergeAll(
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId`, dispatchPlugin),
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId/*`, dispatchPlugin),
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
  HttpRouter.add("POST", PLUGIN_HOST_INSTALL_ROUTE, install),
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
