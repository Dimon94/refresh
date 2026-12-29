import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PromptGeneration } from "../textGeneration/PromptGeneration.ts";
import { makeWakeEvaluator } from "./scheduleWake.ts";

describe("scheduleWake gate validation", () => {
  it.effect(
    "returns errored without backoff when gate.model matches main model or is default/auto",
    () =>
      Effect.gen(function* () {
        let generateCalls = 0;
        const promptLayer = Layer.succeed(PromptGeneration, {
          generate: () =>
            Effect.sync(() => {
              generateCalls += 1;
              return { text: '{"shouldWake":true,"focusedBrief":"ok"}' };
            }),
        } as unknown as PromptGeneration["Service"]);

        const evaluator = yield* makeWakeEvaluator.pipe(Effect.provide(promptLayer));
        const main = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        };

        for (const badModel of [
          "gpt-5.4",
          "GPT-5.4",
          "default",
          "auto",
          ANTIGRAVITY_DEFAULT_MODEL,
        ]) {
          const decision = yield* evaluator.evaluate({
            scheduleId: "sched-1",
            dueAt: IsoDateTime.make("2026-12-29T09:00:00.000Z"),
            checksJson: JSON.stringify({
              gate: {
                prompt: "Should we wake?",
                model: { instanceId: ProviderInstanceId.make("codex"), model: badModel },
              },
            }),
            prompt: "Check alerts",
            main,
            gateState: { delay: 0, remaining: 0 },
          });

          expect(decision).toEqual({
            status: "errored",
            reason: "Gate 模型需与主模型不同",
            gateState: { delay: 0, remaining: 0 },
          });
        }
        expect(generateCalls).toBe(0);

        // Distinct explicit gate model proceeds normally.
        const valid = yield* evaluator.evaluate({
          scheduleId: "sched-1",
          dueAt: IsoDateTime.make("2026-12-29T09:00:00.000Z"),
          checksJson: JSON.stringify({
            gate: {
              prompt: "Should we wake?",
              model: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" },
            },
          }),
          prompt: "Check alerts",
          main,
          gateState: { delay: 0, remaining: 0 },
        });
        expect(valid).toEqual({
          status: "wake",
          brief: "ok",
          gateState: { delay: 0, remaining: 0 },
        });
        expect(generateCalls).toBe(1);
      }),
  );
});
