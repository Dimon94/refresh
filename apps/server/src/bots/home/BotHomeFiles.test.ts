import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { LEGACY_BOT_SYSTEM_RULES } from "../botRuntimeContext.ts";
import {
  CLAUDE_BRIDGE_CONTENT,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  mergeManagedAgentsMd,
  parseSkillSummary,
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
});
