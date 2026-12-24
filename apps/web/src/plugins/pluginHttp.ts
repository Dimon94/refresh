import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentRawHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import { PLUGIN_CATALOG_EVENTS_ROUTE, pluginApiRoutePath } from "@t3tools/contracts/plugins";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  REFRESH_DESKTOP_PLUGIN_MODULE_HEADER,
  REFRESH_DESKTOP_PLUGIN_MODULE_PATH,
} from "@t3tools/shared/refreshBrand";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { PluginFetch } from "./types";

const requestPlugin = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:plugins:request",
  execute: ({
    environmentId,
    request,
    clientModule,
    response,
    timeoutMs,
  }: {
    readonly environmentId: EnvironmentId;
    readonly request: HttpClientRequest.HttpClientRequest;
    readonly clientModule?: boolean;
    readonly response?: boolean;
    readonly timeoutMs?: number;
  }) =>
    EnvironmentRegistry.EnvironmentRegistry.use((registry) =>
      registry.run(
        environmentId,
        Effect.gen(function* () {
          if (clientModule) {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
            if (
              prepared?.httpAuthorization === null &&
              new URL(prepared.httpBaseUrl).origin === window.location.origin
            ) {
              return { nativeUrl: new URL(request.url, prepared.httpBaseUrl).href } as const;
            }
          }
          if (response) {
            const pluginResponse = yield* executeConnectedEnvironmentRawHttpRequest(
              request,
              timeoutMs ?? 30_000,
              (raw) =>
                Effect.map(
                  raw.arrayBuffer,
                  (body) => new Response(body, { status: raw.status, headers: raw.headers }),
                ),
              { passThroughStatus: true },
            );
            return { response: pluginResponse } as const;
          }
          const contents = yield* executeConnectedEnvironmentRawHttpRequest(
            request,
            timeoutMs ?? 10_000,
            (response) => response.text,
          );
          return { contents } as const;
        }),
      ),
    ),
});

const streamPluginCatalog = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:plugins:catalog",
  execute: ({
    environmentId,
    onCatalog,
  }: {
    readonly environmentId: EnvironmentId;
    readonly onCatalog: (data: string) => void;
  }) =>
    EnvironmentRegistry.EnvironmentRegistry.use((registry) =>
      registry.run(
        environmentId,
        executeConnectedEnvironmentRawHttpRequest(
          HttpClientRequest.get(PLUGIN_CATALOG_EVENTS_ROUTE),
          75_000,
          (response) => {
            if ([401, 403, 404].includes(response.status)) return Effect.succeed(false);
            return HttpClientResponse.filterStatusOk(response).pipe(
              Effect.flatMap((reply) =>
                reply.headers["content-type"]?.startsWith("text/event-stream")
                  ? reply.stream.pipe(
                      Stream.interruptWhen(Effect.sleep("60 seconds")),
                      Stream.decodeText,
                      Stream.pipeThroughChannel(Sse.decode()),
                      Stream.runForEach((event) => Effect.sync(() => onCatalog(event.data))),
                      Effect.as(true),
                    )
                  : Effect.succeed(false),
              ),
            );
          },
          { passThroughStatus: true },
        ),
      ),
    ),
});

export function watchPluginCatalog(
  environmentId: EnvironmentId,
  onCatalog: (data: string) => void,
) {
  const stop = new AbortController();
  const watch = streamPluginCatalog.run(appAtomRegistry, { environmentId, onCatalog }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: () => Effect.succeed(false),
      EnvironmentScopeRequiredError: () => Effect.succeed(false),
      EnvironmentResourceNotFoundError: () => Effect.succeed(false),
    }),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- The catalog subscription reconnects during outages until its owner aborts it.
    Effect.retry(Schedule.spaced("2 seconds")),
    Effect.repeat({ schedule: Schedule.spaced("1 second"), while: (supported) => supported }),
  );
  void Effect.runPromise(watch, { signal: stop.signal }).catch(() => undefined);
  return () => stop.abort();
}

export async function fetchPluginText(
  environmentId: EnvironmentId,
  request: HttpClientRequest.HttpClientRequest,
  options?: { readonly timeoutMs?: number },
): Promise<string> {
  const result = await Effect.runPromise(
    requestPlugin.run(appAtomRegistry, {
      environmentId,
      request,
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    }),
  );
  return result.contents!;
}

export async function fetchPluginResponse(
  environmentId: EnvironmentId,
  request: HttpClientRequest.HttpClientRequest,
  options?: { readonly timeoutMs?: number },
): Promise<Response> {
  const result = await Effect.runPromise(
    requestPlugin.run(appAtomRegistry, {
      environmentId,
      request,
      response: true,
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    }),
  );
  return result.response!;
}

export async function importPluginModule(
  environmentId: EnvironmentId,
  path: string,
): Promise<unknown> {
  const result = await Effect.runPromise(
    requestPlugin.run(appAtomRegistry, {
      environmentId,
      request: HttpClientRequest.get(path),
      clientModule: true,
    }),
  );
  if ("nativeUrl" in result) return import(/* @vite-ignore */ result.nativeUrl);
  const contents = result.contents!;
  if (!/^https?:$/.test(window.location.protocol)) {
    // The desktop CSP allows only same-origin scripts, so the desktop protocol serves the module.
    const response = await fetch(REFRESH_DESKTOP_PLUGIN_MODULE_PATH, {
      method: "POST",
      headers: {
        "Content-Type": "text/javascript",
        [REFRESH_DESKTOP_PLUGIN_MODULE_HEADER]: "1",
      },
      body: contents,
    });
    if (!response.ok) {
      throw new Error(
        `Failed to stage desktop plugin module (${response.status} ${response.statusText})`,
      );
    }
    return import(/* @vite-ignore */ new URL(await response.text(), window.location.href).href);
  }
  // Native module requests cannot carry the paired environment's authorization headers.
  const url = URL.createObjectURL(new Blob([contents], { type: "text/javascript" }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createPluginFetch(environmentId: EnvironmentId, pluginId: string): PluginFetch {
  return async (path, init = {}) => {
    if (/^[a-z][a-z0-9+.-]*:|^\/|(^|\/)\.\.(\/|$)/i.test(path)) {
      throw new TypeError(`Plugin fetch path must stay under the plugin API: ${path}`);
    }
    let request = HttpClientRequest.make(init.method ?? "GET")(
      pluginApiRoutePath(pluginId, `/${path}`),
    ).pipe(HttpClientRequest.setHeaders({ ...init.headers }));
    if (init.body !== undefined) {
      request = HttpClientRequest.bodyText(
        request,
        init.body,
        init.headers?.["content-type"] ?? "application/json",
      );
    }
    const result = await Effect.runPromise(
      requestPlugin.run(appAtomRegistry, { environmentId, request, response: true }),
      init.signal ? { signal: init.signal } : undefined,
    );
    return result.response!;
  };
}
