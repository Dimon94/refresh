import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { BotId, botConversationThreadId } from "@t3tools/contracts/bots";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  BOT_CONVERSATION_COMPACTION_INSTRUCTIONS,
  renderRecentConversationTail,
} from "../bots/conversations/BotCompaction.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";
import * as CodexAdapter from "./Adapters/CodexAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { makeFakeCodexClient } from "./Adapters/CodexFakeClient.ts";

import {
  BOT_CONVERSATION_SOFT_COMPACT_TOKENS,
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  backgroundCompactionTokenCounts,
  effectiveBackgroundCompactionThreshold,
  invalidatesBackgroundCompaction,
  providerThreadUsageByRun,
  shouldPreCompactBotReceiptTurn,
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionSource,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as EventSink from "./EventSink.ts";
import { BOT_COMPACTION_HYSTERESIS_GROWTH_TOKENS } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";

const now = DateTime.makeUnsafe(Date.parse("2026-12-10T12:00:00.000Z"));
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const threadId = ThreadId.make("thread-bg");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread-bg");
const modelSelection = { instanceId, model: "claude-haiku-4-5" };
const nodeId = NodeId.make("node-bg");

const source: BackgroundCompactionSource = {
  appThreadId: threadId,
  providerThreadId,
  providerSessionId: ProviderSessionId.make("provider-session-bg"),
  providerInstanceId: instanceId,
  sourceNativeThreadId: "native-source",
  modelSelection,
  requiresUnpinnedHead: true,
  usedTokensAtCut: 45_000,
};
const compaction: PreparedBackgroundCompaction = {
  ...source,
  prepared: {
    nativeThreadId: "native-copy",
    sourceNativeThreadId: "native-source",
    cutPoint: "cut-uuid",
    afterTokenCount: 8_000,
  },
};

const providerThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: instanceId,
  providerSessionId: source.providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("claudeAgent"),
    nativeId: "native-source",
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 2,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  createdAt: now,
  updatedAt: now,
};

