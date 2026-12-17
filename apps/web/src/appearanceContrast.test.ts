import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { applyAppearanceContrast } from "./appearanceContrast";
import { startClientAppearance } from "./clientAppearance";

function createRootStub(): HTMLElement {
  const properties = new Map<string, string>();
  return {
    dataset: {},
    style: {
      setProperty: (name: string, value: string) => {
        properties.set(name, value);
      },
      removeProperty: (name: string) => {
        const previous = properties.get(name) ?? "";
        properties.delete(name);
        return previous;
      },
      getPropertyValue: (name: string) => properties.get(name) ?? "",
    },
  } as unknown as HTMLElement;
}

describe("applyAppearanceContrast", () => {
  it("writes user input contrast variables without setting effective tokens inline", () => {
    const root = createRootStub();

    applyAppearanceContrast(root, 100);
    expect(root.style.getPropertyValue("--user-appearance-contrast-base")).toBe("100%");
    expect(root.style.getPropertyValue("--user-appearance-contrast-boost")).toBe("0%");
    expect(root.style.getPropertyValue("--user-appearance-contrast-border-boost")).toBe("0%");
    expect(root.style.getPropertyValue("--appearance-contrast-base")).toBe("");
    expect(root.style.getPropertyValue("--appearance-contrast-boost")).toBe("");
    expect(root.style.getPropertyValue("--appearance-contrast-border-boost")).toBe("");

    applyAppearanceContrast(root, 160);
    expect(root.style.getPropertyValue("--user-appearance-contrast-base")).toBe("100%");
    expect(root.style.getPropertyValue("--user-appearance-contrast-boost")).toBe("60%");
    expect(root.style.getPropertyValue("--user-appearance-contrast-border-boost")).toBe("15%");

    applyAppearanceContrast(root, 75);
    expect(root.style.getPropertyValue("--user-appearance-contrast-base")).toBe("75%");
    expect(root.style.getPropertyValue("--user-appearance-contrast-boost")).toBe("0%");
    expect(root.style.getPropertyValue("--user-appearance-contrast-border-boost")).toBe("0%");
  });
});

describe("startClientAppearance", () => {
  it("writes user input glass and contrast variables without overriding CSS media queries", () => {
    const root = createRootStub();
    let settings: ClientSettings = { ...DEFAULT_CLIENT_SETTINGS };
    const listeners = new Set<() => void>();
    const updateSettings = (next: Partial<ClientSettings>) => {
      settings = { ...settings, ...next };
      for (const listener of listeners) {
        listener();
      }
    };

    const stop = startClientAppearance({
      root,
      getClientSettings: () => settings,
      subscribeClientSettings: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      readSeparateFonts: () => false,
      subscribeSeparateFonts: () => () => {},
      applyFonts: () => {},
    });

    try {
      expect(root.style.getPropertyValue("--user-glass-opacity")).toBe("80%");
      expect(root.style.getPropertyValue("--user-glass-blur")).toBe("");
      expect(root.style.getPropertyValue("--glass-opacity")).toBe("");
      expect(root.style.getPropertyValue("--glass-blur")).toBe("");
      expect(root.style.getPropertyValue("--user-appearance-contrast-base")).toBe("100%");
      expect(root.style.getPropertyValue("--appearance-contrast-base")).toBe("");

      updateSettings({ glassOpacity: 100 });
      expect(root.style.getPropertyValue("--user-glass-opacity")).toBe("100%");
      expect(root.style.getPropertyValue("--user-glass-blur")).toBe("0px");
      expect(root.style.getPropertyValue("--glass-opacity")).toBe("");
      expect(root.style.getPropertyValue("--glass-blur")).toBe("");

      updateSettings({ glassOpacity: 65 });
      expect(root.style.getPropertyValue("--user-glass-opacity")).toBe("65%");
      expect(root.style.getPropertyValue("--user-glass-blur")).toBe("");
      expect(root.style.getPropertyValue("--glass-opacity")).toBe("");
      expect(root.style.getPropertyValue("--glass-blur")).toBe("");
    } finally {
      stop();
    }
  });
});
