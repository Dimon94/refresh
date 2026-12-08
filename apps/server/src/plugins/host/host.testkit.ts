// @effect-diagnostics nodeBuiltinImport:off -- Run the real server against a temporary home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type PluginInstallRecord,
  type PluginRegistryDocument,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { pluginPackageDir, pluginRegistryPath, pluginsRootDir } from "../paths.ts";

const testToken = "refresh-plugin-host-test-session-token";
const bin = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));

type Fixture = {
  readonly directory: string;
  readonly id: string;
  readonly activateSource?: string;
  readonly inspectContext?: boolean;
};

const valid = { directory: PLUGIN_FIXTURES.valid, id: "fixture.valid" };

async function localPort() {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === "string") throw new Error("Expected a TCP test port.");
  return address.port;
}

async function withHost(
  version: string,
  fixtures: ReadonlyArray<Fixture>,
  check: (host: {
    readonly stateDir: string;
    readonly get: (path: string, authenticated?: boolean) => Promise<Response>;
    readonly post: (path: string) => Promise<Response>;
  }) => Promise<void>,
) {
  const home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "refresh-plugin-host-")),
  );
  const baseDir = NodePath.join(home, "state");
  const stateDir = NodePath.join(baseDir, "userdata");
  try {
    await NodeFSP.mkdir(pluginsRootDir(stateDir), { recursive: true });
    const plugins = await Promise.all(
      fixtures.map(async (fixture) => {
        const directory = pluginPackageDir(stateDir, fixture.id);
        await NodeFSP.cp(fixture.directory, directory, { recursive: true });
        const packageJson = JSON.parse(
          await NodeFSP.readFile(NodePath.join(directory, "package.json"), "utf8"),
        );
        packageJson.refresh.id = fixture.id;
        await NodeFSP.writeFile(
          NodePath.join(directory, "package.json"),
          JSON.stringify(packageJson),
        );
        if (fixture.activateSource !== undefined) {
          await NodeFSP.writeFile(NodePath.join(directory, "server.mjs"), fixture.activateSource);
        } else if (fixture.inspectContext) {
          const file = NodePath.join(directory, "server.mjs");
          const original = await NodeFSP.readFile(file, "utf8");
          await NodeFSP.writeFile(
            file,
            original.replace(
              "export function activate(ctx) {",
              `export function activate(ctx) {
            ctx.registerHttpRoute("/context", () => Response.json(Object.keys(ctx).sort()));
            ctx.registerHttpRoute("/client/client.mjs", () => Response.json({ pluginRoute: true }));
            ctx.registerHttpRoute("/client/missing.mjs", () => Response.json({ pluginRoute: true }));
          `,
            ),
          );
        }
        return {
          id: fixture.id,
          packageName: packageJson.name,
          version: packageJson.version,
          source: { kind: "local", path: fixture.directory, link: false },
          status: "enabled",
        } satisfies PluginInstallRecord;
      }),
    );
    await NodeFSP.writeFile(
      pluginRegistryPath(stateDir),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-08T00:00:00Z",
        plugins,
      } satisfies PluginRegistryDocument),
    );

    const port = await localPort();
    const origin = `http://127.0.0.1:${port}`;
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        bin,
        "serve",
        "--base-dir",
        baseDir,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--dev-url",
        "http://127.0.0.1:9",
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          T3CODE_DEV_AUTH_TOKEN: testToken,
          REFRESH_HOST_VERSION: version,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const output = NodeReadline.createInterface({ input: child.stdout });
    const readiness = Promise.withResolvers<void>();
    output.on("line", (line) => {
      if (line.startsWith("Connection string: ")) readiness.resolve();
    });
    const timeout = AbortSignal.timeout(15_000);
    const startupTimeout = new Promise<never>((_, reject) => {
      timeout.addEventListener(
        "abort",
        () => {
          reject(new Error(`Plugin test server startup timed out.\n${stderr}`));
        },
        { once: true },
      );
    });
    try {
      await Promise.race([
        readiness.promise,
        startupTimeout,
        exited.then((code) => {
          throw new Error(`Plugin test server exited with code ${code}.\n${stderr}`);
        }),
      ]);
      const request = (method: "GET" | "POST", path: string, authenticated = true) =>
        Effect.runPromise(
          HttpClient.execute(
            HttpClientRequest.make(method)(new URL(path, origin), {
              headers: {
                [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
                ...(authenticated ? { authorization: `Bearer ${testToken}` } : {}),
              },
            }),
          ).pipe(
            Effect.map((response) => Option.getOrThrow(HttpClientResponse.toWeb(response))),
            Effect.timeout("5 seconds"),
            Effect.provide(FetchHttpClient.layer),
          ),
        );
      await check({
        stateDir,
        get: (path, authenticated) => request("GET", path, authenticated),
        post: (path) => request("POST", path),
      });
    } finally {
      output.close();
      child.kill();
      await exited;
    }
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
}

