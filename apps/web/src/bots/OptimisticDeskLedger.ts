import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";

export type OptimisticItemKey =
  | `request:${EnvironmentId}:${ThreadId}:${RuntimeRequestId}`
  | `inbox:${EnvironmentId}:${string}`
  | `archive:${EnvironmentId}:${ThreadId}`;

type Entry = {
  readonly phase: "in_flight" | "converged" | "failed";
  readonly error: string | null;
};
export type DeskLedger = ReadonlyMap<OptimisticItemKey, Entry>;
type Event =
  | { type: "submit" | "rpc_ok"; key: OptimisticItemKey }
  | { type: "rpc_err"; key: OptimisticItemKey; error: unknown; message: string }
  | { type: "projection_sync"; authoritativePendingKeys: ReadonlySet<OptimisticItemKey> };

export function isDeskItemHidden(entry: Entry | undefined) {
  return entry?.phase === "in_flight" || entry?.phase === "converged";
}

function isBenignAlreadyResolved(error: unknown) {
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "AlreadyDecidedError"
  )
    return true;
  const messages = [error];
  if (typeof error === "object" && error !== null) {
    if ("cause" in error) messages.push(error.cause);
    if ("message" in error) messages.push(error.message);
  }
  return messages.some(
    (value) =>
      /Runtime request .+ is (resolved|cancelled|expired)\./.test(String(value)) ||
      String(value).includes("This question has already been answered."),
  );
}

export function reduceOptimisticLedger(ledger: DeskLedger, event: Event): DeskLedger {
  if (event.type === "projection_sync") {
    const stale = [...ledger].filter(
      ([key, entry]) => entry.phase !== "in_flight" && !event.authoritativePendingKeys.has(key),
    );
    if (!stale.length) return ledger;
    const next = new Map(ledger);
    for (const [key] of stale) next.delete(key);
    return next;
  }
  const entry = ledger.get(event.key);
  if (event.type === "submit") {
    return isDeskItemHidden(entry)
      ? ledger
      : new Map(ledger).set(event.key, { phase: "in_flight", error: null });
  }
  if (entry?.phase !== "in_flight") return ledger;
  return new Map(ledger).set(
    event.key,
    event.type === "rpc_err" && !isBenignAlreadyResolved(event.error)
      ? { phase: "failed", error: event.message }
      : { phase: "converged", error: null },
  );
}
