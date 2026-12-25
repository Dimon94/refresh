import { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  BotRunId,
  TaskChainCostAggregate,
  TaskCostSnapshot,
  TaskCostSource,
  TaskTokenTotals,
} from "@t3tools/contracts/bots";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";

import {
  createOverrideRateTable,
  priceUsageWithCacheSavings,
  type RateTable,
} from "../../usage/usagePricing.ts";

export const unavailableCostSnapshot = (reason: string): TaskCostSnapshot => ({
  status: "unavailable",
  source: "unavailable",
  amountUsd: null,
  currency: null,
  tokens: null,
  reason,
});

export interface RunCostPricingContext {
  readonly rateTable: RateTable;
  readonly overrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
  readonly reportedCostUsd?: number | null | undefined;
}

const finiteNonNegativeInt = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;

/**
 * Snapshots token usage and truthful USD cost for a single Bot Run from its thread projection.
 * Unknown, unpriced, or missing usage is never coerced to $0 or zero tokens.
 */
export function snapshotBotRunCost(
  projection: OrchestrationV2ThreadProjection | null | undefined,
  runId: BotRunId,
  pricing: RunCostPricingContext,
): TaskCostSnapshot {
  if (projection === null || projection === undefined) {
    return unavailableCostSnapshot("projection_unavailable");
  }
  const promptId = MessageId.make(`bot-run:${runId}:prompt`);
  const orchestrationRun = projection.runs.find(({ userMessageId }) => userMessageId === promptId);
  if (orchestrationRun === undefined) {
    return unavailableCostSnapshot("orchestration_run_not_found");
  }

  const attemptIds = new Set(
    projection.attempts
      .filter((attempt) => attempt.runId === orchestrationRun.id)
      .map((attempt) => attempt.id),
  );
  const turns = projection.providerTurns.filter(
    (turn) =>
      isDeliveredProviderTurn(turn) &&
      turn.runAttemptId !== null &&
      attemptIds.has(turn.runAttemptId),
  );

  const reported =
    typeof pricing.reportedCostUsd === "number" &&
    Number.isFinite(pricing.reportedCostUsd) &&
    pricing.reportedCostUsd >= 0
      ? pricing.reportedCostUsd
      : null;

  if (turns.length === 0) {
    if (reported !== null) {
      return {
        status: "priced",
        source: "provider_reported",
        amountUsd: reported,
        currency: "USD",
        tokens: null,
        model: orchestrationRun.modelSelection?.model ?? null,
      };
    }
    return unavailableCostSnapshot("missing_usage");
  }

  const overrideTable =
    pricing.overrides !== undefined && Object.keys(pricing.overrides).length > 0
      ? createOverrideRateTable(pricing.overrides)
      : undefined;

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let reasoningTokens = 0;
  let lastModel: string | null = orchestrationRun.modelSelection?.model ?? null;
  let incompleteReason: string | null = null;

  interface CompleteTurnUsage {
    readonly model: string | null;
    readonly mixedModels: boolean;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens: number;
    readonly cacheCreationTokens: number;
    readonly reasoningTokens: number;
  }
  const completeTurns: Array<CompleteTurnUsage> = [];

  for (const turn of turns) {
    const turnModel =
      turn.model !== undefined && turn.model.length > 0
        ? turn.model
        : turn.turnTokenUsage?.models !== undefined && turn.turnTokenUsage.models.length > 0
          ? (turn.turnTokenUsage.models[0] ?? orchestrationRun.modelSelection?.model ?? null)
          : (orchestrationRun.modelSelection?.model ?? null);
    if (turnModel !== null) lastModel = turnModel;

    const usage = turn.turnTokenUsage;
    if (usage === undefined) {
      incompleteReason ??=
        turn.tokenUsage !== undefined ? "thread_level_usage_only" : "missing_turn_usage";
      continue;
    }
    if (usage.usageStatus !== "complete") {
      incompleteReason ??= usage.usageStatus === "partial" ? "partial_usage" : "usage_unavailable";
      continue;
    }
    const hasNonZeroOtherUsage =
      usage.otherUsage !== undefined &&
      (usage.otherUsage.inputTokens > 0 || usage.otherUsage.outputTokens > 0);
    if (usage.hasSubagents || hasNonZeroOtherUsage) {
      incompleteReason ??= "subagent_usage_incomplete";
      continue;
    }

    const turnInput = finiteNonNegativeInt(usage.inputTokens);
    const turnOutput = finiteNonNegativeInt(usage.outputTokens);
    const turnCached = finiteNonNegativeInt(usage.cachedInputTokens);
    const turnCacheCreation = finiteNonNegativeInt(usage.cacheCreationTokens);
    const turnReasoning = finiteNonNegativeInt(usage.reasoningTokens);
    inputTokens += turnInput;
    outputTokens += turnOutput;
    cachedInputTokens += turnCached;
    cacheCreationTokens += turnCacheCreation;
    reasoningTokens += turnReasoning;
    completeTurns.push({
      model: turnModel,
      mixedModels: new Set(usage.models).size > 1,
      inputTokens: turnInput,
      outputTokens: turnOutput,
      cachedInputTokens: turnCached,
      cacheCreationTokens: turnCacheCreation,
      reasoningTokens: turnReasoning,
    });
  }

  // Never report partial, subagent-omitted, or thread-level usage as complete cost or coerce missing tokens to 0.
  if (incompleteReason !== null || completeTurns.length === 0) {
    if (reported !== null) {
      return {
        status: "priced",
        source: "provider_reported",
        amountUsd: reported,
        currency: "USD",
        tokens: null,
        model: lastModel,
      };
    }
    return unavailableCostSnapshot(incompleteReason ?? "missing_usage");
  }

  const tokens: TaskTokenTotals = {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens: inputTokens + outputTokens,
  };

  if (reported !== null) {
    return {
      status: "priced",
      source: "provider_reported",
      amountUsd: reported,
      currency: "USD",
      tokens,
      model: lastModel,
    };
  }

  let totalCostUsd = 0;
  for (const turn of completeTurns) {
    // The turn reports one token total, so it cannot be split across the models that produced it.
    if (turn.mixedModels) {
      return {
        status: "unpriced",
        source: "unpriced",
        amountUsd: null,
        currency: null,
        tokens,
        model: null,
        reason: "multiple_models",
      };
    }
    if (turn.model === null || turn.model.trim().length === 0) {
      return {
        status: "unpriced",
        source: "unpriced",
        amountUsd: null,
        currency: null,
        tokens,
        model: null,
        reason: "unknown_model",
      };
    }
    const uncachedInputTokens = Math.max(
      0,
      turn.inputTokens - turn.cachedInputTokens - turn.cacheCreationTokens,
    );
    const priced = priceUsageWithCacheSavings(
      pricing.rateTable,
      {
        model: turn.model,
        totals: {
          uncachedInputTokens,
          cachedInputTokens: turn.cachedInputTokens,
          cacheCreationTokens: turn.cacheCreationTokens,
          outputTokens: turn.outputTokens,
          reasoningTokens: turn.reasoningTokens,
        },
        speed: "standard",
        modelCalls: 1,
        reportedCostUsd: null,
      },
      overrideTable,
    );
    if (priced.costSource === "unpriced") {
      return {
        status: "unpriced",
        source: "unpriced",
        amountUsd: null,
        currency: null,
        tokens,
        model: turn.model,
        reason: "unpriced_model",
      };
    }
    totalCostUsd += priced.costUsd;
  }

  return {
    status: "priced",
    source: "model_priced",
    amountUsd: totalCostUsd,
    currency: "USD",
    tokens,
    model: lastModel,
  };
}

