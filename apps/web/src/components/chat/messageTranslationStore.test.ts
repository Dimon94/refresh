import { beforeEach, describe, expect, it } from "vite-plus/test";
import { messageTranslationCacheKey, messageTranslationStore } from "./messageTranslationStore";

describe("messageTranslationStore", () => {
  beforeEach(() => {
    messageTranslationStore.clear();
  });

  it("changes cache key when rules or source text change and trims custom rules", () => {
    const base = {
      targetLanguage: "简体中文",
      preserveCodeAndTerms: true,
      style: "natural" as const,
      customRules: "  keep API  ",
    };
    const k1 = messageTranslationCacheKey("hello", base);
    const k2 = messageTranslationCacheKey("hello", { ...base, customRules: "keep API" });
    const k3 = messageTranslationCacheKey("hello", { ...base, style: "concise" });
    const k4 = messageTranslationCacheKey("world", base);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).not.toBe(k4);
  });

  it("ignores stale request completions", () => {
    const first = messageTranslationStore.begin("t:m1", "k1", "English");
    const second = messageTranslationStore.begin("t:m1", "k2", "日本語");
    messageTranslationStore.resolve("t:m1", first, "k1", "English", "stale");
    expect(messageTranslationStore.getSnapshot("t:m1")?.status).toBe("loading");
    messageTranslationStore.resolve("t:m1", second, "k2", "日本語", "fresh");
    expect(messageTranslationStore.getSnapshot("t:m1")).toEqual({
      status: "ready",
      cacheKey: "k2",
      targetLanguage: "日本語",
      translatedText: "fresh",
      visible: true,
    });
  });

  it("toggles visibility without dropping ready cache and drops dismissed errors", () => {
    const id = messageTranslationStore.begin("t:m1", "k1", "English");
    messageTranslationStore.resolve("t:m1", id, "k1", "English", "hi");
    messageTranslationStore.dismiss("t:m1");
    expect(messageTranslationStore.getSnapshot("t:m1")).toMatchObject({
      status: "ready",
      translatedText: "hi",
      visible: false,
    });
    messageTranslationStore.setVisible("t:m1", true);
    expect(messageTranslationStore.getSnapshot("t:m1")?.visible).toBe(true);

    const errId = messageTranslationStore.begin("t:m2", "k1", "English");
    messageTranslationStore.reject("t:m2", errId, "k1", "English", "boom");
    messageTranslationStore.dismiss("t:m2");
    expect(messageTranslationStore.getSnapshot("t:m2")).toBeUndefined();
  });

  it("evicts the oldest entry after reaching the cache limit", () => {
    for (let i = 0; i < 105; i += 1) {
      const id = messageTranslationStore.begin(`t:m${i}`, `k${i}`, "English");
      messageTranslationStore.resolve(`t:m${i}`, id, `k${i}`, "English", `text-${i}`);
    }
    expect(messageTranslationStore.getSnapshot("t:m0")).toBeUndefined();
    expect(messageTranslationStore.getSnapshot("t:m4")).toBeUndefined();
    expect(messageTranslationStore.getSnapshot("t:m5")?.status).toBe("ready");
    expect(messageTranslationStore.getSnapshot("t:m104")?.status).toBe("ready");
  });
});
