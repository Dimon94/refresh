import "~/index.css";
import { expect, it } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { Switch } from "./switch";

it("disables track and thumb transitions under reduced motion without changing keyboard behavior", async () => {
  await using screen = await render(<Switch aria-label="Notifications" />);
  const control = screen.getByRole("switch", { name: "Notifications" });
  const track = control.element();
  const thumb = track.querySelector("[data-slot=switch-thumb]")!;
  const browser = cdp();

  try {
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    expect(getComputedStyle(track).transitionProperty).toContain("background-color");
    expect(getComputedStyle(thumb).transitionProperty).toContain("translate");

    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    expect([
      getComputedStyle(track).transitionProperty,
      getComputedStyle(thumb).transitionProperty,
    ]).toEqual(["none", "none"]);

    track.focus();
    await userEvent.keyboard("[Space]");
    await expect.element(control).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard("[Space]");
    await expect.element(control).toHaveAttribute("aria-checked", "false");
    await expect.element(control).toHaveFocus();
  } finally {
    await browser.send("Emulation.setEmulatedMedia", { features: [] });
  }
});
