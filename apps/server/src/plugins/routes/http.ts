import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  PLUGIN_ACTIVE_LIST_ENDPOINT,
  PLUGIN_API_ROUTE_PREFIX,
  PLUGIN_CLIENT_ROUTE_PREFIX,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Mime from "effect/http/Mime";

import { authenticateRawRouteWithScope } from "../../http.ts";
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

const listPlugins = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  const host = yield* PluginHost.PluginHost;
  return HttpServerResponse.jsonUnsafe(yield* host.list, { headers: contentHeaders });
});

const dispatchPlugin = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId, "*": subPath = "" } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const handler = yield* host.findRoute(pluginId, subPath);
  if (handler === undefined) return notFound;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const webRequest = yield* HttpServerRequest.toWeb(request);
  return yield* Effect.tryPromise({
    try: async () => {
      const headers = new Headers(webRequest.headers);
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("dpop");
      const response = await handler(new Request(webRequest, { headers }));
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

export const layer = Layer.mergeAll(
  HttpRouter.add("GET", PLUGIN_ACTIVE_LIST_ENDPOINT, listPlugins),
  HttpRouter.add("*", `${PLUGIN_CLIENT_ROUTE_PREFIX}/:pluginId/client/*`, serveClientFile),
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId`, dispatchPlugin),
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId/*`, dispatchPlugin),
);
