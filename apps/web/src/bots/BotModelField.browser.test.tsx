import { RegistryProvider } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@t3tools/contracts/model";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider } from "@t3tools/contracts/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../test/render";
import { serverEnvironment } from "../state/server";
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
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-17T00:00:00.000Z",
    skills: [],
    slashCommands: [],
    models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
  },
  {
    instanceId: ProviderInstanceId.make("devReplay"),
    driver: ProviderDriverKind.make("acpRegistry"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-17T00:00:00.000Z",
    skills: [],
    slashCommands: [],
    models: [{ slug: "showcase", name: "Replay Showcase", isCustom: false, capabilities: null }],
  },
];

const env = EnvironmentId.make("local");
const serverSettings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [ProviderInstanceId.make("antigravity")]: {
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
    },
    [ProviderInstanceId.make("devReplay")]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
    },
  },
};

function Editor({ providers = catalog }: { providers?: ReadonlyArray<ServerProvider> }) {
  const [value, set] = useState(singleModel);
  return (
    <RegistryProvider
      initialValues={[
        [serverEnvironment.providersValueAtom(env), providers],
        [serverEnvironment.settingsValueAtom(env), serverSettings],
      ]}
    >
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

it("edits Bot pool priority, rejects duplicates when no alternate exists, and restores saved order", async () => {
  const singleCatalog = [
    {
      ...catalog[0]!,
      models: [catalog[0]!.models[0]!],
    },
  ];
  await using screen = await render(<Editor providers={singleCatalog} />);
  await page.getByRole("button", { name: "Add model" }).first().click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await page.getByRole("switch", { name: "Toggle model enabled" }).last().click();
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
  await page.getByRole("button", { name: "Move up" }).last().click();
  await expect
    .element(page.getByRole("switch", { name: "Toggle model enabled" }).first())
    .not.toBeChecked();
  await page.getByRole("button", { name: "Remove model" }).last().click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Undo changes" }).click();
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
  expect(screen.container.querySelectorAll("[data-bot-model-member]")).toHaveLength(1);
});

it("selects models across configured Refresh providers including Antigravity while excluding devReplay", async () => {
  await using screen = await render(<Editor />);
  await page.getByRole("button", { name: "Luna" }).click();
  await page.getByPlaceholder("Search models...").fill("astra");
  await page.getByRole("option", { name: /GPT-6.3-Astra/ }).click();
  await page.getByRole("button", { name: "Medium" }).click();
  await page.getByRole("menuitemradio", { name: /^High/ }).click();
  await expect.element(screen.getByRole("button", { name: "High" })).toBeVisible();

  await page.getByRole("button", { name: "Add model" }).first().click();
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();

  await page.getByRole("button", { name: "Luna" }).click();
  await page.getByPlaceholder("Search models...").fill("Replay Showcase");
  await expect
    .element(page.getByRole("option", { name: /Replay Showcase/ }))
    .not.toBeInTheDocument();
  await page.getByPlaceholder("Search models...").fill("Gemini 4 Neon");
  await page.getByRole("option", { name: /Gemini 4 Neon/ }).click();
  await expect.element(screen.getByRole("button", { name: "Gemini 4 Neon" })).toBeVisible();
});
