import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { BOT_DEFAULT_SOUL, LEGACY_BOT_SYSTEM_RULES } from "../botRuntimeContext.ts";
import { voice } from "../BotVoice.ts";
import { BUILT_IN_BOT_SKILLS } from "./builtInSkills.ts";
import {
  CLAUDE_BRIDGE_CONTENT,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  mergeManagedAgentsMd,
  parseSkillSummary,
  scanBotHomeSkills,
  syncBotHome,
} from "./BotHomeFiles.ts";

describe("BotHomeFiles", () => {
  it("extracts skill name and single-line description from YAML frontmatter", () => {
    const parsed = parseSkillSummary(
      [
        "---",
        'name: "deploy-check"',
        "description: >",
        "  Verify production readiness",
        "  before promoting a build.",
        "---",
        "# Deploy Check",
        "Detailed steps here.",
      ].join("\n"),
      "fallback-dir",
    );
    expect(parsed).toEqual({
      name: "deploy-check",
      description: "Verify production readiness before promoting a build.",
    });
  });

  it("upgrades legacy BOT_SYSTEM_RULES template cleanly and preserves hand-edited user text", () => {
    const upgraded = mergeManagedAgentsMd(`${LEGACY_BOT_SYSTEM_RULES}\n`, "# Ops Bot\nRules");
    expect(upgraded).toContain(MANAGED_BLOCK_START);
    expect(upgraded).toContain("# Ops Bot");
    expect(upgraded).toContain(MANAGED_BLOCK_END);
    expect(upgraded).not.toContain("## Bot System Rules (Refresh)");

    const customExisting = "# My Custom Notes\n\nKeep these exact local guidelines.\n";
    const mergedCustom = mergeManagedAgentsMd(customExisting, "# Ops Bot\nRules v1");
    expect(mergedCustom).toContain(MANAGED_BLOCK_START);
    expect(mergedCustom).toContain("# Ops Bot\nRules v1");
    expect(mergedCustom).toContain(MANAGED_BLOCK_END);
    expect(mergedCustom).toContain(customExisting);

    const updated = mergeManagedAgentsMd(
      `Top user preface\n\n${mergedCustom}\nBottom user note\n`,
      "# Ops Bot\nRules v2",
    );
    expect(updated).toContain("Top user preface");
    expect(updated).toContain("# Ops Bot\nRules v2");
    expect(updated).not.toContain("Rules v1");
    expect(updated).toContain(customExisting);
    expect(updated).toContain("Bottom user note");
  });

  it.effect(
    "writes managed AGENTS.md with 5 neutral excellence principles, CLAUDE.md bridge, and dual-directory skills without deleting user skills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "bot-home-files-" });
        const homeDir = path.join(root, "home");
        const templateDir = path.join(root, "template");

        yield* fs.makeDirectory(path.join(templateDir, "skills", "triage"), { recursive: true });
        yield* fs.writeFileString(
          path.join(templateDir, "skills", "triage", "SKILL.md"),
          [
            "---",
            "name: issue-triage",
            "description: Classify incoming failures and pick the next reversible fix.",
            "---",
            "# Issue Triage",
            "Full instructions.",
          ].join("\n"),
        );
        yield* fs.makeDirectory(path.join(templateDir, "skills", "legacy-check"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(templateDir, "skills", "legacy-check", "SKILL.md"),
          "---\nname: legacy-check\ndescription: Temporary template skill.\n---\nBody\n",
        );

        // Pre-seed a user-authored custom skill and custom AGENTS.md notes.
        yield* fs.makeDirectory(path.join(homeDir, ".agents", "skills", "my-custom"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(homeDir, ".agents", "skills", "my-custom", "SKILL.md"),
          "---\nname: my-custom\ndescription: Owner custom skill that must survive sync.\n---\nCustom\n",
        );
        yield* fs.writeFileString(
          path.join(homeDir, "AGENTS.md"),
          "## Owner Local Override\nNever overwrite this paragraph.\n",
        );

        const first = yield* syncBotHome({
          homeDir,
          name: "Release Coordinator",
          soul: "Calm and direct engineering teammate.",
          prompt: "Verify build health and coordinate releases.",
          templateDir,
        });

        const agentsMd = yield* fs.readFileString(first.agentsPath);
        expect(agentsMd).toContain(MANAGED_BLOCK_START);
        expect(agentsMd).toContain(MANAGED_BLOCK_END);
        expect(agentsMd).toContain("# Release Coordinator");
        expect(agentsMd).toContain("Calm and direct engineering teammate.");
        expect(agentsMd).toContain("Verify build health and coordinate releases.");
        expect(agentsMd).toContain("## Owner Local Override\nNever overwrite this paragraph.");

        // Verify all 5 excellence principles and neutrality (no CEO naming).
        expect(agentsMd).toContain("Reactive Relay");
        expect(agentsMd).toContain("Act Before Replying & Verify Before Claiming");
        expect(agentsMd).toContain("Strict Owner-Only Gate");
        expect(agentsMd).toContain("Smart Quiet & High-Signal Rhythm");
        expect(agentsMd).toContain("Live Awareness + Progressive Disclosure");
        expect(agentsMd).not.toMatch(/\bCEO\b/i);

        // Verify progressive disclosure pointers and one-line skill summaries.
        expect(agentsMd).toContain("Structured Long-Term Memory");
        expect(agentsMd).toContain("memory_confirm");
        expect(agentsMd).toContain("standing_rules");
        expect(agentsMd).toContain("MEMORY.md");
        expect(agentsMd).toContain("bot_recall");
        expect(agentsMd).toContain("HEARTBEAT.md");
        expect(agentsMd).toContain("task_chain");
        expect(agentsMd).toContain(
          "- **issue-triage**: Classify incoming failures and pick the next reversible fix. (`.agents/skills/triage/SKILL.md`)",
        );
        expect(agentsMd).toContain(
          "- **my-custom**: Owner custom skill that must survive sync. (`.agents/skills/my-custom/SKILL.md`)",
        );

        // Verify CLAUDE.md bridge and dual-directory skills sync.
        expect(yield* fs.readFileString(first.claudePath)).toBe(CLAUDE_BRIDGE_CONTENT);
        expect(
          yield* fs.exists(path.join(homeDir, ".agents", "skills", "triage", "SKILL.md")),
        ).toBe(true);
        expect(
          yield* fs.exists(path.join(homeDir, ".claude", "skills", "triage", "SKILL.md")),
        ).toBe(true);

        // Customizing CLAUDE.md must be preserved on subsequent syncs.
        yield* fs.writeFileString(first.claudePath, "@AGENTS.md\n# Extra Claude Note\n");

        // Removing a template-managed skill cleans it from both skill directories while preserving user skills.
        yield* fs.remove(path.join(templateDir, "skills", "legacy-check"), { recursive: true });
        yield* syncBotHome({
          homeDir,
          name: "Release Coordinator v2",
          soul: "Calm and direct engineering teammate.",
          prompt: "Updated release instructions.",
          templateDir,
        });

        const updatedAgents = yield* fs.readFileString(first.agentsPath);
        expect(updatedAgents).toContain("# Release Coordinator v2");
        expect(updatedAgents).toContain("Updated release instructions.");
        expect(updatedAgents).toContain("## Owner Local Override\nNever overwrite this paragraph.");
        expect(updatedAgents).not.toContain("legacy-check");
        expect(yield* fs.exists(path.join(homeDir, ".agents", "skills", "legacy-check"))).toBe(
          false,
        );
        expect(yield* fs.exists(path.join(homeDir, ".claude", "skills", "legacy-check"))).toBe(
          false,
        );
        expect(
          yield* fs.exists(path.join(homeDir, ".agents", "skills", "my-custom", "SKILL.md")),
        ).toBe(true);
        expect(yield* fs.readFileString(first.claudePath)).toBe(
          "@AGENTS.md\n# Extra Claude Note\n",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "syncs the 7 built-in orchestration skills for new and upgraded Bots with progressive disclosure and runtime guardrails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "bot-builtin-skills-" });
        const freshHome = path.join(root, "fresh-bot");
        const legacyHome = path.join(root, "legacy-bot");

        yield* fs.makeDirectory(legacyHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(legacyHome, "AGENTS.md"),
          `${LEGACY_BOT_SYSTEM_RULES}\n`,
        );

        const expectedBuiltIns = [
          "bot-adversarial-review",
          "bot-dispatch",
          "bot-meditate",
          "bot-oops",
          "bot-quality",
          "bot-reflect",
          "bot-ruminate",
        ];

        for (const homeDir of [freshHome, legacyHome]) {
          const synced = yield* syncBotHome({
            homeDir,
            name: "Ops Bot",
          });
          const agentsMd = yield* fs.readFileString(synced.agentsPath);

          // Runtime guardrails are present and concise.
          expect(agentsMd).toContain("Front-load already-read conclusions");
          expect(agentsMd).toContain("Never run bare `sleep` commands");

          // All 6 built-in skills are synced to both .agents/skills and .claude/skills and indexed as 1-line summaries.
          for (const expectedName of expectedBuiltIns) {
            const agentsSkillPath = path.join(
              homeDir,
              ".agents",
              "skills",
              expectedName,
              "SKILL.md",
            );
            const claudeSkillPath = path.join(
              homeDir,
              ".claude",
              "skills",
              expectedName,
              "SKILL.md",
            );
            expect(yield* fs.exists(agentsSkillPath)).toBe(true);
            expect(yield* fs.exists(claudeSkillPath)).toBe(true);
            expect(agentsMd).toContain(`- **${expectedName}**:`);
            expect(agentsMd).toContain(`(\`.agents/skills/${expectedName}/SKILL.md\`)`);
          }

          // Progressive disclosure: full skill bodies must stay out of AGENTS.md.
          expect(agentsMd).not.toContain("## 5. 2-Strike Failure Circuit Breaker");
          expect(agentsMd).not.toContain("## 3. Early-Exit Gate");
          expect(agentsMd).not.toContain("## Core Rule: Suspect State Before Code");
          expect(agentsMd).not.toContain("## 5-Step Fail-Fast Assessment Pipeline");
          expect(agentsMd).not.toContain("## 3. Synthesize and Render Lead Judgment");
        }

        // Verify essential protocol content inside the 7 built-in skill definitions.
        const byDir = new Map(BUILT_IN_BOT_SKILLS.map((skill) => [skill.dirName, skill.content]));
        expect(byDir.get("bot-dispatch")).toContain("standing_rules");
        expect(byDir.get("bot-dispatch")).toContain("Plan-first");
        expect(byDir.get("bot-dispatch")).toContain("2 consecutive failures");
        expect(byDir.get("bot-dispatch")).toContain("runtime_transient");
        expect(byDir.get("bot-dispatch")).toContain("quality_rejected");
        expect(byDir.get("bot-dispatch")).toContain("context_high");
        expect(byDir.get("bot-dispatch")).toContain("parallelGroup");
        expect(byDir.get("bot-dispatch")).toContain("stageSkill");
        expect(byDir.get("bot-dispatch")).toContain("autonomyMode");
        expect(byDir.get("bot-reflect")).toContain("Encode Lessons in Structure");
        expect(byDir.get("bot-reflect")).toContain("memory_confirm");
        expect(byDir.get("bot-meditate")).toContain("Early-Exit Gate");
        expect(byDir.get("bot-meditate")).toContain("memory_revoke");
        expect(byDir.get("bot-oops")).toContain("Suspect State Before Code");
        expect(byDir.get("bot-oops")).toContain("Sibling Pattern Sweep");
        expect(byDir.get("bot-quality")).toContain("5-Step Fail-Fast Assessment Pipeline");
        expect(byDir.get("bot-quality")).toContain("gateVerdict");
        expect(byDir.get("bot-adversarial-review")).toContain("Lead Judgment");
        expect(byDir.get("bot-adversarial-review")).toContain("Skeptic");
        expect(byDir.get("bot-ruminate")).toContain("Frequency x Impact");
        expect(byDir.get("bot-ruminate")).toContain("retracted_keys");
        expect(byDir.get("bot-ruminate")).toContain("memory_confirm");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never overwrites pre-existing, renamed-collision, or user-edited built-in skills while still upgrading untouched ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "bot-builtin-override-" });
        const homeDir = path.join(root, "home");

        // 1. Pre-existing user skill with the same directory name as a built-in skill.
        const customDispatchContent =
          "---\nname: bot-dispatch\ndescription: Owner custom dispatch rules.\n---\n# Custom Dispatch\n";
        yield* fs.makeDirectory(path.join(homeDir, ".agents", "skills", "bot-dispatch"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(homeDir, ".agents", "skills", "bot-dispatch", "SKILL.md"),
          customDispatchContent,
        );

        // 2. Pre-existing user skill under a different folder claiming the same frontmatter name.
        const customReflectContent =
          "---\nname: bot-reflect\ndescription: Owner custom reflection flow.\n---\n# Custom Reflect\n";
        yield* fs.makeDirectory(path.join(homeDir, ".agents", "skills", "owner-reflect"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(homeDir, ".agents", "skills", "owner-reflect", "SKILL.md"),
          customReflectContent,
        );

        const initial = yield* syncBotHome({
          homeDir,
          name: "Custom Ops Bot",
        });
        const initialAgentsMd = yield* fs.readFileString(initial.agentsPath);

        // Pre-existing custom skills survive untouched and appear in the index without duplicates.
        expect(
          yield* fs.readFileString(
            path.join(homeDir, ".agents", "skills", "bot-dispatch", "SKILL.md"),
          ),
        ).toBe(customDispatchContent);
        expect(yield* fs.exists(path.join(homeDir, ".agents", "skills", "bot-reflect"))).toBe(
          false,
        );
        expect(initialAgentsMd).toContain(
          "- **bot-dispatch**: Owner custom dispatch rules. (`.agents/skills/bot-dispatch/SKILL.md`)",
        );
        expect(initialAgentsMd).toContain(
          "- **bot-reflect**: Owner custom reflection flow. (`.agents/skills/owner-reflect/SKILL.md`)",
        );
        expect(
          initial.skills.filter((skill) => skill.name.toLowerCase() === "bot-reflect"),
        ).toHaveLength(1);

        // 3. User edits a previously managed built-in skill in place; untouched built-in still upgrades.
        const editedOops =
          "---\nname: bot-oops\ndescription: Hand-tuned incident runbook.\n---\n# Local Oops\n";
        yield* fs.writeFileString(
          path.join(homeDir, ".agents", "skills", "bot-oops", "SKILL.md"),
          editedOops,
        );

        const upgradedBuiltIns = BUILT_IN_BOT_SKILLS.map((skill) =>
          skill.dirName === "bot-meditate"
            ? {
                dirName: "bot-meditate",
                content:
                  "---\nname: bot-meditate\ndescription: Upgraded meditate v2 description.\n---\n# Upgraded Meditate\n",
              }
            : skill,
        );

        const second = yield* syncBotHome({
          homeDir,
          name: "Custom Ops Bot",
          builtInSkills: upgradedBuiltIns,
        });
        const secondAgentsMd = yield* fs.readFileString(second.agentsPath);

        expect(
          yield* fs.readFileString(path.join(homeDir, ".agents", "skills", "bot-oops", "SKILL.md")),
        ).toBe(editedOops);
        expect(secondAgentsMd).toContain(
          "- **bot-oops**: Hand-tuned incident runbook. (`.agents/skills/bot-oops/SKILL.md`)",
        );
        expect(
          yield* fs.readFileString(
            path.join(homeDir, ".agents", "skills", "bot-meditate", "SKILL.md"),
          ),
        ).toContain("Upgraded meditate v2 description.");
        expect(secondAgentsMd).toContain(
          "- **bot-meditate**: Upgraded meditate v2 description. (`.agents/skills/bot-meditate/SKILL.md`)",
        );

        // Scanning an uninitialized home still falls back to built-in skill summaries for inline drivers.
        const emptyHome = path.join(root, "uninitialized-home");
        const scanned = yield* scanBotHomeSkills(emptyHome);
        expect(scanned.map((skill) => skill.name)).toEqual([
          "bot-adversarial-review",
          "bot-dispatch",
          "bot-meditate",
          "bot-oops",
          "bot-quality",
          "bot-reflect",
          "bot-ruminate",
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads each managed copy once for synchronization and once for the live index", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-skill-readback-" });
      const input = { homeDir, name: "Original" };
      yield* syncBotHome(input);
      const skillPath = path.join(homeDir, ".agents", "skills", "bot-dispatch", "SKILL.md");
      let reads = 0;
      const observe = {
        ...fs,
        readFileString: (...args: Parameters<typeof fs.readFileString>) =>
          Effect.suspend(() => {
            if (args[0] === skillPath) reads++;
            return fs.readFileString(...args);
          }),
      };
      const unchanged = yield* syncBotHome(input).pipe(
        Effect.provideService(FileSystem.FileSystem, observe),
      );
      expect(reads).toBe(2);
      expect(unchanged.managedBody).toContain("Original");

      const custom = "---\nname: bot-dispatch\ndescription: Fresh owner edit.\n---\n";
      yield* fs.writeFileString(skillPath, custom);
      const renamed = yield* syncBotHome({ ...input, name: "Renamed" });
      expect(renamed.managedBody).toContain("Renamed");
      expect(renamed.managedBody).toContain("Fresh owner edit.");
      expect(yield* fs.readFileString(skillPath)).toBe(custom);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves owner bytes through overlapping Home writes and a failed retry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-home-write-race-" });
      const agentsPath = path.join(homeDir, "AGENTS.md");
      const ownerPreface = "# Hand-authored preface\n\nKeep this.\n";
      const ownerTail = "\n## Hand-authored tail\n\nPreserve whitespace.  \n";
      const previous = ownerPreface + mergeManagedAgentsMd(null, "Old Bot") + ownerTail;
      yield* fs.writeFileString(agentsPath, previous, { mode: 0o640 });
      const before = yield* fs.readFileString(agentsPath);
      const beforeMode = (yield* fs.stat(agentsPath)).mode;

      const truncated = yield* Deferred.make<void>();
      const allowFirst = yield* Deferred.make<void>();
      const firstWritten = yield* Deferred.make<void>();
      let current = before;
      const readSnapshots: string[] = [];
      const writeSnapshots: string[] = [];
      let attempts = 0;
      const controlled = {
        ...fs,
        makeDirectory: () => Effect.void,
        readDirectoryEntries: () => Effect.succeed([]),
        readFileString: (file: string) =>
          Effect.sync(() => {
            if (file !== agentsPath) return "";
            readSnapshots.push(current);
            return current;
          }),
        writeFileString: (file: string, contents: string) =>
          Effect.gen(function* () {
            if (file !== agentsPath) return;
            const first = attempts++ === 0;
            if (first) {
              yield* fs.writeFileString(file, "");
              current = "";
              yield* Deferred.succeed(truncated, undefined);
              yield* Deferred.await(allowFirst);
            } else {
              yield* Deferred.await(firstWritten);
            }
            yield* fs.writeFileString(file, contents);
            current = contents;
            writeSnapshots.push(contents);
            if (first) yield* Deferred.succeed(firstWritten, undefined);
          }),
      };
      const input = { homeDir, name: "Renamed Bot", builtInSkills: [] };
      const sync = syncBotHome(input).pipe(
        Effect.provideService(FileSystem.FileSystem, controlled),
        Effect.zipWith(
          fs.readFileString(agentsPath),
          (result, persisted) => [result, persisted] as const,
        ),
      );
      const first = yield* sync.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(truncated);
      expect(yield* fs.readFileString(agentsPath)).toBe("");
      const second = yield* sync.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(allowFirst, undefined);
      const [firstResult, firstReadback] = yield* Fiber.join(first);
      const [secondResult, secondReadback] = yield* Fiber.join(second);
      const expected = mergeManagedAgentsMd(previous, firstResult.managedBody);
      expect(secondResult).toEqual(firstResult);
      expect([firstReadback, secondReadback]).toEqual([expected, expected]);
      expect(yield* fs.readFileString(agentsPath)).toBe(expected);
      expect(readSnapshots).toEqual([previous, expected]);
      expect(writeSnapshots).toEqual([expected]);
      expect((yield* fs.stat(agentsPath)).mode).toBe(beforeMode);

      const denied = yield* syncBotHome({ ...input, name: "Retry Bot" }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (file, contents, options) =>
            fs.writeFileString(file, contents, file === agentsPath ? { flag: "wx" } : options),
        }),
        Effect.exit,
      );
      expect(denied._tag).toBe("Failure");
      expect(yield* fs.readFileString(agentsPath)).toBe(expected);
      const retried = yield* syncBotHome({ ...input, name: "Retry Bot" });
      expect(yield* fs.readFileString(agentsPath)).toBe(
        mergeManagedAgentsMd(previous, retried.managedBody),
      );
      expect((yield* fs.stat(agentsPath)).mode).toBe(beforeMode);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "seeds default 5-principle partner SOUL.md for new Bots, embeds partner voice rules, and never overwrites user-edited SOUL.md",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "bot-soul-defaults-" });
        const newHome = path.join(root, "new-bot");
        const customHome = path.join(root, "custom-bot");

        // 1. Fresh manual Bot gets BOT_DEFAULT_SOUL seeded in SOUL.md and surfaced in AGENTS.md.
        const fresh = yield* syncBotHome({
          homeDir: newHome,
          name: "Partner Bot",
        });
        const seededSoul = yield* fs.readFileString(fresh.soulPath);
        expect(seededSoul).toBe(BOT_DEFAULT_SOUL);
        expect(seededSoul).toContain("Act & rhythm");
        expect(seededSoul).toContain("Verify before presenting");
        expect(seededSoul).toContain("Thin router & own reversible calls");
        expect(seededSoul).toContain("Human taste & direct accountability");
        expect(seededSoul).toContain("Evidence over chitchat");

        const freshAgents = yield* fs.readFileString(fresh.agentsPath);
        expect(freshAgents).toContain("Thin router & delivery verification");
        expect(freshAgents).toContain("Verify before presenting");

        // 2. Voice protocols encode all 5 partner behaviors concisely across direct and run channels.
        expect(voice.direct).toContain("execute real tools and finish the task in the same turn");
        expect(voice.direct).toContain("accountable partner, not a relay");
        expect(voice.direct).toContain("real visual captures");
        expect(voice.direct).toContain("filler closing questions");
        expect(voice.direct).toContain("voice-transcription slips");
        expect(voice.run).toContain("routine wakes, intermediate steps, and duplicate receipts");

        // 3. Existing user-customized SOUL.md must NEVER be overwritten on sync.
        const customSoul = "# Soul\n\nDry humor, brutal brevity, zero emojis.\n";
        yield* fs.makeDirectory(customHome, { recursive: true });
        yield* fs.writeFileString(path.join(customHome, "SOUL.md"), customSoul);

        const customSynced = yield* syncBotHome({
          homeDir: customHome,
          name: "Custom Persona Bot",
        });
        expect(yield* fs.readFileString(customSynced.soulPath)).toBe(customSoul);
        expect(yield* fs.readFileString(customSynced.agentsPath)).toContain(
          "Dry humor, brutal brevity, zero emojis.",
        );

        // Even a template sync must preserve a pre-existing user-edited SOUL.md on disk.
        const templateSynced = yield* syncBotHome({
          homeDir: customHome,
          name: "Custom Persona Bot",
          soul: "Template default persona",
        });
        expect(yield* fs.readFileString(templateSynced.soulPath)).toBe(customSoul);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
