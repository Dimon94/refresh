import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const BOT_SKILL_ROOTS = [".agents/skills", ".claude/skills"] as const;
export const TASK_CHAIN_REPORTING_SKILL_NAME = "task-chain-reporting";
const MANAGED_MANIFEST_FILE = ".refresh-managed-skills.json";

export const TASK_CHAIN_REPORTING_SKILL_MD = [
  "---",
  `name: ${TASK_CHAIN_REPORTING_SKILL_NAME}`,
  "description: Pull a delegated task chain by root task id using task_chain_query and write one concise scheduled report covering task results, questions requiring human judgment, and truthful chain cost.",
  "---",
  "",
  "# Task-Chain Reporting",
  "",
  "Use this Skill when asked to report on a delegated task chain (including from an ordinary ScheduledTask prompt).",
  "",
  "## Procedure",
  "",
  "1. Read the `rootTaskId` named in the prompt.",
  "2. Call the read-only `task_chain_query` MCP tool with `{ rootTaskId }`.",
  "3. If `found` is `false`, report clearly that no delegated task chain exists for that `rootTaskId` and stop.",
  "4. Otherwise produce one concise report for the conversation containing only:",
  "   - **Results**: outcome and summary of the root task and descendant tasks (without echoing intermediate chatter or raw transcripts).",
  "   - **Needs Human Decision**: every open question or `needs_input` item from the chain's Task Reports. Never make irreversible decisions on the human's behalf.",
  "   - **Cost**: the truthful chain cost from `cost` (known USD, tokens, source, and whether the aggregate is complete). Never report `unpriced`, `unavailable`, or missing cost as `$0` or `0` tokens.",
  '5. When running inside a Bot Run, finish with `refresh_bots` (`action: "runFinish"`) using the concise report as the summary.',
  "",
].join("\n");

const ManagedSkillsManifest = Schema.Struct({
  version: Schema.Literal(1),
  ownedBundled: Schema.optionalKey(Schema.Array(Schema.String)),
  ownedTemplate: Schema.optionalKey(Schema.Array(Schema.String)),
  ownedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(ManagedSkillsManifest));
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(ManagedSkillsManifest));

const BUNDLED_SKILL_FILES: ReadonlyArray<readonly [string, Uint8Array]> = [
  [
    `${TASK_CHAIN_REPORTING_SKILL_NAME}/SKILL.md`,
    new TextEncoder().encode(TASK_CHAIN_REPORTING_SKILL_MD),
  ],
];

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const readTemplateSkillFiles = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  skillsDir: string,
  prefix = "",
): Effect.Effect<ReadonlyArray<readonly [string, Uint8Array]>> =>
  fs.readDirectoryEntries(prefix === "" ? skillsDir : path.join(skillsDir, prefix)).pipe(
    Effect.flatMap((entries) =>
      Effect.forEach(
        entries.toSorted((a, b) => a.name.localeCompare(b.name)),
        (entry) => {
          const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          if (entry.type === "Directory") {
            return readTemplateSkillFiles(fs, path, skillsDir, rel);
          }
          if (entry.type === "File") {
            return fs.readFile(path.join(skillsDir, rel)).pipe(
              Effect.map((data) => [[rel, data] as const]),
              Effect.orElseSucceed(() => [] as ReadonlyArray<readonly [string, Uint8Array]>),
            );
          }
          return Effect.succeed([] as ReadonlyArray<readonly [string, Uint8Array]>);
        },
      ).pipe(Effect.map((groups) => groups.flat())),
    ),
    Effect.orElseSucceed(() => [] as ReadonlyArray<readonly [string, Uint8Array]>),
  );

const isSafeRelativePath = (rel: string): boolean => {
  if (rel.length === 0 || rel.startsWith("/") || rel.startsWith("\\")) return false;
  const segments = rel.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
};

const pruneEmptyParents = Effect.fn("Bots.pruneEmptyParents")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rootDir: string,
  startDir: string,
) {
  let current = startDir;
  const resolvedRoot = path.resolve(rootDir);
  while (path.resolve(current) !== resolvedRoot && path.resolve(current).startsWith(resolvedRoot)) {
    const entries = yield* fs.readDirectoryEntries(current).pipe(Effect.orElseSucceed(() => null));
    if (entries === null || entries.length > 0) break;
    yield* fs.remove(current).pipe(Effect.ignore);
    current = path.dirname(current);
  }
});

export interface MaterializeBotSkillsOptions {
  readonly templateDir?: string | undefined;
  readonly bundledFiles?: ReadonlyArray<readonly [string, Uint8Array]> | undefined;
}

/**
 * Materializes bundled and template Skills into every provider-discoverable Skill root
 * inside a Bot's private home directory. Idempotently refreshes host-owned files while
 * preserving any user-added Skills untouched.
 */
