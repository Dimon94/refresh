import {
  BotId,
  botConversationThreadId,
  botHomeProjectId,
  type Bot,
  type BotRun,
} from "@t3tools/contracts/bots";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  hasBotLiveStatusStripContent,
  resolveBotSelectedThreadOwnership,
  resolveBotWorkbenchHeaderActivityState,
  shouldHideBotWorkbenchComposer,
  summarizeBotLiveStatus,
  type BotWorkbenchShellLike,
} from "./BotWorkbench.logic";

const botId = BotId.make("research-bot");
const homeProjectId = botHomeProjectId(botId);

function makeShell(
  id: ThreadId,
  overrides: Partial<BotWorkbenchShellLike> = {},
): BotWorkbenchShellLike {
  return {
    id,
    projectId: homeProjectId,
    deletedAt: null,
    archivedAt: null,
    activityPhase: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    interactionMode: "default",
    latestRun: null,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    ...overrides,
  };
}

describe("BotWorkbench.logic", () => {
  it("never hides composer for waiting or working background run threads, and keeps finished history read-only", () => {
    const runThreadId = ThreadId.make("bg-run-1");
    expect(
      shouldHideBotWorkbenchComposer({
        isViewingHistory: true,
        viewedShell: makeShell(runThreadId, { hasPendingApprovals: true }),
      }),
    ).toBe(false);
    expect(
      shouldHideBotWorkbenchComposer({
        isViewingHistory: true,
        viewedShell: makeShell(runThreadId, { hasPendingUserInput: true }),
      }),
    ).toBe(false);
    expect(
      shouldHideBotWorkbenchComposer({
        isViewingHistory: true,
        viewedShell: makeShell(runThreadId, {
          runtime: {
            status: "running",
            activeRunId: RunId.make("r-live"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-12-16T00:00:00.000Z",
          },
        }),
      }),
    ).toBe(false);
    expect(
      shouldHideBotWorkbenchComposer({
        isViewingHistory: true,
        viewedShell: makeShell(runThreadId),
      }),
    ).toBe(true);
    expect(
      shouldHideBotWorkbenchComposer({
        isViewingHistory: false,
        viewedShell: makeShell(botConversationThreadId(botId, 1)),
      }),
    ).toBe(false);
  });

  it("resolves ownership immediately via in-memory envShells without being truncated by RUNS_LIMIT", () => {
    const oldRunThreadId = ThreadId.make("bg-run-25");
    const ownedViaShell = resolveBotSelectedThreadOwnership({
      bot: { id: botId, homeProjectId },
      selectedThreadId: oldRunThreadId,
      envShells: [{ id: oldRunThreadId, projectId: homeProjectId }],
      links: [],
      runs: [],
      linksLoading: true,
      runsLoading: true,
    });
    expect(ownedViaShell).toEqual({
      owned: true,
      loadingOwnership: false,
      isConversation: false,
    });

    const stillLoading = resolveBotSelectedThreadOwnership({
      bot: { id: botId, homeProjectId },
      selectedThreadId: oldRunThreadId,
      envShells: [],
      links: [],
      runs: [],
      linksLoading: true,
      runsLoading: false,
    });
    expect(stillLoading).toEqual({
      owned: false,
      loadingOwnership: true,
      isConversation: false,
    });
  });

  it("takes max(direct chat state, background run state) for header avatar activity", () => {
    const convId = botConversationThreadId(botId, 1);
    const runId = ThreadId.make("bg-run-active");
    const idleConv = makeShell(convId);
    const toolRunShell = makeShell(runId, {
      activityPhase: "tool",
      runtime: {
        status: "running",
        activeRunId: RunId.make("r-1"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
    });
    const waitingRunShell = makeShell(runId, { hasPendingApprovals: true });
    const activeRun: Pick<BotRun, "threadId" | "outcome"> = {
      threadId: runId,
      outcome: { status: "running" },
    };

    expect(
      resolveBotWorkbenchHeaderActivityState({
        activeShell: idleConv,
        runningRuns: [],
        shellById: new Map([[convId, idleConv]]),
      }),
    ).toBe("idle");

    expect(
      resolveBotWorkbenchHeaderActivityState({
        activeShell: idleConv,
        runningRuns: [activeRun],
        shellById: new Map([[convId, idleConv]]),
      }),
    ).toBe("thinking");

    expect(
      resolveBotWorkbenchHeaderActivityState({
        activeShell: idleConv,
        runningRuns: [activeRun],
        shellById: new Map([
          [convId, idleConv],
          [runId, toolRunShell],
        ]),
      }),
    ).toBe("working");

    expect(
      resolveBotWorkbenchHeaderActivityState({
        activeShell: idleConv,
        runningRuns: [activeRun],
        shellById: new Map([
          [convId, idleConv],
          [runId, waitingRunShell],
        ]),
      }),
    ).toBe("waiting");
  });

  it("shows live status strip only when a run is active or breaker/mail needs attention", () => {
    const healthy: Pick<Bot, "wakeBreaker" | "mail"> = {};
    expect(hasBotLiveStatusStripContent({ bot: healthy, runningRuns: [] })).toBe(false);
    expect(
      hasBotLiveStatusStripContent({
        bot: healthy,
        runningRuns: [{ outcome: { status: "running" } }],
      }),
    ).toBe(true);
    expect(
      hasBotLiveStatusStripContent({
        bot: {
          wakeBreaker: {
            maxRunsPerHour: PositiveInt.make(20),
            trippedAt: IsoDateTime.make("2026-12-16T00:00:00.000Z"),
            trippedReason: null,
          },
        },
        runningRuns: [],
      }),
    ).toBe(true);
    expect(
      hasBotLiveStatusStripContent({
        bot: {
          mail: {
            mounted: true,
            paused: false,
            tripped: true,
            undeliveredReports: NonNegativeInt.make(0),
          },
        },
        runningRuns: [],
      }),
    ).toBe(true);
    expect(
      hasBotLiveStatusStripContent({
        bot: {
          mail: {
            mounted: true,
            paused: false,
            tripped: false,
            undeliveredReports: NonNegativeInt.make(1),
          },
        },
        runningRuns: [],
      }),
    ).toBe(true);
  });

  it("summarizes primary run, extra run count, and prioritized alerts for the compact strip", () => {
    const firstRun = { id: "r1", outcome: { status: "running" as const } };
    const secondRun = { id: "r2", outcome: { status: "running" as const } };
    const finishedRun = { id: "r3", outcome: { status: "succeeded" as const, summary: "Done" } };

    const summary = summarizeBotLiveStatus({
      bot: {
        wakeBreaker: {
          maxRunsPerHour: PositiveInt.make(12),
          trippedAt: IsoDateTime.make("2026-12-16T00:00:00.000Z"),
          trippedReason: null,
        },
        mail: {
          mounted: true,
          paused: false,
          tripped: false,
          undeliveredReports: NonNegativeInt.make(2),
        },
      },
      runningRuns: [firstRun, secondRun, finishedRun],
    });

    expect(summary).toEqual({
      hasContent: true,
      primaryRun: firstRun,
      extraRunCount: 1,
      alerts: ["wake_breaker", "undelivered_reports"],
      primaryAlert: "wake_breaker",
      extraAlertCount: 1,
    });
  });
});
