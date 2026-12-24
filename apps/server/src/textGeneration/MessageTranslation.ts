import {
  type MessageTranslationStyle,
  type TranslateMessageInput,
  type TranslateMessageResult,
} from "@t3tools/contracts/translation";
import { TextGenerationError } from "@t3tools/contracts/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

const STYLE_INSTRUCTIONS: Record<MessageTranslationStyle, string> = {
  natural: "Use natural, idiomatic phrasing suitable for technical reading.",
  faithful: "Stay faithful to the original wording, structure, and nuance.",
  concise: "Keep the translation concise while preserving all facts and meaning.",
};

const isTextGenerationError = Schema.is(TextGenerationError);

export function buildMessageTranslationPrompt(input: TranslateMessageInput): string {
  const rules = [
    `Translate the Markdown message inside <source_message> into ${input.targetLanguage}.`,
    STYLE_INSTRUCTIONS[input.style],
    "Preserve Markdown structure (headings, lists, tables, links, emphasis, and blockquotes).",
    input.preserveCodeAndTerms
      ? "Keep fenced code blocks, inline code, file paths, identifiers, CLI commands, URLs, and standard technical terms unchanged."
      : "You may adapt technical terms when helpful, while keeping fenced code blocks syntactically intact.",
  ];
  const customRules = input.customRules.trim();
  if (customRules.length > 0) {
    rules.push(`Additional user rules:\n${customRules}`);
  }
  rules.push(
    "Return only the translated Markdown text. Do not add explanations, notes, or surrounding <source_message> tags.",
  );
  return `${rules.join("\n")}\n\n<source_message>\n${input.text}\n</source_message>`;
}

export class MessageTranslation extends Context.Service<
  MessageTranslation,
  {
    readonly translate: (
      input: TranslateMessageInput,
    ) => Effect.Effect<TranslateMessageResult, TextGenerationError>;
  }
>()("t3/textGeneration/MessageTranslation") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const textGeneration = yield* TextGeneration.TextGeneration;

  const translate = Effect.fn("MessageTranslation.translate")(
    function* (input: TranslateMessageInput) {
      if (input.text.trim().length === 0) {
        return { translatedText: input.text };
      }
      const settings = yield* settingsService.getSettings;
      const modelSelection = resolveProjectSettings(settings, input.projectId ?? null).settings
        .textGenerationModelSelection;
      // Providers require a working directory; translation must not read a checkout.
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-message-translation-" });
      const { transcription } = yield* textGeneration.generateTranscriptionPostProcessing({
        cwd,
        prompt: buildMessageTranslationPrompt(input),
        modelSelection,
        verbatimPrompt: true,
        allowFallback: true,
      });
      const translatedText = transcription.trim();
      if (translatedText.length === 0) {
        return yield* new TextGenerationError({
          operation: "translateMessage",
          detail: "The text generator returned no text.",
        });
      }
      return { translatedText };
    },
    Effect.scoped,
    Effect.mapError((cause) =>
      isTextGenerationError(cause)
        ? cause
        : new TextGenerationError({
            operation: "translateMessage",
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
    ),
  );

  return MessageTranslation.of({ translate });
});

export const layer = Layer.effect(MessageTranslation, make);
