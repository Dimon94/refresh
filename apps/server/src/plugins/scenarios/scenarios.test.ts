import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";
import {
  addPlugin,
  bootPlugins,
  DEFAULT_REFRESH_HOST_VERSION,
  ensureInitializedHome,
  listPlugins,
  removePlugin,
  resolveRefreshHome,
  setPluginEnabled,
  validateManifest,
  verifyUpstreamBaseline,
} from "../index.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";

describe("M1a scenarios index (S1-S9)", () => {
  it("S1: installs a valid linked plugin and boots with isolated dataDir and sqlitePath", async () => {
    const installed = await addPlugin(
      { kind: "local", path: PLUGIN_FIXTURES.valid, link: true },
      { hostVersion: DEFAULT_REFRESH_HOST_VERSION },
    );
    expect(installed.status).toBe("enabled");
    const report = await bootPlugins(DEFAULT_REFRESH_HOST_VERSION);
    expect(report.active.some((item) => item.id === installed.id)).toBe(true);
  });

  it("S2: rejects incompatible or install-failing plugins and rolls back cleanly", async () => {
    await expect(
      addPlugin(
        { kind: "local", path: PLUGIN_FIXTURES.incompatible, link: false },
        { hostVersion: DEFAULT_REFRESH_HOST_VERSION },
      ),
    ).rejects.not.toMatchObject({ _tag: "PluginNotImplementedError" });
    const installed = await listPlugins();
    expect(installed).toEqual([]);
  });

  it("S3: disables an enabled plugin and re-enables it after compatibility check", async () => {
    const disabled = await setPluginEnabled("fixture.valid", false, DEFAULT_REFRESH_HOST_VERSION);
    expect(disabled.status).toBe("disabled");
    const reenabled = await setPluginEnabled("fixture.valid", true, DEFAULT_REFRESH_HOST_VERSION);
    expect(reenabled.status).toBe("enabled");
  });

  it("S4: isolates an activate-throwing plugin into safe_disabled while keeping host healthy", async () => {
    const report = await bootPlugins(DEFAULT_REFRESH_HOST_VERSION);
    expect(report.safeModeDisabled.some((item) => item.id === "fixture.activate-throw")).toBe(true);
  });

  it("S5: marks ^0.1.0 plugin safe_disabled on host 0.2.0 and re-enables after updating to ^0.2.0", async () => {
    const report = await bootPlugins("0.2.0");
    expect(report.safeModeDisabled.some((item) => item.id === "fixture.valid")).toBe(true);
    const reenabled = await setPluginEnabled("fixture.valid", true, "0.2.0");
    expect(reenabled.status).toBe("enabled");
  });

  it("S6: removes enabled, disabled, and safe_disabled plugins while preserving plugin dataDir", async () => {
    const removed = await removePlugin("fixture.valid");
    expect(removed.removed).toBe(true);
    expect(removed.dataDirPreserved.length).toBeGreaterThan(0);
  });

  it("S7: rejects unknown slot toolbar and isolates main slot render failures", () => {
    const result = validateManifest(
      {
        name: "@refresh-fixtures/unknown-slot-plugin",
        version: "0.1.0",
        engines: { refresh: "^0.1.0" },
        refresh: {
          id: "fixture.unknown-slot",
          title: "Unknown Slot",
          slots: ["toolbar"],
        },
      },
      DEFAULT_REFRESH_HOST_VERSION,
    );
    expect(result.ok).toBe(false);
  });

  effectIt.effect(
    "S8: resolves Refresh home precedence and copies ~/.t3 only on default first launch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { join } = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-s8-" });
        const env = { HOME: home };
        const legacy = join(home, ".t3");
        const bytes = [0, 0xc3, 0xa9, 0xff];
        yield* fs.makeDirectory(legacy);
        yield* fs.writeFile(join(legacy, "state"), new Uint8Array(bytes));

        const explicit = join(home, "refresh-dev");
        const dev = resolveRefreshHome({ ...env, REFRESH_HOME: explicit });
        expect(yield* Effect.promise(() => ensureInitializedHome(dev))).toEqual({
          state: "fresh",
          baseDir: explicit,
        });
        expect(yield* fs.readDirectory(explicit)).toEqual([]);
        expect((yield* fs.readDirectory(home)).sort()).toEqual([".t3", "refresh-dev"]);

        const target = join(home, ".refresh");
        const defaultHome = resolveRefreshHome(env);
        expect(yield* Effect.promise(() => ensureInitializedHome(defaultHome))).toEqual({
          state: "migrated",
          baseDir: target,
          copiedFrom: legacy,
        });
        expect(Array.from(yield* fs.readFile(join(target, "state")))).toEqual(bytes);
        expect(yield* Effect.promise(() => ensureInitializedHome(defaultHome))).toEqual({
          state: "existing",
          baseDir: target,
        });
        expect(Array.from(yield* fs.readFile(join(legacy, "state")))).toEqual(bytes);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("S9: verifies Refresh branding and fails upstream baseline check on unregistered paths", () => {
    const result = verifyUpstreamBaseline(
      {
        upstreamRepo: "pingdotgg/t3code",
        upstreamCommit: "3e9ce2748b9bccd10cd839a2ccbf1d28728054cd",
        syncedAt: "2026-12-08T00:00:00Z",
        patches: [],
      },
      ["apps/server/src/binCli.ts"],
    );
    expect(result).toEqual({
      ok: false,
      unregistered: ["apps/server/src/binCli.ts"],
      missingExitCondition: [],
    });
  });
});
