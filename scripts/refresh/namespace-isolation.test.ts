// oxlint-disable effecttsgo/node-builtin-import -- reads git diff and source files in repo governance test.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

// Shrink-only allowlist of legacy top-level Refresh keys added to upstream settings.ts before
// Stateful Namespace Isolation was enforced. New Refresh settings must live under `refresh`.
const LEGACY_TOP_LEVEL_SETTINGS_KEYS = new Set([
  "animatePluginIcons",
  "messageTranslation",
  "plugins",
]);

function extractAddedTopLevelSettingsKeys(diffText: string): Array<string> {
  const keys: Array<string> = [];
  for (const line of diffText.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const match =
      /^\+\s{2}([a-zA-Z0-9_]+):\s*(?:Schema\.|ForwardCompatibleOptional|MessageTranslationPreference)/.exec(
        line,
      );
    if (match?.[1]) keys.push(match[1]);
  }
  return keys;
}

describe("Refresh Stateful Namespace Isolation", () => {
  it("forbids adding new bare top-level Refresh keys to upstream settings.ts", () => {
    const baseline = JSON.parse(
      NodeFS.readFileSync(NodePath.join(REPO_ROOT, "refresh/upstream-baseline.json"), "utf8"),
    ) as { readonly upstreamCommit: string };
    const diff = NodeChildProcess.execFileSync(
      "git",
      ["diff", `${baseline.upstreamCommit}..HEAD`, "--", "packages/contracts/src/settings.ts"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    const workingDiff = NodeChildProcess.execFileSync(
      "git",
      ["diff", "--", "packages/contracts/src/settings.ts"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    const addedKeys = [
      ...new Set([
        ...extractAddedTopLevelSettingsKeys(diff),
        ...extractAddedTopLevelSettingsKeys(workingDiff),
      ]),
    ];
    const disallowed = addedKeys.filter(
      (key) => key !== "refresh" && !LEGACY_TOP_LEVEL_SETTINGS_KEYS.has(key),
    );
    expect(
      disallowed,
      "New Refresh settings must be nested under a `refresh` namespace in settings.ts rather than added as bare top-level keys.",
    ).toEqual([]);
  });

  it("uses refresh.* prefix for Refresh plugin localStorage keys", () => {
    const source = NodeFS.readFileSync(
      NodePath.join(REPO_ROOT, "apps/web/src/hooks/usePluginSidebarPinOverrides.ts"),
      "utf8",
    );
    expect(source).toContain('"refresh.pluginSidebarPinOverrides"');
    expect(source).not.toMatch(/useLocalStorage\(\s*"t3code\./);
  });
});
