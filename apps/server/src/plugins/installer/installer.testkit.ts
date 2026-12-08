// @effect-diagnostics nodeBuiltinImport:off -- Exercise the CLI with an isolated process and home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import type { PluginRegistryDocument } from "@t3tools/contracts";
import { expect } from "vite-plus/test";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { pluginDataDir, pluginInstallDir, pluginPackageDir, pluginRegistryPath } from "../paths.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const bin = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));

export async function withPluginCli(
  check: (fixture: {
    readonly stateDir: string;
    readonly cli: (...args: string[]) => Promise<string>;
    readonly cliAtVersion: (version: string, ...args: string[]) => Promise<string>;
  }) => Promise<void>,
) {
  await using home = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "refresh-plugin-cli-"),
  );
  const stateDir = NodePath.join(home.path, ".refresh", "userdata");
  const cliAtVersion = async (version: string, ...args: string[]) => {
    const { stdout } = await run(process.execPath, [bin, "plugin", ...args], {
      cwd: home.path,
      env: {
        PATH: process.env.PATH,
        HOME: home.path,
        USERPROFILE: home.path,
        REFRESH_HOST_VERSION: version,
      },
    });
    return stdout;
  };
  await check({
    stateDir,
    cli: (...args) => cliAtVersion("0.1.0", ...args),
    cliAtVersion,
  });
}

export const verifyLinkedInstall = () =>
  withPluginCli(async ({ stateDir, cli }) => {
    await expect(cli("add", PLUGIN_FIXTURES.valid, "--link")).resolves.toContain(
      "fixture.valid 0.1.0 (enabled)",
    );
    const directory = pluginPackageDir(stateDir, "fixture.valid");
    expect(await NodeFSP.readlink(directory)).toBe(await NodeFSP.realpath(PLUGIN_FIXTURES.valid));
    expect((await NodeFSP.stat(pluginDataDir(stateDir, "fixture.valid"))).isDirectory()).toBe(true);
    await expect(cli("list")).resolves.toContain("fixture.valid\t0.1.0\tenabled");
  });

async function snapshotDirectory(directory: string): Promise<unknown> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return await Promise.all(
    entries.map(async (entry) => {
      const file = NodePath.join(directory, entry.name);
      const contents = entry.isDirectory()
        ? await snapshotDirectory(file)
        : entry.isSymbolicLink()
          ? await NodeFSP.readlink(file)
          : await NodeFSP.readFile(file);
      return { name: entry.name, contents };
    }),
  );
}

export const verifyRejectedInstalls = () =>
  withPluginCli(async ({ stateDir, cli }) => {
    await cli("add", PLUGIN_FIXTURES.valid);
    const registryPath = pluginRegistryPath(stateDir);
    const installed = pluginInstallDir(stateDir);
    const lockfile = NodePath.join(installed, "fixture.valid", "pnpm-lock.yaml");
    const before = {
      registry: await NodeFSP.readFile(registryPath),
      lockfile: await NodeFSP.readFile(lockfile),
      installed: await snapshotDirectory(installed),
    };
    const rejected = [
      [PLUGIN_FIXTURES.incompatible, /plugin requires \^9\.0\.0/],
      [PLUGIN_FIXTURES.installFail, /pnpm install exited with code 1/],
    ] as const;
    for (const [fixture, reason] of rejected) {
      await expect(cli("add", fixture)).rejects.toMatchObject({
        stderr: expect.stringMatching(reason),
      });
      expect(await NodeFSP.readFile(registryPath)).toEqual(before.registry);
      expect(await NodeFSP.readFile(lockfile)).toEqual(before.lockfile);
      expect(await snapshotDirectory(installed)).toEqual(before.installed);
    }
    await expect(cli("list")).resolves.toBe("fixture.valid\t0.1.0\tenabled\n");
  });

export const readInstalledRecords = async (stateDir: string) => {
  const text = await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8");
  const registry: PluginRegistryDocument = JSON.parse(text);
  return registry.plugins;
};
