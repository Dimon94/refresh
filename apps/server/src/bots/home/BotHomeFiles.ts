import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  BOT_DEFAULT_SOUL,
  BOT_DISCLOSURE_POINTERS,
  BOT_EXCELLENCE_PRINCIPLES,
  BOT_HEARTBEAT_TEMPLATE,
  BOT_OPERATING_RULES,
  LEGACY_BOT_SYSTEM_RULES,
} from "../botRuntimeContext.ts";
import { hash as hashSkillContent } from "../memory/storage.ts";
import { BUILT_IN_BOT_SKILLS, type BuiltInBotSkill } from "./builtInSkills.ts";

export const MANAGED_BLOCK_START = "<!-- refresh:managed:start -->";
export const MANAGED_BLOCK_END = "<!-- refresh:managed:end -->";
export const CLAUDE_BRIDGE_CONTENT = "@AGENTS.md\n";

const MANAGED_SKILLS_MANIFEST = ".refresh-managed-skills.json";
const BUILTIN_SKILLS_MANIFEST = ".refresh-builtin-skills.json";
const MAX_SKILL_DESCRIPTION_CHARS = 180;

const NATIVE_BOT_HOME_DRIVERS = new Set(["codex", "claudeAgent", "antigravity"]);

const managedSkillsManifestCodec = Schema.fromJsonString(
  Schema.Struct({
    managedDirs: Schema.Array(Schema.String),
  }),
);
const decodeManagedSkillsManifest = Schema.decodeUnknownOption(managedSkillsManifestCodec);
const encodeManagedSkillsManifest = Schema.encodeSync(managedSkillsManifestCodec);

const builtInSkillsManifestCodec = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        dirName: Schema.String,
        sha256: Schema.String,
      }),
    ),
  }),
);
const decodeBuiltInSkillsManifest = Schema.decodeUnknownOption(builtInSkillsManifestCodec);
const encodeBuiltInSkillsManifest = Schema.encodeSync(builtInSkillsManifestCodec);

export interface BotHomeSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly relativePath: string;
}

export interface ManagedAgentsInput {
  readonly name: string;
  readonly soul?: string | undefined;
  readonly prompt?: string | undefined;
  readonly skills: ReadonlyArray<BotHomeSkillSummary>;
}

export interface SyncBotHomeInput {
  readonly homeDir: string;
  readonly name: string;
  readonly soul?: string | undefined;
  readonly prompt?: string | undefined;
  readonly templateDir?: string | undefined;
  readonly onlyIfMissingOrLegacy?: boolean | undefined;
  readonly builtInSkills?: ReadonlyArray<BuiltInBotSkill> | undefined;
}

export function isNativeBotHomeDriver(driverKind: string | undefined): boolean {
  if (driverKind === undefined) return true;
  return NATIVE_BOT_HOME_DRIVERS.has(driverKind);
}

function compactSingleLine(value: string, maxChars: number): string {
  const collapsed = value.replaceAll(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\'", "'");
  }
  return trimmed;
}

export function parseSkillSummary(
  raw: string,
  fallbackName: string,
): { readonly name: string; readonly description: string } {
  const normalized = raw.replaceAll("\r\n", "\n");
  let name: string | undefined;
  let description: string | undefined;
  let body = normalized;

  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (fmMatch) {
    const fmLines = fmMatch[1]!.split("\n");
    body = normalized.slice(fmMatch[0].length);
    for (let i = 0; i < fmLines.length; i += 1) {
      const line = fmLines[i]!;
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let value = kv[2]!.trim();
      if (value === ">" || value === "|" || value === ">-" || value === "|-") {
        const blockLines: string[] = [];
        while (i + 1 < fmLines.length && /^[ \t]+/.test(fmLines[i + 1]!)) {
          i += 1;
          blockLines.push(fmLines[i]!.trim());
        }
        value = blockLines.join(" ");
      } else {
        value = stripYamlQuotes(value);
      }
      if (key === "name" && value.length > 0) name = value;
      if (key === "description" && value.length > 0) description = value;
    }
  }

  if (!description) {
    const firstBodyLine = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("<!--"));
    description = firstBodyLine ?? "On-demand skill.";
  }

  return {
    name: compactSingleLine(name || fallbackName, 80),
    description: compactSingleLine(description, MAX_SKILL_DESCRIPTION_CHARS),
  };
}