const run = (ordinal: number, overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make(`run-${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make(`message-${ordinal}`),
  rootNodeId: nodeId,
  activeAttemptId: RunAttemptId.make(`attempt-${ordinal}`),
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const usage = (usedTokens: number, minute: number): OrchestrationV2ProviderTurnTokenUsage => ({
  usedTokens,
  maxTokens: 200_000,
  autoCompactThreshold: 67_000,
  updatedAt: `2026-12-10T12:${String(minute).padStart(2, "0")}:00.000Z`,
});

const event = (
  type: OrchestrationV2DomainEvent["type"],
  payload: unknown,
  eventThreadId = threadId,
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`event-${type}`),
    type,
    threadId: eventThreadId,
    occurredAt: now,
    payload,
  }) as OrchestrationV2DomainEvent;

it("counts only growth in the space left after adopting a compacted copy", () => {
  const adopted = { ...usage(56_708, 1), autoCompactThreshold: 87_000 };
  expect(shouldPrepareBackgroundCompaction(adopted)).toBe(true);
  expect(shouldPrepareBackgroundCompaction(adopted, undefined, 56_708)).toBe(false);
  expect(
    shouldPrepareBackgroundCompaction({ ...adopted, usedTokens: 56_785 }, undefined, 56_708),
  ).toBe(false);
  expect(
    shouldPrepareBackgroundCompaction({ ...adopted, usedTokens: 76_398 }, undefined, 56_708),
  ).toBe(true);
});

describe("invalidatesBackgroundCompaction", () => {
  it("drops the compaction once the session moves on", () => {
    const otherNative = {
      ...providerThread,
      nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-recovered" },
    };
    const rewound = {
      ...providerThread,
      nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "earlier-head" },
    };
    const compactionItem = {
      id: TurnItemId.make("item-compaction"),
      threadId,
      runId: RunId.make("run-2"),
      nodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "Compacting context",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "compaction",
      driver: ProviderDriverKind.make("claudeAgent"),
    };
    const otherModel = { ...modelSelection, model: "claude-sonnet-4-6" };
    const moved = [
      // Rollback, lost-session recovery, or a fresh session after a failed fork.
      event("provider-thread.updated", otherNative),
      // Rollback to an earlier turn pins the head.
      event("provider-thread.updated", rewound),
      // A /compact Claude ran itself, or one a user sent while the copy was prepared.
      event("turn-item.updated", compactionItem),
      event("run.created", run(3, { modelSelection: otherModel })),
      event(
        "run.created",
        run(3, { providerThreadId: ProviderThreadId.make("provider-thread-codex") }),
      ),
      event("thread.model-selection-updated", { modelSelection: otherModel }),
      event("thread.provider-switched", {}),
      event("thread.archived", {}),
      event("thread.deleted", {}),
      // Force stop or an idle release ends the session the copy was made on.
      event("provider-session.detached", {
        providerSessionId: source.providerSessionId,
        detachedAt: now,
      }),
      event("provider-session.updated", { id: source.providerSessionId, status: "stopped" }),
      event("provider-session.updated", { id: source.providerSessionId, status: "error" }),
      // Stop or Force stop, which can keep the session alive for a queued follow-up.
      event("run.updated", run(2, { status: "interrupted" })),
      // Rollback discards runs the copy was built from, even with the same native session.
      event("run.updated", run(2, { status: "rolled_back" })),
    ];
    for (const movedOn of moved) {
      expect(invalidatesBackgroundCompaction(source, movedOn), movedOn.type).toBe(true);
      if (
        movedOn.type === "provider-session.detached" ||
        movedOn.type === "provider-session.updated"
      ) {
        const start = { appThreadId: threadId, providerThreadId };
        expect(invalidatesBackgroundCompaction(start, movedOn)).toBe(true);
        const other = { ...movedOn, threadId: ThreadId.make("other-thread") };
        expect(invalidatesBackgroundCompaction(start, other)).toBe(false);
        expect(invalidatesBackgroundCompaction(source, other)).toBe(false);
      }
    }
    const unchanged = [
      event("provider-thread.updated", { ...providerThread, status: "active" }),
      // A queued message on the same session and selection only adds to the tail.
      event("run.created", run(3)),
      event("thread.model-selection-updated", { modelSelection }),
      event("turn-item.updated", {
        ...compactionItem,
        providerThreadId: ProviderThreadId.make("other"),
      }),
      event("thread.archived", {}, ThreadId.make("other-thread")),
      event("provider-session.detached", {
        providerSessionId: ProviderSessionId.make("other-session"),
        detachedAt: now,
      }),
      event("provider-session.updated", { id: source.providerSessionId, status: "running" }),
      event("run.updated", run(2, { status: "completed" })),
      event(
        "run.updated",
        run(2, { status: "interrupted", providerThreadId: ProviderThreadId.make("other") }),
      ),
      event(
        "run.updated",
        run(2, { status: "rolled_back", providerThreadId: ProviderThreadId.make("other") }),
      ),
    ];
    for (const kept of unchanged) {
      expect(invalidatesBackgroundCompaction(source, kept), kept.type).toBe(false);
    }
  });
});

describe("backgroundCompactionMatches", () => {
  it("needs the same native session, no pinned head, and the same selection", () => {
    const current = { providerThread, run: run(3) };
    expect(backgroundCompactionMatches(source, current)).toBe(true);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        run: run(3, { modelSelection: { ...modelSelection, model: "claude-sonnet-4-6" } }),
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "head" },
        },
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-copy" },
        },
      }),
    ).toBe(false);
  });
});

describe("backgroundCompactionApplyReason", () => {
  it("applies to a compaction run, and to another run only when the next growth reaches the point", () => {
    const growing = [usage(40_000, 1), usage(50_000, 2)];
    const due = [usage(50_000, 1), usage(60_000, 2)];
    const withoutPoint = due.map(({ autoCompactThreshold: _point, ...rest }) => rest);
    const reason = (
      message: "normal" | "compaction" | "other_slash",
      usageByRun: typeof growing,
      sessionThreshold?: number,
    ) => backgroundCompactionApplyReason({ compaction, message, usageByRun, sessionThreshold });

    expect(reason("compaction", growing)).toBe("compaction_command");
    expect(reason("normal", growing)).toBeNull();
    expect(reason("normal", due)).toBe("compaction_due");
    expect(reason("normal", withoutPoint)).toBeNull();
    expect(reason("compaction", withoutPoint)).toBeNull();
    expect(reason("other_slash", due)).toBeNull();
    expect(reason("normal", withoutPoint, 67_000)).toBe("compaction_due");
    expect(reason("normal", [usage(66_000, 2)])).toBeNull();
  });

  it("counts the whole tail from the cut, including tool calls already in flight", () => {
    const reason = (afterTokenCount: number, tokensAtCut = compaction.usedTokensAtCut) =>
      backgroundCompactionApplyReason({
        compaction: {
          ...compaction,
          prepared: { ...compaction.prepared, afterTokenCount, tokensAtCut },
        },
        message: "compaction",
        usageByRun: [usage(60_000, 2)],
      });
    expect(backgroundCompactionTokenCounts(compaction, usage(60_000, 2))).toEqual({
      beforeTokenCount: 60_000,
      afterTokenCount: 23_000,
    });
    expect(reason(8_000)).toBe("compaction_command");
    expect(reason(55_000)).toBe("does_not_fit");
    expect(reason(8_000, 1_000)).toBe("does_not_fit");
  });
});

describe("providerThreadUsageByRun", () => {
  it("takes each earlier run's last usage on the provider thread", () => {
    const turn = (
      id: string,
      attempt: string,
      tokenUsage: OrchestrationV2ProviderTurnTokenUsage,
      onThread = providerThreadId,
    ) => ({
      id: ProviderTurnId.make(id),
      providerThreadId: onThread,
      nodeId,
      runAttemptId: RunAttemptId.make(attempt),
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
      tokenUsage,
    });
    const runs = [run(1), run(2), run(3, { status: "starting" })];
    const attempts = runs.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    expect(
      providerThreadUsageByRun(
        {
          runs,
          attempts,
          providerTurns: [
            turn("t1", "attempt-1", usage(30_000, 1)),
            turn("t2a", "attempt-2", usage(40_000, 2)),
            turn("t2b", "attempt-2", usage(45_000, 3)),
            turn("other", "attempt-2", usage(1_000, 4), ProviderThreadId.make("other")),
            turn("t3", "attempt-3", usage(46_000, 5)),
          ],
          turnItems: [],
        },
        providerThreadId,
        3,
      ).map((entry) => entry.usedTokens),
    ).toEqual([30_000, 45_000]);

    // 40k, 80k rolled back, 50k: the line of history grew by 10k.
    const history = [run(1), run(2, { status: "rolled_back" }), run(3), run(4)];
    const historyAttempts = history.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    const historyTurns = [
      turn("h1", "attempt-1", usage(40_000, 1)),
      turn("h2", "attempt-2", usage(80_000, 2)),
      turn("h3", "attempt-3", usage(50_000, 3)),
    ];
    const used = (turnItems: never) =>
      providerThreadUsageByRun(
        { runs: history, attempts: historyAttempts, providerTurns: historyTurns, turnItems },
        providerThreadId,
        4,
      ).map((entry) => entry.usedTokens);
    expect(used([] as never)).toEqual([40_000, 50_000]);
    // A compaction in run 3 starts the count over there.
    expect(
      used([
        { type: "compaction", status: "completed", runId: RunId.make("run-3"), providerThreadId },
      ] as never),
    ).toEqual([50_000]);
    // A stopped /compact, or one on a rolled-back run, compacted nothing.
    expect(
      used([
        { type: "compaction", status: "cancelled", runId: RunId.make("run-3"), providerThreadId },
        { type: "compaction", status: "completed", runId: RunId.make("run-2"), providerThreadId },
      ] as never),
    ).toEqual([40_000, 50_000]);
  });

  it("falls back to providerThread.contextUsage when turns omit tokenUsage (e.g. Antigravity)", () => {
    const agThreadId = ProviderThreadId.make("pt-antigravity");
    const agRuns = [
      { ...run(1), providerThreadId: agThreadId },
      { ...run(2), providerThreadId: agThreadId },
      { ...run(3, { status: "starting" }), providerThreadId: agThreadId },
    ];
    const agAttempts = agRuns.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    const agTurns = [
      {
        id: ProviderTurnId.make("ag-t1"),
        providerThreadId: agThreadId,
        nodeId,
        runAttemptId: RunAttemptId.make("attempt-1"),
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      },
    ];
    const agProviderThread = {
      id: agThreadId,
      contextUsage: { usedTokens: 172_901, maxTokens: 1_048_576 },
      updatedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 10_000),
    };

    expect(
      providerThreadUsageByRun(
        {
          runs: agRuns,
          attempts: agAttempts,
          providerTurns: agTurns,
          turnItems: [],
          providerThreads: [agProviderThread],
        },
        agThreadId,
        3,
      ),
    ).toEqual([
      {
        usedTokens: 172_901,
        maxTokens: 1_048_576,
        updatedAt: DateTime.formatIso(agProviderThread.updatedAt),
      },
    ]);

    // Zero or null contextUsage, rolled-back-only history, or stale contextUsage older than a compaction returns empty.
    expect(
      providerThreadUsageByRun(
        {
          runs: agRuns,
          attempts: agAttempts,
          providerTurns: agTurns,
          turnItems: [],
          providerThreads: [{ ...agProviderThread, contextUsage: { usedTokens: 0 } }],
        },
        agThreadId,
        3,
      ),
    ).toEqual([]);
    expect(
      providerThreadUsageByRun(
        {
          runs: [
            { ...run(1, { status: "rolled_back" }), providerThreadId: agThreadId },
            { ...run(2, { status: "starting" }), providerThreadId: agThreadId },
          ],
          attempts: agAttempts,
          providerTurns: agTurns,
          turnItems: [],
          providerThreads: [agProviderThread],
        },
        agThreadId,
        2,
      ),
    ).toEqual([]);
    expect(
      providerThreadUsageByRun(
        {
          runs: agRuns,
          attempts: agAttempts,
          providerTurns: agTurns,
          turnItems: [
            {
              type: "compaction",
              status: "completed",
              runId: RunId.make("run-2"),
              providerThreadId: agThreadId,
              completedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 20_000),
              updatedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 20_000),
            },
          ] as never,
          providerThreads: [agProviderThread],
        },
        agThreadId,
        3,
      ),
    ).toEqual([]);
  });

  it("blocks duplicate compaction after a no-post_tokens compaction while still triggering Antigravity after a post-compaction turn", () => {
    const botThreadId = botConversationThreadId(BotId.make("bot-no-double-compact"), 1);
    const claudePtId = ProviderThreadId.make("pt-claude-no-post");
    const claudeRuns = [
      { ...run(1), threadId: botThreadId, providerThreadId: claudePtId },
      { ...run(2), threadId: botThreadId, providerThreadId: claudePtId },
      {
        ...run(3, { status: "starting", completedAt: null }),
        threadId: botThreadId,
        providerThreadId: claudePtId,
      },
    ];
    const claudeAttempts = claudeRuns.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    const compactionTime = DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 10_000);
    const staleThreadUpdatedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 15_000);
    const compactionItem = {
      id: TurnItemId.make("compact-no-post"),
      threadId: botThreadId,
      runId: RunId.make("run-2"),
      nodeId,
      providerThreadId: claudePtId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "compaction" as const,
      driver: ProviderDriverKind.make("claudeAgent"),
      status: "completed" as const,
      title: "Context compacted",
      beforeTokenCount: 110_000,
      startedAt: compactionTime,
      completedAt: compactionTime,
      updatedAt: compactionTime,
    };
    // Run 1 reported 110K on providerTurns[].tokenUsage; Run 2 compacted without post_tokens.
    // Even if providerThread.contextUsage still carries 110K with a newer updatedAt, Run 3 must not compact again.
    const claudeUsageAfterCompact = providerThreadUsageByRun(
      {
        runs: claudeRuns,
        attempts: claudeAttempts,
        providerTurns: [
          {
            id: ProviderTurnId.make("claude-t1"),
            providerThreadId: claudePtId,
            nodeId,
            runAttemptId: RunAttemptId.make("attempt-1"),
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            tokenUsage: usage(110_000, 1),
          },
          {
            id: ProviderTurnId.make("claude-t2"),
            providerThreadId: claudePtId,
            nodeId,
            runAttemptId: RunAttemptId.make("attempt-2"),
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: compactionTime,
            completedAt: compactionTime,
          },
        ],
        turnItems: [compactionItem],
        providerThreads: [
          {
            id: claudePtId,
            contextUsage: { usedTokens: 110_000, maxTokens: 200_000 },
            updatedAt: staleThreadUpdatedAt,
          },
        ],
      },
      claudePtId,
      3,
    );
    expect(claudeUsageAfterCompact).toEqual([]);
    expect(
      shouldPreCompactBotReceiptTurn({
        threadId: botThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        createdBy: "agent",
        message: "normal",
        nowMs: DateTime.toEpochMillis(now) + 20 * 60_000,
        usageByRun: claudeUsageAfterCompact,
        compactions: [compactionItem],
        providerThreadId: claudePtId,
        runId: RunId.make("run-3"),
        runs: claudeRuns,
      }),
    ).toBe(false);

    // Antigravity (no providerTurns[].tokenUsage): compaction run itself (ordinal === compactedAt)
    // is never treated as a post-compaction run, so Run 3 immediately after Run 2 does not re-compact.
    const agPtId = ProviderThreadId.make("pt-ag-post-compact");
    const agCompactionItem = {
      ...compactionItem,
      id: TurnItemId.make("ag-compact-2"),
      providerThreadId: agPtId,
      driver: ProviderDriverKind.make("antigravity"),
    };
    const agBeforeNewTurnRuns = [
      { ...run(1), threadId: botThreadId, providerThreadId: agPtId },
      { ...run(2), threadId: botThreadId, providerThreadId: agPtId },
      {
        ...run(3, { status: "starting", completedAt: null }),
        threadId: botThreadId,
        providerThreadId: agPtId,
      },
    ];
    const agBeforeNewTurn = providerThreadUsageByRun(
      {
        runs: agBeforeNewTurnRuns,
        attempts: agBeforeNewTurnRuns.map((source) => ({
          id: source.activeAttemptId!,
          runId: source.id,
        })) as never,
        providerTurns: [
          {
            id: ProviderTurnId.make("ag-t1"),
            providerThreadId: agPtId,
            nodeId,
            runAttemptId: RunAttemptId.make("attempt-1"),
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        ],
        turnItems: [agCompactionItem],
        providerThreads: [
          {
            id: agPtId,
            contextUsage: { usedTokens: 110_000, maxTokens: 1_048_576 },
            updatedAt: staleThreadUpdatedAt,
          },
        ],
      },
      agPtId,
      3,
    );
    expect(agBeforeNewTurn).toEqual([]);

    // Once Antigravity finishes at least 1 new turn after compaction (Run 3) and reaches >= 80K,
    // Run 4 async receipt still triggers pre-compaction normally.
    const agAfterNewTurnRuns = [
      { ...run(1), threadId: botThreadId, providerThreadId: agPtId },
      { ...run(2), threadId: botThreadId, providerThreadId: agPtId },
      { ...run(3), threadId: botThreadId, providerThreadId: agPtId },
      {
        ...run(4, { status: "starting", completedAt: null }),
        threadId: botThreadId,
        providerThreadId: agPtId,
      },
    ];
    const agAfterNewTurnUsage = providerThreadUsageByRun(
      {
        runs: agAfterNewTurnRuns,
        attempts: agAfterNewTurnRuns.map((source) => ({
          id: source.activeAttemptId!,
          runId: source.id,
        })) as never,
        providerTurns: [
          {
            id: ProviderTurnId.make("ag-t1"),
            providerThreadId: agPtId,
            nodeId,
            runAttemptId: RunAttemptId.make("attempt-1"),
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
          {
            id: ProviderTurnId.make("ag-t3"),
            providerThreadId: agPtId,
            nodeId,
            runAttemptId: RunAttemptId.make("attempt-3"),
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: staleThreadUpdatedAt,
            completedAt: staleThreadUpdatedAt,
          },
        ],
        turnItems: [agCompactionItem],
        providerThreads: [
          {
            id: agPtId,
            contextUsage: { usedTokens: 85_000, maxTokens: 1_048_576 },
            updatedAt: staleThreadUpdatedAt,
          },
        ],
      },
      agPtId,
      4,
    );
    expect(agAfterNewTurnUsage.map((entry) => entry.usedTokens)).toEqual([85_000]);
    // With a known post-compaction baseline (20K -> 85K, growth >= 25K hysteresis), 85K (>= 80K) triggers.
    expect(
      shouldPreCompactBotReceiptTurn({
        threadId: botThreadId,
        driver: ProviderDriverKind.make("antigravity"),
        createdBy: "agent",
        message: "normal",
        nowMs: DateTime.toEpochMillis(now) + 20 * 60_000,
        usageByRun: agAfterNewTurnUsage,
        compactions: [{ ...agCompactionItem, afterTokenCount: 20_000 }],
        providerThreadId: agPtId,
        runId: RunId.make("run-4"),
        runs: agAfterNewTurnRuns,
      }),
    ).toBe(true);
    // Without afterTokenCount, hysteresis requires softThreshold + 25K (105K).
    expect(
      shouldPreCompactBotReceiptTurn({
        threadId: botThreadId,
        driver: ProviderDriverKind.make("antigravity"),
        createdBy: "agent",
        message: "normal",
        nowMs: DateTime.toEpochMillis(now) + 20 * 60_000,
        usageByRun: [{ ...agAfterNewTurnUsage[0]!, usedTokens: 110_000 }],
        compactions: [agCompactionItem],
        providerThreadId: agPtId,
        runId: RunId.make("run-4"),
        runs: agAfterNewTurnRuns,
      }),
    ).toBe(true);
  });
});

describe("BackgroundCompactions", () => {
  const start = { appThreadId: threadId, providerThreadId };
  it.effect("never revives a compaction dropped while it was being prepared", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      // Dropped before its first read: the prepare cannot begin.
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.reserve({ ...start })).toBe(false);
      yield* compactions.dropWhere((candidate) =>
        invalidatesBackgroundCompaction(
          candidate,
          event("provider-thread.updated", providerThread),
        ),
      );
      expect(yield* compactions.begin(start, source)).toBe(false);

      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.begin(start, source)).toBe(true);
      yield* compactions.dropWhere((candidate) => candidate.providerThreadId === providerThreadId);
      expect(yield* compactions.finish(source, compaction.prepared, {})).toBe(false);
      expect(yield* compactions.has(providerThreadId)).toBe(false);

      // The native extension can release its own summary on a model change.
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.begin(start, source)).toBe(true);
      yield* compactions.finish(source, { ...compaction.prepared, isInstalled: () => false }, {});
      expect(yield* compactions.has(providerThreadId)).toBe(false);
      expect(yield* compactions.reserve(start)).toBe(true);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );

  it.effect("leaves only a delegate's own pending or installed copy for an idle follow-up", () =>
    Effect.gen(function* () {
      const copies = yield* BackgroundCompactionService.BackgroundCompactions;
      const keep = copies.forFollowUp(source.providerSessionId, providerThread.id);
      yield* copies.reserve(start);
      yield* copies.begin(start, source);
      expect(yield* keep).toBe(true);
      yield* copies.finish(source, compaction.prepared, {});
      expect(yield* keep).toBe(true);
      expect(yield* copies.forFollowUp(ProviderSessionId.make("other"), providerThread.id)).toBe(
        false,
      );
      expect(yield* copies.forFollowUp(source.providerSessionId, null)).toBe(false);
      yield* copies.dropWhere(() => true);
      expect(yield* keep).toBe(false);
      yield* copies.reserve(start);
      yield* copies.begin(start, source);
      let installed = true;
      yield* copies.finish(source, { ...compaction.prepared, isInstalled: () => installed }, {});
      expect(yield* keep).toBe(true);
      installed = false;
      expect(yield* keep).toBe(false);
      expect(yield* copies.reserve(start)).toBe(true);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );

  it.effect("never commits a compaction dropped while it was being applied", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      const ready = () =>
        Effect.gen(function* () {
          expect(yield* compactions.reserve(start)).toBe(true);
          expect(yield* compactions.begin(start, source)).toBe(true);
          expect(yield* compactions.finish(source, compaction.prepared, {})).toBe(true);
          return (yield* compactions.ready(providerThreadId))!;
        });
      const kept = yield* ready();
      expect(yield* compactions.take(kept)).toBe(true);
      // Still held, so no second copy is prepared beside it.
      expect(yield* compactions.has(providerThreadId)).toBe(true);
      expect(yield* compactions.release(kept)).toBe(true);

      // Turning the flag off and on again while it applies still drops it.
      const invalidated = yield* ready();
      expect(yield* compactions.take(invalidated)).toBe(true);
      yield* compactions.dropWhere(() => true);
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.release(invalidated)).toBe(false);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );
});

describe("BackgroundCompactionService", () => {
  it.effect("keeps other threads' session lookups when an unrelated session changes", () =>
    Effect.gen(function* () {
      let reads = 0;
      let gets = 0;
      const service = yield* BackgroundCompactionService.make.pipe(
        Effect.provideService(ProjectionStoreV2, {
          getThreadRecords: (appThreadId: string) =>
            Effect.sync(() => {
              reads++;
              const i = appThreadId.slice(1);
              return {
                providerThreads: [
                  {
                    appThreadId,
                    id: `pt${i}`,
                    providerSessionId: `s${i}`,
                    nativeThreadRef: { nativeId: `n${i}` },
                  },
                ],
              };
            }),
        } as never),
        Effect.provideService(ProviderSessionManagerV2, {
          // A session without prepareCompaction cannot prepare one.
          get: () => Effect.sync(() => (gets++, Option.some({}))),
        } as never),
        Effect.provideService(ServerSettingsService, {
          streamChanges: Stream.never,
          getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
        } as never),
      );
      const usage = (i: number, outputTokens: number) =>
        ({
          type: "provider-turn.updated",
          threadId: `t${i}`,
          runId: `r${i}`,
          payload: {
            id: `turn${i}`,
            providerThreadId: `pt${i}`,
            runAttemptId: `attempt${i}`,
            status: "running",
            tokenUsage: { usedTokens: 70_000 + outputTokens, inputTokens: 70_000, outputTokens },
          },
        }) as unknown as OrchestrationV2DomainEvent;
      const events: Array<OrchestrationV2DomainEvent> = [usage(0, 0), usage(1, 0)];
      for (let k = 1; k <= 3; k++) {
        events.push({
          type: "provider-session.updated",
          threadId: "t-unrelated",
          payload: { id: "s-unrelated", status: k % 2 ? "running" : "ready" },
        } as unknown as OrchestrationV2DomainEvent);
        events.push(usage(0, k), usage(1, k));
      }
      const finished = yield* Deferred.make<void>();
      yield* service.start(
        Stream.fromIterable(events).pipe(
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(finished, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* Deferred.await(finished);
      expect({ reads, gets }).toEqual({ reads: 2, gets: 2 });
    }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped),
  );

  it.effect("skips repeated checks while the head stays pinned and retries once it unpins", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      const attempt = RunAttemptId.make("attempt-2");
      const counts = { runReads: 0, threadReads: 0, sessionGets: 0, prepares: 0 };
      let pinned = true;
      const current = () => ({
        ...providerThread,
        nativeConversationHeadRef: pinned
          ? { ...providerThread.nativeThreadRef!, nativeId: "earlier-head" }
          : null,
      });
      const service = yield* BackgroundCompactionService.make.pipe(
        Effect.provideService(ProjectionStoreV2, {
          getRun: (_t: ThreadId, id: RunId) =>
            Effect.sync(
              () => (
                counts.runReads++,
                run(2, { id, status: "running", activeAttemptId: attempt })
              ),
            ),
          getThreadRecords: () =>
            Effect.sync(() => (counts.threadReads++, { providerThreads: [current()] })),
        } as never),
        Effect.provideService(ProviderSessionManagerV2, {
          get: () =>
            Effect.sync(() => {
              counts.sessionGets++;
              return Option.some({
                compactionRequiresUnpinnedHead: true,
                compactionThreshold: () => Effect.succeed(67_000),
                prepareCompaction: () => Effect.sync(() => (counts.prepares++, null)),
              });
            }),
        } as never),
        Effect.provideService(ServerSettingsService, {
          streamChanges: Stream.never,
          getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
        } as never),
      );
      const queue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      let processed: Deferred.Deferred<void> | undefined;
      // The marker is tapped only after the event before it went through the service.
      yield* service.start(
        Stream.fromQueue(queue).pipe(
          Stream.tap((e) =>
            e.type === "turn-item.updated" && processed
              ? Deferred.succeed(processed, undefined)
              : Effect.void,
          ),
        ),
      );
      const emit = (next: OrchestrationV2DomainEvent) =>
        Effect.gen(function* () {
          const done = (processed = yield* Deferred.make<void>());
          yield* Queue.offerAll(queue, [
            next,
            event("turn-item.updated", { type: "agent_message" }),
          ]);
          yield* Deferred.await(done);
          yield* compactions.settled(providerThreadId);
        });
      const sendUsage = (inputTokens: number) =>
        emit({
          ...event("provider-turn.updated", {
            id: ProviderTurnId.make("turn-2"),
            providerThreadId,
            runAttemptId: attempt,
            status: "running",
            // The default window leaves the threshold to the session.
            tokenUsage: { ...usage(inputTokens, 1), autoCompactThreshold: undefined, inputTokens },
          }),
          runId: RunId.make("run-2"),
        } as OrchestrationV2DomainEvent);
      const setPinned = (next: boolean) =>
        Effect.suspend(() => ((pinned = next), emit(event("provider-thread.updated", current()))));

      for (let k = 0; k < 5; k++) yield* sendUsage(70_000 + k);
      yield* setPinned(true);
      yield* sendUsage(70_010);
      expect(counts).toEqual({ runReads: 1, threadReads: 2, sessionGets: 2, prepares: 0 });
      yield* setPinned(false);
      yield* sendUsage(70_020);
      expect(counts).toEqual({ runReads: 2, threadReads: 4, sessionGets: 4, prepares: 1 });
    }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped),
  );

  it.effect(
    "passes bot compaction instructions and runs non-blocking pre-compact flush only for Bot conversation threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bg-compact-bot-" });

        const botId = BotId.make("bot-bg-compact");
        const botThreadId = botConversationThreadId(botId, 1);
        const codeThreadId = ThreadId.make("thread-code-regular");
        const botPtId = ProviderThreadId.make("pt-bot");
        const codePtId = ProviderThreadId.make("pt-code");
        const receivedInstructions = new Map<ThreadId, string | undefined>();
        let failNoteWrites = false;

        const botTurnItems: ReadonlyArray<OrchestrationV2TurnItem> = [
          {
            id: TurnItemId.make("bot-u-1"),
            threadId: botThreadId,
            runId: RunId.make("run-bot-1"),
            nodeId,
            providerThreadId: botPtId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            createdBy: "user",
            creationSource: "web",
            type: "user_message",
            messageId: MessageId.make("bot-m-1"),
            inputIntent: "turn_start",
            text: "务必保留域名 refresh.dev 的交付标准：不能用暗黑霓虹色。",
            attachments: [],
          },
          {
            id: TurnItemId.make("bot-a-1"),
            threadId: botThreadId,
            runId: RunId.make("run-bot-1"),
            nodeId,
            providerThreadId: botPtId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("bot-ma-1"),
            text: "已记录 refresh.dev 的审美约束。",
            streaming: false,
          },
        ];

        const makeEnv = (targetThreadId: ThreadId, targetPtId: ProviderThreadId) =>
          Effect.gen(function* () {
            const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
            const attemptId = RunAttemptId.make(`attempt-${targetThreadId}`);
            const targetRunId = RunId.make(`run-${targetThreadId}`);
            const pt: OrchestrationV2ProviderThread = {
              ...providerThread,
              id: targetPtId,
              appThreadId: targetThreadId,
              providerSessionId: ProviderSessionId.make(`session-${targetThreadId}`),
              nativeConversationHeadRef: null,
            };
            const service = yield* BackgroundCompactionService.make.pipe(
              Effect.provideService(ProjectionStoreV2, {
                getRun: () =>
                  Effect.succeed(
                    run(1, {
                      id: targetRunId,
                      threadId: targetThreadId,
                      providerThreadId: targetPtId,
                      status: "running",
                      activeAttemptId: attemptId,
                    }),
                  ),
                getThreadRecords: (_tid: ThreadId, fields: ReadonlyArray<string>) =>
                  Effect.succeed({
                    ...(fields.includes("providerThreads") ? { providerThreads: [pt] } : {}),
                    ...(fields.includes("turnItems")
                      ? { turnItems: targetThreadId === botThreadId ? botTurnItems : [] }
                      : {}),
                  }),
              } as never),
              Effect.provideService(ProviderSessionManagerV2, {
                get: () =>
                  Effect.succeedSome({
                    compactionRequiresUnpinnedHead: true,
                    compactionThreshold: () => Effect.succeed(67_000),
                    prepareCompaction: (prepareInput: {
                      readonly compactionInstructions?: string;
                    }) =>
                      Effect.sync(() => {
                        receivedInstructions.set(
                          targetThreadId,
                          prepareInput.compactionInstructions,
                        );
                        return {
                          nativeThreadId: `copy-${targetThreadId}`,
                          sourceNativeThreadId: "native-source",
                          cutPoint: "cut-1",
                          afterTokenCount: 10_000,
                          tokensAtCut: 70_000,
                        };
                      }),
                  }),
              } as never),
              Effect.provideService(ServerSettingsService, {
                streamChanges: Stream.never,
                getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
              } as never),
              Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
              Effect.provideService(
                FileSystem.FileSystem,
                failNoteWrites
                  ? ({
                      ...fs,
                      writeFileString: () => Effect.die(new Error("disk full")),
                    } as unknown as FileSystem.FileSystem)
                  : fs,
              ),
            );

            const finished = yield* Deferred.make<void>();
            yield* service.start(
              Stream.fromIterable([
                {
                  ...event("provider-turn.updated", {
                    id: ProviderTurnId.make(`turn-${targetThreadId}`),
                    providerThreadId: targetPtId,
                    runAttemptId: attemptId,
                    status: "running",
                    tokenUsage: {
                      ...usage(70_000, 1),
                      autoCompactThreshold: undefined,
                      inputTokens: 70_000,
                    },
                  }),
                  threadId: targetThreadId,
                  runId: targetRunId,
                } as OrchestrationV2DomainEvent,
              ]).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(finished, undefined)).pipe(Stream.drain),
                ),
              ),
            );
            yield* Deferred.await(finished);
            yield* compactions.settled(targetPtId);
            return yield* compactions.ready(targetPtId);
          }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped);

        // 1. Normal code thread -> no compactionInstructions, no note written.
        const codeCopy = yield* makeEnv(codeThreadId, codePtId);
        expect(codeCopy).toBeDefined();
        expect(receivedInstructions.get(codeThreadId)).toBeUndefined();

        // 2. Bot conversation thread -> passes BOT_CONVERSATION_COMPACTION_INSTRUCTIONS & flushes daily note.
        const botCopy = yield* makeEnv(botThreadId, botPtId);
        expect(botCopy).toBeDefined();
        expect(receivedInstructions.get(botThreadId)).toBe(
          BOT_CONVERSATION_COMPACTION_INSTRUCTIONS,
        );
        const notePath = path.join(baseDir, "bots", botId, "notes", "2026-12-10.md");
        const flushed = yield* fs.readFileString(notePath);
        expect(flushed).toContain("refresh.dev");
        expect(flushed).toContain("background");

        // 3. Flush failure (disk full on fresh segment) does NOT block background compaction.
        yield* fs.remove(notePath);
        failNoteWrites = true;
        const botCopyDespiteError = yield* makeEnv(botThreadId, botPtId);
        expect(botCopyDespiteError).toBeDefined();
        expect(receivedInstructions.get(botThreadId)).toBe(
          BOT_CONVERSATION_COMPACTION_INSTRUCTIONS,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps Claude Bot conversations on native providerThreshold during warm turns while capping non-expiring drivers with rolled-back-safe hysteresis",
    () =>
      Effect.gen(function* () {
        const claudeBotThreadId = botConversationThreadId(BotId.make("bot-1m-claude"), 1);
        const codexBotThreadId = botConversationThreadId(BotId.make("bot-1m-codex"), 1);
        const claudeBotPtId = ProviderThreadId.make("pt-bot-1m-claude");
        const codexBotPtId = ProviderThreadId.make("pt-bot-1m-codex");
        const regularPtId = ProviderThreadId.make("pt-regular-1m");
        const preparedThreads: Array<ThreadId> = [];
        const rolledBackRunId = RunId.make("run-rolled-back-compact");
        let rolledBackCompactionSeed = false;

        const ptFor = (targetThreadId: ThreadId): OrchestrationV2ProviderThread =>
          targetThreadId === claudeBotThreadId
            ? {
                ...providerThread,
                id: claudeBotPtId,
                appThreadId: claudeBotThreadId,
                driver: ProviderDriverKind.make("claudeAgent"),
                providerSessionId: ProviderSessionId.make(`session-${claudeBotThreadId}`),
              }
            : targetThreadId === codexBotThreadId
              ? {
                  ...providerThread,
                  id: codexBotPtId,
                  appThreadId: codexBotThreadId,
                  driver: ProviderDriverKind.make("codex"),
                  providerSessionId: ProviderSessionId.make(`session-${codexBotThreadId}`),
                }
              : {
                  ...providerThread,
                  id: regularPtId,
                  appThreadId: targetThreadId,
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerSessionId: ProviderSessionId.make(`session-${targetThreadId}`),
                };

        const service = yield* BackgroundCompactionService.make.pipe(
          Effect.provideService(ProjectionStoreV2, {
            getRun: (targetThreadId: ThreadId, id: RunId) =>
              Effect.succeed(
                run(1, {
                  id,
                  threadId: targetThreadId,
                  providerThreadId: ptFor(targetThreadId).id,
                  status: "running",
                  activeAttemptId: RunAttemptId.make(`attempt-${targetThreadId}`),
                }),
              ),
            getThreadRecords: (targetThreadId: ThreadId, fields: ReadonlyArray<string>) =>
              Effect.succeed({
                ...(fields.includes("providerThreads")
                  ? { providerThreads: [ptFor(targetThreadId)] }
                  : {}),
                ...(fields.includes("runs")
                  ? {
                      runs: rolledBackCompactionSeed
                        ? [
                            run(1, {
                              id: rolledBackRunId,
                              threadId: targetThreadId,
                              providerThreadId: ptFor(targetThreadId).id,
                              status: "rolled_back",
                            }),
                          ]
                        : [],
                    }
                  : {}),
                ...(fields.includes("turnItems")
                  ? {
                      turnItems: rolledBackCompactionSeed
                        ? [
                            {
                              id: TurnItemId.make("item-rolled-back-compact"),
                              type: "compaction",
                              threadId: targetThreadId,
                              runId: rolledBackRunId,
                              nodeId,
                              providerThreadId: ptFor(targetThreadId).id,
                              providerTurnId: null,
                              nativeItemRef: null,
                              parentItemId: null,
                              ordinal: 1,
                              status: "completed",
                              title: "Context compacted",
                              driver: ProviderDriverKind.make("codex"),
                              afterTokenCount: 70_000,
                              startedAt: now,
                              completedAt: now,
                              updatedAt: now,
                            },
                          ]
                        : [],
                    }
                  : {}),
              }),
          } as never),
          Effect.provideService(ProviderSessionManagerV2, {
            get: () =>
              Effect.succeedSome({
                compactionRequiresUnpinnedHead: true,
                prepareCompaction: (input: {
                  readonly providerThread: OrchestrationV2ProviderThread;
                }) =>
                  Effect.sync(() => {
                    preparedThreads.push(input.providerThread.appThreadId!);
                    return {
                      nativeThreadId: `copy-${preparedThreads.length}`,
                      sourceNativeThreadId: "native-source",
                      cutPoint: "cut-1",
                      afterTokenCount: 18_000,
                      tokensAtCut: 60_000,
                    };
                  }),
              }),
          } as never),
          Effect.provideService(ServerSettingsService, {
            streamChanges: Stream.never,
            getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
          } as never),
        );

        const queue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        let processed: Deferred.Deferred<void> | undefined;
        yield* service.start(
          Stream.fromQueue(queue).pipe(
            Stream.tap((ev) =>
              ev.type === "turn-item.updated" &&
              ev.payload.type === "assistant_message" &&
              processed
                ? Deferred.succeed(processed, undefined)
                : Effect.void,
            ),
          ),
        );
        const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
        const emit = (next: OrchestrationV2DomainEvent) =>
          Effect.gen(function* () {
            const done = (processed = yield* Deferred.make<void>());
            yield* Queue.offerAll(queue, [
              next,
              event("turn-item.updated", { type: "assistant_message" }),
            ]);
            yield* Deferred.await(done);
            yield* compactions.settled(claudeBotPtId);
            yield* compactions.settled(codexBotPtId);
            yield* compactions.settled(regularPtId);
          });

        // P1-4: On 1M window (autoCompactThreshold = 967K), 60K skips BOTH regular threads AND Claude Bot conversations
        // (no 52K warm-cache prepare churn or process pinning).
        yield* emit({
          ...event(
            "provider-turn.updated",
            {
              id: ProviderTurnId.make("turn-regular-1m"),
              providerThreadId: regularPtId,
              runAttemptId: RunAttemptId.make(`attempt-${threadId}`),
              status: "running",
              tokenUsage: {
                ...usage(60_000, 1),
                maxTokens: 1_000_000,
                autoCompactThreshold: 967_000,
              },
            },
            threadId,
          ),
          runId: RunId.make("run-regular-1m"),
        } as OrchestrationV2DomainEvent);
        yield* emit({
          ...event(
            "provider-turn.updated",
            {
              id: ProviderTurnId.make("turn-claude-bot-1m"),
              providerThreadId: claudeBotPtId,
              runAttemptId: RunAttemptId.make(`attempt-${claudeBotThreadId}`),
              status: "running",
              tokenUsage: {
                ...usage(60_000, 1),
                maxTokens: 1_000_000,
                autoCompactThreshold: 967_000,
              },
            },
            claudeBotThreadId,
          ),
          runId: RunId.make("run-claude-bot-1m"),
        } as OrchestrationV2DomainEvent);
        expect(preparedThreads).toEqual([]);

        // P2-4: Non-expiring driver (Codex) ignores rolled-back compaction records when reading lastCompactionAfterTokens.
        rolledBackCompactionSeed = true;
        yield* emit({
          ...event(
            "provider-turn.updated",
            {
              id: ProviderTurnId.make("turn-codex-bot-1m"),
              providerThreadId: codexBotPtId,
              runAttemptId: RunAttemptId.make(`attempt-${codexBotThreadId}`),
              status: "running",
              tokenUsage: {
                ...usage(60_000, 1),
                maxTokens: 1_000_000,
                autoCompactThreshold: 967_000,
              },
            },
            codexBotThreadId,
          ),
          runId: RunId.make("run-codex-bot-1m"),
        } as OrchestrationV2DomainEvent);
        expect(preparedThreads).toEqual([codexBotThreadId]);

        // After a non-rolled-back compaction lands with afterTokenCount = 65K, 75K is blocked by hysteresis (< 65K + 0.65*25K = 81_250).
        yield* emit(
          event(
            "turn-item.updated",
            {
              id: TurnItemId.make("item-compacted-high"),
              type: "compaction",
              threadId: codexBotThreadId,
              runId: RunId.make("run-codex-bot-1m"),
              nodeId,
              providerThreadId: codexBotPtId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Context compacted",
              driver: ProviderDriverKind.make("codex"),
              afterTokenCount: 65_000,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
            codexBotThreadId,
          ),
        );
        yield* emit({
          ...event(
            "provider-turn.updated",
            {
              id: ProviderTurnId.make("turn-codex-bot-1m-2"),
              providerThreadId: codexBotPtId,
              runAttemptId: RunAttemptId.make(`attempt-${codexBotThreadId}`),
              status: "running",
              tokenUsage: {
                ...usage(75_000, 2),
                maxTokens: 1_000_000,
                autoCompactThreshold: 967_000,
              },
            },
            codexBotThreadId,
          ),
          runId: RunId.make("run-codex-bot-1m"),
        } as OrchestrationV2DomainEvent);
        expect(preparedThreads).toEqual([codexBotThreadId]);

        yield* emit({
          ...event(
            "provider-turn.updated",
            {
              id: ProviderTurnId.make("turn-codex-bot-1m-3"),
              providerThreadId: codexBotPtId,
              runAttemptId: RunAttemptId.make(`attempt-${codexBotThreadId}`),
              status: "running",
              tokenUsage: {
                ...usage(82_000, 3),
                maxTokens: 1_000_000,
                autoCompactThreshold: 967_000,
              },
            },
            codexBotThreadId,
          ),
          runId: RunId.make("run-codex-bot-1m"),
        } as OrchestrationV2DomainEvent);
        expect(preparedThreads).toEqual([codexBotThreadId, codexBotThreadId]);
      }).pipe(Effect.provide(BackgroundCompactionService.layer), Effect.scoped),
  );
});

describe("Bot soft threshold & pre-receipt compaction policy", () => {
  const botThreadId = botConversationThreadId(BotId.make("bot-policy"), 1);
  const nowMs = DateTime.toEpochMillis(now);

  it("caps 1M windows for Bot conversations and applies hysteresis in threshold and prepare checks", () => {
    expect(effectiveBackgroundCompactionThreshold(botThreadId, 967_000)).toBe(
      BOT_CONVERSATION_SOFT_COMPACT_TOKENS,
    );
    expect(effectiveBackgroundCompactionThreshold(botThreadId, 67_000)).toBe(67_000);
    expect(effectiveBackgroundCompactionThreshold(botThreadId, undefined)).toBe(
      BOT_CONVERSATION_SOFT_COMPACT_TOKENS,
    );
    expect(effectiveBackgroundCompactionThreshold(threadId, 967_000)).toBe(967_000);
    expect(effectiveBackgroundCompactionThreshold(botThreadId, 967_000, 65_000)).toBe(
      65_000 + BOT_COMPACTION_HYSTERESIS_GROWTH_TOKENS,
    );

    const largeWindowUsage = {
      ...usage(55_000, 1),
      maxTokens: 1_000_000,
      autoCompactThreshold: 967_000,
    };
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const codexDriver = ProviderDriverKind.make("codex");
    expect(shouldPrepareBackgroundCompaction(largeWindowUsage, undefined, 0, { threadId })).toBe(
      false,
    );
    // P1-4: Claude Bot conversations keep native providerThreshold during active turns (no 52K prepare).
    expect(
      shouldPrepareBackgroundCompaction(largeWindowUsage, undefined, 0, {
        threadId: botThreadId,
        driver: claudeDriver,
      }),
    ).toBe(false);
    expect(
      shouldPrepareBackgroundCompaction(
        { ...largeWindowUsage, usedTokens: 630_000 },
        undefined,
        0,
        {
          threadId: botThreadId,
          driver: claudeDriver,
        },
      ),
    ).toBe(true);
    // Non-expiring drivers (e.g. Codex) apply the soft cap and hysteresis.
    expect(
      shouldPrepareBackgroundCompaction(largeWindowUsage, undefined, 0, {
        threadId: botThreadId,
        driver: codexDriver,
      }),
    ).toBe(true);
    expect(
      shouldPrepareBackgroundCompaction({ ...largeWindowUsage, usedTokens: 78_000 }, undefined, 0, {
        threadId: botThreadId,
        driver: codexDriver,
        lastCompactionAfterTokens: 65_000,
      }),
    ).toBe(false);
    expect(
      shouldPrepareBackgroundCompaction({ ...largeWindowUsage, usedTokens: 82_000 }, undefined, 0, {
        threadId: botThreadId,
        driver: codexDriver,
        lastCompactionAfterTokens: 65_000,
      }),
    ).toBe(true);
  });

  it("gates Bot receipt pre-turn compaction on driver cache expiry, soft cap, createdBy, hysteresis, and run idempotency", () => {
    const expiredClaudeUsage: OrchestrationV2ProviderTurnTokenUsage = {
      usedTokens: 85_000,
      maxTokens: 1_000_000,
      autoCompactThreshold: 967_000,
      promptCacheExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 1_000)),
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 65 * 60_000)),
    };
    const warmClaudeUsage: OrchestrationV2ProviderTurnTokenUsage = {
      ...expiredClaudeUsage,
      promptCacheExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 10 * 60_000)),
    };
    const baseInput = {
      threadId: botThreadId,
      driver: ProviderDriverKind.make("claudeAgent"),
      createdBy: "agent" as const,
      message: "normal" as const,
      nowMs,
      usageByRun: [expiredClaudeUsage],
      compactions: [] as ReadonlyArray<OrchestrationV2TurnItem>,
      providerThreadId,
      runId: RunId.make("run-3"),
      runs: [run(1), run(2), run(3, { status: "starting" })],
    };

    // Cold Claude receipt >= 80K triggers for both agent and system.
    expect(shouldPreCompactBotReceiptTurn(baseInput)).toBe(true);
    expect(shouldPreCompactBotReceiptTurn({ ...baseInput, createdBy: "system" })).toBe(true);
    // Warm Claude receipt never busts prompt cache.
    expect(shouldPreCompactBotReceiptTurn({ ...baseInput, usageByRun: [warmClaudeUsage] })).toBe(
      false,
    );
    // Below 80K never triggers.
    expect(
      shouldPreCompactBotReceiptTurn({
        ...baseInput,
        usageByRun: [{ ...expiredClaudeUsage, usedTokens: 79_999 }],
      }),
    ).toBe(false);
    // Human turns, non-Bot threads, and slash commands never trigger.
    expect(shouldPreCompactBotReceiptTurn({ ...baseInput, createdBy: "user" })).toBe(false);
    expect(shouldPreCompactBotReceiptTurn({ ...baseInput, threadId })).toBe(false);
    expect(shouldPreCompactBotReceiptTurn({ ...baseInput, message: "other_slash" })).toBe(false);
    expect(shouldPreCompactBotReceiptTurn({ ...baseInput, message: "compaction" })).toBe(false);

    // Non-expiring driver (Codex) triggers at >= 80K without requiring promptCacheExpiresAt.
    expect(
      shouldPreCompactBotReceiptTurn({
        ...baseInput,
        driver: ProviderDriverKind.make("codex"),
        usageByRun: [
          {
            usedTokens: 85_000,
            maxTokens: 400_000,
            autoCompactThreshold: 258_000,
            updatedAt: DateTime.formatIso(now),
          },
        ],
      }),
    ).toBe(true);

    // Hysteresis blocks <25K growth since last compaction and allows >=25K growth.
    const priorCompaction = (
      afterTokenCount: number,
      compactedRunId = RunId.make("run-2"),
    ): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(`compact-${compactedRunId}`),
      type: "compaction",
      threadId: botThreadId,
      runId: compactedRunId,
      nodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Context compacted",
      driver: ProviderDriverKind.make("claudeAgent"),
      afterTokenCount,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    expect(
      shouldPreCompactBotReceiptTurn({
        ...baseInput,
        compactions: [priorCompaction(65_000)],
      }),
    ).toBe(false);
    expect(
      shouldPreCompactBotReceiptTurn({
        ...baseInput,
        usageByRun: [{ ...expiredClaudeUsage, usedTokens: 90_000 }],
        compactions: [priorCompaction(65_000)],
      }),
    ).toBe(true);
    // Same-run completed compaction guards against CUT_TURN_SETTLED re-entry loops.
    expect(
      shouldPreCompactBotReceiptTurn({
        ...baseInput,
        compactions: [priorCompaction(20_000, RunId.make("run-3"))],
      }),
    ).toBe(false);

    // backgroundCompactionApplyReason consumes shrinking ready copies when botReceiptSoftCompactionDue is true.
    const highWindowUsage = [
      { ...expiredClaudeUsage, usedTokens: 95_000, autoCompactThreshold: 967_000 },
    ];
    expect(
      backgroundCompactionApplyReason({
        compaction: {
          ...compaction,
          usedTokensAtCut: 90_000,
          prepared: { ...compaction.prepared, afterTokenCount: 18_000, tokensAtCut: 90_000 },
        },
        message: "normal",
        usageByRun: highWindowUsage,
        botReceiptSoftCompactionDue: true,
      }),
    ).toBe("compaction_due");
    // Non-shrinking copy is rejected so pre-turn compaction can fall back cleanly.
    expect(
      backgroundCompactionApplyReason({
        compaction: {
          ...compaction,
          usedTokensAtCut: 20_000,
          prepared: { ...compaction.prepared, afterTokenCount: 25_000, tokensAtCut: 20_000 },
        },
        message: "normal",
        usageByRun: highWindowUsage,
        botReceiptSoftCompactionDue: true,
      }),
    ).toBeNull();
  });

  it.effect(
    "ProviderTurnStartService consumes ready background compaction or runs pre-turn compaction for Bot receipts while preserving recent conversation tail re-anchor",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "bot-receipt-turn-" });

        const runTurnStartScenario = (options: {
          readonly driver: "claudeAgent" | "codex" | "antigravity";
          readonly createdBy: "agent" | "system" | "user";
          readonly cacheWarm?: boolean;
          readonly hasReadyBackgroundCompaction?: boolean;
          readonly previousCompactionAfterTokens?: number;
        }) =>
          Effect.gen(function* () {
            const botId = BotId.make(`bot-e2e-${options.driver}-${options.createdBy}`);
            const targetThreadId = botConversationThreadId(botId, 1);
            const targetInstanceId = ProviderInstanceId.make(options.driver);
            const targetDriver = ProviderDriverKind.make(options.driver);
            const targetModelSelection = {
              instanceId: targetInstanceId,
              model:
                options.driver === "claudeAgent"
                  ? "claude-opus-5-5"
                  : options.driver === "antigravity"
                    ? "gemini-4-neon"
                    : "gpt-5.4",
            };
            const targetPtId = ProviderThreadId.make(`pt-${options.driver}`);
            const projectId = ProjectId.make("project-bot-e2e");
            const prevRunId = RunId.make("run-1");
            const prevAttemptId = RunAttemptId.make("attempt-1");
            const prevNodeId = NodeId.make("node-1");
            const prevMessageId = MessageId.make("msg-1");
            const receiptMessageId = MessageId.make("msg-2");
            const scopeId = CheckpointScopeId.make("scope-bot-e2e");

            const calls = {
              applyPrepared: 0,
              compactThread: 0,
              compactInstructions: [] as Array<string | undefined>,
              startTurnNativeIds: [] as Array<string | null | undefined>,
            };

            const turnFinished = yield* Deferred.make<void>();
            const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            let openedSessionId: ProviderSessionId | undefined;

            const adapter = {
              instanceId: targetInstanceId,
              driver: targetDriver,
              getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: (sessionInput: { readonly providerSessionId: ProviderSessionId }) =>
                Effect.sync(() => {
                  openedSessionId = sessionInput.providerSessionId;
                  return {
                    instanceId: targetInstanceId,
                    driver: targetDriver,
                    providerSessionId: sessionInput.providerSessionId,
                    providerSession: {
                      id: sessionInput.providerSessionId,
                      driver: targetDriver,
                      providerInstanceId: targetInstanceId,
                      status: "ready" as const,
                      capabilities: CodexProviderCapabilities,
                      cwd: workspaceRoot,
                      model: targetModelSelection.model,
                      lastError: null,
                      createdAt: now,
                      updatedAt: now,
                    },
                    events: Stream.fromQueue(eventQueue),
                    ensureThread: ({
                      existingProviderThread,
                    }: {
                      readonly existingProviderThread?: OrchestrationV2ProviderThread;
                    }) => Effect.succeed(existingProviderThread!),
                    resumeThread: ({
                      providerThread: pt,
                    }: {
                      readonly providerThread: OrchestrationV2ProviderThread;
                    }) => Effect.succeed(pt),
                    ...(options.hasReadyBackgroundCompaction
                      ? {
                          applyPreparedCompaction: ({
                            providerThread: pt,
                            prepared,
                          }: {
                            readonly providerThread: OrchestrationV2ProviderThread;
                            readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
                          }) =>
                            Effect.sync(() => {
                              calls.applyPrepared++;
                              return {
                                ...pt,
                                nativeThreadRef: {
                                  driver: targetDriver,
                                  nativeId: prepared.nativeThreadId,
                                  strength: "strong" as const,
                                },
                              };
                            }),
                          discardPreparedCompaction: () => Effect.void,
                        }
                      : {}),
                    compactThread: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
                      Effect.gen(function* () {
                        calls.compactThread++;
                        calls.compactInstructions.push(turnInput.compactionInstructions);
                        const ptTurnId = ProviderTurnId.make(`compact-turn:${turnInput.attemptId}`);
                        yield* Queue.offer(eventQueue, {
                          type: "turn_item.updated",
                          driver: targetDriver,
                          turnItem: {
                            id: TurnItemId.make(`compact-item:${turnInput.attemptId}`),
                            threadId: turnInput.threadId,
                            runId: turnInput.runId,
                            nodeId: turnInput.rootNodeId,
                            providerThreadId: turnInput.providerThread.id,
                            providerTurnId: ptTurnId,
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "compaction",
                            driver: targetDriver,
                            status: "completed",
                            title: "Context compacted",
                            beforeTokenCount: 95_000,
                            afterTokenCount: 19_000,
                            startedAt: now,
                            completedAt: now,
                            updatedAt: now,
                          },
                        });
                        yield* Queue.offer(eventQueue, {
                          type: "turn.terminal",
                          driver: targetDriver,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId: ptTurnId,
                          runOrdinal: turnInput.runOrdinal,
                          status: "completed",
                          failure: null,
                          threadDisposition: "reusable",
                        });
                      }),
                    startTurn: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
                      Effect.gen(function* () {
                        calls.startTurnNativeIds.push(
                          turnInput.providerThread.nativeThreadRef?.nativeId,
                        );
                        const ptTurnId = ProviderTurnId.make(`turn:${turnInput.attemptId}`);
                        yield* Queue.offer(eventQueue, {
                          type: "turn.terminal",
                          driver: targetDriver,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId: ptTurnId,
                          runOrdinal: turnInput.runOrdinal,
                          status: "completed",
                          failure: null,
                          threadDisposition: "reusable",
                        });
                        yield* Deferred.succeed(turnFinished, undefined);
                      }),
                    steerTurn: () => Effect.void,
                    interruptTurn: () => Effect.void,
                    respondRuntimeRequest: () => Effect.void,
                    close: () => Effect.void,
                  };
                }),
            };

            const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
              { name: `bot-receipt-${options.driver}-${options.createdBy}` },
              ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
                typeof ProviderAdapterRegistry.layerFromAdapters
              >[0]),
              {
                databaseLayer: SqlitePersistence.layerMemory,
                runEffectWorker: true,
                settings: { backgroundCompactionEnabled: true },
              },
            );

            return yield* Effect.gen(function* () {
              const sink = yield* EventSink.EventSinkV2;
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const projections = yield* ProjectionStoreV2;
              const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
              const sessions = yield* ProviderSessionManagerV2;

              const providerSessionId = ProviderSessionId.make(`session-${options.driver}`);
              const appThread: OrchestrationV2AppThread = {
                id: targetThreadId,
                projectId,
                title: "Bot conversation",
                createdBy: "user",
                creationSource: "web",
                providerInstanceId: targetInstanceId,
                modelSelection: targetModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: targetPtId,
                lineage: {
                  rootThreadId: targetThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: now,
                deletedAt: null,
              };
              const ptRow: OrchestrationV2ProviderThread = {
                id: targetPtId,
                driver: targetDriver,
                providerInstanceId: targetInstanceId,
                providerSessionId,
                appThreadId: targetThreadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: targetDriver,
                  nativeId: "native-source",
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                ...(options.driver === "antigravity"
                  ? { contextUsage: { usedTokens: 172_901, maxTokens: 1_048_576 } }
                  : {}),
                createdAt: now,
                updatedAt: now,
              };
              const prevUsage: OrchestrationV2ProviderTurnTokenUsage = {
                usedTokens: 95_000,
                maxTokens: options.driver === "claudeAgent" ? 1_000_000 : 400_000,
                autoCompactThreshold: options.driver === "claudeAgent" ? 967_000 : 258_000,
                ...(options.driver === "claudeAgent"
                  ? {
                      promptCacheExpiresAt: DateTime.formatIso(
                        DateTime.makeUnsafe(
                          options.cacheWarm ? nowMs + 20 * 60_000 : nowMs - 60_000,
                        ),
                      ),
                    }
                  : {}),
                updatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 65 * 60_000)),
              };

              const seedEvents: Array<OrchestrationV2DomainEvent> = [
                {
                  id: EventId.make("ev-thread"),
                  type: "thread.created",
                  threadId: targetThreadId,
                  occurredAt: now,
                  payload: appThread,
                },
                {
                  id: EventId.make("ev-pt"),
                  type: "provider-thread.updated",
                  threadId: targetThreadId,
                  occurredAt: now,
                  payload: ptRow,
                },
                {
                  id: EventId.make("ev-scope"),
                  type: "checkpoint-scope.created",
                  threadId: targetThreadId,
                  occurredAt: now,
                  payload: {
                    id: scopeId,
                    threadId: targetThreadId,
                    runId: prevRunId,
                    nodeId: prevNodeId,
                    parentScopeId: null,
                    providerThreadId: targetPtId,
                    kind: "root_run",
                    ordinalWithinParent: 0,
                    advancesAppRunCount: true,
                    cwd: workspaceRoot,
                    createdAt: now,
                  },
                },
                {
                  id: EventId.make("ev-msg-1"),
                  type: "message.updated",
                  threadId: targetThreadId,
                  runId: prevRunId,
                  occurredAt: now,
                  payload: {
                    id: prevMessageId,
                    threadId: targetThreadId,
                    runId: prevRunId,
                    nodeId: prevNodeId,
                    role: "user",
                    text: "请记住：不要自动合入 PR #901。",
                    attachments: [],
                    streaming: false,
                    createdBy: "user",
                    creationSource: "web",
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make("ev-run-1"),
                  type: "run.created",
                  threadId: targetThreadId,
                  runId: prevRunId,
                  occurredAt: now,
                  payload: {
                    id: prevRunId,
                    threadId: targetThreadId,
                    ordinal: 1,
                    providerInstanceId: targetInstanceId,
                    modelSelection: targetModelSelection,
                    providerThreadId: targetPtId,
                    userMessageId: prevMessageId,
                    rootNodeId: prevNodeId,
                    activeAttemptId: prevAttemptId,
                    status: "completed",
                    requestedAt: now,
                    startedAt: now,
                    completedAt: now,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                },
                {
                  id: EventId.make("ev-attempt-1"),
                  type: "run-attempt.created",
                  threadId: targetThreadId,
                  runId: prevRunId,
                  occurredAt: now,
                  payload: {
                    id: prevAttemptId,
                    runId: prevRunId,
                    attemptOrdinal: 1,
                    rootNodeId: prevNodeId,
                    providerInstanceId: targetInstanceId,
                    providerThreadId: targetPtId,
                    providerTurnId: ProviderTurnId.make("pt-turn-1"),
                    nativeThreadId: "native-source",
                    reason: "initial",
                    status: "completed",
                    startedAt: now,
                    completedAt: now,
                  },
                },
                {
                  id: EventId.make("ev-turn-1"),
                  type: "provider-turn.updated",
                  threadId: targetThreadId,
                  runId: prevRunId,
                  occurredAt: now,
                  payload: {
                    id: ProviderTurnId.make("pt-turn-1"),
                    providerThreadId: targetPtId,
                    nodeId: prevNodeId,
                    runAttemptId: prevAttemptId,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: "completed",
                    startedAt: now,
                    completedAt: now,
                    ...(options.driver === "antigravity" ? {} : { tokenUsage: prevUsage }),
                  },
                },
                {
                  id: EventId.make("ev-uitem-1"),
                  type: "turn-item.updated",
                  threadId: targetThreadId,
                  runId: prevRunId,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make("uitem-1"),
                    type: "user_message",
                    threadId: targetThreadId,
                    runId: prevRunId,
                    nodeId: prevNodeId,
                    providerThreadId: targetPtId,
                    providerTurnId: ProviderTurnId.make("pt-turn-1"),
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "completed",
                    title: null,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    createdBy: "user",
                    creationSource: "web",
                    messageId: prevMessageId,
                    inputIntent: "turn_start",
                    text: "请记住：不要自动合入 PR #901。",
                    attachments: [],
                  },
                },
                ...(options.previousCompactionAfterTokens === undefined
                  ? []
                  : [
                      {
                        id: EventId.make("ev-prev-compact"),
                        type: "turn-item.updated" as const,
                        threadId: targetThreadId,
                        runId: prevRunId,
                        occurredAt: now,
                        payload: {
                          id: TurnItemId.make("prev-compact-item"),
                          type: "compaction" as const,
                          threadId: targetThreadId,
                          runId: prevRunId,
                          nodeId: prevNodeId,
                          providerThreadId: targetPtId,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: 2,
                          status: "completed" as const,
                          title: "Context compacted",
                          driver: targetDriver,
                          afterTokenCount: options.previousCompactionAfterTokens,
                          startedAt: DateTime.makeUnsafe(nowMs - 10 * 60_000),
                          completedAt: DateTime.makeUnsafe(nowMs - 10 * 60_000),
                          updatedAt: DateTime.makeUnsafe(nowMs - 10 * 60_000),
                        },
                      },
                    ]),
              ];

              yield* sink.write({ events: seedEvents });

              if (options.hasReadyBackgroundCompaction) {
                yield* sessions.open({
                  threadId: targetThreadId,
                  providerSessionId,
                  modelSelection: targetModelSelection,
                  runtimePolicy: {
                    cwd: workspaceRoot,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                });
                const start = { appThreadId: targetThreadId, providerThreadId: targetPtId };
                expect(yield* compactions.reserve(start)).toBe(true);
                const bgSource: BackgroundCompactionSource = {
                  ...start,
                  providerSessionId: openedSessionId ?? providerSessionId,
                  providerInstanceId: targetInstanceId,
                  sourceNativeThreadId: "native-source",
                  modelSelection: targetModelSelection,
                  requiresUnpinnedHead: true,
                  usedTokensAtCut: 90_000,
                };
                expect(yield* compactions.begin(start, bgSource)).toBe(true);
                expect(
                  yield* compactions.finish(
                    bgSource,
                    {
                      nativeThreadId: "native-copy",
                      sourceNativeThreadId: "native-source",
                      cutPoint: "cut-uuid",
                      afterTokenCount: 18_000,
                      tokensAtCut: 90_000,
                    },
                    {},
                  ),
                ).toBe(true);
              }

              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`cmd-receipt-${options.driver}-${options.createdBy}`),
                messageId: receiptMessageId,
                threadId: targetThreadId,
                text: "[Delegated Receipt] Worker completed build.",
                attachments: [],
                createdBy: options.createdBy,
                creationSource: options.createdBy === "user" ? "web" : "server",
                dispatchMode: { type: "start_immediately" },
              });
              yield* Deferred.await(turnFinished);
              const projection = yield* projections.getThreadProjection(targetThreadId);
              const latestCompaction = projection.turnItems.findLast(
                (item): item is Extract<OrchestrationV2TurnItem, { type: "compaction" }> =>
                  item.type === "compaction" && item.status === "completed",
              );
              const recentTail =
                latestCompaction === undefined
                  ? undefined
                  : renderRecentConversationTail({
                      turnItems: projection.turnItems,
                      latestCompactionItemId: latestCompaction.id,
                      excludeMessageId: receiptMessageId,
                    });
              return { calls, latestCompaction, recentTail };
            }).pipe(Effect.provide(runtimeLayer));
          });

        // 1. Cold Claude Bot receipt with ready background copy: consumes prepared copy first (no compactThread),
        //    persists the completed compaction item ahead of the receipt turn, and starts on "native-copy".
        const claudePrepared = yield* runTurnStartScenario({
          driver: "claudeAgent",
          createdBy: "agent",
          cacheWarm: false,
          hasReadyBackgroundCompaction: true,
        });
        expect(claudePrepared.calls.applyPrepared).toBe(1);
        expect(claudePrepared.calls.compactThread).toBe(0);
        expect(claudePrepared.calls.startTurnNativeIds).toEqual(["native-copy"]);
        expect(claudePrepared.latestCompaction?.beforeTokenCount).toBe(95_000);
        expect(claudePrepared.latestCompaction?.afterTokenCount).toBe(23_000);
        expect(claudePrepared.recentTail).toContain("PR #901");

        // 2. Codex Bot receipt (non-expiring cache, no prepared copy): runs compactThread once,
        //    persists the compaction item, preserves recent tail ordering, and starts receipt turn without looping.
        const codexFallback = yield* runTurnStartScenario({
          driver: "codex",
          createdBy: "system",
        });
        expect(codexFallback.calls.compactThread).toBe(1);
        expect(codexFallback.calls.startTurnNativeIds).toEqual(["native-source"]);
        expect(codexFallback.latestCompaction?.beforeTokenCount).toBe(95_000);
        expect(codexFallback.latestCompaction?.afterTokenCount).toBe(19_000);
        expect(codexFallback.recentTail).toContain("PR #901");

        // 3. Warm Claude Bot receipt: preserves prompt cache (skips both prepared apply and pre-turn compactThread).
        const claudeWarm = yield* runTurnStartScenario({
          driver: "claudeAgent",
          createdBy: "agent",
          cacheWarm: true,
          hasReadyBackgroundCompaction: true,
        });
        expect(claudeWarm.calls.applyPrepared).toBe(0);
        expect(claudeWarm.calls.compactThread).toBe(0);
        expect(claudeWarm.calls.startTurnNativeIds).toEqual(["native-source"]);

        // 4. Human message on Codex at 95K: does not hijack human turn with pre-receipt compaction.
        const codexHuman = yield* runTurnStartScenario({
          driver: "codex",
          createdBy: "user",
        });
        expect(codexHuman.calls.compactThread).toBe(0);

        // 5. Codex Bot receipt blocked by hysteresis (last compaction 75K -> current 95K, growth 20K < 25K).
        const codexHysteresis = yield* runTurnStartScenario({
          driver: "codex",
          createdBy: "agent",
          previousCompactionAfterTokens: 75_000,
        });
        expect(codexHysteresis.calls.compactThread).toBe(0);

        // 6. Cold Claude Bot receipt with NO ready background copy falls back to compactThread once.
        const claudeColdFallback = yield* runTurnStartScenario({
          driver: "claudeAgent",
          createdBy: "agent",
          cacheWarm: false,
          hasReadyBackgroundCompaction: false,
        });
        expect(claudeColdFallback.calls.applyPrepared).toBe(0);
        expect(claudeColdFallback.calls.compactThread).toBe(1);
        expect(claudeColdFallback.calls.compactInstructions).toEqual([
          BOT_CONVERSATION_COMPACTION_INSTRUCTIONS,
        ]);
        expect(claudeColdFallback.latestCompaction?.afterTokenCount).toBe(19_000);
        expect(claudeColdFallback.recentTail).toContain("PR #901");

        // 7. Antigravity Bot receipt with no providerTurns[].tokenUsage falls back to providerThread.contextUsage
        //    (172_901 >= 80K), runs pre-turn compaction with BOT_CONVERSATION_COMPACTION_INSTRUCTIONS, and enforces 25K hysteresis.
        const agFallback = yield* runTurnStartScenario({
          driver: "antigravity",
          createdBy: "agent",
        });
        expect(agFallback.calls.compactThread).toBe(1);
        expect(agFallback.calls.compactInstructions).toEqual([
          BOT_CONVERSATION_COMPACTION_INSTRUCTIONS,
        ]);
        expect(agFallback.latestCompaction?.afterTokenCount).toBe(19_000);
        expect(agFallback.recentTail).toContain("PR #901");

        const agHysteresis = yield* runTurnStartScenario({
          driver: "antigravity",
          createdBy: "agent",
          previousCompactionAfterTokens: 155_000,
        });
        expect(agHysteresis.calls.compactThread).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "timeout_settles_after_interrupt",
    "exclusive_timeout_releases_and_reopens",
    "exclusive_timeout_no_turn_id_reopens_session",
    "shared_timeout_unloads_without_releasing",
    "shared_timeout_unload_fails_idle_releases_and_reopens",
    "fallback_usage_not_shrunk",
    "fallback_usage_shrunk",
  ] as const)("preCompactBeforeReceiptTurn edge scenario: %s", (mode) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({
        prefix: `bot-precompact-${mode}-`,
      });

      const isExclusive =
        mode === "exclusive_timeout_releases_and_reopens" ||
        mode === "exclusive_timeout_no_turn_id_reopens_session";
      const driverName = isExclusive ? "claudeAgent" : "codex";
      const capabilities = isExclusive ? ClaudeProviderCapabilities : CodexProviderCapabilities;
      const botId = BotId.make(`bot-edge-${mode}`);
      const targetThreadId = botConversationThreadId(botId, 1);
      const targetInstanceId = ProviderInstanceId.make(driverName);
      const targetDriver = ProviderDriverKind.make(driverName);
      const targetModelSelection = {
        instanceId: targetInstanceId,
        model: isExclusive ? "claude-opus-5-5" : "gpt-5.4",
      };
      const targetPtId = ProviderThreadId.make(`pt-edge-${mode}`);
      const projectId = ProjectId.make("project-edge");
      const prevRunId = RunId.make("run-edge-1");
      const prevAttemptId = RunAttemptId.make("attempt-edge-1");
      const prevNodeId = NodeId.make("node-edge-1");
      const prevMessageId = MessageId.make("msg-edge-1");
      const receiptMessageId = MessageId.make("msg-edge-2");
      const scopeId = CheckpointScopeId.make("scope-edge-1");

      const interruptCalls: Array<{
        readonly providerTurnId: ProviderTurnId;
        readonly requestRuntimeRestart?: boolean;
      }> = [];
      let unloadCalls = 0;
      let resumeCalls = 0;
      let openSessionCount = 0;
      let startTurnCalls = 0;
      const compactStarted = yield* Deferred.make<void>();
      const interruptSent = yield* Deferred.make<void>();
      const turnFinished = yield* Deferred.make<void>();
      let activeEventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      let observedCompactInput: ProviderAdapter.ProviderAdapterTurnInput | undefined;

      const adapter = {
        instanceId: targetInstanceId,
        driver: targetDriver,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: (sessionInput: { readonly providerSessionId: ProviderSessionId }) =>
          Effect.gen(function* () {
            openSessionCount += 1;
            const eventQueue = (activeEventQueue =
              yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>());
            return {
              instanceId: targetInstanceId,
              driver: targetDriver,
              providerSessionId: sessionInput.providerSessionId,
              providerSession: {
                id: sessionInput.providerSessionId,
                driver: targetDriver,
                providerInstanceId: targetInstanceId,
                status: "ready" as const,
                capabilities,
                cwd: workspaceRoot,
                model: targetModelSelection.model,
                lastError: null,
                createdAt: now,
                updatedAt: now,
              },
              events: Stream.fromQueue(eventQueue),
              ensureThread: ({
                existingProviderThread,
              }: {
                readonly existingProviderThread?: OrchestrationV2ProviderThread;
              }) => Effect.succeed(existingProviderThread!),
              resumeThread: ({
                providerThread: pt,
              }: {
                readonly providerThread: OrchestrationV2ProviderThread;
              }) =>
                Effect.sync(() => {
                  resumeCalls += 1;
                  return pt;
                }),
              ...(!isExclusive
                ? {
                    unloadThread: () =>
                      Effect.gen(function* () {
                        unloadCalls += 1;
                        if (mode === "shared_timeout_unload_fails_idle_releases_and_reopens") {
                          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                            driver: targetDriver,
                            detail: "Simulated unload failure",
                          });
                        }
                      }),
                  }
                : {}),
              compactThread: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
                Effect.gen(function* () {
                  observedCompactInput = turnInput;
                  const ptTurnId = ProviderTurnId.make(`compact-turn:${turnInput.attemptId}`);
                  if (mode === "fallback_usage_not_shrunk" || mode === "fallback_usage_shrunk") {
                    yield* Queue.offer(eventQueue, {
                      type: "provider_turn.updated",
                      driver: targetDriver,
                      providerTurn: {
                        id: ptTurnId,
                        providerThreadId: turnInput.providerThread.id,
                        nodeId: turnInput.rootNodeId,
                        runAttemptId: turnInput.attemptId,
                        nativeTurnRef: null,
                        ordinal: turnInput.providerTurnOrdinal,
                        status: "completed",
                        startedAt: now,
                        completedAt: now,
                        tokenUsage: {
                          usedTokens: mode === "fallback_usage_not_shrunk" ? 95_000 : 22_000,
                          maxTokens: 400_000,
                          autoCompactThreshold: 258_000,
                          updatedAt: DateTime.formatIso(now),
                        },
                      },
                    });
                    yield* Queue.offer(eventQueue, {
                      type: "turn_item.updated",
                      driver: targetDriver,
                      turnItem: {
                        id: TurnItemId.make(`compact-item:${turnInput.attemptId}`),
                        threadId: turnInput.threadId,
                        runId: turnInput.runId,
                        nodeId: turnInput.rootNodeId,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: ptTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 1,
                        type: "compaction",
                        driver: targetDriver,
                        status: "completed",
                        title: "Context compacted",
                        beforeTokenCount: 95_000,
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                      },
                    });
                    yield* Queue.offer(eventQueue, {
                      type: "turn.terminal",
                      driver: targetDriver,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: ptTurnId,
                      runOrdinal: turnInput.runOrdinal,
                      status: "completed",
                      failure: null,
                      threadDisposition: "reusable",
                    });
                    return;
                  }
                  if (
                    mode === "timeout_settles_after_interrupt" ||
                    mode === "exclusive_timeout_releases_and_reopens"
                  ) {
                    yield* Queue.offer(eventQueue, {
                      type: "provider_turn.updated",
                      driver: targetDriver,
                      providerTurn: {
                        id: ptTurnId,
                        providerThreadId: turnInput.providerThread.id,
                        nodeId: turnInput.rootNodeId,
                        runAttemptId: turnInput.attemptId,
                        nativeTurnRef: null,
                        ordinal: turnInput.providerTurnOrdinal,
                        status: "running",
                        startedAt: now,
                        completedAt: null,
                      },
                    });
                  }
                  yield* Deferred.succeed(compactStarted, undefined);
                }),
              startTurn: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
                Effect.gen(function* () {
                  startTurnCalls += 1;
                  const ptTurnId = ProviderTurnId.make(`turn:${turnInput.attemptId}`);
                  yield* Queue.offer(eventQueue, {
                    type: "turn.terminal",
                    driver: targetDriver,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: ptTurnId,
                    runOrdinal: turnInput.runOrdinal,
                    status: "completed",
                    failure: null,
                    threadDisposition: "reusable",
                  });
                  yield* Deferred.succeed(turnFinished, undefined);
                }),
              steerTurn: () => Effect.void,
              interruptTurn: (interruptInput: ProviderAdapter.ProviderAdapterInterruptInput) =>
                Effect.gen(function* () {
                  interruptCalls.push({
                    providerTurnId: interruptInput.providerTurnId,
                    ...(interruptInput.requestRuntimeRestart === undefined
                      ? {}
                      : { requestRuntimeRestart: interruptInput.requestRuntimeRestart }),
                  });
                  yield* Deferred.succeed(interruptSent, undefined);
                }),
              respondRuntimeRequest: () => Effect.void,
              close: () => Effect.void,
            };
          }),
      };

      const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
        { name: `bot-edge-${mode}` },
        ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
          typeof ProviderAdapterRegistry.layerFromAdapters
        >[0]),
        {
          databaseLayer: SqlitePersistence.layerMemory,
          runEffectWorker: true,
          settings: { backgroundCompactionEnabled: true },
        },
      );

      const result = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStoreV2;
        const providerSessionId = ProviderSessionId.make(`session-edge-${mode}`);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev-thread"),
              type: "thread.created",
              threadId: targetThreadId,
              occurredAt: now,
              payload: {
                id: targetThreadId,
                projectId,
                title: "Bot edge",
                createdBy: "user",
                creationSource: "web",
                providerInstanceId: targetInstanceId,
                modelSelection: targetModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: targetPtId,
                lineage: {
                  rootThreadId: targetThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: now,
                deletedAt: null,
              },
            },
            {
              id: EventId.make("ev-pt"),
              type: "provider-thread.updated",
              threadId: targetThreadId,
              occurredAt: now,
              payload: {
                id: targetPtId,
                driver: targetDriver,
                providerInstanceId: targetInstanceId,
                providerSessionId,
                appThreadId: targetThreadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: targetDriver,
                  nativeId: "native-edge",
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("ev-scope"),
              type: "checkpoint-scope.created",
              threadId: targetThreadId,
              occurredAt: now,
              payload: {
                id: scopeId,
                threadId: targetThreadId,
                runId: prevRunId,
                nodeId: prevNodeId,
                parentScopeId: null,
                providerThreadId: targetPtId,
                kind: "root_run",
                ordinalWithinParent: 0,
                advancesAppRunCount: true,
                cwd: workspaceRoot,
                createdAt: now,
              },
            },
            {
              id: EventId.make("ev-msg-1"),
              type: "message.updated",
              threadId: targetThreadId,
              runId: prevRunId,
              occurredAt: now,
              payload: {
                id: prevMessageId,
                threadId: targetThreadId,
                runId: prevRunId,
                nodeId: prevNodeId,
                role: "user",
                text: "Initial context",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("ev-run-1"),
              type: "run.created",
              threadId: targetThreadId,
              runId: prevRunId,
              occurredAt: now,
              payload: {
                id: prevRunId,
                threadId: targetThreadId,
                ordinal: 1,
                providerInstanceId: targetInstanceId,
                modelSelection: targetModelSelection,
                providerThreadId: targetPtId,
                userMessageId: prevMessageId,
                rootNodeId: prevNodeId,
                activeAttemptId: prevAttemptId,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              id: EventId.make("ev-attempt-1"),
              type: "run-attempt.created",
              threadId: targetThreadId,
              runId: prevRunId,
              occurredAt: now,
              payload: {
                id: prevAttemptId,
                runId: prevRunId,
                attemptOrdinal: 1,
                rootNodeId: prevNodeId,
                providerInstanceId: targetInstanceId,
                providerThreadId: targetPtId,
                providerTurnId: ProviderTurnId.make("pt-edge-turn-1"),
                nativeThreadId: "native-edge",
                reason: "initial",
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
            {
              id: EventId.make("ev-turn-1"),
              type: "provider-turn.updated",
              threadId: targetThreadId,
              runId: prevRunId,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make("pt-edge-turn-1"),
                providerThreadId: targetPtId,
                nodeId: prevNodeId,
                runAttemptId: prevAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "completed",
                startedAt: now,
                completedAt: now,
                tokenUsage: {
                  usedTokens: 95_000,
                  maxTokens: isExclusive ? 1_000_000 : 400_000,
                  autoCompactThreshold: isExclusive ? 967_000 : 258_000,
                  ...(isExclusive
                    ? {
                        promptCacheExpiresAt: DateTime.formatIso(
                          DateTime.makeUnsafe(nowMs - 60_000),
                        ),
                      }
                    : {}),
                  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 65 * 60_000)),
                },
              },
            },
          ],
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd-edge-${mode}`),
          messageId: receiptMessageId,
          threadId: targetThreadId,
          text: "[Delegated Receipt] Build finished.",
          attachments: [],
          createdBy: "system",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        });

        if (mode === "timeout_settles_after_interrupt") {
          yield* Deferred.await(compactStarted);
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("3 minutes");
          yield* Deferred.await(interruptSent);
          expect(startTurnCalls).toBe(0);
          yield* Queue.offer(activeEventQueue, {
            type: "turn.terminal",
            driver: targetDriver,
            providerThreadId: targetPtId,
            providerTurnId: ProviderTurnId.make(`compact-turn:${observedCompactInput!.attemptId}`),
            runOrdinal: observedCompactInput!.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          });
        } else if (mode === "exclusive_timeout_releases_and_reopens") {
          yield* Deferred.await(compactStarted);
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("3 minutes");
          yield* Deferred.await(interruptSent);
          expect(startTurnCalls).toBe(0);
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("15 seconds");
        } else if (
          mode === "exclusive_timeout_no_turn_id_reopens_session" ||
          mode === "shared_timeout_unloads_without_releasing" ||
          mode === "shared_timeout_unload_fails_idle_releases_and_reopens"
        ) {
          yield* Deferred.await(compactStarted);
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("3 minutes");
        }

        yield* Deferred.await(turnFinished);
        const projection = yield* projections.getThreadProjection(targetThreadId);
        const latestCompaction = projection.turnItems.findLast(
          (item): item is Extract<OrchestrationV2TurnItem, { type: "compaction" }> =>
            item.type === "compaction" && item.status === "completed",
        );
        return {
          interruptCalls,
          unloadCalls,
          resumeCalls,
          openSessionCount,
          startTurnCalls,
          latestCompaction,
        };
      }).pipe(Effect.provide(runtimeLayer));

      if (mode === "timeout_settles_after_interrupt") {
        expect(result.startTurnCalls).toBe(1);
        expect(result.openSessionCount).toBe(1);
        expect(result.interruptCalls).toHaveLength(1);
        expect(result.interruptCalls[0]!.requestRuntimeRestart).toBeUndefined();
      } else if (mode === "exclusive_timeout_releases_and_reopens") {
        expect(result.startTurnCalls).toBe(1);
        expect(result.interruptCalls).toHaveLength(1);
        expect(result.interruptCalls[0]!.requestRuntimeRestart).toBeUndefined();
        expect(result.openSessionCount).toBe(2);
      } else if (mode === "exclusive_timeout_no_turn_id_reopens_session") {
        expect(result.startTurnCalls).toBe(1);
        expect(result.interruptCalls).toHaveLength(0);
        expect(result.openSessionCount).toBe(2);
      } else if (mode === "shared_timeout_unloads_without_releasing") {
        expect(result.startTurnCalls).toBe(1);
        expect(result.interruptCalls).toHaveLength(0);
        expect(result.unloadCalls).toBe(1);
        expect(result.resumeCalls).toBe(2);
        expect(result.openSessionCount).toBe(1);
      } else if (mode === "shared_timeout_unload_fails_idle_releases_and_reopens") {
        expect(result.startTurnCalls).toBe(1);
        expect(result.interruptCalls).toHaveLength(0);
        expect(result.unloadCalls).toBe(1);
        expect(result.openSessionCount).toBe(2);
      } else if (mode === "fallback_usage_not_shrunk") {
        expect(result.latestCompaction?.beforeTokenCount).toBe(95_000);
        expect(result.latestCompaction?.afterTokenCount).toBeUndefined();
      } else {
        expect(result.latestCompaction?.beforeTokenCount).toBe(95_000);
        expect(result.latestCompaction?.afterTokenCount).toBe(22_000);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "shared session timeout with real CodexAdapter isolates Bot thread via unloadThread without killing sibling active thread or leaking pendingRootTurns",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "bot-precompact-real-codex-",
        });

        const siblingStarted = yield* Deferred.make<void>();
        const releaseSibling = yield* Deferred.make<void>();
        const compactRequested = yield* Deferred.make<void>();
        const unloadCompleted = yield* Deferred.make<void>();
        const botTurnCompleted = yield* Deferred.make<void>();
        const siblingTurnCompleted = yield* Deferred.make<void>();

        const botNativeId = "native-codex-bot";
        const siblingNativeId = "native-codex-sibling";
        const resumeRequests: Array<string> = [];
        const unsubscribeRequests: Array<string> = [];
        const startTurnThreads: Array<string> = [];
        let fakeController:
          | Effect.Success<ReturnType<typeof makeFakeCodexClient>>["controller"]
          | undefined;

        const fake = yield* makeFakeCodexClient({
          onTurnStart: ({ threadId: nativeId, turnId, controller }) =>
            Effect.gen(function* () {
              startTurnThreads.push(nativeId);
              if (nativeId === siblingNativeId) {
                yield* Deferred.succeed(siblingStarted, undefined);
                yield* Deferred.await(releaseSibling);
                yield* controller.emitTextTurn({
                  threadId: nativeId,
                  turnId,
                  text: "Sibling finished cleanly",
                });
                yield* Deferred.succeed(siblingTurnCompleted, undefined);
                return;
              }
              yield* controller.emitTextTurn({
                threadId: nativeId,
                turnId,
                text: "Bot receipt finished cleanly",
              });
              yield* Deferred.succeed(botTurnCompleted, undefined);
            }),
          onRequest: (method, params, controller, fallback) => {
            fakeController = controller;
            const nativeId = (params as { readonly threadId?: string } | undefined)?.threadId;
            if (method === "thread/resume" && nativeId !== undefined) {
              resumeRequests.push(nativeId);
              return Effect.succeed({
                thread: {
                  id: nativeId,
                  preview: "",
                  cwd: workspaceRoot,
                  createdAt: 1,
                  updatedAt: 1,
                  turns: [],
                },
                model: "gpt-5.4",
                modelProvider: "openai",
                cwd: workspaceRoot,
                approvalPolicy: "on-request",
                sandbox: { type: "workspaceWrite" },
              });
            }
            if (method === "thread/compact/start") {
              // Accept compaction without ever emitting turn/started so observedProviderTurnId stays undefined.
              return Deferred.succeed(compactRequested, undefined).pipe(Effect.as({}));
            }
            if (method === "thread/unsubscribe" && nativeId !== undefined) {
              unsubscribeRequests.push(nativeId);
              return controller
                .schedule(
                  controller
                    .emitNotification("thread/closed", { threadId: nativeId })
                    .pipe(Effect.andThen(Deferred.succeed(unloadCompleted, undefined))),
                )
                .pipe(Effect.as({ status: "unsubscribed" }));
            }
            return fallback();
          },
        });

        const codexInstanceId = ProviderInstanceId.make("codex");
        const codexDriver = ProviderDriverKind.make("codex");
        const codexModel = { instanceId: codexInstanceId, model: "gpt-5.4" };
        const serverConfigLayer = Layer.effect(
          ServerConfig.ServerConfig,
          ProviderReplayHarness.makeReplayServerConfig("bot-precompact-real-codex").pipe(
            Effect.orDie,
          ),
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
        const adapterRegistryLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
          CodexAdapter.createCodexAdapter({
            instanceId: codexInstanceId,
            displayName: undefined,
            environment: [],
            enabled: true,
            config: DEFAULT_CODEX_SETTINGS,
          }).pipe(Effect.map((adapter) => [adapter])),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              fake.factoryLayer,
              serverConfigLayer,
              ServerSettings.layerTest().pipe(Layer.orDie),
              IdAllocator.layer,
              PortScanner.layerTest,
            ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        );

        const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "bot-precompact-real-codex" },
          adapterRegistryLayer,
          {
            databaseLayer: SqlitePersistence.layerMemory,
            runEffectWorker: true,
            settings: { backgroundCompactionEnabled: true },
          },
        );

        const botThreadId = botConversationThreadId(BotId.make("bot-real-codex"), 1);
        const siblingThreadId = ThreadId.make("thread-real-codex-sibling");
        const botPtId = ProviderThreadId.make("pt-real-codex-bot");
        const siblingPtId = ProviderThreadId.make("pt-real-codex-sibling");
        const projectId = ProjectId.make("project-real-codex");

        const result = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStoreV2;
          const sharedSessionId = IdAllocator.derive.providerSession({
            providerInstanceId: codexInstanceId,
          });

          yield* sink.write({
            events: [
              {
                id: EventId.make("ev-bot-thread"),
                type: "thread.created",
                threadId: botThreadId,
                occurredAt: now,
                payload: {
                  id: botThreadId,
                  projectId,
                  title: "Bot Codex",
                  createdBy: "user",
                  creationSource: "web",
                  providerInstanceId: codexInstanceId,
                  modelSelection: codexModel,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: botPtId,
                  lineage: {
                    rootThreadId: botThreadId,
                    parentThreadId: null,
                    relationshipToParent: null,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: now,
                  deletedAt: null,
                },
              },
              {
                id: EventId.make("ev-bot-pt"),
                type: "provider-thread.updated",
                threadId: botThreadId,
                occurredAt: now,
                payload: {
                  id: botPtId,
                  driver: codexDriver,
                  providerInstanceId: codexInstanceId,
                  providerSessionId: sharedSessionId,
                  appThreadId: botThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: codexDriver,
                    nativeId: botNativeId,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-bot-scope"),
                type: "checkpoint-scope.created",
                threadId: botThreadId,
                occurredAt: now,
                payload: {
                  id: CheckpointScopeId.make("scope-bot-real"),
                  threadId: botThreadId,
                  runId: RunId.make("run-bot-1"),
                  nodeId: NodeId.make("node-bot-1"),
                  parentScopeId: null,
                  providerThreadId: botPtId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: workspaceRoot,
                  createdAt: now,
                },
              },
              {
                id: EventId.make("ev-bot-msg-1"),
                type: "message.updated",
                threadId: botThreadId,
                runId: RunId.make("run-bot-1"),
                occurredAt: now,
                payload: {
                  id: MessageId.make("msg-bot-1"),
                  threadId: botThreadId,
                  runId: RunId.make("run-bot-1"),
                  nodeId: NodeId.make("node-bot-1"),
                  role: "user",
                  text: "Initial bot context",
                  attachments: [],
                  streaming: false,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-bot-run-1"),
                type: "run.created",
                threadId: botThreadId,
                runId: RunId.make("run-bot-1"),
                occurredAt: now,
                payload: {
                  id: RunId.make("run-bot-1"),
                  threadId: botThreadId,
                  ordinal: 1,
                  providerInstanceId: codexInstanceId,
                  modelSelection: codexModel,
                  providerThreadId: botPtId,
                  userMessageId: MessageId.make("msg-bot-1"),
                  rootNodeId: NodeId.make("node-bot-1"),
                  activeAttemptId: RunAttemptId.make("attempt-bot-1"),
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("ev-bot-attempt-1"),
                type: "run-attempt.created",
                threadId: botThreadId,
                runId: RunId.make("run-bot-1"),
                occurredAt: now,
                payload: {
                  id: RunAttemptId.make("attempt-bot-1"),
                  runId: RunId.make("run-bot-1"),
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node-bot-1"),
                  providerInstanceId: codexInstanceId,
                  providerThreadId: botPtId,
                  providerTurnId: ProviderTurnId.make("pt-bot-turn-1"),
                  nativeThreadId: botNativeId,
                  reason: "initial",
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make("ev-bot-turn-1"),
                type: "provider-turn.updated",
                threadId: botThreadId,
                runId: RunId.make("run-bot-1"),
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("pt-bot-turn-1"),
                  providerThreadId: botPtId,
                  nodeId: NodeId.make("node-bot-1"),
                  runAttemptId: RunAttemptId.make("attempt-bot-1"),
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  tokenUsage: {
                    usedTokens: 95_000,
                    maxTokens: 400_000,
                    autoCompactThreshold: 258_000,
                    updatedAt: DateTime.formatIso(now),
                  },
                },
              },
              {
                id: EventId.make("ev-sibling-thread"),
                type: "thread.created",
                threadId: siblingThreadId,
                occurredAt: now,
                payload: {
                  id: siblingThreadId,
                  projectId,
                  title: "Sibling Codex",
                  createdBy: "user",
                  creationSource: "web",
                  providerInstanceId: codexInstanceId,
                  modelSelection: codexModel,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: siblingPtId,
                  lineage: {
                    rootThreadId: siblingThreadId,
                    parentThreadId: null,
                    relationshipToParent: null,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: now,
                  deletedAt: null,
                },
              },
              {
                id: EventId.make("ev-sibling-pt"),
                type: "provider-thread.updated",
                threadId: siblingThreadId,
                occurredAt: now,
                payload: {
                  id: siblingPtId,
                  driver: codexDriver,
                  providerInstanceId: codexInstanceId,
                  providerSessionId: sharedSessionId,
                  appThreadId: siblingThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: codexDriver,
                    nativeId: siblingNativeId,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-sibling-scope"),
                type: "checkpoint-scope.created",
                threadId: siblingThreadId,
                occurredAt: now,
                payload: {
                  id: CheckpointScopeId.make("scope-sibling-real"),
                  threadId: siblingThreadId,
                  runId: RunId.make("run-sibling-1"),
                  nodeId: NodeId.make("node-sibling-1"),
                  parentScopeId: null,
                  providerThreadId: siblingPtId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: workspaceRoot,
                  createdAt: now,
                },
              },
            ],
          });

          // Start sibling thread B first so it holds an active turn on the shared Codex session.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-sibling-real"),
            messageId: MessageId.make("msg-sibling-1"),
            threadId: siblingThreadId,
            text: "Sibling work",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(siblingStarted);

          // Now dispatch Bot thread A's receipt on the same shared Codex session.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-bot-real"),
            messageId: MessageId.make("msg-bot-2"),
            threadId: botThreadId,
            text: "[Delegated Receipt] Worker done.",
            attachments: [],
            createdBy: "system",
            creationSource: "server",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(compactRequested);
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("3 minutes");
          yield* Deferred.await(unloadCompleted);

          // A late turn/started from the abandoned thread/compact/start must be ignored.
          yield* fakeController!.emitTurnStarted({
            threadId: botNativeId,
            turnId: "late-compact-turn",
          });
          yield* Deferred.await(botTurnCompleted);

          // Release sibling thread B; it must still complete on the same shared session.
          yield* Deferred.succeed(releaseSibling, undefined);
          yield* Deferred.await(siblingTurnCompleted);

          const awaitRunCompleted = (targetThread: ThreadId, expectedOrdinal: number) =>
            orchestrator.streamDomainEventsFrom(0).pipe(
              Stream.filter(
                (ev) =>
                  ev.type === "run.updated" &&
                  ev.threadId === targetThread &&
                  ev.payload.ordinal === expectedOrdinal &&
                  ev.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          yield* awaitRunCompleted(botThreadId, 2);
          yield* awaitRunCompleted(siblingThreadId, 1);

          const botProjection = yield* projections.getThreadProjection(botThreadId);
          const siblingProjection = yield* projections.getThreadProjection(siblingThreadId);
          return {
            botRunStatus: botProjection.runs.at(-1)?.status,
            siblingRunStatus: siblingProjection.runs.at(-1)?.status,
          };
        }).pipe(Effect.provide(runtimeLayer));

        expect(unsubscribeRequests).toEqual([botNativeId]);
        expect(resumeRequests.filter((id) => id === botNativeId)).toHaveLength(2);
        expect(startTurnThreads).toEqual([siblingNativeId, botNativeId]);
        expect(result.botRunStatus).toBe("completed");
        expect(result.siblingRunStatus).toBe("completed");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "shared session timeout aborts Bot turn cleanly without killing sibling thread when unloadThread fails and releaseUnlessBusy sees active sibling",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "bot-precompact-shared-busy-",
        });

        const codexInstanceId = ProviderInstanceId.make("codex");
        const codexDriver = ProviderDriverKind.make("codex");
        const codexModel = { instanceId: codexInstanceId, model: "gpt-5.4" };
        const botThreadId = botConversationThreadId(BotId.make("bot-shared-busy"), 1);
        const siblingThreadId = ThreadId.make("thread-shared-busy-sibling");
        const botPtId = ProviderThreadId.make("pt-shared-busy-bot");
        const siblingPtId = ProviderThreadId.make("pt-shared-busy-sibling");
        const projectId = ProjectId.make("project-shared-busy");

        const testScope = yield* Effect.scope;
        const siblingStarted = yield* Deferred.make<void>();
        const releaseSibling = yield* Deferred.make<void>();
        const compactStarted = yield* Deferred.make<void>();
        const unloadFailed = yield* Deferred.make<void>();
        const siblingFinished = yield* Deferred.make<void>();
        let openSessionCount = 0;
        let closeSessionCount = 0;
        let botStartTurnCalls = 0;

        const adapter = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: (sessionInput: { readonly providerSessionId: ProviderSessionId }) =>
            Effect.gen(function* () {
              openSessionCount += 1;
              const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
              return {
                instanceId: codexInstanceId,
                driver: codexDriver,
                providerSessionId: sessionInput.providerSessionId,
                providerSession: {
                  id: sessionInput.providerSessionId,
                  driver: codexDriver,
                  providerInstanceId: codexInstanceId,
                  status: "ready" as const,
                  capabilities: CodexProviderCapabilities,
                  cwd: workspaceRoot,
                  model: codexModel.model,
                  lastError: null,
                  createdAt: now,
                  updatedAt: now,
                },
                events: Stream.fromQueue(eventQueue),
                ensureThread: ({
                  existingProviderThread,
                }: {
                  readonly existingProviderThread?: OrchestrationV2ProviderThread;
                }) => Effect.succeed(existingProviderThread!),
                resumeThread: ({
                  providerThread: pt,
                }: {
                  readonly providerThread: OrchestrationV2ProviderThread;
                }) => Effect.succeed(pt),
                unloadThread: () =>
                  Deferred.succeed(unloadFailed, undefined).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: codexDriver,
                          detail: "unloadThread failed while shared session is busy",
                        }),
                      ),
                    ),
                  ),
                compactThread: () =>
                  Deferred.succeed(compactStarted, undefined).pipe(Effect.asVoid),
                startTurn: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
                  Effect.gen(function* () {
                    if (turnInput.providerThread.id === botPtId) {
                      botStartTurnCalls += 1;
                      return;
                    }
                    const siblingTurnId = ProviderTurnId.make(`turn:${turnInput.attemptId}`);
                    yield* Queue.offer(eventQueue, {
                      type: "provider_turn.updated",
                      driver: codexDriver,
                      providerTurn: {
                        id: siblingTurnId,
                        providerThreadId: turnInput.providerThread.id,
                        nodeId: turnInput.rootNodeId,
                        runAttemptId: turnInput.attemptId,
                        nativeTurnRef: null,
                        ordinal: turnInput.providerTurnOrdinal,
                        status: "running",
                        startedAt: now,
                        completedAt: null,
                      },
                    });
                    yield* Deferred.succeed(siblingStarted, undefined);
                    yield* Deferred.await(releaseSibling).pipe(
                      Effect.andThen(
                        Queue.offer(eventQueue, {
                          type: "turn.terminal",
                          driver: codexDriver,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId: siblingTurnId,
                          runOrdinal: turnInput.runOrdinal,
                          status: "completed",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                      Effect.andThen(Deferred.succeed(siblingFinished, undefined)),
                      Effect.forkIn(testScope),
                    );
                  }),
                steerTurn: () => Effect.void,
                interruptTurn: () => Effect.void,
                respondRuntimeRequest: () => Effect.void,
                close: () =>
                  Effect.sync(() => {
                    closeSessionCount += 1;
                  }),
              };
            }),
        };

        const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "bot-precompact-shared-busy" },
          ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
            typeof ProviderAdapterRegistry.layerFromAdapters
          >[0]),
          {
            databaseLayer: SqlitePersistence.layerMemory,
            runEffectWorker: true,
            settings: { backgroundCompactionEnabled: true },
          },
        );

        const result = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStoreV2;
          const sharedSessionId = IdAllocator.derive.providerSession({
            providerInstanceId: codexInstanceId,
          });

          yield* sink.write({
            events: [
              {
                id: EventId.make("ev-busy-bot-thread"),
                type: "thread.created",
                threadId: botThreadId,
                occurredAt: now,
                payload: {
                  id: botThreadId,
                  projectId,
                  title: "Bot busy",
                  createdBy: "user",
                  creationSource: "web",
                  providerInstanceId: codexInstanceId,
                  modelSelection: codexModel,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: botPtId,
                  lineage: {
                    rootThreadId: botThreadId,
                    parentThreadId: null,
                    relationshipToParent: null,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: now,
                  deletedAt: null,
                },
              },
              {
                id: EventId.make("ev-busy-bot-pt"),
                type: "provider-thread.updated",
                threadId: botThreadId,
                occurredAt: now,
                payload: {
                  id: botPtId,
                  driver: codexDriver,
                  providerInstanceId: codexInstanceId,
                  providerSessionId: sharedSessionId,
                  appThreadId: botThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: codexDriver,
                    nativeId: "native-busy-bot",
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-busy-bot-scope"),
                type: "checkpoint-scope.created",
                threadId: botThreadId,
                occurredAt: now,
                payload: {
                  id: CheckpointScopeId.make("scope-busy-bot"),
                  threadId: botThreadId,
                  runId: RunId.make("run-busy-bot-1"),
                  nodeId: NodeId.make("node-busy-bot-1"),
                  parentScopeId: null,
                  providerThreadId: botPtId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: workspaceRoot,
                  createdAt: now,
                },
              },
              {
                id: EventId.make("ev-busy-bot-msg-1"),
                type: "message.updated",
                threadId: botThreadId,
                runId: RunId.make("run-busy-bot-1"),
                occurredAt: now,
                payload: {
                  id: MessageId.make("msg-busy-bot-1"),
                  threadId: botThreadId,
                  runId: RunId.make("run-busy-bot-1"),
                  nodeId: NodeId.make("node-busy-bot-1"),
                  role: "user",
                  text: "Initial",
                  attachments: [],
                  streaming: false,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-busy-bot-run-1"),
                type: "run.created",
                threadId: botThreadId,
                runId: RunId.make("run-busy-bot-1"),
                occurredAt: now,
                payload: {
                  id: RunId.make("run-busy-bot-1"),
                  threadId: botThreadId,
                  ordinal: 1,
                  providerInstanceId: codexInstanceId,
                  modelSelection: codexModel,
                  providerThreadId: botPtId,
                  userMessageId: MessageId.make("msg-busy-bot-1"),
                  rootNodeId: NodeId.make("node-busy-bot-1"),
                  activeAttemptId: RunAttemptId.make("attempt-busy-bot-1"),
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("ev-busy-bot-attempt-1"),
                type: "run-attempt.created",
                threadId: botThreadId,
                runId: RunId.make("run-busy-bot-1"),
                occurredAt: now,
                payload: {
                  id: RunAttemptId.make("attempt-busy-bot-1"),
                  runId: RunId.make("run-busy-bot-1"),
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node-busy-bot-1"),
                  providerInstanceId: codexInstanceId,
                  providerThreadId: botPtId,
                  providerTurnId: ProviderTurnId.make("pt-busy-bot-turn-1"),
                  nativeThreadId: "native-busy-bot",
                  reason: "initial",
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make("ev-busy-bot-turn-1"),
                type: "provider-turn.updated",
                threadId: botThreadId,
                runId: RunId.make("run-busy-bot-1"),
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("pt-busy-bot-turn-1"),
                  providerThreadId: botPtId,
                  nodeId: NodeId.make("node-busy-bot-1"),
                  runAttemptId: RunAttemptId.make("attempt-busy-bot-1"),
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  tokenUsage: {
                    usedTokens: 95_000,
                    maxTokens: 400_000,
                    autoCompactThreshold: 258_000,
                    updatedAt: DateTime.formatIso(now),
                  },
                },
              },
              {
                id: EventId.make("ev-busy-sibling-thread"),
                type: "thread.created",
                threadId: siblingThreadId,
                occurredAt: now,
                payload: {
                  id: siblingThreadId,
                  projectId,
                  title: "Sibling busy",
                  createdBy: "user",
                  creationSource: "web",
                  providerInstanceId: codexInstanceId,
                  modelSelection: codexModel,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: siblingPtId,
                  lineage: {
                    rootThreadId: siblingThreadId,
                    parentThreadId: null,
                    relationshipToParent: null,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: now,
                  deletedAt: null,
                },
              },
              {
                id: EventId.make("ev-busy-sibling-pt"),
                type: "provider-thread.updated",
                threadId: siblingThreadId,
                occurredAt: now,
                payload: {
                  id: siblingPtId,
                  driver: codexDriver,
                  providerInstanceId: codexInstanceId,
                  providerSessionId: sharedSessionId,
                  appThreadId: siblingThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: codexDriver,
                    nativeId: "native-busy-sibling",
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-busy-sibling-scope"),
                type: "checkpoint-scope.created",
                threadId: siblingThreadId,
                occurredAt: now,
                payload: {
                  id: CheckpointScopeId.make("scope-busy-sibling"),
                  threadId: siblingThreadId,
                  runId: RunId.make("run-busy-sibling-1"),
                  nodeId: NodeId.make("node-busy-sibling-1"),
                  parentScopeId: null,
                  providerThreadId: siblingPtId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: workspaceRoot,
                  createdAt: now,
                },
              },
            ],
          });

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-busy-sibling"),
            messageId: MessageId.make("msg-busy-sibling"),
            threadId: siblingThreadId,
            text: "Sibling active work",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(siblingStarted);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-busy-bot"),
            messageId: MessageId.make("msg-busy-bot-2"),
            threadId: botThreadId,
            text: "[Delegated Receipt] Worker done.",
            attachments: [],
            createdBy: "system",
            creationSource: "server",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(compactStarted);
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("3 minutes");
          yield* Deferred.await(unloadFailed);

          yield* orchestrator.streamDomainEventsFrom(0).pipe(
            Stream.filter(
              (ev) =>
                ev.type === "run.updated" &&
                ev.threadId === botThreadId &&
                ev.payload.ordinal === 2 &&
                ev.payload.status === "failed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );

          yield* Deferred.succeed(releaseSibling, undefined);
          yield* Deferred.await(siblingFinished);
          yield* orchestrator.streamDomainEventsFrom(0).pipe(
            Stream.filter(
              (ev) =>
                ev.type === "run.updated" &&
                ev.threadId === siblingThreadId &&
                ev.payload.ordinal === 1 &&
                ev.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );

          const botProjection = yield* projections.getThreadProjection(botThreadId);
          const siblingProjection = yield* projections.getThreadProjection(siblingThreadId);
          const errorItem = botProjection.turnItems.findLast((item) => item.type === "error");
          return {
            botRunStatus: botProjection.runs.at(-1)?.status,
            siblingRunStatus: siblingProjection.runs.at(-1)?.status,
            errorTitle: errorItem?.title,
          };
        }).pipe(Effect.provide(runtimeLayer));

        expect(openSessionCount).toBe(1);
        expect(closeSessionCount).toBe(0);
        expect(botStartTurnCalls).toBe(0);
        expect(result.botRunStatus).toBe("failed");
        expect(result.errorTitle).toBe("Pre-turn compaction timed out");
        expect(result.siblingRunStatus).toBe("completed");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["cancel_before_reopen", "cancel_during_reopen"] as const)(
    "preCompactBeforeReceiptTurn respects cancellation re-checks: %s",
    (mode) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: `bot-precompact-${mode}-`,
        });

        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const claudeModel = { instanceId: claudeInstanceId, model: "claude-opus-5-5" };
        const targetThreadId = botConversationThreadId(BotId.make(`bot-${mode}`), 1);
        const targetPtId = ProviderThreadId.make(`pt-${mode}`);
        const projectId = ProjectId.make(`project-${mode}`);

        const compactStarted = yield* Deferred.make<void>();
        const reopenEntered = yield* Deferred.make<void>();
        const releaseReopen = yield* Deferred.make<void>();
        let openSessionCount = 0;
        let resumeAfterReopenCalls = 0;
        let startTurnCalls = 0;

        const adapter = {
          instanceId: claudeInstanceId,
          driver: claudeDriver,
          getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: (sessionInput: { readonly providerSessionId: ProviderSessionId }) =>
            Effect.gen(function* () {
              const currentOpen = ++openSessionCount;
              if (mode === "cancel_during_reopen" && currentOpen === 2) {
                yield* Deferred.succeed(reopenEntered, undefined);
                yield* Deferred.await(releaseReopen);
              }
              const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
              return {
                instanceId: claudeInstanceId,
                driver: claudeDriver,
                providerSessionId: sessionInput.providerSessionId,
                providerSession: {
                  id: sessionInput.providerSessionId,
                  driver: claudeDriver,
                  providerInstanceId: claudeInstanceId,
                  status: "ready" as const,
                  capabilities: ClaudeProviderCapabilities,
                  cwd: workspaceRoot,
                  model: claudeModel.model,
                  lastError: null,
                  createdAt: now,
                  updatedAt: now,
                },
                events: Stream.fromQueue(eventQueue),
                ensureThread: ({
                  existingProviderThread,
                }: {
                  readonly existingProviderThread?: OrchestrationV2ProviderThread;
                }) => Effect.succeed(existingProviderThread!),
                resumeThread: ({
                  providerThread: pt,
                }: {
                  readonly providerThread: OrchestrationV2ProviderThread;
                }) =>
                  Effect.sync(() => {
                    if (currentOpen >= 2) resumeAfterReopenCalls += 1;
                    return pt;
                  }),
                compactThread: () =>
                  Deferred.succeed(compactStarted, undefined).pipe(Effect.asVoid),
                startTurn: () =>
                  Effect.sync(() => {
                    startTurnCalls += 1;
                  }),
                steerTurn: () => Effect.void,
                interruptTurn: () => Effect.void,
                respondRuntimeRequest: () => Effect.void,
                close: () => Effect.void,
              };
            }),
        };

        const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
          { name: `bot-cancel-${mode}` },
          ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
            typeof ProviderAdapterRegistry.layerFromAdapters
          >[0]),
          {
            databaseLayer: SqlitePersistence.layerMemory,
            runEffectWorker: true,
            settings: { backgroundCompactionEnabled: true },
          },
        );

        const finalRunStatus = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStoreV2;
          const providerSessionId = ProviderSessionId.make(`session-${mode}`);

          yield* sink.write({
            events: [
              {
                id: EventId.make("ev-cancel-thread"),
                type: "thread.created",
                threadId: targetThreadId,
                occurredAt: now,
                payload: {
                  id: targetThreadId,
                  projectId,
                  title: "Bot cancel",
                  createdBy: "user",
                  creationSource: "web",
                  providerInstanceId: claudeInstanceId,
                  modelSelection: claudeModel,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  activeProviderThreadId: targetPtId,
                  lineage: {
                    rootThreadId: targetThreadId,
                    parentThreadId: null,
                    relationshipToParent: null,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: now,
                  deletedAt: null,
                },
              },
              {
                id: EventId.make("ev-cancel-pt"),
                type: "provider-thread.updated",
                threadId: targetThreadId,
                occurredAt: now,
                payload: {
                  id: targetPtId,
                  driver: claudeDriver,
                  providerInstanceId: claudeInstanceId,
                  providerSessionId,
                  appThreadId: targetThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: claudeDriver,
                    nativeId: "native-cancel",
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-cancel-scope"),
                type: "checkpoint-scope.created",
                threadId: targetThreadId,
                occurredAt: now,
                payload: {
                  id: CheckpointScopeId.make("scope-cancel"),
                  threadId: targetThreadId,
                  runId: RunId.make("run-cancel-1"),
                  nodeId: NodeId.make("node-cancel-1"),
                  parentScopeId: null,
                  providerThreadId: targetPtId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: workspaceRoot,
                  createdAt: now,
                },
              },
              {
                id: EventId.make("ev-cancel-msg-1"),
                type: "message.updated",
                threadId: targetThreadId,
                runId: RunId.make("run-cancel-1"),
                occurredAt: now,
                payload: {
                  id: MessageId.make("msg-cancel-1"),
                  threadId: targetThreadId,
                  runId: RunId.make("run-cancel-1"),
                  nodeId: NodeId.make("node-cancel-1"),
                  role: "user",
                  text: "Initial",
                  attachments: [],
                  streaming: false,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("ev-cancel-run-1"),
                type: "run.created",
                threadId: targetThreadId,
                runId: RunId.make("run-cancel-1"),
                occurredAt: now,
                payload: {
                  id: RunId.make("run-cancel-1"),
                  threadId: targetThreadId,
                  ordinal: 1,
                  providerInstanceId: claudeInstanceId,
                  modelSelection: claudeModel,
                  providerThreadId: targetPtId,
                  userMessageId: MessageId.make("msg-cancel-1"),
                  rootNodeId: NodeId.make("node-cancel-1"),
                  activeAttemptId: RunAttemptId.make("attempt-cancel-1"),
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("ev-cancel-attempt-1"),
                type: "run-attempt.created",
                threadId: targetThreadId,
                runId: RunId.make("run-cancel-1"),
                occurredAt: now,
                payload: {
                  id: RunAttemptId.make("attempt-cancel-1"),
                  runId: RunId.make("run-cancel-1"),
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node-cancel-1"),
                  providerInstanceId: claudeInstanceId,
                  providerThreadId: targetPtId,
                  providerTurnId: ProviderTurnId.make("pt-cancel-turn-1"),
                  nativeThreadId: "native-cancel",
                  reason: "initial",
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make("ev-cancel-turn-1"),
                type: "provider-turn.updated",
                threadId: targetThreadId,
                runId: RunId.make("run-cancel-1"),
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("pt-cancel-turn-1"),
                  providerThreadId: targetPtId,
                  nodeId: NodeId.make("node-cancel-1"),
                  runAttemptId: RunAttemptId.make("attempt-cancel-1"),
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  tokenUsage: {
                    usedTokens: 95_000,
                    maxTokens: 1_000_000,
                    autoCompactThreshold: 967_000,
                    promptCacheExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000)),
                    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 65 * 60_000)),
                  },
                },
              },
            ],
          });

          const cancelStartingRun = Effect.gen(function* () {
            const projection = yield* projections.getThreadProjection(targetThreadId);
            const activeRun = projection.runs.at(-1)!;
            const activeAttempt = projection.attempts.find(
              (candidate) => candidate.id === activeRun.activeAttemptId,
            )!;
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`ev-cancel-run-${mode}`),
                  type: "run.updated",
                  threadId: targetThreadId,
                  runId: activeRun.id,
                  occurredAt: now,
                  payload: { ...activeRun, status: "cancelled", completedAt: now },
                },
                {
                  id: EventId.make(`ev-cancel-attempt-${mode}`),
                  type: "run-attempt.updated",
                  threadId: targetThreadId,
                  runId: activeRun.id,
                  occurredAt: now,
                  payload: { ...activeAttempt, status: "cancelled", completedAt: now },
                },
              ],
            });
          });

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd-cancel-${mode}`),
            messageId: MessageId.make(`msg-cancel-2-${mode}`),
            threadId: targetThreadId,
            text: "[Delegated Receipt] Worker done.",
            attachments: [],
            createdBy: "system",
            creationSource: "server",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(compactStarted);

          if (mode === "cancel_before_reopen") {
            yield* cancelStartingRun;
            yield* TestClock.adjust("1 second");
            yield* TestClock.adjust("3 minutes");
            for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
          } else {
            const adjustFiber = yield* TestClock.adjust("3 minutes").pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.await(reopenEntered);
            yield* cancelStartingRun;
            yield* Deferred.succeed(releaseReopen, undefined);
            yield* Fiber.join(adjustFiber);
            for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
          }

          const finalProjection = yield* projections.getThreadProjection(targetThreadId);
          return finalProjection.runs.at(-1)?.status;
        }).pipe(Effect.provide(runtimeLayer));

        expect(finalRunStatus).toBe("cancelled");
        expect(startTurnCalls).toBe(0);
        if (mode === "cancel_before_reopen") {
          expect(openSessionCount).toBe(1);
        } else {
          expect(openSessionCount).toBe(2);
          expect(resumeAfterReopenCalls).toBe(0);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
