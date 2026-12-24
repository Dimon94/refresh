import { Link } from "@tanstack/react-router";
import {
  DEFAULT_MESSAGE_TRANSLATION_SETTINGS,
  MESSAGE_TRANSLATION_LANGUAGES,
  MESSAGE_TRANSLATION_MAX_CUSTOM_RULES,
  MessageTranslationStyle,
  type MessageTranslationSettings,
} from "@t3tools/contracts/translation";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef } from "react";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const TRANSLATION_STYLE_LABELS: Record<MessageTranslationStyle, string> = {
  natural: msg("Natural"),
  faithful: msg("Faithful"),
  concise: msg("Concise"),
};

const isTranslationStyle = Schema.is(MessageTranslationStyle);

export function TranslationSettingsSection() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const settings = useClientSettings((value) => value.messageTranslation);
  const customRulesEdited = useRef(false);

  const change = (patch: Partial<MessageTranslationSettings>) => {
    void updateClientSettings({ messageTranslation: { ...settings, ...patch } });
  };

  const languageOptions: ReadonlyArray<string> = MESSAGE_TRANSLATION_LANGUAGES.includes(
    settings.targetLanguage as (typeof MESSAGE_TRANSLATION_LANGUAGES)[number],
  )
    ? MESSAGE_TRANSLATION_LANGUAGES
    : [settings.targetLanguage, ...MESSAGE_TRANSLATION_LANGUAGES];

  return (
    <SettingsSection
      id="translation"
      title={gt`Translation`}
      description={
        <T>
          Uses the text generation model configured in{" "}
          <Link to="/settings/threads" hash="text-generation" className="underline">
            Threads settings
          </Link>
          .
        </T>
      }
    >
      <SettingsRow
        {...setting("translation-enabled")}
        description={gt`Show a translate button in assistant message actions.`}
        resetAction={
          settings.enabled !== DEFAULT_MESSAGE_TRANSLATION_SETTINGS.enabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset message translation toggle to default`}
              onClick={() => change({ enabled: DEFAULT_MESSAGE_TRANSLATION_SETTINGS.enabled })}
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.enabled}
            onCheckedChange={(enabled) => change({ enabled })}
            aria-label={gt`Show translate button`}
          />
        }
      />

      <SettingsRow
        {...setting("translation-target-language")}
        description={gt`Default language for translated assistant replies.`}
        resetAction={
          settings.targetLanguage !== DEFAULT_MESSAGE_TRANSLATION_SETTINGS.targetLanguage ? (
            <SettingResetButton
              ariaLabel={gt`Reset target language to default`}
              onClick={() =>
                change({ targetLanguage: DEFAULT_MESSAGE_TRANSLATION_SETTINGS.targetLanguage })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.targetLanguage}
            onValueChange={(value) => {
              if (typeof value === "string" && value.trim().length > 0) {
                change({ targetLanguage: value.trim() });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Target language`}>
              <SelectValue>{settings.targetLanguage}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {languageOptions.map((language) => (
                <SelectItem key={language} value={language}>
                  {language}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...setting("translation-preserve-code")}
        description={gt`Keep code blocks, file paths, identifiers, and technical terms unchanged.`}
        resetAction={
          settings.preserveCodeAndTerms !==
          DEFAULT_MESSAGE_TRANSLATION_SETTINGS.preserveCodeAndTerms ? (
            <SettingResetButton
              ariaLabel={gt`Reset code and term preservation to default`}
              onClick={() =>
                change({
                  preserveCodeAndTerms: DEFAULT_MESSAGE_TRANSLATION_SETTINGS.preserveCodeAndTerms,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.preserveCodeAndTerms}
            onCheckedChange={(preserveCodeAndTerms) => change({ preserveCodeAndTerms })}
            aria-label={gt`Preserve code and technical terms`}
          />
        }
      />

      <SettingsRow
        {...setting("translation-style")}
        description={gt`Tone and conciseness applied to translated text.`}
        resetAction={
          settings.style !== DEFAULT_MESSAGE_TRANSLATION_SETTINGS.style ? (
            <SettingResetButton
              ariaLabel={gt`Reset translation style to default`}
              onClick={() => change({ style: DEFAULT_MESSAGE_TRANSLATION_SETTINGS.style })}
            />
          ) : null
        }
        control={
          <Select
            value={settings.style}
            onValueChange={(value) => {
              if (isTranslationStyle(value)) {
                change({ style: value });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Translation style`}>
              <SelectValue>{messages(TRANSLATION_STYLE_LABELS[settings.style])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {MessageTranslationStyle.literals.map((style) => (
                <SelectItem key={style} value={style}>
                  {messages(TRANSLATION_STYLE_LABELS[style])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...setting("translation-custom-rules")}
        description={gt`Optional instructions appended to every translation prompt.`}
        resetAction={
          settings.customRules !== DEFAULT_MESSAGE_TRANSLATION_SETTINGS.customRules ? (
            <SettingResetButton
              ariaLabel={gt`Reset custom translation rules to default`}
              onClick={() => change({ customRules: "" })}
            />
          ) : null
        }
      >
        <div className="mt-3 max-w-2xl pb-3.5">
          <Textarea
            key={settings.customRules}
            dir="auto"
            aria-label={gt`Custom translation rules`}
            maxLength={MESSAGE_TRANSLATION_MAX_CUSTOM_RULES}
            rows={3}
            defaultValue={settings.customRules}
            placeholder={gt`Keep API names in English and prefer concise Chinese phrasing.`}
            onChange={() => {
              customRulesEdited.current = true;
            }}
            onBlur={(event) => {
              const value = event.target.value.trim();
              if (customRulesEdited.current && value !== settings.customRules) {
                change({ customRules: value });
              }
              customRulesEdited.current = false;
            }}
          />
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
