import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import {
  reduceOptimisticLedger as reduce,
  isDeskItemHidden,
  type OptimisticItemKey,
} from "./OptimisticDeskLedger";

const env = EnvironmentId.make("home");
const key: OptimisticItemKey = `request:${env}:${ThreadId.make("one")}:${RuntimeRequestId.make("question")}`;
const submit = { type: "submit", key } as const;
const removed = {
  type: "projection_sync",
  authoritativePendingKeys: new Set<OptimisticItemKey>(),
} as const;

it.each([
  undefined,
  { _tag: "AlreadyDecidedError" },
  new Error("Runtime request Q is resolved."),
  { cause: "Runtime request Q is expired." },
  new Error("Runtime request Q is cancelled."),
  new Error("This question has already been answered."),
])("hides a settled action through the RPC to projection gap (%j)", (error) => {
  const flight = reduce(new Map(), submit);
  expect(isDeskItemHidden(flight.get(key))).toBe(true);
  expect(reduce(flight, submit)).toBe(flight);
  expect(reduce(flight, removed)).toBe(flight);
  const done = reduce(
    flight,
    error ? { type: "rpc_err", key, error, message: "failure" } : { type: "rpc_ok", key },
  );
  expect(done.get(key)).toEqual({ phase: "converged", error: null });
  expect(reduce(done, submit)).toBe(done);
  expect(reduce(done, { type: "projection_sync", authoritativePendingKeys: new Set([key]) })).toBe(
    done,
  );
  expect(reduce(done, removed).size).toBe(0);
});

it("restores a failed item for retry and retires it if another device answers", () => {
  const flight = reduce(new Map(), submit);
  const failure = reduce(flight, {
    type: "rpc_err",
    key,
    error: new Error("Offline"),
    message: "Offline",
  });
  expect(isDeskItemHidden(failure.get(key))).toBe(false);
  expect(failure.get(key)?.error).toBe("Offline");
  expect(reduce(failure, submit).get(key)).toEqual({ phase: "in_flight", error: null });
  expect(reduce(failure, removed).size).toBe(0);
});
