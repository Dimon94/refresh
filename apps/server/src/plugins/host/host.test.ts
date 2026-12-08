import { expect, it } from "vite-plus/test";

import incompatible from "../fixtures/incompatible-plugin/package.json" with { type: "json" };
import unknownSlot from "../fixtures/unknown-slot-plugin/package.json" with { type: "json" };
import { verifyHostUpgrade, verifyPluginIsolation, verifySafeMode } from "./host.testkit.ts";
import { validateManifest } from "./manifest.ts";

it("S1: confines context to the plugin and authenticates its API routes", verifyPluginIsolation);
it(
  "S4: persists safe mode for thrown, rejected and timed out activations without interrupting core HTTP",
  verifySafeMode,
);
it("S5: marks an enabled plugin incompatible after the host upgrades", verifyHostUpgrade);

it("validates manifest slots and checks the Refresh engine unless risk is accepted", () => {
  expect(validateManifest(incompatible, "0.1.0")).toEqual({
    ok: false,
    reason: expect.stringContaining("^9.0.0"),
  });
  expect(validateManifest(incompatible, "0.1.0", { acceptRisk: true }).ok).toBe(true);
  expect(
    validateManifest(unknownSlot, "0.1.0", {
      acceptRisk: true,
    }),
  ).toEqual({ ok: false, reason: expect.stringContaining('["slots"][0]') });
});