export const materializeBotSkills = Effect.fn("Bots.materializeBotSkills")(function* (
  homeDir: string,
  options?: MaterializeBotSkillsOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const desiredBundled = new Map<string, Uint8Array>();
  for (const [rel, data] of options?.bundledFiles ?? BUNDLED_SKILL_FILES) {
    if (isSafeRelativePath(rel)) desiredBundled.set(rel, data);
  }

  const hasTemplateDir = options?.templateDir !== undefined && options.templateDir.length > 0;
  const desiredTemplate = new Map<string, Uint8Array>();
  if (hasTemplateDir) {
    const templateSkillsDir = path.join(options.templateDir!, "skills");
    const templateFiles = yield* readTemplateSkillFiles(fs, path, templateSkillsDir);
    for (const [rel, data] of templateFiles) {
      if (isSafeRelativePath(rel) && !desiredBundled.has(rel)) {
        desiredTemplate.set(rel, data);
      }
    }
  }

  for (const relativeRoot of BOT_SKILL_ROOTS) {
    const rootDir = path.join(homeDir, relativeRoot);
    yield* fs.makeDirectory(rootDir, { recursive: true });

    const manifestPath = path.join(rootDir, MANAGED_MANIFEST_FILE);
    const existingManifestRaw = yield* fs
      .readFileString(manifestPath)
      .pipe(Effect.orElseSucceed(() => null));
    const decodedManifest =
      existingManifestRaw === null ? null : decodeManifest(existingManifestRaw);

    const prevBundled = new Set<string>(
      decodedManifest !== null && decodedManifest._tag === "Some"
        ? (decodedManifest.value.ownedBundled ??
            (decodedManifest.value.ownedFiles ?? []).filter((rel) => desiredBundled.has(rel)))
        : [],
    );
    const prevTemplate = new Set<string>(
      decodedManifest !== null && decodedManifest._tag === "Some"
        ? (decodedManifest.value.ownedTemplate ??
            (decodedManifest.value.ownedFiles ?? []).filter((rel) => !desiredBundled.has(rel)))
        : [],
    );

    // Prune retired bundled files owned by the host.
    for (const rel of prevBundled) {
      if (!isSafeRelativePath(rel) || desiredBundled.has(rel)) continue;
      const stalePath = path.join(rootDir, rel);
      yield* fs.remove(stalePath, { force: true }).pipe(Effect.ignore);
      yield* pruneEmptyParents(fs, path, rootDir, path.dirname(stalePath));
    }

    // Prune retired template files ONLY when a templateDir was explicitly supplied.
    // Callers without templateDir (conversations, groups, probes) preserve existing template skills.
    if (hasTemplateDir) {
      for (const rel of prevTemplate) {
        if (!isSafeRelativePath(rel) || desiredTemplate.has(rel) || desiredBundled.has(rel)) {
          continue;
        }
        const stalePath = path.join(rootDir, rel);
        yield* fs.remove(stalePath, { force: true }).pipe(Effect.ignore);
        yield* pruneEmptyParents(fs, path, rootDir, path.dirname(stalePath));
      }
    }

    const nextBundled = new Set<string>();
    for (const [rel, data] of desiredBundled) {
      const targetPath = path.join(rootDir, rel);
      const existing = yield* fs.readFile(targetPath).pipe(Effect.orElseSucceed(() => null));
      if (existing !== null && !prevBundled.has(rel)) {
        // Pre-existing user-authored file at the same path: never overwrite or claim ownership.
        continue;
      }
      nextBundled.add(rel);
      if (existing !== null && bytesEqual(existing, data)) continue;
      yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true });
      yield* fs.writeFile(targetPath, data);
    }

    const nextTemplate = new Set<string>(hasTemplateDir ? [] : prevTemplate);
    if (hasTemplateDir) {
      for (const [rel, data] of desiredTemplate) {
        const targetPath = path.join(rootDir, rel);
        const existing = yield* fs.readFile(targetPath).pipe(Effect.orElseSucceed(() => null));
        if (existing !== null && !prevTemplate.has(rel)) {
          // Pre-existing user-authored file at the same path: never overwrite or claim ownership.
          continue;
        }
        nextTemplate.add(rel);
        if (existing !== null && bytesEqual(existing, data)) continue;
        yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true });
        yield* fs.writeFile(targetPath, data);
      }
    }

    const nextManifestText = encodeManifest({
      version: 1,
      ownedBundled: [...nextBundled].toSorted((a, b) => a.localeCompare(b)),
      ownedTemplate: [...nextTemplate].toSorted((a, b) => a.localeCompare(b)),
    });
    if (existingManifestRaw !== nextManifestText) {
      yield* fs.writeFileString(manifestPath, nextManifestText);
    }
  }
});
