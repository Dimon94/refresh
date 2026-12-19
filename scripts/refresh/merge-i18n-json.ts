// oxlint-disable effecttsgo/node-builtin-import -- standalone git merge driver invoked directly by git.
import * as NodeFS from "node:fs";

type TranslationMap = Record<string, unknown>;

interface MergeI18nResult {
  readonly merged: TranslationMap;
  readonly conflicts: ReadonlyArray<string>;
}

const jsonEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const isPlainObject = (value: unknown): value is TranslationMap =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function mergeI18nTranslations(
  base: TranslationMap,
  ours: TranslationMap,
  theirs: TranslationMap,
): MergeI18nResult {
  const merged: TranslationMap = {};
  const conflicts: Array<string> = [];
  const orderedKeys = [...new Set([...Object.keys(ours), ...Object.keys(theirs)])];

  for (const key of orderedKeys) {
    const inBase = Object.hasOwn(base, key);
    const inOurs = Object.hasOwn(ours, key);
    const inTheirs = Object.hasOwn(theirs, key);

    if (inOurs && inTheirs) {
      const oursVal = ours[key];
      const theirsVal = theirs[key];
      if (jsonEqual(oursVal, theirsVal)) {
        merged[key] = oursVal;
      } else if (inBase && jsonEqual(oursVal, base[key])) {
        merged[key] = theirsVal;
      } else if (inBase && jsonEqual(theirsVal, base[key])) {
        merged[key] = oursVal;
      } else {
        merged[key] = oursVal;
        conflicts.push(key);
      }
      continue;
    }

    if (inOurs) {
      if (!inBase || !jsonEqual(ours[key], base[key])) {
        merged[key] = ours[key];
      }
      continue;
    }

    if (inTheirs) {
      if (!inBase || !jsonEqual(theirs[key], base[key])) {
        merged[key] = theirs[key];
      }
    }
  }

  return { merged, conflicts };
}

function runMergeDriver(basePath: string, oursPath: string, theirsPath: string): number {
  let base: unknown;
  let ours: unknown;
  let theirs: unknown;
  try {
    base = JSON.parse(NodeFS.readFileSync(basePath, "utf8"));
    ours = JSON.parse(NodeFS.readFileSync(oursPath, "utf8"));
    theirs = JSON.parse(NodeFS.readFileSync(theirsPath, "utf8"));
  } catch {
    return 1;
  }
  if (!isPlainObject(base) || !isPlainObject(ours) || !isPlainObject(theirs)) {
    return 1;
  }
  const { merged } = mergeI18nTranslations(base, ours, theirs);
  NodeFS.writeFileSync(oursPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return 0;
}

if (import.meta.main) {
  const [, , basePath, oursPath, theirsPath] = process.argv;
  if (!basePath || !oursPath || !theirsPath) {
    process.stderr.write("Usage: node scripts/refresh/merge-i18n-json.ts <base> <ours> <theirs>\n");
    process.exit(1);
  }
  process.exit(runMergeDriver(basePath, oursPath, theirsPath));
}