export function renderManagedAgentsBody(input: ManagedAgentsInput): string {
  const sections: string[] = [`# ${input.name.trim() || "Bot"}`];
  const soul = input.soul?.trim();
  const prompt = input.prompt?.trim();
  if (soul) sections.push(`## Identity\n\n${soul}`);
  if (prompt) sections.push(`## Role Instructions\n\n${prompt}`);
  sections.push(BOT_EXCELLENCE_PRINCIPLES);
  sections.push(BOT_OPERATING_RULES);

  if (input.skills.length > 0) {
    sections.push(
      [
        "## Skills",
        "",
        "Load a skill's full `SKILL.md` on demand only when the current task matches its summary.",
        ...input.skills.map(
          (skill) => `- **${skill.name}**: ${skill.description} (\`${skill.relativePath}\`)`,
        ),
      ].join("\n"),
    );
  } else {
    sections.push(
      [
        "## Skills",
        "",
        "No skills installed yet. Add skills under `.agents/skills/` or `.claude/skills/` as needed.",
      ].join("\n"),
    );
  }

  sections.push(BOT_DISCLOSURE_POINTERS);
  return sections.join("\n\n");
}

export function mergeManagedAgentsMd(existing: string | null, managedBody: string): string {
  const block = `${MANAGED_BLOCK_START}\n${managedBody.trim()}\n${MANAGED_BLOCK_END}`;
  if (existing === null || existing.trim().length === 0) {
    return `${block}\n`;
  }

  const startIdx = existing.indexOf(MANAGED_BLOCK_START);
  const endIdx =
    startIdx === -1
      ? -1
      : existing.indexOf(MANAGED_BLOCK_END, startIdx + MANAGED_BLOCK_START.length);

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + MANAGED_BLOCK_END.length);
    const combined = `${before}${block}${after}`;
    return combined.endsWith("\n") ? combined : `${combined}\n`;
  }

  if (existing.trim() === LEGACY_BOT_SYSTEM_RULES.trim()) {
    return `${block}\n`;
  }

  // Preserve all manually authored content verbatim when no managed markers exist.
  const preserved = existing.endsWith("\n") ? existing : `${existing}\n`;
  return `${block}\n\n${preserved}`;
}

const copyDirectoryRecursive = Effect.fn("BotHomeFiles.copyDirectoryRecursive")(function* (
  sourceDir: string,
  targetDir: string,
): Effect.fn.Return<
  void,
  import("effect/PlatformError").PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(targetDir, { recursive: true });
  const entries = yield* fs.readDirectoryEntries(sourceDir);
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const src = path.join(sourceDir, entry.name);
    const dst = path.join(targetDir, entry.name);
    if (entry.type === "Directory") {
      yield* copyDirectoryRecursive(src, dst);
    } else if (entry.type === "File") {
      const data = yield* fs.readFile(src);
      yield* fs.writeFile(dst, data);
    }
  }
});

const readOptionalFileString = Effect.fn("BotHomeFiles.readOptionalFileString")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
});

const listSkillDirNames = Effect.fn("BotHomeFiles.listSkillDirNames")(function* (dirPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs.readDirectoryEntries(dirPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as ReadonlyArray<FileSystem.DirectoryEntry>),
    ),
  );
  return new Set(
    entries
      .filter((entry) => entry.type === "Directory" && !entry.name.startsWith("."))
      .map((entry) => entry.name),
  );
});

