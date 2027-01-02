import type {
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { isBotConversationThread } from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";

import {
  BOT_COMPACTION_HYSTERESIS_GROWTH_TOKENS,
  isClaudePromptCacheExpired,
} from "./IdleCompaction.ts";

// Codex starts its own background compaction at 65% of its compaction point
// (model_async_compact_threshold_percent), so other harnesses start there too.
const BACKGROUND_COMPACTION_START_RATIO = 0.65;
// Caps Bot conversation threads below 200K defaults and 1M context windows so long
// conversations stay compact across async receipt continuations.
export const BOT_CONVERSATION_SOFT_COMPACT_TOKENS = 80_000;

/** What a background compaction was made from, kept to tell whether the session moved on since. */
export interface BackgroundCompactionSource {
  readonly appThreadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly sourceNativeThreadId: string;
  readonly modelSelection: ModelSelection;
  /** False for a harness that records a head after every turn, where a head is not a rewind. */
  readonly requiresUnpinnedHead: boolean;
  /** The session's context size when the copy was cut. */
  readonly usedTokensAtCut: number;
}

/** A prepare registered before it has read what it copies; any change to its thread drops it. */
export interface BackgroundCompactionStart {
  readonly appThreadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
}

export interface PreparedBackgroundCompaction extends BackgroundCompactionSource {
  readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
}

export function effectiveBackgroundCompactionThreshold(
  threadId: ThreadId | undefined,
  providerThreshold: number | undefined,
  lastCompactionAfterTokens?: number | undefined,
): number | undefined {
  if (threadId === undefined || !isBotConversationThread(threadId)) {
    return providerThreshold;
  }
  const validProviderThreshold =
    providerThreshold !== undefined && providerThreshold > 0 ? providerThreshold : undefined;
  const softCap =
    validProviderThreshold !== undefined
      ? Math.min(BOT_CONVERSATION_SOFT_COMPACT_TOKENS, validProviderThreshold)
      : BOT_CONVERSATION_SOFT_COMPACT_TOKENS;
  if (lastCompactionAfterTokens === undefined) {
    return softCap;
  }
  const hysteresisTarget = Math.max(
    softCap,
    lastCompactionAfterTokens + BOT_COMPACTION_HYSTERESIS_GROWTH_TOKENS,
  );
  return validProviderThreshold !== undefined
    ? Math.min(validProviderThreshold, hysteresisTarget)
    : hysteresisTarget;
}

/**
 * True when context nears the harness's compaction point. Claude Bot conversations stay on
 * `providerThreshold` during active turns (warm 60K idle and cold >=80K receipt handle the soft cap).
 */
export function shouldPrepareBackgroundCompaction(
  usage: OrchestrationV2ProviderTurnTokenUsage | undefined,
  sessionThreshold?: number,
  retainedTokens = 0,
  options?: {
    readonly threadId?: ThreadId | undefined;
    readonly driver?: OrchestrationV2ProviderThread["driver"] | undefined;
    readonly lastCompactionAfterTokens?: number | undefined;
  },
): boolean {
  const providerThreshold = usage?.autoCompactThreshold ?? sessionThreshold;
  const useSoftCap =
    options?.threadId !== undefined &&
    isBotConversationThread(options.threadId) &&
    options.driver !== undefined &&
    options.driver !== "claudeAgent";
  const threshold = useSoftCap
    ? effectiveBackgroundCompactionThreshold(
        options.threadId,
        providerThreshold,
        options.lastCompactionAfterTokens,
      )
    : providerThreshold;
  if (usage === undefined || threshold === undefined) return false;
  const effectiveRetained = useSoftCap
    ? Math.max(retainedTokens, options?.lastCompactionAfterTokens ?? 0)
    : retainedTokens;
  if (threshold <= effectiveRetained) {
    return usage.usedTokens >= threshold;
  }
  return (
    usage.usedTokens - effectiveRetained >=
    BACKGROUND_COMPACTION_START_RATIO * (threshold - effectiveRetained)
  );
}

/** The domain event shows the session moved on from what the compaction was made from. */
export function invalidatesBackgroundCompaction(
  source: BackgroundCompactionSource | BackgroundCompactionStart,
  event: OrchestrationV2DomainEvent,
): boolean {
  const starting = !("sourceNativeThreadId" in source);
  switch (event.type) {
    case "provider-thread.updated":
      return (
        event.payload.id === source.providerThreadId &&
        (starting ||
          event.payload.providerSessionId !== source.providerSessionId ||
          event.payload.nativeThreadRef?.nativeId !== source.sourceNativeThreadId ||
          (source.requiresUnpinnedHead && event.payload.nativeConversationHeadRef !== null))
      );
    case "turn-item.updated":
      return (
        event.payload.type === "compaction" &&
        event.payload.providerThreadId === source.providerThreadId
      );
    case "run.created":
      return (
        event.threadId === source.appThreadId &&
        (starting ||
          event.payload.providerThreadId !== source.providerThreadId ||
          !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection))
      );
    case "thread.model-selection-updated":
      return (
        event.threadId === source.appThreadId &&
        (starting || !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection))
      );
    // A prepare runs on its session's process, and a copy applies only through that session.
    case "provider-session.detached":
      return (
        event.threadId === source.appThreadId &&
        (starting || event.payload.providerSessionId === source.providerSessionId)
      );
    case "provider-session.updated":
      return (
        event.threadId === source.appThreadId &&
        (starting || event.payload.id === source.providerSessionId) &&
        (event.payload.status === "stopped" || event.payload.status === "error")
      );
    // Stop/Force stop interrupt a run (may keep the session); rollback discards runs.
    case "run.updated":
      return (
        event.payload.providerThreadId === source.providerThreadId &&
        (event.payload.status === "interrupted" || event.payload.status === "rolled_back")
      );
    case "thread.archived":
    case "thread.deleted":
    case "thread.provider-switched":
      return event.threadId === source.appThreadId;
    default:
      return false;
  }
}

