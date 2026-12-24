import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TextGenerationError } from "@t3tools/contracts/git";
import { type TranslateMessageInput } from "@t3tools/contracts/translation";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import { buildMessageTranslationPrompt, MessageTranslation, layer } from "./MessageTranslation.ts";
import * as TextGeneration from "./TextGeneration.ts";

const isTextGenerationError = Schema.is(TextGenerationError);

const baseInput: TranslateMessageInput = {
  text: "Run `vp test` in `apps/web`.",
  targetLanguage: "简体中文",
  preserveCodeAndTerms: true,
  style: "natural",
  customRules: "",
};

const makeTestLayer = (
  respond: TextGeneration.TextGeneration["Service"]["generateTranscriptionPostProcessing"],
  settings = DEFAULT_SERVER_SETTINGS,
) => {
  const unimplemented = () =>
    Effect.fail(new TextGenerationError({ operation: "test", detail: "unused" }));
  const textGeneration = Layer.succeed(TextGeneration.TextGeneration, {
    generateCommitMessage: unimplemented,
    generatePrContent: unimplemented,
    generateBranchName: unimplemented,
    generateThreadTitle: unimplemented,
    generateReviewGuide: unimplemented,
    generateTranscriptionPostProcessing: respond,
  });
  const serverSettings = ServerSettings.layerTest(settings);
  return layer.pipe(
    Layer.provide(Layer.mergeAll(textGeneration, serverSettings, NodeServices.layer)),
  );
};

describe("buildMessageTranslationPrompt", () => {
  it("includes target language, style, preservation rule, and optional custom rules", () => {
    const prompt = buildMessageTranslationPrompt({
      ...baseInput,
      style: "concise",
      customRules: "  Keep Refresh untranslated.  ",
    });
    expect(prompt).toContain("简体中文");
    expect(prompt).toContain("concise");
    expect(prompt).toContain("Keep fenced code blocks, inline code");
    expect(prompt).toContain("Keep Refresh untranslated.");
    expect(prompt).toContain("<source_message>\nRun `vp test` in `apps/web`.\n</source_message>");
  });

  it("relaxes term preservation when preserveCodeAndTerms is false", () => {
    const prompt = buildMessageTranslationPrompt({ ...baseInput, preserveCodeAndTerms: false });
    expect(prompt).toContain("adapt technical terms");
    expect(prompt).not.toContain("Additional user rules");
  });
});

describe("MessageTranslation.translate", () => {
  it.effect("uses project textGenerationModelSelection, verbatim prompt, and trims output", () => {
    const projectId = ProjectId.make("proj-1");
    const override = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4-mini",
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        ...DEFAULT_SERVER_SETTINGS.projectSettingsOverrides,
        [projectId]: { textGenerationModelSelection: override },
      },
    };
    const captured: Array<
      Parameters<TextGeneration.TextGeneration["Service"]["generateTranscriptionPostProcessing"]>[0]
    > = [];
    const testLayer = makeTestLayer((input) => {
      captured.push(input);
      return Effect.succeed({ transcription: "  在 `apps/web` 中运行 `vp test`。  " });
    }, settings);

    return Effect.gen(function* () {
      const service = yield* MessageTranslation;
      const result = yield* service.translate({ ...baseInput, projectId });
      expect(result).toEqual({ translatedText: "在 `apps/web` 中运行 `vp test`。" });
      expect(captured).toHaveLength(1);
      expect(captured[0]?.modelSelection).toEqual(override);
      expect(captured[0]?.verbatimPrompt).toBe(true);
      expect(captured[0]?.allowFallback).toBe(true);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("fails with TextGenerationError when the generator returns blank text", () => {
    const testLayer = makeTestLayer(() => Effect.succeed({ transcription: "   \n  " }));
    return Effect.gen(function* () {
      const service = yield* MessageTranslation;
      const exit = yield* Effect.exit(service.translate(baseInput));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons[0];
        expect(failure?._tag).toBe("Fail");
        if (failure?._tag === "Fail") {
          expect(isTextGenerationError(failure.error)).toBe(true);
        }
      }
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("returns whitespace-only text without calling the generator", () => {
    let called = false;
    const testLayer = makeTestLayer(() => {
      called = true;
      return Effect.succeed({ transcription: "nope" });
    });
    return Effect.gen(function* () {
      const service = yield* MessageTranslation;
      const result = yield* service.translate({ ...baseInput, text: "   " });
      expect(result).toEqual({ translatedText: "   " });
      expect(called).toBe(false);
    }).pipe(Effect.provide(testLayer));
  });
});
