import { describe, expect, it } from "vite-plus/test";
import { verifyUpstreamBaseline } from "./verifyUpstreamBaseline.ts";

describe("verifyUpstreamBaseline", () => {
  it("reports both categories of invalid upstream changes in one result", () => {
    const patch = {
      id: "register-plugins",
      upstreamPath: "server.ts",
      summary: "Register plugin routes",
      reason: "Expose routes provided by plugins",
      exitCondition: "  ",
    };
    const baseline = {
      upstreamRepo: "pingdotgg/t3code",
      upstreamCommit: "baseline",
      syncedAt: "2026-12-08T00:00:00Z",
      patches: [
        patch,
        {
          ...patch,
          id: "plugin-command",
          upstreamPath: "cli.ts",
          exitCondition: "Upstream supports pluggable commands",
        },
      ],
    };

    expect(verifyUpstreamBaseline(baseline, ["server.ts", "cli.ts", "package.json"])).toEqual({
      ok: false,
      summary: { totalModified: 3, brandOnly: 0, behavior: 3 },
      unregistered: ["package.json"],
      missingExitCondition: ["server.ts"],
      stale: [],
      behaviorBudgetExceeded: false,
    });
  });

  it("separates brand-only patches from behavior patches, detects stale entries, and enforces maxBehaviorPatches", () => {
    const baseline = {
      upstreamRepo: "pingdotgg/t3code",
      upstreamCommit: "baseline",
      syncedAt: "2026-12-08T00:00:00Z",
      maxBehaviorPatches: 1,
      patches: [
        {
          id: "refresh-brand-readme",
          upstreamPath: "README.md",
          summary: "Brand copy",
          reason: "Refresh brand",
          exitCondition: "Brand overlay",
        },
        {
          id: "dd939-server",
          upstreamPath: "server.ts",
          summary: "Behavior patch",
          reason: "Bot scheduling",
          exitCondition: "Extension seam",
        },
        {
          id: "dd940-ws",
          upstreamPath: "ws.ts",
          summary: "Second behavior patch",
          reason: "RPC wiring",
          exitCondition: "Extension seam",
        },
        {
          id: "old-removed",
          upstreamPath: "gone.ts",
          summary: "Stale patch",
          reason: "Reverted",
          exitCondition: "Remove",
        },
      ],
    };

    expect(verifyUpstreamBaseline(baseline, ["README.md", "server.ts", "ws.ts"])).toEqual({
      ok: false,
      summary: { totalModified: 3, brandOnly: 1, behavior: 2, maxBehaviorPatches: 1 },
      unregistered: [],
      missingExitCondition: [],
      stale: ["gone.ts"],
      behaviorBudgetExceeded: true,
    });

    const cleanBaseline = {
      ...baseline,
      patches: baseline.patches.filter(
        (patch) => patch.upstreamPath !== "gone.ts" && patch.upstreamPath !== "ws.ts",
      ),
    };
    expect(verifyUpstreamBaseline(cleanBaseline, ["README.md", "server.ts"])).toEqual({
      ok: true,
      summary: { totalModified: 2, brandOnly: 1, behavior: 1, maxBehaviorPatches: 1 },
    });
  });
});