const syncBuiltInSkills = Effect.fn("BotHomeFiles.syncBuiltInSkills")(function* (
  homeDir: string,
  builtInSkills: ReadonlyArray<BuiltInBotSkill>,
  templateDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const agentsSkillsDir = path.join(homeDir, ".agents", "skills");
  const claudeSkillsDir = path.join(homeDir, ".claude", "skills");
  const manifestPath = path.join(homeDir, ".agents", BUILTIN_SKILLS_MANIFEST);

  const previousRaw = yield* readOptionalFileString(manifestPath);
  const previousByDir = new Map<string, string>(
    previousRaw === null
      ? []
      : Option.match(decodeBuiltInSkillsManifest(previousRaw), {
          onNone: () => [],
          onSome: (parsed) => parsed.entries.map((entry) => [entry.dirName, entry.sha256] as const),
        }),
  );

  const templateDirNames =
    templateDir === undefined
      ? new Set<string>()
      : yield* listSkillDirNames(path.join(templateDir, "skills"));

  // Collect skill names already claimed by non-builtin directories so a user skill under another
  // folder name is never shadowed by a built-in skill of the same frontmatter name.
  const nonManagedNames = new Set<string>();
  for (const root of [agentsSkillsDir, claudeSkillsDir]) {
    const dirNames = yield* listSkillDirNames(root);
    for (const dirName of dirNames) {
      if (previousByDir.has(dirName)) continue;
      const raw = yield* readOptionalFileString(path.join(root, dirName, "SKILL.md"));
      if (raw === null) continue;
      nonManagedNames.add(parseSkillSummary(raw, dirName).name.toLowerCase());
    }
  }

  const nextBuiltInDirs = new Set(builtInSkills.map((skill) => skill.dirName));
  const nextEntries: Array<{ readonly dirName: string; readonly sha256: string }> = [];

  for (const [staleDir, prevHash] of previousByDir) {
    if (nextBuiltInDirs.has(staleDir) || templateDirNames.has(staleDir)) continue;
    if (!/^[A-Za-z0-9._-]+$/.test(staleDir) || staleDir === "." || staleDir === "..") continue;
    for (const root of [agentsSkillsDir, claudeSkillsDir]) {
      const skillFile = path.join(root, staleDir, "SKILL.md");
      const current = yield* readOptionalFileString(skillFile);
      if (current !== null && hashSkillContent(current) === prevHash) {
        yield* fs.remove(path.join(root, staleDir), { recursive: true, force: true });
      }
    }
  }

  for (const skill of builtInSkills) {
    if (templateDirNames.has(skill.dirName)) continue;
    const prevHash = previousByDir.get(skill.dirName);
    const nextHash = hashSkillContent(skill.content);
    const skillNameKey = parseSkillSummary(skill.content, skill.dirName).name.toLowerCase();
    const currentCopies = new Set<string>();

    if (prevHash === undefined) {
      const existsInAgents = yield* fs.exists(path.join(agentsSkillsDir, skill.dirName));
      const existsInClaude = yield* fs.exists(path.join(claudeSkillsDir, skill.dirName));
      if (existsInAgents || existsInClaude || nonManagedNames.has(skillNameKey)) {
        continue;
      }
    } else {
      let userModified = false;
      for (const root of [agentsSkillsDir, claudeSkillsDir]) {
        const existing = yield* readOptionalFileString(path.join(root, skill.dirName, "SKILL.md"));
        if (existing === skill.content) {
          currentCopies.add(root);
        } else if (existing !== null) {
          const existingHash = hashSkillContent(existing);
          if (existingHash !== prevHash && existingHash !== nextHash) {
            userModified = true;
            break;
          }
        }
      }
      if (userModified) {
        continue;
      }
    }

    for (const root of [agentsSkillsDir, claudeSkillsDir]) {
      if (currentCopies.has(root)) continue;
      const targetDir = path.join(root, skill.dirName);
      const targetFile = path.join(targetDir, "SKILL.md");
      const existing = yield* readOptionalFileString(targetFile);
      if (existing !== skill.content) {
        yield* fs.makeDirectory(targetDir, { recursive: true });
        yield* fs.writeFileString(targetFile, skill.content);
      }
    }
    nextEntries.push({ dirName: skill.dirName, sha256: nextHash });
  }

  if (nextEntries.length > 0 || previousByDir.size > 0) {
    const sortedEntries = nextEntries.toSorted((a, b) => a.dirName.localeCompare(b.dirName));
    const nextManifest = encodeBuiltInSkillsManifest({ entries: sortedEntries });
    if (nextManifest !== previousRaw) {
      yield* fs.makeDirectory(path.join(homeDir, ".agents"), { recursive: true });
      yield* fs.writeFileString(manifestPath, nextManifest);
    }
  }
});

