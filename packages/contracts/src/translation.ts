import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const MESSAGE_TRANSLATION_MAX_TEXT = 64_000;
export const MESSAGE_TRANSLATION_MAX_CUSTOM_RULES = 2_000;
const MESSAGE_TRANSLATION_MAX_LANGUAGE_LENGTH = 64;

export const MESSAGE_TRANSLATION_LANGUAGES = [
  "简体中文",
  "繁體中文",
  "English",
  "日本語",
  "한국어",
  "Français",
  "Deutsch",
  "Español",
] as const;

export const MessageTranslationStyle = Schema.Literals(["natural", "faithful", "concise"]);
export type MessageTranslationStyle = typeof MessageTranslationStyle.Type;

export const MessageTranslationTargetLanguage = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MESSAGE_TRANSLATION_MAX_LANGUAGE_LENGTH),
);
export type MessageTranslationTargetLanguage = typeof MessageTranslationTargetLanguage.Type;

export const MessageTranslationCustomRules = Schema.String.check(
  Schema.isMaxLength(MESSAGE_TRANSLATION_MAX_CUSTOM_RULES),
);

export const MessageTranslationSettings = Schema.Struct({
  enabled: Schema.Boolean,
  targetLanguage: MessageTranslationTargetLanguage,
  preserveCodeAndTerms: Schema.Boolean,
  style: MessageTranslationStyle,
  customRules: MessageTranslationCustomRules,
});
export type MessageTranslationSettings = typeof MessageTranslationSettings.Type;

export const DEFAULT_MESSAGE_TRANSLATION_SETTINGS: MessageTranslationSettings = {
  enabled: true,
  targetLanguage: "简体中文",
  preserveCodeAndTerms: true,
  style: "natural",
  customRules: "",
};

export const MessageTranslationPreference = MessageTranslationSettings.pipe(
  Schema.withDecodingDefault(Effect.succeed(DEFAULT_MESSAGE_TRANSLATION_SETTINGS)),
);

export const TranslateMessageInput = Schema.Struct({
  text: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MESSAGE_TRANSLATION_MAX_TEXT),
  ),
  targetLanguage: MessageTranslationTargetLanguage,
  preserveCodeAndTerms: Schema.Boolean,
  style: MessageTranslationStyle,
  customRules: MessageTranslationCustomRules,
  projectId: Schema.optionalKey(ProjectId),
});
export type TranslateMessageInput = typeof TranslateMessageInput.Type;

export const TranslateMessageResult = Schema.Struct({
  translatedText: Schema.String,
});
export type TranslateMessageResult = typeof TranslateMessageResult.Type;
