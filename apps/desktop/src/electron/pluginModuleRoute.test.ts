import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  REFRESH_DESKTOP_DEV_SCHEME,
  REFRESH_DESKTOP_PLUGIN_MODULE_HEADER,
  REFRESH_DESKTOP_PLUGIN_MODULE_PATH,
  REFRESH_DESKTOP_SCHEME,
} from "@t3tools/shared/refreshBrand";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { makeDesktopProtocolHandler } from "./ElectronProtocol.ts";
import { DEFAULT_MAX_PLUGIN_MODULE_BYTES, makePluginModuleRoute } from "./pluginModuleRoute.ts";

// Real same-origin custom-scheme fetches in Chromium carry no Origin/Sec-Fetch-Site.
function chromiumSameOriginHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/javascript",
    [REFRESH_DESKTOP_PLUGIN_MODULE_HEADER]: "1",
  };
}

function explicitSameOriginHeaders(origin: string): Record<string, string> {
  return {
    ...chromiumSameOriginHeaders(),
    Origin: origin,
    "Sec-Fetch-Site": "same-origin",
  };
}

describe("desktop plugin modules", () => {
  it.effect("serves a posted plugin module from the app origin under the strict CSP", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
      const scheme = REFRESH_DESKTOP_SCHEME;
      const origin = `${scheme}://app`;
      const handler = yield* makeDesktopProtocolHandler({
        scheme,
        custom: () => undefined,
        assetDirectory: directory,
        clerkFrontendApiHostname: undefined,
      });
      const request = (pathname: string, init?: RequestInit) =>
        Effect.promise(() => handler(new Request(`${origin}${pathname}`, init)));

      const source = "export const slots = {};";
      const posted = yield* request(REFRESH_DESKTOP_PLUGIN_MODULE_PATH, {
        method: "POST",
        headers: chromiumSameOriginHeaders(),
        body: source,
      });
      assert.equal(posted.status, 201);
      const modulePath = yield* Effect.promise(() => posted.text());
      assert.match(modulePath, /^\/__refresh\/plugin-modules\/[0-9a-f]{64}\.js$/);

      const served = yield* request(modulePath);
      assert.equal(served.status, 200);
      assert.equal(yield* Effect.promise(() => served.text()), source);
      assert.include(served.headers.get("content-type") ?? "", "javascript");
      const policy = served.headers.get("content-security-policy") ?? "";
      assert.include(policy, "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'");
      assert.notInclude(
        policy.split(";").find((part) => part.includes("script-src")) ?? "",
        "blob:",
      );

      assert.equal((yield* request(`/__refresh/plugin-modules/${"0".repeat(64)}.js`)).status, 404);
      assert.equal((yield* request(modulePath, { method: "POST" })).status, 404);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects wrong-host, cross-origin, and missing-header requests", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
      const scheme = REFRESH_DESKTOP_DEV_SCHEME;
      const origin = `${scheme}://app`;
      const handler = yield* makeDesktopProtocolHandler({
        scheme,
        custom: () => undefined,
        assetDirectory: directory,
        clerkFrontendApiHostname: undefined,
      });

      const validPost = yield* Effect.promise(() =>
        handler(
          new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: chromiumSameOriginHeaders(),
            body: "export const dev = true;",
          }),
        ),
      );
      assert.equal(validPost.status, 201);
      const modulePath = yield* Effect.promise(() => validPost.text());

      const wrongHostGet = yield* Effect.promise(() =>
        handler(new Request(`${scheme}://evil.invalid${modulePath}`)),
      );
      assert.equal(wrongHostGet.status, 404);

      const wrongHostPost = yield* Effect.promise(() =>
        handler(
          new Request(`${scheme}://evil.invalid${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: chromiumSameOriginHeaders(),
            body: "export const evil = true;",
          }),
        ),
      );
      assert.equal(wrongHostPost.status, 404);

      const iframePost = yield* Effect.promise(() =>
        handler(
          new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: {
              Origin: "null",
              "Sec-Fetch-Site": "cross-site",
              "Content-Type": "text/plain",
            },
            body: "export const marker = 'inert-iframe-csrf';",
          }),
        ),
      );
      assert.equal(iframePost.status, 403);

      const wrongOriginSchemePost = yield* Effect.promise(() =>
        handler(
          new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: explicitSameOriginHeaders(`${REFRESH_DESKTOP_SCHEME}://app`),
            body: "export const wrongScheme = true;",
          }),
        ),
      );
      assert.equal(wrongOriginSchemePost.status, 403);

      const explicitCorrectPost = yield* Effect.promise(() =>
        handler(
          new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: explicitSameOriginHeaders(origin),
            body: "export const explicitCorrect = true;",
          }),
        ),
      );
      assert.equal(explicitCorrectPost.status, 201);

      const missingCustomHeaderPost = yield* Effect.promise(() =>
        handler(
          new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: {
              Origin: origin,
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "text/javascript",
            },
            body: "export const missingHeader = true;",
          }),
        ),
      );
      assert.equal(missingCustomHeaderPost.status, 403);

      const simpleContentTypePost = yield* Effect.promise(() =>
        handler(
          new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: {
              Origin: origin,
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "text/plain",
              [REFRESH_DESKTOP_PLUGIN_MODULE_HEADER]: "1",
            },
            body: "export const simpleContentType = true;",
          }),
        ),
      );
      assert.equal(simpleContentTypePost.status, 403);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects oversized payloads with 413 and evicts entries beyond configured caps", () =>
    Effect.gen(function* () {
      const origin = `${REFRESH_DESKTOP_SCHEME}://app`;
      const route = makePluginModuleRoute({
        expectedOrigin: origin,
        maxModuleBytes: 64,
        maxEntries: 2,
        maxTotalBytes: 96,
      });

      const post = (
        body: string | ReadableStream<Uint8Array>,
        extraHeaders?: Record<string, string>,
      ) =>
        Effect.promise(() => {
          const init: RequestInit & { duplex?: "half" } = {
            method: "POST",
            headers: { ...chromiumSameOriginHeaders(), ...extraHeaders },
            body,
          };
          if (typeof body !== "string") init.duplex = "half";
          return route(new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, init));
        });

      const get = (pathname: string) =>
        Effect.promise(() => route(new Request(`${origin}${pathname}`)));

      const oversized = yield* post("x".repeat(65));
      assert.equal(oversized?.status, 413);

      const oversizedStream = yield* post(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(40));
            controller.enqueue(new Uint8Array(40));
            controller.close();
          },
        }),
      );
      assert.equal(oversizedStream?.status, 413);

      const first = yield* post("a".repeat(40));
      assert.equal(first?.status, 201);
      const firstPath = yield* Effect.promise(() => first!.text());

      const second = yield* post("b".repeat(40));
      assert.equal(second?.status, 201);
      const secondPath = yield* Effect.promise(() => second!.text());

      // Touch the first entry so the second becomes least recently used.
      assert.equal((yield* get(firstPath))?.status, 200);

      // Adding a third 40-byte entry exceeds both maxEntries (2) and maxTotalBytes (96).
      const third = yield* post("c".repeat(40));
      assert.equal(third?.status, 201);
      const thirdPath = yield* Effect.promise(() => third!.text());

      assert.equal((yield* get(secondPath))?.status, 404);
      assert.equal((yield* get(firstPath))?.status, 200);
      assert.equal((yield* get(thirdPath))?.status, 200);

      const defaultRoute = makePluginModuleRoute({ expectedOrigin: origin });
      const overDefaultLimit = yield* Effect.promise(() =>
        defaultRoute(
          new Request(`${origin}${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}`, {
            method: "POST",
            headers: chromiumSameOriginHeaders(),
            body: "x".repeat(DEFAULT_MAX_PLUGIN_MODULE_BYTES + 1),
          }),
        ),
      );
      assert.equal(overDefaultLimit?.status, 413);
    }),
  );
});