const syncTemplateSkills = Effect.fn("BotHomeFiles.syncTemplateSkills")(function* (
  homeDir: string,
  templateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const templateSkillsDir = path.join(templateDir, "skills");
  const agentsSkillsDir = path.join(homeDir, ".agents", "skills");
  const claudeSkillsDir = path.join(homeDir, ".claude", "skills");
  const manifestPath = path.join(homeDir, ".agents", MANAGED_SKILLS_MANIFEST);

  const previousManaged = yield* fs.readFileString(manifestPath).pipe(
    Effect.map((raw) =>
      Option.match(decodeManagedSkillsManifest(raw), {
        onNone: () => [] as ReadonlyArray<string>,
        onSome: (parsed) => parsed.managedDirs,
      }),
    ),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as ReadonlyArray<string>),
    ),
  );

  const sourceEntries = yield* fs.readDirectoryEntries(templateSkillsDir).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as ReadonlyArray<FileSystem.DirectoryEntry>),
    ),
  );
  const nextManagedDirs = sourceEntries
    .filter((entry) => entry.type === "Directory" && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .toSorted((a, b) => a.localeCompare(b));
  const nextManagedSet = new Set(nextManagedDirs);

  for (const stale of previousManaged) {
    if (nextManagedSet.has(stale)) continue;
    if (!/^[A-Za-z0-9._-]+$/.test(stale) || stale === "." || stale === "..") continue;
    yield* fs.remove(path.join(agentsSkillsDir, stale), { recursive: true, force: true });
    yield* fs.remove(path.join(claudeSkillsDir, stale), { recursive: true, force: true });
  }

  for (const dirName of nextManagedDirs) {
    const src = path.join(templateSkillsDir, dirName);
    for (const root of [agentsSkillsDir, claudeSkillsDir]) {
      const dst = path.join(root, dirName);
      yield* fs.remove(dst, { recursive: true, force: true });
      yield* copyDirectoryRecursive(src, dst);
    }
  }

  if (nextManagedDirs.length > 0 || previousManaged.length > 0) {
    yield* fs.makeDirectory(path.join(homeDir, ".agents"), { recursive: true });
    yield* fs.writeFileString(
      manifestPath,
      encodeManagedSkillsManifest({ managedDirs: nextManagedDirs }),
    );
  }
});

export const scanBotHomeSkills = Effect.fn("BotHomeFiles.scanBotHomeSkills")(function* (
  homeDir: string,
  templateDir?: string,
  builtInSkills: ReadonlyArray<BuiltInBotSkill> = BUILT_IN_BOT_SKILLS,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const byName = new Map<string, BotHomeSkillSummary>();
  const seenDirNames = new Set<string>();

  const scanRoot = Effect.fnUntraced(function* (absRoot: string, relPrefix: string) {
    const entries = yield* fs.readDirectoryEntries(absRoot).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as ReadonlyArray<FileSystem.DirectoryEntry>),
      ),
    );
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (entry.type !== "Directory" || entry.name.startsWith(".")) continue;
      const skillFile = path.join(absRoot, entry.name, "SKILL.md");
      const raw = yield* fs.readFileString(skillFile).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      if (raw === null) continue;
      seenDirNames.add(entry.name);
      const parsed = parseSkillSummary(raw, entry.name);
      const key = parsed.name.toLowerCase();
      if (!byName.has(key)) {
        byName.set(key, {
          name: parsed.name,
          description: parsed.description,
          relativePath: `${relPrefix}/${entry.name}/SKILL.md`,
        });
      }
    }
  });

  yield* scanRoot(path.join(homeDir, ".agents", "skills"), ".agents/skills");
  yield* scanRoot(path.join(homeDir, ".claude", "skills"), ".claude/skills");
  if (templateDir !== undefined) {
    yield* scanRoot(path.join(templateDir, "skills"), ".agents/skills");
  }
  for (const skill of builtInSkills) {
    if (seenDirNames.has(skill.dirName)) continue;
    const parsed = parseSkillSummary(skill.content, skill.dirName);
    const key = parsed.name.toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, {
        name: parsed.name,
        description: parsed.description,
        relativePath: `.agents/skills/${skill.dirName}/SKILL.md`,
      });
    }
  }

  return Array.from(byName.values()).toSorted((a, b) => a.name.localeCompare(b.name));
});

