import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { TextGeneration } from "./TextGeneration.ts";

export class PromptGeneration extends Context.Service<
  PromptGeneration,
  {
    readonly generate: (input: {
      readonly prompt: string;
      readonly model: ModelSelection;
      readonly allowFallback: boolean;
    }) => Effect.Effect<{ text: string }, Error>;
  }
>()("t3/textGeneration/PromptGeneration") {}

export const layer = Layer.effect(
  PromptGeneration,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const textGeneration = yield* TextGeneration;
    const generate = Effect.fn("PromptGeneration.generate")(function* ({
      prompt,
      model,
      allowFallback,
    }: Parameters<PromptGeneration["Service"]["generate"]>[0]) {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "refresh-plugin-text-" });
      const { transcription: text } = yield* textGeneration.generateTranscriptionPostProcessing({
        cwd,
        prompt,
        modelSelection: model,
        verbatimPrompt: true,
        allowFallback,
      });
      if (text.trim().length === 0) {
        return yield* new TextGenerationError({
          operation: "generateTranscriptionPostProcessing",
          detail: "The text generator returned no text.",
        });
      }
      return { text };
    }, Effect.scoped);
    return PromptGeneration.of({ generate });
  }),
);
