import * as DateTime from "effect/DateTime";
import { BotModelAttempt, type BotModelPools, type BotRunId } from "@t3tools/contracts/bots";
import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import type { BotDatabase } from "../BotDatabase.ts";

const isGenerationError = Schema.is(TextGenerationError);
const codec = Schema.fromJsonString(Schema.Array(BotModelAttempt));
export const decodeAttempts = Schema.decodeUnknownSync(codec);
const encode = Schema.encodeSync(codec);
export function runPool(
  pools: BotModelPools,
  providers: ProviderInstanceRegistry["Service"],
  sql: BotDatabase["Service"],
  id: BotRunId,
  /** Attempts the gate already recorded for this Run. */
  prior: readonly BotModelAttempt[] = [],
) {
  const attempts: BotModelAttempt[] = [...prior];
  const exhausted = new Set<string>(
    prior.filter((a) => a.reason === "quota_exhausted").map((a) => a.selection.instanceId),
  );
  const save = () =>
    sql`UPDATE bot_runs SET model_attempts_json=${encode(attempts)} WHERE id=${id}`.pipe(
      Effect.orDie,
    );
  const next = Effect.fn("BotPool.next")(function* (phase: BotModelAttempt["phase"]) {
    const role = phase === "gate" ? "small" : pools.runRole;
    for (const member of pools[role]) {
      if (!member.enabled || attempts.some((a) => a.phase === phase && a.memberId === member.id))
        continue;
      const { selection } = member;
      const now = yield* Clock.currentTimeMillis;
      const instance = yield* providers.getInstance(selection.instanceId);
      const snapshot = instance ? yield* instance.snapshot.getSnapshot : undefined;
      let reason: string | undefined;
      if (
        !snapshot ||
        !snapshot.enabled ||
        snapshot.status === "disabled" ||
        (snapshot.status === "error" && !snapshot.installed)
      )
        reason = "provider_unavailable";
      else if (
        exhausted.has(selection.instanceId) ||
        exhaustedUsageWindow(snapshot, now, selection.model)
      ) {
        exhausted.add(selection.instanceId);
        reason = "quota_exhausted";
      } else if (snapshot.status === "ready" && snapshot.models.length) {
        const slug = resolveSelectableModel(snapshot.driver, selection.model, snapshot.models);
        const model = snapshot.models.find((m) => m.slug === slug);
        if (!model || (phase === "gate" && model.supportsTextGeneration === false))
          reason = "model_unavailable";
      }
      attempts.push({
        phase,
        role,
        selection,
        memberId: member.id,
        at: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(now))),
        status: reason ? "skipped" : "starting",
        ...(reason ? { reason } : {}),
      });
      yield* save();
      if (!reason) return selection;
    }
    return undefined;
  });
  const finish = (status: "failed" | "started" | "skipped", reason?: string) => {
    const index = attempts.length - 1;
    attempts[index] = { ...attempts[index]!, status, ...(reason ? { reason } : {}) };
    return save();
  };
  const gate = Effect.fn("BotPool.gate")(function* (
    generate: (model: ModelSelection) => Effect.Effect<string, Error>,
  ) {
    let model = yield* next("gate");
    while (model) {
      const result = yield* Effect.result(generate(model));
      if (result._tag === "Success") {
        yield* finish("started");
        return result.success;
      }
      if (!(
        isGenerationError(result.failure) &&
        result.failure.detail === "The selected model is unavailable."
      )) {
        yield* finish("failed", "generation_failed");
        return yield* Effect.fail(result.failure);
      }
      yield* finish("skipped", "model_unavailable");
      model = yield* next("gate");
    }
    return yield* Effect.fail("gate_pool_exhausted");
  });
  return { next, finish, gate: pools.runRole === "brain" ? gate : undefined };
}