export const syncBotHome = Effect.fn("BotHomeFiles.syncBotHome")(function* (
  input: SyncBotHomeInput,
  onMemorySeeded: Effect.Effect<void> = Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { homeDir } = input;
  const builtInSkills = input.builtInSkills ?? BUILT_IN_BOT_SKILLS;

  yield* fs.makeDirectory(homeDir, { recursive: true });
  yield* fs.makeDirectory(path.join(homeDir, "memory"), { recursive: true });
  yield* fs.makeDirectory(path.join(homeDir, "notes"), { recursive: true });
  yield* fs.makeDirectory(path.join(homeDir, ".agents", "skills"), { recursive: true });
  yield* fs.makeDirectory(path.join(homeDir, ".claude", "skills"), { recursive: true });

  const seedIfMissing = (filePath: string, content: string) =>
    fs.writeFileString(filePath, content, { flag: "wx" }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );

  const soulPath = path.join(homeDir, "SOUL.md");
  const initialSoul = input.soul?.trim() ? `${input.soul.trim()}\n` : BOT_DEFAULT_SOUL;
  const claudePath = path.join(homeDir, "CLAUDE.md");

  yield* seedIfMissing(path.join(homeDir, "MEMORY.md"), "# Memory\n");
  yield* onMemorySeeded;
  yield* seedIfMissing(path.join(homeDir, "HEARTBEAT.md"), BOT_HEARTBEAT_TEMPLATE);
  yield* seedIfMissing(soulPath, initialSoul);
  const existingSoul = yield* readOptionalFileString(soulPath);
  const resolvedSoul = input.soul?.trim() || existingSoul?.trim() || BOT_DEFAULT_SOUL.trim();

  yield* seedIfMissing(claudePath, CLAUDE_BRIDGE_CONTENT);

  yield* syncBuiltInSkills(homeDir, builtInSkills, input.templateDir);

  if (input.templateDir !== undefined) {
    yield* syncTemplateSkills(homeDir, input.templateDir);
  }

  const skills = yield* scanBotHomeSkills(homeDir, input.templateDir, builtInSkills);
  const agentsPath = path.join(homeDir, "AGENTS.md");
  const existing = yield* fs.readFileString(agentsPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );

  const hasManagedMarkers =
    existing !== null &&
    existing.includes(MANAGED_BLOCK_START) &&
    existing.includes(MANAGED_BLOCK_END);

  if (input.onlyIfMissingOrLegacy && hasManagedMarkers) {
    return {
      agentsPath,
      claudePath,
      soulPath,
      skills,
      managedBody: renderManagedAgentsBody({
        name: input.name,
        soul: resolvedSoul,
        prompt: input.prompt,
        skills,
      }),
    };
  }

  const managedBody = renderManagedAgentsBody({
    name: input.name,
    soul: resolvedSoul,
    prompt: input.prompt,
    skills,
  });
  const nextAgents = mergeManagedAgentsMd(existing, managedBody);
  if (nextAgents !== existing) {
    yield* fs.writeFileString(agentsPath, nextAgents);
  }

  return {
    agentsPath,
    claudePath,
    soulPath,
    skills,
    managedBody,
  };
});