const SOURCE_ORDER: ReadonlyArray<TaskCostSource> = [
  "provider_reported",
  "model_priced",
  "unpriced",
  "unavailable",
];

/**
 * Aggregates cost snapshots across tasks under one root without double counting.
 * Each taskId is counted at most once, using only its own execution cost snapshot.
 */
export function aggregateTaskChainCost(
  tasks: ReadonlyArray<{ readonly taskId: string; readonly cost: TaskCostSnapshot | null }>,
): TaskChainCostAggregate {
  const seen = new Set<string>();
  let taskCount = 0;
  let pricedTaskCount = 0;
  let unpricedTaskCount = 0;
  let unavailableTaskCount = 0;
  let missingSnapshotTaskCount = 0;
  let knownCostUsd = 0;
  let hasKnownTokens = false;
  let allTasksHaveTokens = true;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let reasoningTokens = 0;
  const sourceSet = new Set<TaskCostSource>();

  for (const task of tasks) {
    if (seen.has(task.taskId)) continue;
    seen.add(task.taskId);
    taskCount += 1;

    const snapshot = task.cost;
    if (snapshot === null) {
      missingSnapshotTaskCount += 1;
      allTasksHaveTokens = false;
      continue;
    }

    sourceSet.add(snapshot.source);
    if (snapshot.status === "priced" && snapshot.amountUsd !== null) {
      pricedTaskCount += 1;
      knownCostUsd += snapshot.amountUsd;
    } else if (snapshot.status === "unpriced") {
      unpricedTaskCount += 1;
    } else {
      unavailableTaskCount += 1;
    }

    if (snapshot.tokens !== null) {
      hasKnownTokens = true;
      inputTokens += snapshot.tokens.inputTokens;
      outputTokens += snapshot.tokens.outputTokens;
      cachedInputTokens += snapshot.tokens.cachedInputTokens ?? 0;
      cacheCreationTokens += snapshot.tokens.cacheCreationTokens ?? 0;
      reasoningTokens += snapshot.tokens.reasoningTokens ?? 0;
    } else {
      allTasksHaveTokens = false;
    }
  }

  const sources = SOURCE_ORDER.filter((source) => sourceSet.has(source));
  const knownTokens: TaskTokenTotals | null = hasKnownTokens
    ? {
        inputTokens,
        outputTokens,
        ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
        ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        totalTokens: inputTokens + outputTokens,
      }
    : null;

  return {
    currency: pricedTaskCount > 0 ? "USD" : null,
    knownCostUsd: pricedTaskCount > 0 ? knownCostUsd : null,
    knownTokens,
    complete: taskCount > 0 && pricedTaskCount === taskCount && allTasksHaveTokens,
    sources,
    taskCount,
    pricedTaskCount,
    unpricedTaskCount,
    unavailableTaskCount,
    missingSnapshotTaskCount,
  };
}

