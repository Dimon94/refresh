// oxlint-disable effecttsgo/node-builtin-import -- standalone local git config setup script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ATTRIBUTE_LINE = "apps/*/src/i18n/translations/*.json merge=refresh-i18n-json";

function git(args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, { encoding: "utf8" }).trim();
}

const commonDir = git(["rev-parse", "--git-common-dir"]);
const infoDir = NodePath.join(commonDir, "info");
const attributesPath = NodePath.join(infoDir, "attributes");

NodeFS.mkdirSync(infoDir, { recursive: true });
const existing = NodeFS.existsSync(attributesPath)
  ? NodeFS.readFileSync(attributesPath, "utf8")
  : "";
if (!existing.split("\n").some((line) => line.trim() === ATTRIBUTE_LINE)) {
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  NodeFS.writeFileSync(attributesPath, `${existing}${prefix}${ATTRIBUTE_LINE}\n`, "utf8");
}

git(["config", "--local", "merge.refresh-i18n-json.name", "Refresh key-level i18n JSON merge"]);
git([
  "config",
  "--local",
  "merge.refresh-i18n-json.driver",
  "node scripts/refresh/merge-i18n-json.ts %O %A %B",
]);
git(["config", "--local", "rerere.enabled", "true"]);

process.stdout.write(
  `${JSON.stringify({ ok: true, attributesPath, mergeDriver: "refresh-i18n-json", rerere: true })}\n`,
);
