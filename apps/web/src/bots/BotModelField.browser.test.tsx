import { RegistryProvider } from "@effect/atom-react";
import { serverEnvironment } from "../state/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import {
  DEFAULT_TEXT_GENERATION_MODEL,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { BotModelField, poolIssue, singleModel } from "./BotModelField";

const catalog: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-17T00:00:00.000Z",
    skills: [],
    slashCommands: [],
    models: [
      { slug: DEFAULT_TEXT_GENERATION_MODEL, name: "Luna", isCustom: false, capabilities: null },
      {
        slug: "gpt-6.3-astra",
        name: "GPT-6.3-Astra",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
              currentValue: "medium",
            },
          ],
        }),
      },
    ],
  },
];
const env = EnvironmentId.make("local");
function Editor() {
  const [value, set] = useState(singleModel);
  return (
    <RegistryProvider initialValues={[[serverEnvironment.providersValueAtom(env), catalog]]}>
      <BotModelField
        environmentId={env}
        value={value}
        issue={poolIssue(value, [])}
        onChange={set}
        disabled={false}
        reset={() => set(singleModel())}
      />
    </RegistryProvider>
  );
}

it("edits Bot pool priority, rejects duplicates and restores the saved order", async () => {
  await using screen = await render(<Editor />);
  await page
    .getByRole("button", { name: /Add member/ })
    .first()
    .click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Disable", exact: true }).last().click();
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
  await page.getByRole("button", { name: "Move up" }).last().click();
  expect(screen.container.querySelector("section div.border-t button")?.textContent).toBe("Enable");
  await page.getByRole("button", { name: "Delete" }).last().click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Undo changes" }).click();
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
  expect(screen.container.querySelectorAll("section div.border-t")).toHaveLength(1);
});

it("selects a model by search and changes reasoning on the same member", async () => {
  await using screen = await render(<Editor />);
  await page.getByRole("button", { name: "Luna" }).click();
  await page.getByPlaceholder("Search models...").fill("astra");
  await page.getByRole("option", { name: /GPT-6.3-Astra/ }).click();
  await page.getByRole("button", { name: "Medium" }).click();
  await page.getByRole("menuitemradio", { name: /^High/ }).click();
  await expect.element(screen.getByRole("button", { name: "High" })).toBeVisible();
});
