import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { applyAppearanceContrast } from "./appearanceContrast";
import { applyAppearanceFontVariables, TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "./appearanceFonts";
import { readLocalStorageValue, subscribeLocalStorageKey } from "./hooks/useLocalStorage";
import { getClientSettings, subscribeClientSettings } from "./hooks/useSettings";

interface ClientAppearanceDeps {
  readonly root?: HTMLElement;
  readonly getClientSettings?: typeof getClientSettings;
  readonly subscribeClientSettings?: typeof subscribeClientSettings;
  readonly readSeparateFonts?: () => boolean;
  readonly subscribeSeparateFonts?: (listener: () => void) => () => void;
  readonly applyFonts?: typeof applyAppearanceFontVariables;
}

/** Writes appearance settings onto the document, touching only the groups that changed. */
export function startClientAppearance(deps: ClientAppearanceDeps = {}): () => void {
  const root = deps.root ?? document.documentElement;
  const readSettings = deps.getClientSettings ?? getClientSettings;
  const onSettings = deps.subscribeClientSettings ?? subscribeClientSettings;
  const readSeparateFonts =
    deps.readSeparateFonts ??
    (() => readLocalStorageValue(TYPOGRAPHY_ADVANCED_STORAGE_KEY, false, Schema.Boolean));
  const onSeparateFonts =
    deps.subscribeSeparateFonts ??
    ((listener: () => void) => subscribeLocalStorageKey(TYPOGRAPHY_ADVANCED_STORAGE_KEY, listener));
  const applyFonts = deps.applyFonts ?? applyAppearanceFontVariables;

  let applied: ClientSettings | null = null;
  let appliedSeparateFonts: boolean | null = null;
  const apply = () => {
    const settings = readSettings();
    const previous = applied;
    applied = settings;
    const separateFonts = readSeparateFonts();
    const previousSeparateFonts = appliedSeparateFonts;
    appliedSeparateFonts = separateFonts;
    if (previous?.diffColorScheme !== settings.diffColorScheme) {
      root.dataset.diffColorScheme = settings.diffColorScheme;
    }
    if (previous?.chatWidth !== settings.chatWidth) {
      root.dataset.chatWidth = settings.chatWidth;
    }
    if (previous?.htmlPreviewWidth !== settings.htmlPreviewWidth) {
      root.dataset.htmlPreviewWidth = settings.htmlPreviewWidth;
    }
    if (previous?.appearanceContrast !== settings.appearanceContrast) {
      applyAppearanceContrast(root, settings.appearanceContrast);
    }
    if (previous?.glassOpacity !== settings.glassOpacity) {
      root.style.setProperty("--user-glass-opacity", `${settings.glassOpacity}%`);
      if (settings.glassOpacity === 100) {
        root.style.setProperty("--user-glass-blur", "0px");
        root.style.setProperty("--glass-backdrop-filter", "none");
      } else {
        root.style.removeProperty("--user-glass-blur");
        root.style.removeProperty("--glass-backdrop-filter");
      }
    }
    if (
      previous?.fontFamilySans !== settings.fontFamilySans ||
      previous.fontFamilyCode !== settings.fontFamilyCode ||
      previous.fontFamilyComposer !== settings.fontFamilyComposer ||
      previous.fontSizeInterface !== settings.fontSizeInterface ||
      previous.fontSizePrompt !== settings.fontSizePrompt ||
      previous.fontSizeCode !== settings.fontSizeCode ||
      previous.fontSmoothing !== settings.fontSmoothing ||
      previousSeparateFonts !== separateFonts
    ) {
      applyFonts(root, {
        sans: settings.fontFamilySans,
        code: settings.fontFamilyCode,
        composer: settings.fontFamilyComposer,
        sizeInterface: settings.fontSizeInterface,
        sizePrompt: settings.fontSizePrompt,
        sizeCode: settings.fontSizeCode,
        smoothing: settings.fontSmoothing,
        separate: separateFonts,
      });
    }
  };
  const unsubscribeSettings = onSettings(apply);
  const unsubscribeSeparateFonts = onSeparateFonts(apply);
  apply();
  return () => {
    unsubscribeSettings();
    unsubscribeSeparateFonts();
  };
}
