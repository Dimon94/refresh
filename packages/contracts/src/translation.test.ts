import { describe, expect, it } from "vite-plus/test";

import {
  MESSAGE_TRANSLATION_LANGUAGE_TAGS,
  MESSAGE_TRANSLATION_LANGUAGES,
  resolveMessageTranslationLang,
} from "./translation.ts";

describe("resolveMessageTranslationLang", () => {
  it.each([
    ["简体中文", "zh-Hans"],
    ["繁體中文", "zh-Hant"],
    ["English", "en"],
    ["日本語", "ja"],
    ["한국어", "ko"],
    ["Français", "fr"],
    ["Deutsch", "de"],
    ["Español", "es"],
  ] as const)("maps preset %s to BCP 47 tag %s", (preset, expectedTag) => {
    expect(MESSAGE_TRANSLATION_LANGUAGE_TAGS[preset]).toBe(expectedTag);
    expect(resolveMessageTranslationLang(preset)).toBe(expectedTag);
    expect(resolveMessageTranslationLang(`  ${preset}  `)).toBe(expectedTag);
  });

  it("covers every preset in MESSAGE_TRANSLATION_LANGUAGES", () => {
    for (const language of MESSAGE_TRANSLATION_LANGUAGES) {
      expect(resolveMessageTranslationLang(language)).toBe(
        MESSAGE_TRANSLATION_LANGUAGE_TAGS[language],
      );
    }
  });

  it.each([
    ["pt-BR", "pt-BR"],
    ["zh-hans", "zh-Hans"],
    ["zh-hant-tw", "zh-Hant-TW"],
    ["es-419", "es-419"],
    ["sr-cyrl-rs", "sr-Cyrl-RS"],
    ["  en-us  ", "en-US"],
    ["yue", "yue"],
  ])("resolves valid custom BCP 47 tag %s to %s", (input, expected) => {
    expect(resolveMessageTranslationLang(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "Simplified Chinese",
    "Brazilian Portuguese",
    "Pirate English",
    "Italian",
    "Russian",
    "en_US",
    "123",
    "en-",
    "-en",
    "en--US",
    "a",
  ])("returns undefined for unmapped or invalid value %j", (input) => {
    expect(resolveMessageTranslationLang(input)).toBeUndefined();
  });
});
