import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

const CONTEXT_HIGH_THRESHOLD_PCT = 80;

export interface ThreadContextUsageRecords {
  readonly providerThreads?: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "contextUsage">
  >;
  readonly providerTurns?: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "tokenUsage">
  >;
}

function ratioToPct(usedTokens: unknown, maxTokens: unknown): number | null {
  if (
    typeof usedTokens !== "number" ||
    typeof maxTokens !== "number" ||
    !Number.isFinite(usedTokens) ||
    !Number.isFinite(maxTokens) ||
    usedTokens < 0 ||
    maxTokens <= 0
  ) {
    return null;
  }
  return Math.min(100, Math.round((usedTokens / maxTokens) * 100));
}

export function extractContextUsagePct(
  shell: Pick<OrchestrationV2ThreadShell, "activeProviderThreadId"> | null | undefined,
  records: ThreadContextUsageRecords | null | undefined,
): number | null {
  if (!records) return null;
  const providerThreads = records.providerThreads ?? [];
  const providerTurns = records.providerTurns ?? [];

  const activeProviderThread =
    shell?.activeProviderThreadId != null
      ? (providerThreads.find((entry) => entry.id === shell.activeProviderThreadId) ?? null)
      : (providerThreads.at(-1) ?? null);

  let latestTurnPct: number | null = null;
  let latestTurnMs = -1;
  for (const turn of providerTurns) {
    const usage = turn.tokenUsage;
    if (!usage) continue;
    if (activeProviderThread !== null && turn.providerThreadId !== activeProviderThread.id) {
      continue;
    }
    const maxTokens = usage.maxTokens ?? activeProviderThread?.contextUsage?.maxTokens;
    const pct = ratioToPct(usage.usedTokens, maxTokens);
    if (pct === null) continue;
    const ms = Date.parse(usage.updatedAt);
    const comparableMs = Number.isFinite(ms) ? ms : 0;
    if (latestTurnPct === null || comparableMs >= latestTurnMs) {
      latestTurnPct = pct;
      latestTurnMs = comparableMs;
    }
  }
  if (latestTurnPct !== null) return latestTurnPct;

  return ratioToPct(
    activeProviderThread?.contextUsage?.usedTokens,
    activeProviderThread?.contextUsage?.maxTokens,
  );
}

export function isContextHigh(pct: number | null | undefined): boolean {
  return pct != null && pct >= CONTEXT_HIGH_THRESHOLD_PCT;
}
