import { describe, expect, it } from "vite-plus/test";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import {
  readInstalledRecords,
  verifyLinkedInstall,
  verifyPackageSources,
  verifyRejectedInstalls,
  withPluginCli,
} from "./installer.testkit.ts";

describe("Refresh plugin installer", () => {
  it(
    "S1: links a local plugin, creates its data directory and lists it as enabled",
    verifyLinkedInstall,
  );
  it(
    "S2: rejects incompatible or failing packages without modifying installed state",
    verifyRejectedInstalls,
  );

  it(
    "installs npm, tarball, and git sources using local fixtures and rolls back a failed package",
    verifyPackageSources,
  );

  it("replaces an installed version and records an explicitly accepted compatibility risk", () =>
    withPluginCli(async ({ cli, cliAtVersion, stateDir }) => {
      await cli("add", PLUGIN_FIXTURES.valid, "--link");
      await cliAtVersion("0.2.0", "add", PLUGIN_FIXTURES.validV2, "--link");
      await expect(readInstalledRecords(stateDir)).resolves.toMatchObject([
        { id: "fixture.valid", version: "0.2.0", status: "enabled" },
      ]);
      await expect(
        cliAtVersion("0.2.0", "add", PLUGIN_FIXTURES.valid, "--link"),
      ).rejects.toMatchObject({ stderr: expect.stringContaining("plugin requires ^0.1.0") });
      await expect(cli("list")).resolves.toBe("fixture.valid\t0.2.0\tenabled\n");
      await cliAtVersion("0.2.0", "add", PLUGIN_FIXTURES.valid, "--link", "--accept-risk");
      await expect(cli("list")).resolves.toBe(
        "fixture.valid\t0.1.0\tenabled (compatibility risk accepted)\n",
      );
    }));
});
