import type { MessageTranslationSettings } from "@t3tools/contracts/translation";

const MAX_CACHED_TRANSLATIONS = 100;

export type MessageTranslationEntry =
  | {
      readonly status: "loading";
      readonly cacheKey: string;
      readonly targetLanguage: string;
      readonly visible: true;
      readonly requestId: number;
    }
  | {
      readonly status: "ready";
      readonly cacheKey: string;
      readonly targetLanguage: string;
      readonly translatedText: string;
      readonly visible: boolean;
    }
  | {
      readonly status: "error";
      readonly cacheKey: string;
      readonly targetLanguage: string;
      readonly error: string;
      readonly visible: true;
    };

export function messageTranslationCacheKey(
  sourceText: string,
  settings: Pick<
    MessageTranslationSettings,
    "targetLanguage" | "preserveCodeAndTerms" | "style" | "customRules"
  >,
): string {
  return JSON.stringify([
    settings.targetLanguage,
    settings.preserveCodeAndTerms,
    settings.style,
    settings.customRules.trim(),
    sourceText,
  ]);
}

const entries = new Map<string, MessageTranslationEntry>();
const listeners = new Map<string, Set<() => void>>();
let nextRequestId = 1;

function emit(messageKey: string) {
  const bucket = listeners.get(messageKey);
  if (!bucket) return;
  for (const listener of bucket) listener();
}

function setEntry(messageKey: string, entry: MessageTranslationEntry) {
  if (entries.has(messageKey)) {
    entries.delete(messageKey);
  } else if (entries.size >= MAX_CACHED_TRANSLATIONS) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey !== undefined) {
      entries.delete(oldestKey);
      emit(oldestKey);
    }
  }
  entries.set(messageKey, entry);
  emit(messageKey);
}

export const messageTranslationStore = {
  subscribe(messageKey: string, listener: () => void): () => void {
    let bucket = listeners.get(messageKey);
    if (!bucket) {
      bucket = new Set();
      listeners.set(messageKey, bucket);
    }
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
      if (bucket.size === 0) listeners.delete(messageKey);
    };
  },

  getSnapshot(messageKey: string): MessageTranslationEntry | undefined {
    return entries.get(messageKey);
  },

  begin(messageKey: string, cacheKey: string, targetLanguage: string): number {
    const requestId = nextRequestId++;
    setEntry(messageKey, {
      status: "loading",
      cacheKey,
      targetLanguage,
      visible: true,
      requestId,
    });
    return requestId;
  },

  resolve(
    messageKey: string,
    requestId: number,
    cacheKey: string,
    targetLanguage: string,
    translatedText: string,
  ) {
    const current = entries.get(messageKey);
    if (!current || current.status !== "loading" || current.requestId !== requestId) return;
    setEntry(messageKey, {
      status: "ready",
      cacheKey,
      targetLanguage,
      translatedText,
      visible: true,
    });
  },

  reject(
    messageKey: string,
    requestId: number,
    cacheKey: string,
    targetLanguage: string,
    error: string,
  ) {
    const current = entries.get(messageKey);
    if (!current || current.status !== "loading" || current.requestId !== requestId) return;
    setEntry(messageKey, {
      status: "error",
      cacheKey,
      targetLanguage,
      error,
      visible: true,
    });
  },

  setVisible(messageKey: string, visible: boolean) {
    const current = entries.get(messageKey);
    if (!current || current.status !== "ready" || current.visible === visible) return;
    setEntry(messageKey, { ...current, visible });
  },

  dismiss(messageKey: string) {
    const current = entries.get(messageKey);
    if (!current) return;
    if (current.status === "ready") {
      setEntry(messageKey, { ...current, visible: false });
      return;
    }
    entries.delete(messageKey);
    emit(messageKey);
  },

  clear() {
    const keys = [...entries.keys()];
    entries.clear();
    for (const key of keys) emit(key);
  },
};