const formatUsd = (amount: number): string => {
  if (amount > 0 && amount < 0.01) return `$${amount.toFixed(4)} USD`;
  return `$${amount.toFixed(2)} USD`;
};

const formatSourceLabel = (source: TaskCostSource): string => {
  switch (source) {
    case "provider_reported":
      return "provider-reported";
    case "model_priced":
      return "model-priced";
    case "unpriced":
      return "unpriced";
    case "unavailable":
      return "unavailable";
  }
};

/**
 * Renders the host-owned task-chain cost section appended to the existing Task Report message.
 * Unknown, unpriced, or unavailable values are never rendered as $0 or 0 tokens.
 */
export function formatTaskChainCostSection(cost: TaskChainCostAggregate): string {
  const missingDetails: string[] = [];
  if (cost.unpricedTaskCount > 0) missingDetails.push(`${cost.unpricedTaskCount} unpriced`);
  if (cost.unavailableTaskCount > 0)
    missingDetails.push(`${cost.unavailableTaskCount} unavailable`);
  if (cost.missingSnapshotTaskCount > 0)
    missingDetails.push(`${cost.missingSnapshotTaskCount} pending`);

  const sourceLabels = cost.sources.map(formatSourceLabel);
  let costPart: string;
  if (cost.knownCostUsd !== null) {
    const knownSources = cost.sources
      .filter((s) => s === "provider_reported" || s === "model_priced")
      .map(formatSourceLabel);
    const sourceText = knownSources.length > 0 ? ` (${knownSources.join(", ")})` : "";
    const incompleteText =
      !cost.complete && missingDetails.length > 0
        ? ` · incomplete: ${missingDetails.join(", ")}`
        : !cost.complete
          ? " · incomplete"
          : "";
    costPart = `${formatUsd(cost.knownCostUsd)}${sourceText}${incompleteText}`;
  } else {
    const statusLabel =
      cost.unpricedTaskCount > 0 && cost.unavailableTaskCount === 0
        ? "unpriced"
        : sourceLabels.length > 0
          ? sourceLabels.join("/")
          : "unavailable";
    costPart =
      missingDetails.length > 0 ? `${statusLabel} (${missingDetails.join(", ")})` : statusLabel;
  }

  const tokenPart =
    cost.knownTokens !== null
      ? `${cost.knownTokens.totalTokens.toLocaleString("en-US")} tokens (${cost.knownTokens.inputTokens.toLocaleString("en-US")} in / ${cost.knownTokens.outputTokens.toLocaleString("en-US")} out)`
      : "tokens unavailable";

  return `**Task-Chain Cost**\n${costPart} · ${tokenPart}`;
}
