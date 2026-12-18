import { describe, expect, it } from "@effect/vitest";

import {
  formatPluginIcon,
  parsePluginIcon,
  parsePluginIconLlmSelection,
  rankPluginIconsLocal,
  searchKubaiPluginIcons,
} from "./pluginIcon.ts";

describe("pluginIcon", () => {
  it("parses and formats kubai, lucide, emoji, asset, and legacy aliases", () => {
    expect(parsePluginIcon("rocket")).toEqual({ kind: "lucide", name: "rocket" });
    expect(parsePluginIcon("bar-chart")).toEqual({ kind: "lucide", name: "bar-chart-3" });
    expect(parsePluginIcon("kubai:folder")).toEqual({
      kind: "kubai",
      style: "duotone",
      name: "folder",
    });
    expect(parsePluginIcon("kubai:layered:calendar")).toEqual({
      kind: "kubai",
      style: "layered",
      name: "calendar",
    });
    expect(parsePluginIcon("kubai:unknown:folder")).toBeNull();
    expect(parsePluginIcon("🚀")).toEqual({ kind: "emoji", emoji: "🚀" });
    expect(parsePluginIcon("asset:./icons/logo.svg")).toEqual({
      kind: "asset",
      path: "icons/logo.svg",
    });
    expect(parsePluginIcon("asset:../secret.svg")).toBeNull();
    expect(formatPluginIcon({ kind: "kubai", style: "line", name: "terminal" })).toBe(
      "kubai:line:terminal",
    );
  });

  it("ranks icons semantically for English and Chinese queries", () => {
    const en = rankPluginIconsLocal({ pluginId: "site-monitor", title: "Uptime Monitor" }, 5);
    expect(en.length).toBe(5);
    expect(en[0]?.score).toBeGreaterThan(0);

    const zh = searchKubaiPluginIcons("账本", 5);
    expect(zh.length).toBeGreaterThan(0);

    const fallback = rankPluginIconsLocal({ pluginId: "zzz-unknown-xyz" }, 3);
    expect(fallback.length).toBe(3);
  });

  it("parses LLM icon selections strictly from candidates and backfills", () => {
    const candidates = rankPluginIconsLocal({ title: "Folder Calendar Terminal" }, 5);
    const chosen = parsePluginIconLlmSelection(
      `\`\`\`\n${candidates[2]!.name}, hallucinated-icon, ${candidates[0]!.name}\n\`\`\``,
      candidates,
      3,
    );
    expect(chosen?.map((item) => item.name)).toEqual([
      candidates[2]!.name,
      candidates[0]!.name,
      candidates[1]!.name,
    ]);
    expect(parsePluginIconLlmSelection("not-in-list", candidates, 3)).toBeNull();
  });
});
