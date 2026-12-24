import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("passes verbatim gate JSON through prompt-only runners without a transcript envelope", async () => {
    const reply = '{"shouldWake":false}';
    const service = fromRunner("test", (request) => {
      expect(request.allowFallback).toBe(false);
      expect(request.prompt).toBe("Classify");
      return decodeJsonReply(request, "test", reply);
    });
    const result = await service
      .generateTranscriptionPostProcessing({
        cwd: "/",
        prompt: "Classify",
        verbatimPrompt: true,
        allowFallback: false,
        modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "provider/small" },
      })
      .pipe(Effect.runPromise);
    expect(result.transcription).toBe(reply);
  });

  it("returns plain verbatim replies through prompt-only runners even when allowFallback is true", async () => {
    const reply = "已翻译的 Markdown 内容";
    const service = fromRunner("test", (request) => {
      expect(request.allowFallback).toBeUndefined();
      expect(request.prompt).toBe("Translate this.");
      return decodeJsonReply(request, "ACP agent", reply);
    });
    const result = await service
      .generateTranscriptionPostProcessing({
        cwd: "/",
        prompt: "Translate this.",
        verbatimPrompt: true,
        allowFallback: true,
        modelSelection: { instanceId: ProviderInstanceId.make("acp"), model: "default" },
      })
      .pipe(Effect.runPromise);
    expect(result.transcription).toBe(reply);
  });

  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});
