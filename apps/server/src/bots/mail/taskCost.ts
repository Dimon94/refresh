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

  let hasTokens = false;
  let hasUnavailableTurn = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let reasoningTokens = 0;
  let model: string | null = orchestrationRun.modelSelection?.model ?? null;
  let modelCalls = 0;

  for (const turn of turns) {
    if (turn.model !== undefined && turn.model.length > 0) {
      model = turn.model;
    } else if (turn.turnTokenUsage?.models !== undefined && turn.turnTokenUsage.models.length > 0) {
      model = turn.turnTokenUsage.models[0] ?? model;
    }

    if (turn.turnTokenUsage !== undefined) {
      const usage = turn.turnTokenUsage;
      if (
        usage.usageStatus === "unavailable" &&
        usage.inputTokens === undefined &&
        usage.outputTokens === undefined
      ) {
        hasUnavailableTurn = true;
        continue;
      }
      if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
        hasTokens = true;
        modelCalls += 1;
        inputTokens += finiteNonNegativeInt(usage.inputTokens);
        outputTokens += finiteNonNegativeInt(usage.outputTokens);
        cachedInputTokens += finiteNonNegativeInt(usage.cachedInputTokens);
        cacheCreationTokens += finiteNonNegativeInt(usage.cacheCreationTokens);
        reasoningTokens += finiteNonNegativeInt(usage.reasoningTokens);
      }
      continue;
    }

    if (
      turn.tokenUsage !== undefined &&
      (turn.tokenUsage.inputTokens !== undefined || turn.tokenUsage.outputTokens !== undefined)
    ) {
      hasTokens = true;
      modelCalls += 1;
      inputTokens += finiteNonNegativeInt(turn.tokenUsage.inputTokens);
      outputTokens += finiteNonNegativeInt(turn.tokenUsage.outputTokens);
      cachedInputTokens += finiteNonNegativeInt(turn.tokenUsage.cachedInputTokens);
      reasoningTokens += finiteNonNegativeInt(turn.tokenUsage.reasoningOutputTokens);
    }
  }

  const reported =
    typeof pricing.reportedCostUsd === "number" &&
    Number.isFinite(pricing.reportedCostUsd) &&
    pricing.reportedCostUsd >= 0
      ? pricing.reportedCostUsd
      : null;

  if (!hasTokens) {
    if (reported !== null) {
      return {
        status: "priced",
        source: "provider_reported",
        amountUsd: reported,
        currency: "USD",
        tokens: null,
        model,
      };
    }
    return unavailableCostSnapshot(hasUnavailableTurn ? "usage_unavailable" : "missing_usage");
  }

  const tokens: TaskTokenTotals = {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens: inputTokens + outputTokens,
  };

  if (model === null || model.trim().length === 0) {
    if (reported !== null) {
      return {
        status: "priced",
        source: "provider_reported",
        amountUsd: reported,
        currency: "USD",
        tokens,
        model: null,
      };
    }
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

  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens);
  const overrideTable =
    pricing.overrides !== undefined && Object.keys(pricing.overrides).length > 0
      ? createOverrideRateTable(pricing.overrides)
      : undefined;
  const priced = priceUsageWithCacheSavings(
    pricing.rateTable,
    {
      model,
      totals: {
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
      },
      speed: "standard",
      modelCalls: Math.max(1, modelCalls),
      reportedCostUsd: reported,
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
      model,
      reason: "unpriced_model",
    };
  }

  return {
    status: "priced",
    source: priced.costSource === "providerReported" ? "provider_reported" : "model_priced",
    amountUsd: priced.costUsd,
    currency: "USD",
    tokens,
    model,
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