/** The run about to start may use the compaction: same native session, head and selection. */
export function backgroundCompactionMatches(
  source: BackgroundCompactionSource,
  current: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly run: Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection">;
  },
): boolean {
  return (
    current.providerThread.id === source.providerThreadId &&
    current.providerThread.providerSessionId === source.providerSessionId &&
    current.providerThread.nativeThreadRef?.nativeId === source.sourceNativeThreadId &&
    (!source.requiresUnpinnedHead || current.providerThread.nativeConversationHeadRef === null) &&
    current.run.providerInstanceId === source.providerInstanceId &&
    modelSelectionsEqual(current.run.modelSelection, source.modelSelection)
  );
}

/**
 * The last reported usage of each earlier run on the provider thread, oldest run first. Only runs
 * still in the history count, and none from before its latest compaction. Drivers that only record
 * thread-level `contextUsage` (e.g. Antigravity / ACP) fall back to that snapshot only when the
 * thread has never recorded turn-level `tokenUsage` and has an ended run after its latest compaction.
 */
export function providerThreadUsageByRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "providerTurns" | "turnItems"
  > & {
    readonly providerThreads?:
      | ReadonlyArray<Pick<OrchestrationV2ProviderThread, "id" | "contextUsage" | "updatedAt">>
      | undefined;
  },
  providerThreadId: ProviderThreadId,
  beforeRunOrdinal: number,
): ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage> {
  const ordinalOf = new Map(
    projection.runs.flatMap((run) =>
      run.status === "rolled_back" ? [] : [[run.id, run.ordinal] as const],
    ),
  );
  let compactedAt = -Infinity;
  let latestCompactionAtMs = -Infinity;
  for (const item of projection.turnItems) {
    const ordinal = item.runId === null ? undefined : ordinalOf.get(item.runId);
    if (
      item.type === "compaction" &&
      item.status === "completed" &&
      item.providerThreadId === providerThreadId &&
      ordinal !== undefined &&
      ordinal < beforeRunOrdinal
    ) {
      const completedAt = item.completedAt ?? item.updatedAt;
      const completedAtMs =
        completedAt === undefined ? -Infinity : DateTime.toEpochMillis(completedAt);
      if (
        ordinal > compactedAt ||
        (ordinal === compactedAt && completedAtMs > latestCompactionAtMs)
      ) {
        compactedAt = ordinal;
        latestCompactionAtMs = completedAtMs;
      }
    }
  }
  const runOrdinalByAttempt = new Map(
    projection.attempts.flatMap((attempt) => {
      const ordinal = ordinalOf.get(attempt.runId);
      return ordinal === undefined || ordinal >= beforeRunOrdinal || ordinal < compactedAt
        ? []
        : [[attempt.id, ordinal] as const];
    }),
  );
  const latestByRun = new Map<number, OrchestrationV2ProviderTurnTokenUsage>();
  for (const turn of projection.providerTurns) {
    const ordinal =
      turn.runAttemptId === null ? undefined : runOrdinalByAttempt.get(turn.runAttemptId);
    if (turn.providerThreadId !== providerThreadId || ordinal === undefined) continue;
    const usage = turn.tokenUsage;
    const current = latestByRun.get(ordinal);
    if (
      usage !== undefined &&
      (current === undefined || Date.parse(usage.updatedAt) >= Date.parse(current.updatedAt))
    ) {
      latestByRun.set(ordinal, usage);
    }
  }
  if (latestByRun.size > 0) {
    return [...latestByRun.entries()]
      .toSorted(([left], [right]) => left - right)
      .map(([, usage]) => usage);
  }
  const hasAnyTurnTokenUsage = projection.providerTurns.some(
    (turn) => turn.providerThreadId === providerThreadId && turn.tokenUsage !== undefined,
  );
  if (hasAnyTurnTokenUsage) return [];
  const providerThread = projection.providerThreads?.find(
    (candidate) => candidate.id === providerThreadId,
  );
  const contextUsage = providerThread?.contextUsage;
  if (providerThread === undefined || contextUsage == null || contextUsage.usedTokens <= 0) {
    return [];
  }
  const hasEligiblePriorRun = projection.runs.some(
    (run) =>
      (run.status === "completed" ||
        run.status === "interrupted" ||
        run.status === "failed" ||
        run.status === "cancelled") &&
      run.providerThreadId === providerThreadId &&
      run.ordinal < beforeRunOrdinal &&
      (Number.isFinite(compactedAt) ? run.ordinal > compactedAt : true),
  );
  if (!hasEligiblePriorRun) return [];
  if (
    Number.isFinite(latestCompactionAtMs) &&
    DateTime.toEpochMillis(providerThread.updatedAt) < latestCompactionAtMs
  ) {
    return [];
  }
  return [
    {
      usedTokens: contextUsage.usedTokens,
      ...(contextUsage.maxTokens === undefined ? {} : { maxTokens: contextUsage.maxTokens }),
      ...(contextUsage.inputTokens === undefined ? {} : { inputTokens: contextUsage.inputTokens }),
      ...(contextUsage.cachedInputTokens === undefined
        ? {}
        : { cachedInputTokens: contextUsage.cachedInputTokens }),
      ...(contextUsage.outputTokens === undefined
        ? {}
        : { outputTokens: contextUsage.outputTokens }),
      ...(contextUsage.reasoningOutputTokens === undefined
        ? {}
        : { reasoningOutputTokens: contextUsage.reasoningOutputTokens }),
      ...(contextUsage.autoCompactThreshold === undefined
        ? {}
        : { autoCompactThreshold: contextUsage.autoCompactThreshold }),
      updatedAt: DateTime.formatIso(providerThread.updatedAt),
    },
  ];
}

