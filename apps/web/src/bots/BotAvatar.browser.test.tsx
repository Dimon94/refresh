import type { BotAvatar as BotAvatarContract } from "@t3tools/contracts/bots";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { BotAvatar } from "./BotAvatar";
import { BotAvatarCustomizer } from "./BotAvatarCustomizer";
import { getActiveBotAvatarRafCount } from "./botAvatarEngine";

describe("BotAvatar & BotAvatarCustomizer", () => {
  it("renders custom hex color, accessory layer, and keeps 0 active rAF when idle or reduced-motion", async () => {
    const avatar: BotAvatarContract = {
      shape: "cat",
      color: "teal",
      customColor: "#38bdf8",
      eyes: "oval",
      accessory: "visor",
    };

    await using screen = await render(<BotAvatar avatar={avatar} activityState="idle" />);
    const svg = screen.container.querySelector("[data-bot-avatar]");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("data-bot-avatar-accessory")).toBe("visor");
    expect(svg?.querySelector("[data-bot-accessory-layer='visor']")).not.toBeNull();
    expect(svg?.querySelector("path")?.getAttribute("fill")).toBe("#38bdf8");
    expect(getActiveBotAvatarRafCount()).toBe(0);

    await screen.rerender(<BotAvatar avatar={avatar} activityState="thinking" reducedMotion />);
    expect(getActiveBotAvatarRafCount()).toBe(0);
    expect(
      screen.container.querySelector("[data-bot-avatar-fx] circle")?.getAttribute("opacity"),
    ).toBe("0.90");
  });

  it("allows selecting preset color, custom hex color, shape, eyes, accessory, and clearing accessory to None", async () => {
    const updates: BotAvatarContract[] = [];
    const initial: BotAvatarContract = {
      shape: "blob",
      color: "orange",
      eyes: "oval",
      accessory: "loupe",
    };

    await using screen = await render(
      <BotAvatarCustomizer
        value={initial}
        onChange={(next) => {
          updates.push(next);
        }}
      />,
    );

    await page.getByRole("button", { name: "Blue" }).click();
    expect(updates.at(-1)).toEqual({
      shape: "blob",
      color: "blue",
      eyes: "oval",
      accessory: "loupe",
    });

    await page.getByText("Classic shapes").click();
    await page.getByRole("button", { name: "Hexagon" }).click();
    expect(updates.at(-1)?.shape).toBe("hex");

    await page.getByRole("button", { name: "None" }).click();
    expect(updates.at(-1)?.accessory).toBeUndefined();

    const hexInput = screen.container.querySelector<HTMLInputElement>(
      "[data-avatar-custom-color-input]",
    );
    expect(hexInput).not.toBeNull();
    await page.elementLocator(hexInput!).fill("#12ab34");
    expect(updates.at(-1)?.customColor).toBe("#12ab34");
  });
});
