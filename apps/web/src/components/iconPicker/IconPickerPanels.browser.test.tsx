import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { PluginIconPickerDialog } from "../../plugins/PluginIconPickerDialog";
import { projectIconColorClassName } from "../../projectIconOptions";
import { render } from "../../../test/render";
import {
  EmojiIconPickerPanel,
  ICON_PICKER_OPTION_CLASS_NAME,
  IconPickerGrid,
  LucideIconPickerPanel,
  PickerIcon,
} from "./IconPickerPanels";

const REQUIRED_FORCED_COLORS_CLASSES = [
  "forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:outline-solid forced-colors:aria-pressed:-outline-offset-2",
  "forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2",
  "forced-colors:aria-pressed:focus-visible:outline-4 forced-colors:aria-pressed:focus-visible:outline-double forced-colors:aria-pressed:focus-visible:-outline-offset-4",
].flatMap((group) => group.split(" "));

describe("IconPickerPanels", () => {
  it("renders LucideIconPickerPanel with searchbox, IME-safe Escape-to-clear, landmarks, scrollFade, and forced-colors classes", async () => {
    const onSelect = vi.fn();
    const onParentEscape = vi.fn();
    await using screen = await render(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") onParentEscape();
        }}
      >
        <LucideIconPickerPanel
          selected="anchor"
          currentIcons={["anchor"]}
          selectedClassName={projectIconColorClassName("blue")}
          onSelect={onSelect}
        />
      </div>,
      { router: false }, // Isolated picker panel does not read router state.
    );

    const searchbox = screen.getByRole("searchbox", { name: "Search Lucide icons" });
    await expect.element(searchbox).toBeVisible();

    const codeSection = screen.container.querySelector('section[aria-label="Code"]');
    expect(codeSection).not.toBeNull();

    const viewport = screen.container.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport?.className).toContain("[--fade-size:1.5rem]");

    const anchorButton = screen.getByRole("button", { name: "Anchor" });
    await expect.element(anchorButton).toHaveAttribute("aria-pressed", "true");
    const anchorEl = anchorButton.element();
    for (const forcedClass of REQUIRED_FORCED_COLORS_CLASSES) {
      expect(anchorEl.className).toContain(forcedClass);
    }
    expect(anchorEl.className).toContain(projectIconColorClassName("blue"));
    expect(anchorEl.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");

    await userEvent.type(searchbox, "folder-code");
    await expect.element(searchbox).toHaveValue("folder-code");
    const folderCodeButton = screen.getByRole("button", { name: "Folder Code" });
    await expect.element(folderCodeButton).toBeVisible();

    // IME composing Escape and keyCode 229 must not clear the query.
    const inputEl = searchbox.element() as HTMLInputElement;
    inputEl.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
    );
    await expect.element(searchbox).toHaveValue("folder-code");

    const keyCode229Event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    Object.defineProperty(keyCode229Event, "keyCode", { value: 229 });
    inputEl.dispatchEvent(keyCode229Event);
    await expect.element(searchbox).toHaveValue("folder-code");

    // Non-composing Escape clears the query and stops propagation to parent handlers.
    onParentEscape.mockClear();
    await userEvent.keyboard("{Escape}");
    await expect.element(searchbox).toHaveValue("");
    expect(onParentEscape).not.toHaveBeenCalled();
  });

  it("supports controlled query state in LucideIconPickerPanel", async () => {
    function ControlledHost() {
      const [query, setQuery] = useState("rocket");
      const [selected, setSelected] = useState<string | null>(null);
      return (
        <LucideIconPickerPanel
          selected={selected}
          onSelect={setSelected}
          query={query}
          onQueryChange={setQuery}
        />
      );
    }

    await using screen = await render(<ControlledHost />, {
      router: false, // Isolated controlled panel does not read router state.
    });

    const searchbox = screen.getByRole("searchbox");
    await expect.element(searchbox).toHaveValue("rocket");
    await expect.element(screen.getByRole("button", { name: "Rocket" })).toBeVisible();

    await userEvent.click(searchbox);
    await userEvent.keyboard("{Escape}");
    await expect.element(searchbox).toHaveValue("");
  });

  it("renders EmojiIconPickerPanel with category landmarks, scrollFade, aria-invalid validation, and keydown forwarding", async () => {
    const onKeyDown = vi.fn();

    function ControlledEmojiHost() {
      const [selectedEmoji, setSelectedEmoji] = useState<string | null>("💻");
      const [customEmoji, setCustomEmoji] = useState("");
      return (
        <EmojiIconPickerPanel
          selectedEmoji={selectedEmoji}
          customEmoji={customEmoji}
          onSelectEmoji={(emoji) => {
            setCustomEmoji("");
            setSelectedEmoji(emoji);
          }}
          onCustomEmojiChange={setCustomEmoji}
          onCustomEmojiKeyDown={onKeyDown}
        />
      );
    }

    await using screen = await render(<ControlledEmojiHost />, {
      router: false, // Isolated emoji panel does not read router state.
    });

    expect(screen.container.querySelector('section[aria-label="Work and tech"]')).not.toBeNull();
    const viewport = screen.container.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport?.className).toContain("[--fade-size:1.5rem]");

    const computerButton = screen.getByRole("button", { name: "Computer" });
    for (const forcedClass of REQUIRED_FORCED_COLORS_CLASSES) {
      expect(computerButton.element().className).toContain(forcedClass);
    }

    const input = screen.getByRole("textbox", { name: "Custom emoji" });
    await expect.element(input).toHaveAttribute("aria-invalid", "false");

    await userEvent.type(input, "not-an-emoji");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
    expect(onKeyDown).toHaveBeenCalled();

    await userEvent.fill(input, "🎉");
    await expect.element(input).toHaveAttribute("aria-invalid", "false");
  });

  it("formats Lucide labels with formatPluginIconLabel and marks PickerIcon aria-hidden", async () => {
    await using screen = await render(
      <div>
        <IconPickerGrid
          names={["folder-code", "git-pull-request"]}
          selected="folder-code"
          onSelect={vi.fn()}
        />
        <PickerIcon name="rocket" />
      </div>,
      { router: false }, // Isolated grid and icon rendering do not read router state.
    );

    const folderBtn = screen.getByRole("button", { name: "Folder Code" });
    const prBtn = screen.getByRole("button", { name: "Git Pull Request" });
    await expect.element(folderBtn).toHaveAttribute("aria-pressed", "true");
    await expect.element(prBtn).toHaveAttribute("aria-pressed", "false");

    for (const forcedClass of REQUIRED_FORCED_COLORS_CLASSES) {
      expect(ICON_PICKER_OPTION_CLASS_NAME).toContain(forcedClass);
    }
    const svgs = screen.container.querySelectorAll("svg");
    expect(svgs.length).toBeGreaterThanOrEqual(3);
    for (const svg of svgs) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("gives PluginIconPickerDialog full accessibility parity across Kubai, Lucide, and Emoji tabs", async () => {
    const onClose = vi.fn();
    await using _screen = await render(
      <PluginIconPickerDialog
        plugin={{
          pluginId: "demo.plugin",
          title: "Demo Plugin",
          icon: "lucide:folder-code",
        }}
        onClose={onClose}
      />,
      { router: false }, // Dialog does not read router state.
    );

    // Starts on Lucide tab because initial icon is lucide:folder-code.
    const searchbox = page.getByRole("searchbox", { name: "Search icons" });
    await expect.element(searchbox).toBeVisible();
    expect(document.querySelector('section[aria-label="Code"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="scroll-area-viewport"]')?.className).toContain(
      "[--fade-size:1.5rem]",
    );

    const folderButton = page.getByRole("button", { name: "Folder Code" });
    for (const forcedClass of REQUIRED_FORCED_COLORS_CLASSES) {
      expect(folderButton.element().className).toContain(forcedClass);
    }

    // Escape clears search without closing the dialog.
    await userEvent.type(searchbox, "rocket");
    await expect.element(searchbox).toHaveValue("rocket");
    await userEvent.keyboard("{Escape}");
    await expect.element(searchbox).toHaveValue("");
    expect(onClose).not.toHaveBeenCalled();

    // Switch to Emoji tab and verify landmarks, scrollFade, and aria-invalid.
    await userEvent.click(page.getByRole("button", { name: "Emoji" }));
    expect(document.querySelector('section[aria-label="Work and tech"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="scroll-area-viewport"]')?.className).toContain(
      "[--fade-size:1.5rem]",
    );
    const customEmojiInput = page.getByRole("textbox", { name: "Custom emoji" });
    await userEvent.clear(customEmojiInput);
    await userEvent.type(customEmojiInput, "abc");
    await expect.element(customEmojiInput).toHaveAttribute("aria-invalid", "true");

    // Switch to Kubai tab and verify forced-colors classes and scrollFade.
    await userEvent.click(page.getByRole("button", { name: "Kubai" }));
    await expect.element(page.getByRole("searchbox", { name: "Search icons" })).toBeVisible();
    const viewports = document.querySelectorAll('[data-slot="scroll-area-viewport"]');
    const kubaiViewport = viewports[viewports.length - 1];
    expect(kubaiViewport?.className).toContain("[--fade-size:1.5rem]");
    const firstKubaiButton = kubaiViewport?.querySelector("button[aria-pressed]");
    expect(firstKubaiButton).not.toBeNull();
    for (const forcedClass of REQUIRED_FORCED_COLORS_CLASSES) {
      expect(firstKubaiButton?.className).toContain(forcedClass);
    }
  });
});