export function backgroundCompactionTokenCounts(
  compaction: PreparedBackgroundCompaction,
  latest: OrchestrationV2ProviderTurnTokenUsage | undefined,
) {
  const { afterTokenCount, tokensAtCut } = compaction.prepared;
  if (afterTokenCount === undefined || latest === undefined) return undefined;
  // Usage when the copy was started can be past a cut placed behind work still in flight.
  const tailTokens = Math.max(0, latest.usedTokens - (tokensAtCut ?? compaction.usedTokensAtCut));
  return { beforeTokenCount: latest.usedTokens, afterTokenCount: afterTokenCount + tailTokens };
}

/**
 * Whether an async receipt continuation on a Bot conversation thread should compact before
 * starting its turn: Claude only once its prompt cache has expired (cold read unavoidable),
 * non-expiring drivers (e.g. Codex) whenever context exceeds the soft cap plus hysteresis growth.
 */
export function shouldPreCompactBotReceiptTurn(input: {
  readonly threadId: ThreadId;
  readonly driver: OrchestrationV2ProviderThread["driver"];
  readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
  readonly message: "compaction" | "other_slash" | "normal";
  readonly nowMs: number;
  readonly usageByRun: ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage>;
  readonly compactions: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly providerThreadId: ProviderThreadId;
  readonly runId: RunId;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>;
  readonly sessionThreshold?: number | undefined;
}): boolean {
  if (!isBotConversationThread(input.threadId)) return false;
  if (input.createdBy !== "agent" && input.createdBy !== "system") return false;
  if (input.message !== "normal") return false;

  const latestUsage = input.usageByRun.at(-1);
  if (latestUsage === undefined) return false;
  if (input.driver === "claudeAgent" && !isClaudePromptCacheExpired(latestUsage, input.nowMs)) {
    return false;
  }

  const rolledBackRunIds = new Set(
    input.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const completedCompactions = input.compactions.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "compaction" }> =>
      item.type === "compaction" &&
      item.status === "completed" &&
      item.providerThreadId === input.providerThreadId &&
      (item.runId === null || !rolledBackRunIds.has(item.runId)),
  );
  // Prevent re-entry loops after CUT_TURN_SETTLED once this run has already compacted.
  if (completedCompactions.some((item) => item.runId === input.runId)) {
    return false;
  }

  const latestCompaction = completedCompactions.reduce<
    Extract<OrchestrationV2TurnItem, { type: "compaction" }> | undefined
  >((latest, candidate) => {
    if (latest === undefined) return candidate;
    const latestAt = DateTime.toEpochMillis(latest.completedAt ?? latest.updatedAt);
    const candidateAt = DateTime.toEpochMillis(candidate.completedAt ?? candidate.updatedAt);
    return candidateAt > latestAt ||
      (candidateAt === latestAt && candidate.ordinal >= latest.ordinal)
      ? candidate
      : latest;
  }, undefined);

  const providerThreshold = latestUsage.autoCompactThreshold ?? input.sessionThreshold;
  const softThreshold = effectiveBackgroundCompactionThreshold(input.threadId, providerThreshold)!;
  if (latestUsage.usedTokens < softThreshold) return false;

  if (latestCompaction === undefined) return true;
  if (latestCompaction.afterTokenCount !== undefined) {
    return (
      latestUsage.usedTokens - latestCompaction.afterTokenCount >=
      BOT_COMPACTION_HYSTERESIS_GROWTH_TOKENS
    );
  }
  if (input.usageByRun.length >= 2) {
    return (
      latestUsage.usedTokens - input.usageByRun[0]!.usedTokens >=
      BOT_COMPACTION_HYSTERESIS_GROWTH_TOKENS
    );
  }
  return latestUsage.usedTokens >= softThreshold + BOT_COMPACTION_HYSTERESIS_GROWTH_TOKENS;
}