export const verifyPluginIsolation = () =>
  withHost("0.1.0", [{ ...valid, inspectContext: true }], async ({ get, post, stateDir }) => {
    expect((await get("/api/plugins/fixture.valid/ping", false)).status).toBe(401);
    expect((await get("/api/plugins", false)).status).toBe(401);
    const ping = await get("/api/plugins/fixture.valid/ping");
    expect(ping.status).toBe(200);
    const dataDir = NodePath.join(stateDir, "plugins-data", "fixture.valid");
    expect(await ping.json()).toEqual({
      ok: true,
      pluginId: "fixture.valid",
      dataDir,
      sqlitePath: NodePath.join(dataDir, "plugin.sqlite"),
    });
    expect(await (await get("/api/plugins/fixture.valid/context")).json()).toEqual([
      "dataDir",
      "onDispose",
      "pluginId",
      "registerHttpRoute",
      "sqlitePath",
    ]);
    const listing = await get("/api/plugins");
    expect(listing.status).toBe(200);
    const clientUrl = "/api/plugins/fixture.valid/client/client.mjs";
    expect(await listing.json()).toMatchObject({
      hostVersion: "0.1.0",
      plugins: [
        { pluginId: valid.id, status: "enabled", slots: ["sidebar", "main", "config"], clientUrl },
      ],
    });
    const client = await get(clientUrl, false);
    expect(client.status).toBe(200);
    expect(client.headers.get("content-type")).toMatch(/javascript/);
    expect(await client.text()).toBe(
      await NodeFSP.readFile(NodePath.join(valid.directory, "client.mjs"), "utf8"),
    );
    expect((await get("/api/plugins/fixture.valid/client/server.mjs", false)).status).toBe(404);
    expect((await get("/api/plugins/fixture.valid/client/missing.mjs")).status).toBe(404);
    expect((await post(clientUrl)).status).toBe(404);
  });

export const verifySafeMode = () =>
  withHost(
    "0.1.0",
    [
      { directory: PLUGIN_FIXTURES.activateThrow, id: "fixture.activate-throw" },
      {
        directory: PLUGIN_FIXTURES.activateThrow,
        id: "fixture.reject",
        activateSource: `export async function activate(ctx) {
        ctx.registerHttpRoute("/before-crash", () => Response.json({ ok: true }));
        throw new Error("Async activation failed");
      }`,
      },
      {
        directory: PLUGIN_FIXTURES.activateThrow,
        id: "fixture.timeout",
        activateSource: `export function activate(ctx) {
        ctx.registerHttpRoute("/before-crash", () => Response.json({ ok: true }));
        return new Promise(() => {});
      }`,
      },
      valid,
    ],
    async ({ get, stateDir }) => {
      const failures = [
        ["fixture.activate-throw", "Simulated plugin activation crash"],
        ["fixture.reject", "Async activation failed"],
        ["fixture.timeout", "timed out"],
      ] as const;
      const listing = await (await get("/api/plugins")).json();
      const registry = JSON.parse(await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8"));
      for (const [id, reason] of failures) {
        const expectation = { status: "safe_disabled", lastError: expect.stringContaining(reason) };
        expect(listing).toMatchObject({
          plugins: expect.arrayContaining([
            expect.objectContaining({ pluginId: id, ...expectation }),
          ]),
        });
        expect(registry.plugins).toContainEqual(expect.objectContaining({ id, ...expectation }));
        expect((await get(`/api/plugins/${id}/before-crash`)).status).toBe(404);
      }
      expect((await get("/api/plugins/fixture.valid/ping")).status).toBe(200);
      expect((await get("/api/orchestration/shell")).status).toBe(200);
    },
  );

export const verifyHostUpgrade = () =>
  withHost("0.2.0", [valid], async ({ get, stateDir }) => {
    const failure = {
      status: "safe_disabled",
      lastError: expect.stringContaining(
        "Incompatible Refresh host version 0.2.0; plugin requires ^0.1.0",
      ),
    };
    expect(await (await get("/api/plugins")).json()).toMatchObject({
      hostVersion: "0.2.0",
      plugins: [{ pluginId: valid.id, ...failure }],
    });
    expect(JSON.parse(await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8"))).toMatchObject({
      plugins: [{ id: valid.id, ...failure }],
    });
    expect((await get("/api/plugins/fixture.valid/ping")).status).toBe(404);
    expect((await get("/api/orchestration/shell")).status).toBe(200);
  });