/**
 * Why the starting run switches to the copy, `does_not_fit` once it never can, or null for later.
 * A bare /compact takes it, other slash commands never do, and other runs only when the last
 * run's growth would pass the compaction point (or a Bot receipt soft-compaction is due). The
 * copy plus the tail must stay below a known point.
 */
export function backgroundCompactionApplyReason(input: {
  readonly compaction: PreparedBackgroundCompaction;
  /** `other_slash` is a native command other than a bare /compact, such as `/compact <focus>`. */
  readonly message: "compaction" | "other_slash" | "normal";
  readonly usageByRun: ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage>;
  readonly sessionThreshold?: number | undefined;
  readonly botReceiptSoftCompactionDue?: boolean | undefined;
}): "compaction_command" | "compaction_due" | "does_not_fit" | null {
  if (input.message === "other_slash") return null;
  const latest = input.usageByRun.at(-1);
  const threshold = latest?.autoCompactThreshold ?? input.sessionThreshold;
  const counts =
    input.compaction.prepared.afterTokenCount !== undefined
      ? backgroundCompactionTokenCounts(input.compaction, latest)
      : undefined;
  if (input.compaction.prepared.afterTokenCount !== undefined) {
    if (counts === undefined) return null;
    if (threshold === undefined && input.botReceiptSoftCompactionDue !== true) return null;
    if (threshold !== undefined && counts.afterTokenCount >= threshold) return "does_not_fit";
  }
  if (input.message === "compaction") return "compaction_command";
  if (
    input.botReceiptSoftCompactionDue === true &&
    (counts === undefined || counts.afterTokenCount < counts.beforeTokenCount)
  ) {
    return "compaction_due";
  }
  const previous = input.usageByRun.at(-2);
  if (latest === undefined || previous === undefined || threshold === undefined) return null;
  const growth = Math.max(0, latest.usedTokens - previous.usedTokens);
  return latest.usedTokens + growth >= threshold ? "compaction_due" : null;
}
