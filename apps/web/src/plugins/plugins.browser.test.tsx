import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HOME_WIDGETS_CONTRACT_VERSION,
  type PluginIconSuggestResponse,
  type PluginStatus,
} from "@t3tools/contracts/plugins";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { KubaiPluginIconStyle } from "@t3tools/shared/pluginIcon";
import * as kubaiIcons from "kubai-icons";
import { useEffect, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { SidebarMenu, SidebarProvider } from "../components/ui/sidebar";
import { SettingsSidebarNav } from "../components/settings/SettingsSidebarNav";
import { AboutSettingsNotice } from "../components/settings/AboutSettingsNotice";
import { useAccessEnvironment } from "../components/settings/useAccessEnvironment";
import { ToastProvider } from "../components/ui/toast";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../hooks/useSettings";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { act, render } from "../../test/render";
import { resetPluginKeepAliveForTests } from "./keepAlive";
import { KubaiPluginIcon } from "./KubaiPluginIcon";
import { PluginIconPickerDialog } from "./PluginIconPickerDialog";
import { PluginMainPage } from "./PluginMainPage";
import {
  clearPluginWidgetError,
  getPluginHostSnapshot,
  openPluginMainView,
  PluginInstallError,
  pluginSlotProps,
  recordPluginRenderError,
  recordPluginWidgetError,
  reloadPlugins,
  resetPluginHostForTests,
  setPluginHostOverridesForTests,
} from "./pluginHostStore";
import { PluginsSettingsPanel } from "./PluginsSettingsPanel";
import { SidebarPluginsSection } from "./SidebarPluginsSection";
import { SidebarUtilityPlugins } from "./SidebarUtilityPlugins";
import type { PluginSlotProps } from "./types";

vi.mock(import("../components/settings/useAccessEnvironment"), { spy: true });
vi.mock(import("kubai-icons"), { spy: true });

function createPluginTestRouter(
  initialPath = "/",
  { withToast = false, withSettingsNav = false, sidebarWidth = 240 } = {},
) {
  const rootRoute = createRootRoute({
    component: function RootLayout() {
      const utilityMenuRef = useRef<HTMLUListElement | null>(null);
      const content = (
        <SidebarProvider>
          <div className="flex h-dvh w-full">
            <aside
              className="flex shrink-0 flex-col justify-between"
              style={{ width: sidebarWidth }}
            >
              <SidebarPluginsSection />
              <SidebarMenu ref={utilityMenuRef} className="flex-row items-center">
                <li className="size-8 shrink-0" />
                <li className="size-8 shrink-0" />
                <li className="size-8 shrink-0" />
                <li className="size-8 shrink-0" />
                <SidebarUtilityPlugins containerRef={utilityMenuRef} />
              </SidebarMenu>
            </aside>
            <main className="min-w-0 flex-1">
              <Outlet />
            </main>
          </div>
        </SidebarProvider>
      );
      return withToast ? <ToastProvider timeout={0}>{content}</ToastProvider> : content;
    },
  });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: function HomeRoute() {
      return <div data-testid="home-view">Home</div>;
    },
  });

  const pluginMainRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/plugins/$pluginId",
    component: function TestPluginMainRoute() {
      const { pluginId } = pluginMainRoute.useParams();
      return <PluginMainPage pluginId={pluginId} />;
    },
  });

  const settingsPluginsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/plugins",
    component: () => (
      <>
        {withSettingsNav && <SettingsSidebarNav pathname="/settings/plugins" />}
        <PluginsSettingsPanel />
      </>
    ),
  });

  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: function TestThreadRoute() {
      const { environmentId, threadId } = threadRoute.useParams();
      return <div data-testid="native-thread-view">{`${environmentId}/${threadId}`}</div>;
    },
  });

  const routeTree = rootRoute.addChildren([
    indexRoute,
    pluginMainRoute,
    settingsPluginsRoute,
    threadRoute,
  ]);
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

function pluginTestScope(): Disposable {
  localStorage.removeItem("refresh.pluginSidebarPinOverrides");
  localStorage.removeItem("t3code.pluginSidebarPinOverrides");
  resetPluginKeepAliveForTests();
  resetPluginHostForTests();
  return {
    [Symbol.dispose]() {
      localStorage.removeItem("refresh.pluginSidebarPinOverrides");
      localStorage.removeItem("t3code.pluginSidebarPinOverrides");
      resetPluginKeepAliveForTests();
      resetPluginHostForTests();
      vi.restoreAllMocks();
    },
  };
}

const homeWidget = {
  id: "site-health",
  title: "Site health",
  load: () => ({
    summary: "One site is unhealthy",
    tone: "attention" as const,
    metrics: [
      { label: "Monitored", value: "4" },
      { label: "Failing", value: "1" },
    ],
  }),
  render: () => null,
};

describe("Refresh web plugin host", () => {
  it("S5: delivers successive targets to the same kept-alive main slot", async () => {
    using _scope = pluginTestScope();
    let mountCount = 0;
    const accessEnvironment = vi.mocked(useAccessEnvironment);
    using _environment = { [Symbol.dispose]: () => accessEnvironment.mockRestore() };
    const selectEnvironment = (id: string) => {
      accessEnvironment.mockReturnValue({
        environment: {
          environmentId: EnvironmentId.make(id),
          connection: { phase: "connected" },
        } as NonNullable<ReturnType<typeof useAccessEnvironment>["environment"]>,
        candidates: [],
        label: null,
      });
    };
    selectEnvironment("environment-a");

    function StatefulMainSlot({ pluginId, navigation, openMain }: PluginSlotProps) {
      const [count, setCount] = useState(0);
      const [note, setNote] = useState("");
      useEffect(() => {
        mountCount += 1;
      }, []);
      return (
        <div data-testid={`main-slot-${pluginId}`}>
          <output data-testid="plugin-navigation">
            {navigation && `${navigation.seq} ${navigation.view} ${navigation.params?.ventureId}`}
          </output>
          <button
            type="button"
            onClick={() => void openMain({ view: "space", params: { ventureId: "v2" } })}
          >
            Open second venture
          </button>
          <button type="button" data-testid="plugin-counter" onClick={() => setCount((c) => c + 1)}>
            Count: {count}
          </button>
          <input
            aria-label="Plugin note"
            data-testid="plugin-note-input"
            value={note}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </div>
      );
    }

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.valid",
            title: "Valid Fixture Plugin",
            icon: "puzzle",
            sidebarPinned: true,
            clientUrl: "/api/plugins/fixture.valid/client/client.mjs",
            activationId: "valid-activation",
            slots: ["sidebar", "main", "config"],
            status: "enabled",
          },
        ],
      }),
      importModule: async () => ({
        slots: {
          sidebar: () => <span data-testid="sidebar-badge">v1</span>,
          main: StatefulMainSlot,
          config: () => null,
        },
      }),
    });

    const router = createPluginTestRouter("/");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const sidebarEntry = screen.getByRole("button", { name: "Open plugin Valid Fixture Plugin" });
    await expect.element(sidebarEntry).toBeVisible();
    await expect.element(screen.getByTestId("sidebar-badge")).toHaveTextContent("v1");

    await sidebarEntry.click();

    await expect.element(screen.getByTestId("main-slot-fixture.valid")).toBeVisible();
    expect(router.state.location.pathname).toBe("/plugins/fixture.valid");
    expect(mountCount).toBe(1);

    const counterButton = screen.getByTestId("plugin-counter");
    await counterButton.click();
    await counterButton.click();
    await expect.element(counterButton).toHaveTextContent("Count: 2");

    const noteInput = screen.getByTestId("plugin-note-input");
    await noteInput.fill("keep-alive-state");
    await expect.element(noteInput).toHaveValue("keep-alive-state");

    await act(async () => {
      await router.navigate({ to: "/" });
    });
    await expect.element(screen.getByTestId("home-view")).toBeVisible();

    await act(async () => {
      expect(
        await openPluginMainView("fixture.valid", { view: "space", params: { ventureId: "v1" } }),
      ).toBe(true);
    });
    await expect.element(screen.getByTestId("main-slot-fixture.valid")).toBeVisible();
    await expect.element(screen.getByTestId("plugin-navigation")).toHaveTextContent("1 space v1");
    await screen.getByRole("button", { name: "Open second venture" }).click();
    await expect.element(screen.getByTestId("plugin-navigation")).toHaveTextContent("2 space v2");
    await expect.element(screen.getByTestId("plugin-counter")).toHaveTextContent("Count: 2");
    await expect.element(screen.getByTestId("plugin-note-input")).toHaveValue("keep-alive-state");
    expect(mountCount).toBe(1);

    const previousEntry = getPluginHostSnapshot().plugins[0]!;
    const { openMain: openFromA } = pluginSlotProps(previousEntry);
    await screen.unmount();
    selectEnvironment("environment-b");
    const routerB = createPluginTestRouter();
    await using screenB = await render(<RouterProvider router={routerB} />, { router: false });
    await vi.waitFor(() => expect(getPluginHostSnapshot().plugins[0]?.loadState).toBe("loaded"));
    const current = getPluginHostSnapshot().plugins[0]!;
    expect(current.activationId).toBe(previousEntry.activationId);
    expect(await openFromA({ view: "stale-a" })).toBe(false);
    expect(await pluginSlotProps(previousEntry).openMain()).toBe(false);
    expect(routerB.state.location.pathname).toBe("/");
    expect(getPluginHostSnapshot().plugins[0]?.navigation).toBeUndefined();
    await act(async () => {
      expect(
        await pluginSlotProps(current).openMain({ view: "current-b", params: { ventureId: "b1" } }),
      ).toBe(true);
    });
    await expect
      .element(screenB.getByTestId("plugin-navigation"))
      .toHaveTextContent("1 current-b b1");
  });

  it("S1: registers declared v1 Home widgets and isolates invalid or undeclared contributions", async () => {
    using _scope = pluginTestScope();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const v1 = { contractVersion: HOME_WIDGETS_CONTRACT_VERSION, widgets: [homeWidget] };
    const scenarios = [
      { id: "valid", declared: true, contribution: v1 },
      { id: "undeclared", declared: false, contribution: v1 },
      { id: "wrong-version", declared: true, contribution: { ...v1, contractVersion: 2 } },
      {
        id: "duplicate",
        declared: true,
        contribution: { ...v1, widgets: [homeWidget, homeWidget] },
      },
      {
        id: "missing-render",
        declared: true,
        contribution: { ...v1, widgets: [{ ...homeWidget, render: undefined }] },
      },
    ];
    const legacySlots = [
      { id: "legacy-optional", sidebar: undefined },
      { id: "legacy-invalid", sidebar: "not a component" },
    ];
    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          ...scenarios.map(({ id, declared }) => ({
            pluginId: id,
            title: id,
            clientUrl: `/fixtures/${id}`,
            slots: declared ? ["homeWidgets"] : [],
            status: "enabled" as const,
          })),
          ...legacySlots.map(({ id }) => ({
            pluginId: id,
            title: id,
            clientUrl: `/fixtures/${id}`,
            slots: ["main", "sidebar"],
            status: "enabled" as const,
          })),
        ],
      }),
      importModule: async (url) => {
        const legacy = legacySlots.find(({ id }) => url === `/fixtures/${id}`);
        return {
          slots: legacy
            ? { main: () => null, sidebar: legacy.sidebar }
            : { homeWidgets: scenarios.find(({ id }) => url === `/fixtures/${id}`)?.contribution },
        };
      },
    });

    const router = createPluginTestRouter();
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByTestId("home-view")).toBeVisible();
    await vi.waitFor(() =>
      expect(getPluginHostSnapshot().plugins.map(({ loadState }) => loadState)).toEqual([
        "loaded",
        "loaded",
        "rejected",
        "rejected",
        "rejected",
        "loaded",
        "rejected",
      ]),
    );
    const { plugins, errors } = getPluginHostSnapshot();
    expect(plugins[0]?.module?.slots?.homeWidgets).toEqual(v1);
    expect(plugins[1]?.module?.slots?.homeWidgets).toBeUndefined();
    expect(plugins.find(({ pluginId }) => pluginId === "legacy-optional")?.module?.slots).toEqual({
      main: expect.any(Function),
    });
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "wrong-version",
          message: expect.stringContaining("contractVersion 1"),
        }),
        expect.objectContaining({
          pluginId: "duplicate",
          message: expect.stringContaining('Duplicate "homeWidgets" widget id'),
        }),
        expect.objectContaining({
          pluginId: "missing-render",
          message: expect.stringContaining("load and render functions"),
        }),
        expect.objectContaining({
          pluginId: "legacy-invalid",
          message: expect.stringContaining('"sidebar" export must be a function component'),
        }),
      ]),
    );
    const widgetOnly = plugins[0]!;
    expect(await pluginSlotProps(widgetOnly).openMain()).toBe(false);
    expect(router.state.location.pathname).toBe("/");
    expect(getPluginHostSnapshot().plugins[0]?.navigation).toBeUndefined();
  });

  it("displays plugin configuration and keeps startup and load diagnostics collapsed in Settings", async () => {
    using _scope = pluginTestScope();
    vi.spyOn(console, "error").mockImplementation(() => {});
    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.valid",
            title: "Valid Fixture Plugin",
            clientUrl: "/api/plugins/fixture.valid/client/client.mjs",
            slots: ["sidebar", "main", "config"],
            status: "enabled",
            configSchema: {
              enabledFeature: {
                type: "boolean",
                label: "Enable feature",
                description: "Toggle fixture feature",
                default: true,
              },
              apiEndpoint: {
                type: "string",
                label: "API endpoint",
                default: "https://example.invalid",
              },
              refreshInterval: {
                type: "number",
                label: "Refresh interval",
                default: 30,
              },
              mode: {
                type: "enum",
                label: "Mode",
                options: ["compact", "detailed"],
                default: "compact",
              },
            },
          },
          {
            pluginId: "fixture.broken",
            title: "Broken Startup Plugin",
            slots: [],
            status: "safe_disabled",
            failureStage: "activation",
            lastError: "Plugin activation threw: Boom on startup",
          },
          {
            pluginId: "fixture.incompatible",
            title: "Outdated Plugin",
            slots: [],
            status: "safe_disabled",
            failureStage: "compatibility",
            lastError: "Incompatible Refresh host version 0.2.0; plugin requires ^0.1.0.",
          },
          {
            pluginId: "fixture.load-error",
            title: "Broken Client Plugin",
            clientUrl: "/api/plugins/fixture.load-error/client/client.mjs",
            slots: ["main"],
            status: "enabled",
          },
        ],
      }),
      readConfig: async () => ({}),
      importModule: async (clientUrl) => {
        if (clientUrl.includes("fixture.load-error"))
          throw new Error("Client bundle import failed");
        return {
          slots: {
            sidebar: () => null,
            main: () => null,
            config: () => <div data-testid="custom-config-slot">Custom config panel</div>,
          },
        };
      },
    });

    await using screen = await render(<PluginsSettingsPanel />, { router: "/settings/plugins" });

    await expect.element(screen.getByText("Valid Fixture Plugin")).toBeVisible();
    await expect.element(screen.getByText("Enable feature")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Configure", exact: true }).click();
    await expect.element(screen.getByText("Enable feature")).toBeVisible();
    await expect
      .element(screen.getByLabelText("API endpoint"))
      .toHaveValue("https://example.invalid");
    await expect.element(screen.getByLabelText("Refresh interval")).toHaveValue(30);
    await expect.element(screen.getByText("Mode")).toBeVisible();
    await expect
      .element(screen.getByTestId("custom-config-slot"))
      .toHaveTextContent("Custom config panel");

    await expect.element(screen.getByText("Broken Startup Plugin")).toBeVisible();
    await expect.element(screen.getByText("Paused").first()).toBeVisible();
    await expect.element(screen.getByText("Load error")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Open" })).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("switch", { name: "Enable plugin Outdated Plugin" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("switch", { name: "Enable plugin Valid Fixture Plugin" }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Retry enabling" }).elements()).toHaveLength(2);

    for (const [summary, diagnostic] of [
      [
        "This plugin ran into a problem while starting, so it was paused. Refresh keeps working.",
        "Plugin activation threw: Boom on startup",
      ],
      [
        "This plugin is not compatible with this version of Refresh, so it was paused. Update the plugin, then enable it again.",
        "Incompatible Refresh host version 0.2.0; plugin requires ^0.1.0.",
      ],
      ["Refresh could not load this plugin.", "Client bundle import failed"],
    ] as const) {
      const alert = screen.getByRole("alert").filter({ hasText: summary });
      const details = alert.getByRole("button", { name: "Technical details" });
      await expect.element(alert.getByText(summary)).toBeVisible();
      await expect.element(details).toHaveAttribute("aria-expanded", "false");
      await expect.element(alert.getByText(diagnostic)).not.toBeInTheDocument();
      await details.click();
      await expect.element(alert.getByText(diagnostic)).toBeVisible();
    }
  });

  it("rejects unknown toolbar slot plugins without loading them and records an error", async () => {
    using _scope = pluginTestScope();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const importSpy = vi.fn(async (clientUrl: string) => {
      if (clientUrl.includes("fixture.sneaky")) {
        return {
          slots: {
            toolbar: () => <div>Should not load</div>,
          },
        };
      }
      return { slots: {} };
    });

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.unknown-slot",
            title: "Unknown Slot Fixture Plugin",
            clientUrl: "/api/plugins/fixture.unknown-slot/client/client.mjs",
            slots: ["toolbar"],
            status: "enabled",
          },
          {
            pluginId: "fixture.sneaky",
            title: "Sneaky Toolbar Plugin",
            clientUrl: "/api/plugins/fixture.sneaky/client/client.mjs",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
        ],
      }),
      importModule: importSpy,
    });

    const router = createPluginTestRouter("/settings/plugins");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByText("Unknown Slot Fixture Plugin")).toBeVisible();
    await expect.element(screen.getByText("Sneaky Toolbar Plugin")).toBeVisible();

    const loadErrors = screen.getByRole("alert").filter({
      hasText: "Refresh could not load this plugin.",
    });
    await expect.element(loadErrors.nth(1)).toBeVisible();
    expect(loadErrors.length).toBe(2);
    for (const alert of loadErrors.all()) {
      await alert.getByRole("button", { name: "Technical details" }).click();
      await expect.element(alert.getByText(/Unknown plugin slot.*toolbar/)).toBeVisible();
    }

    expect(importSpy).not.toHaveBeenCalledWith(
      "/api/plugins/fixture.unknown-slot/client/client.mjs",
    );
    expect(
      screen.container.querySelector('[data-plugin-sidebar-entry="fixture.unknown-slot"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-plugin-sidebar-entry="fixture.sneaky"]'),
    ).toBeNull();

    const errors = getPluginHostSnapshot().errors;
    expect(
      errors.some(
        (entry) =>
          entry.pluginId === "fixture.unknown-slot" &&
          entry.stage === "manifest" &&
          entry.message.includes("toolbar"),
      ),
    ).toBe(true);
    expect(
      errors.some(
        (entry) =>
          entry.pluginId === "fixture.sneaky" &&
          entry.stage === "load" &&
          entry.message.includes("toolbar"),
      ),
    ).toBe(true);
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it("isolates main slot render errors inside PluginErrorBoundary", async () => {
    using _scope = pluginTestScope();
    vi.spyOn(console, "error").mockImplementation(() => {});

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.render-throw",
            title: "Render Throw Fixture Plugin",
            clientUrl: "/api/plugins/fixture.render-throw/client/client.mjs",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
        ],
      }),
      importModule: async () => ({
        slots: {
          sidebar: () => null,
          main: () => {
            throw new Error("Simulated main slot render crash");
          },
        },
      }),
    });

    const router = createPluginTestRouter("/plugins/fixture.render-throw");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByText("Plugin render failed")).toBeVisible();
    const details = screen.getByRole("button", { name: "Technical details" });
    await expect.element(details).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(screen.getByText("Simulated main slot render crash"))
      .not.toBeInTheDocument();
    await details.click();
    await expect.element(screen.getByText("Simulated main slot render crash")).toBeVisible();
    expect(
      getPluginHostSnapshot().errors.some(
        (entry) =>
          entry.pluginId === "fixture.render-throw" &&
          entry.stage === "render" &&
          entry.message.includes("Simulated main slot render crash"),
      ),
    ).toBe(true);
  });

  it("S7: hides crashing main-slot plugin from sidebar, fires one global toast, collapses technical error in Settings, and keeps other plugins interactive", async () => {
    using _scope = pluginTestScope();
    vi.spyOn(console, "error").mockImplementation(() => {});

    function HealthyMainSlot() {
      const [clicks, setClicks] = useState(0);
      return (
        <div data-testid="healthy-plugin-main">
          <button
            type="button"
            data-testid="healthy-counter"
            onClick={() => setClicks((c) => c + 1)}
          >
            Healthy clicks: {clicks}
          </button>
        </div>
      );
    }

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.render-throw",
            title: "Render Throw Fixture Plugin",
            clientUrl: "/api/plugins/fixture.render-throw/client/client.mjs",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
          {
            pluginId: "fixture.healthy",
            title: "Healthy Companion Plugin",
            clientUrl: "/api/plugins/fixture.healthy/client/client.mjs",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
          {
            pluginId: "fixture.safe-disabled",
            title: "Safe Disabled Server Plugin",
            slots: ["sidebar", "main"],
            status: "safe_disabled",
            lastError: "Server boot failed: missing capability manifest",
          },
        ],
      }),
      importModule: async (clientUrl) => {
        if (clientUrl.includes("fixture.render-throw")) {
          return {
            slots: {
              sidebar: () => null,
              main: () => {
                throw new Error("Simulated main slot render crash");
              },
            },
          };
        }
        return {
          slots: {
            sidebar: () => <span data-testid="healthy-sidebar-tag">ok</span>,
            main: HealthyMainSlot,
          },
        };
      },
    });

    const router = createPluginTestRouter("/plugins/fixture.render-throw", { withToast: true });
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByText("Plugin render failed")).toBeVisible();

    // Crashed plugin and safe_disabled plugin must not appear in sidebar
    expect(
      screen.container.querySelector('[data-plugin-sidebar-entry="fixture.render-throw"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-plugin-sidebar-entry="fixture.safe-disabled"]'),
    ).toBeNull();

    // Global toast fires once; repeated render errors for the same plugin do not duplicate toasts
    const expectedToastTitle = 'Plugin "Render Throw Fixture Plugin" ran into an error';
    await expect.element(page.getByText(expectedToastTitle)).toBeVisible();
    const initialToastCount = document.querySelectorAll('[data-slot="toast-title"]').length;
    expect(initialToastCount).toBe(2);

    await act(async () => {
      const crashed = getPluginHostSnapshot().plugins.find(
        (entry) => entry.pluginId === "fixture.render-throw",
      );
      if (!crashed) throw new Error("Missing crashing fixture");
      recordPluginRenderError(crashed, new Error("Repeated crash signal"));
    });
    expect(document.querySelectorAll('[data-slot="toast-title"]').length).toBe(2);

    // Sidebar and healthy plugin remain interactive
    const healthyEntry = screen.getByRole("button", {
      name: "Open plugin Healthy Companion Plugin",
    });
    await expect.element(healthyEntry).toBeVisible();
    await healthyEntry.click();
    await expect.element(screen.getByTestId("healthy-plugin-main")).toBeVisible();
    await screen.getByTestId("healthy-counter").click();
    await expect
      .element(screen.getByTestId("healthy-counter"))
      .toHaveTextContent("Healthy clicks: 1");

    await page.getByRole("button", { name: "View in settings" }).first().click();
    expect(router.state.location.pathname).toBe("/settings/plugins");
    await expect.element(screen.getByText("Plugin stopped rendering")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "This plugin ran into a display error and was hidden from the sidebar so Refresh stays usable.",
        ),
      )
      .toBeVisible();

    const renderError = screen.getByRole("alert").filter({ hasText: "Plugin stopped rendering" });
    const details = renderError.getByRole("button", { name: "Technical details" });
    await expect.element(details).toHaveAttribute("aria-expanded", "false");
    await expect.element(renderError.getByText("Repeated crash signal")).not.toBeInTheDocument();
    await details.click();
    await expect.element(renderError.getByText("Repeated crash signal")).toBeVisible();
  });

  it("keeps a crashed sidebar plugin hidden after a fresh load and clears the settings dot only after retry", async () => {
    using _scope = pluginTestScope();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pluginId = "fixture.sidebar-crash";
    let status: PluginStatus = "enabled";
    let crash = true;
    let activationId = "before-retry";
    const configureHost = () =>
      setPluginHostOverridesForTests({
        fetchPlugins: async () => ({
          hostVersion: "0.1.0",
          plugins: [
            {
              pluginId,
              title: "Sidebar crash fixture",
              sidebarPinned: true,
              slots: ["sidebar"],
              status,
              ...(status === "enabled"
                ? { activationId, clientUrl: "/fixture/client.mjs" }
                : { failureStage: "render", lastError: "Sidebar crash" }),
            },
          ],
        }),
        importModule: async () => ({
          slots: {
            sidebar: () => {
              if (crash) throw new Error("Sidebar crash");
              return <span>Sidebar fixture recovered</span>;
            },
          },
        }),
        reportRenderFailure: async (id, failure) => {
          expect(id).toBe(pluginId);
          expect(failure).toEqual({ activationId, message: "Sidebar crash" });
          status = "safe_disabled";
        },
        performAction: async (id, action) => {
          expect(id).toBe(pluginId);
          expect(action).toBe("enable");
          expect(status).toBe("safe_disabled");
          status = "enabled";
          activationId = "after-retry";
        },
      });
    configureHost();
    const mount = () =>
      render(
        <RouterProvider
          router={createPluginTestRouter("/settings/plugins", { withSettingsNav: true })}
        />,
        { router: false },
      );
    const sidebarEntry = page.getByRole("button", { name: "Open plugin Sidebar crash fixture" });
    await using first = await mount();
    await expect.element(first.getByText("Plugin stopped rendering")).toBeVisible();
    await expect.element(first.getByText("Plugin issues")).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(getPluginHostSnapshot().plugins[0]?.status).toBe("safe_disabled"),
    );
    await first.unmount();
    resetPluginHostForTests();
    configureHost();

    await using second = await mount();
    await expect.element(second.getByText("Plugin stopped rendering")).toBeVisible();
    await expect.element(sidebarEntry).not.toBeInTheDocument();
    await expect.element(second.getByText("Plugin issues")).toBeInTheDocument();
    await second.getByRole("button", { name: "Reload", exact: true }).click();
    await expect.element(second.getByText("Plugin stopped rendering")).toBeVisible();
    await expect.element(second.getByText("Plugin issues")).toBeInTheDocument();
    await expect
      .element(second.getByRole("switch", { name: "Enable plugin Sidebar crash fixture" }))
      .not.toBeInTheDocument();
    crash = false;
    await second.getByRole("button", { name: "Retry enabling" }).click();
    await expect.element(second.getByText("Sidebar fixture recovered")).toBeVisible();
    await expect.element(sidebarEntry).toBeVisible();
    await expect.element(second.getByText("Plugin issues")).not.toBeInTheDocument();
  });

  it("R3: diagnoses widget faults while keeping plugin configuration and navigation available", async () => {
    using _scope = pluginTestScope();
    const pluginId = "fixture.widget-error";
    let status: PluginStatus = "enabled";
    let activationId = "before-toggle";
    let catalogUnavailable = false;
    const writeConfig = vi.fn(async () => {});
    const reportRenderFailure = vi.fn(async () => {});
    const main = () => <div>Widget plugin main content</div>;
    const catalog = () => ({
      hostVersion: "0.1.0",
      plugins: [
        {
          pluginId,
          title: "Widget fixture",
          slots: ["sidebar", "main", "homeWidgets"],
          status,
          activationId,
          clientUrl: "/fixture/client.mjs",
          configSchema: { notify: { type: "boolean" as const, label: "Deliver alerts" } },
        },
      ],
    });
    setPluginHostOverridesForTests({
      fetchPlugins: async () => {
        if (catalogUnavailable) throw new Error("Catalog unavailable");
        return catalog();
      },
      importModule: async () => ({
        slots: {
          main,
          homeWidgets: { contractVersion: HOME_WIDGETS_CONTRACT_VERSION, widgets: [homeWidget] },
        },
      }),
      readConfig: async () => ({ notify: false }),
      writeConfig,
      reportRenderFailure,
      performAction: async (id, action) => {
        expect(id).toBe(pluginId);
        status = action === "enable" ? "enabled" : "disabled";
        if (status === "enabled") activationId = "after-toggle";
      },
    });
    const router = createPluginTestRouter("/settings/plugins", {
      withToast: true,
      withSettingsNav: true,
    });
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const toggle = screen.getByRole("switch", { name: "Enable plugin Widget fixture" });
    const issues = screen.getByText("Plugin issues");
    const getPlugin = () => getPluginHostSnapshot().plugins[0]!;
    const failure = {
      widgetId: homeWidget.id,
      widgetTitle: homeWidget.title,
      stage: "refresh" as const,
      message: "Site check timed out",
    };
    const diagnostic = screen.getByRole("listitem").filter({ hasText: failure.message });

    await expect.element(toggle).toBeChecked();
    await vi.waitFor(() => expect(getPlugin().loadState).toBe("loaded"));
    const firstActivation = getPlugin();
    const { openMain: openBeforeToggle } = pluginSlotProps(firstActivation);
    await act(async () => {
      recordPluginWidgetError(firstActivation, { ...failure, message: "Initial check failed" });
      recordPluginWidgetError(firstActivation, failure);
    });
    await expect.element(issues).toBeInTheDocument();
    await expect.element(diagnostic.getByText(homeWidget.title)).toBeVisible();
    await expect.element(diagnostic.getByText("Refresh failed.")).toBeVisible();
    expect(getPlugin().widgetErrors).toEqual([{ ...failure, timestamp: expect.any(Number) }]);
    expect(document.querySelectorAll('[data-slot="toast-title"]')).toHaveLength(1);
    expect(reportRenderFailure).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Configure", exact: true }).click();
    await screen.getByRole("switch", { name: "Deliver alerts" }).click();
    await expect.element(screen.getByText("Configuration saved.")).toBeVisible();
    expect(writeConfig).toHaveBeenCalledWith(pluginId, { notify: true });

    await act(async () => {
      clearPluginWidgetError(pluginId, homeWidget.id);
    });
    await expect.element(diagnostic).not.toBeInTheDocument();
    await expect.element(issues).not.toBeInTheDocument();
    await act(async () => {
      recordPluginWidgetError(firstActivation, failure);
      await reloadPlugins(catalog());
    });
    await expect.element(diagnostic).toBeVisible();
    expect(document.querySelectorAll('[data-slot="toast-title"]')).toHaveLength(1);

    await act(() => reloadPlugins());
    await expect.element(diagnostic).toBeVisible();
    const reload = screen.getByRole("button", { name: "Reload", exact: true });
    catalogUnavailable = true;
    await reload.click();
    await expect.element(screen.getByText("Could not load plugins", { exact: true })).toBeVisible();
    await expect.element(issues).toBeInTheDocument();
    catalogUnavailable = false;
    await reload.click();
    await expect.element(issues).not.toBeInTheDocument();
    await expect.element(diagnostic).not.toBeInTheDocument();
    await vi.waitFor(() => expect(getPlugin().loadState).toBe("loaded"));
    expect(getPlugin().activationId).toBe(firstActivation.activationId);
    await act(async () => {
      recordPluginWidgetError(getPlugin(), failure);
    });
    await expect.element(diagnostic).toBeVisible();
    expect(document.querySelectorAll('[data-slot="toast-title"]')).toHaveLength(1);

    await expect
      .element(screen.getByRole("button", { name: "Open plugin Widget fixture" }))
      .toBeVisible();
    await act(async () => {
      expect(await openPluginMainView(pluginId, { view: "status" })).toBe(true);
    });
    await expect.element(screen.getByText("Widget plugin main content")).toBeVisible();
    expect(getPlugin().navigation).toEqual({ seq: 1, view: "status" });
    await screen.getByRole("button", { name: "Plugin settings" }).click();

    await toggle.click();
    await expect.element(screen.getByText("Disabled", { exact: true })).toBeVisible();
    await expect.element(toggle).not.toBeChecked();
    expect(getPlugin().widgetErrors).toBeUndefined();
    expect(getPlugin().navigation).toBeUndefined();
    expect(await openPluginMainView(pluginId)).toBe(false);
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    await vi.waitFor(() => expect(getPlugin().module?.slots?.homeWidgets?.widgets).toHaveLength(1));
    expect(getPlugin().activationId).toBe("after-toggle");
    expect(getPlugin().widgetErrors).toBeUndefined();
    expect(getPlugin().navigation).toBeUndefined();
    expect(await openBeforeToggle({ view: "stale-activation" })).toBe(false);
    expect(router.state.location.pathname).toBe("/settings/plugins");
    expect(getPlugin().navigation).toBeUndefined();
    await act(async () => {
      recordPluginWidgetError(firstActivation, failure);
    });
    expect(getPlugin().widgetErrors).toBeUndefined();
    await act(async () => {
      recordPluginWidgetError(getPlugin(), failure);
    });
    expect(document.querySelectorAll('[data-slot="toast-title"]')).toHaveLength(2);
    expect(reportRenderFailure).not.toHaveBeenCalled();
  });

  it("S10: opens known and side-chat threads from a plugin main slot and toasts on deleted or missing threads", async () => {
    using _scope = pluginTestScope();
    useRightPanelStore.setState(useRightPanelStore.getInitialState());

    const environmentId = EnvironmentId.make("env-plugin");
    const knownThreadId = ThreadId.make("thread-known");
    const sideChatThreadId = ThreadId.make("thread-side-chat");
    const deletedThreadId = ThreadId.make("thread-deleted");
    const missingThreadId = ThreadId.make("thread-missing");
    const results: Array<{ readonly threadId: string; readonly opened: boolean }> = [];

    const shells = new Map<
      string,
      {
        readonly deletedAt: string | null;
        readonly lineage: {
          readonly sideChat: boolean;
          readonly parentThreadId: ThreadId | null;
        };
      }
    >([
      [
        knownThreadId,
        {
          deletedAt: null,
          lineage: { sideChat: false, parentThreadId: null },
        },
      ],
      [
        sideChatThreadId,
        {
          deletedAt: null,
          lineage: { sideChat: true, parentThreadId: knownThreadId },
        },
      ],
      [
        deletedThreadId,
        {
          deletedAt: "2026-12-09T00:00:00.000Z",
          lineage: { sideChat: false, parentThreadId: null },
        },
      ],
    ]);

    function OpenThreadMainSlot({ openThread }: PluginSlotProps) {
      const trigger = (threadId: string) => {
        void openThread(threadId).then((opened) => {
          results.push({ threadId, opened });
        });
      };
      return (
        <div
          data-testid="open-thread-main-slot"
          className="flex flex-col items-start gap-2 p-6 pt-40"
        >
          <button
            type="button"
            data-testid="open-known-thread"
            onClick={() => trigger(knownThreadId)}
          >
            Open known thread
          </button>
          <button
            type="button"
            data-testid="open-side-chat-thread"
            onClick={() => trigger(sideChatThreadId)}
          >
            Open side chat thread
          </button>
          <button
            type="button"
            data-testid="open-deleted-thread"
            onClick={() => trigger(deletedThreadId)}
          >
            Open deleted thread
          </button>
          <button
            type="button"
            data-testid="open-missing-thread"
            onClick={() => trigger(missingThreadId)}
          >
            Open missing thread
          </button>
        </div>
      );
    }

    setPluginHostOverridesForTests({
      environmentId,
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.open-thread",
            title: "Open Thread Fixture Plugin",
            clientUrl: "/api/plugins/fixture.open-thread/client/client.mjs",
            slots: ["main"],
            status: "enabled",
          },
        ],
      }),
      importModule: async () => ({
        slots: {
          main: OpenThreadMainSlot,
        },
      }),
      readThreadShell: (ref) =>
        ref.environmentId === environmentId ? ((shells.get(ref.threadId) ?? null) as never) : null,
    });

    const router = createPluginTestRouter("/plugins/fixture.open-thread", { withToast: true });
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByTestId("open-thread-main-slot")).toBeVisible();

    await screen.getByTestId("open-deleted-thread").click();
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results[0]).toEqual({ threadId: deletedThreadId, opened: false });
    expect(router.state.location.pathname).toBe("/plugins/fixture.open-thread");
    await expect.element(page.getByText("Thread does not exist or has been deleted")).toBeVisible();

    await screen.getByTestId("open-missing-thread").click();
    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results[1]).toEqual({ threadId: missingThreadId, opened: false });
    expect(router.state.location.pathname).toBe("/plugins/fixture.open-thread");

    await screen.getByTestId("open-known-thread").click();
    await vi.waitFor(() => expect(results).toHaveLength(3));
    expect(results[2]).toEqual({ threadId: knownThreadId, opened: true });
    expect(router.state.location.pathname).toBe(`/${environmentId}/${knownThreadId}`);
    await expect
      .element(screen.getByTestId("native-thread-view"))
      .toHaveTextContent(`${environmentId}/${knownThreadId}`);

    await act(async () => {
      await router.navigate({
        to: "/plugins/$pluginId",
        params: { pluginId: "fixture.open-thread" },
      });
    });
    await expect.element(screen.getByTestId("open-thread-main-slot")).toBeVisible();

    await screen.getByTestId("open-side-chat-thread").click();
    await vi.waitFor(() => expect(results).toHaveLength(4));
    expect(results[3]).toEqual({ threadId: sideChatThreadId, opened: true });
    expect(router.state.location.pathname).toBe(`/${environmentId}/${knownThreadId}`);
    expect(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        scopeThreadRef(environmentId, knownThreadId),
      )?.id,
    ).toBe(`thread:${sideChatThreadId}`);
    useRightPanelStore.setState(useRightPanelStore.getInitialState());
  });

  it("places unpinned plugins in the Priority+ utility footer and lets users override pinning", async () => {
    using _scope = pluginTestScope();

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.pinned",
            title: "Pinned Ops",
            icon: "chart",
            sidebarPinned: true,
            slots: ["sidebar", "main"],
            status: "enabled",
          },
          {
            pluginId: "fixture.one",
            title: "Plugin One",
            icon: "layers",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
          {
            pluginId: "fixture.two",
            title: "Plugin Two",
            icon: "shield",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
          {
            pluginId: "fixture.three",
            title: "Plugin Three",
            icon: "rocket",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
          {
            pluginId: "fixture.four",
            title: "Plugin Four",
            icon: "clock",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
        ],
      }),
    });

    const router = createPluginTestRouter("/", { sidebarWidth: 232 });
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect
      .element(screen.getByRole("button", { name: "Open plugin Pinned Ops" }))
      .toBeVisible();
    const topSection = screen.container.querySelector('[data-sidebar-plugins="true"]');
    expect(topSection).not.toBeNull();
    expect(topSection?.querySelectorAll("[data-plugin-sidebar-entry]").length).toBe(1);

    const overflowTrigger = screen.container.querySelector('[data-plugin-utility-overflow="true"]');
    expect(overflowTrigger).not.toBeNull();

    const pinnedEntryButton = screen.container.querySelector<HTMLButtonElement>(
      '[data-plugin-sidebar-entry="fixture.pinned"]',
    );
    const unpinButton = screen.container.querySelector<HTMLButtonElement>(
      '[data-plugin-unpin="fixture.pinned"]',
    );
    expect(pinnedEntryButton).not.toBeNull();
    expect(unpinButton).not.toBeNull();
    const pinnedEntryRect = pinnedEntryButton!.getBoundingClientRect();
    const unpinRect = unpinButton!.getBoundingClientRect();
    expect(unpinRect.width).toBeGreaterThanOrEqual(24);
    expect(unpinRect.height).toBeGreaterThanOrEqual(24);
    expect(pinnedEntryRect.right).toBeLessThanOrEqual(unpinRect.left + 0.5);

    await screen.getByRole("button", { name: "Unpin plugin Pinned Ops" }).click();
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-sidebar-plugins="true"]')).toBeNull(),
    );
    expect(router.state.location.pathname).toBe("/");

    const updatedOverflow = screen.container.querySelector<HTMLElement>(
      '[data-plugin-utility-overflow="true"]',
    );
    expect(updatedOverflow).not.toBeNull();
    await act(async () => {
      updatedOverflow!.click();
    });

    const pinButton = page.getByRole("button", { name: "Pin plugin Plugin Four" });
    await expect.element(pinButton).toBeVisible();
    await vi.waitFor(() => {
      const overflowEntryEl = document.querySelector<HTMLButtonElement>(
        '[data-plugin-utility-popover="true"] [data-plugin-sidebar-entry="fixture.four"]',
      );
      const pinButtonEl = document.querySelector<HTMLButtonElement>(
        '[data-plugin-utility-popover="true"] [data-plugin-pin="fixture.four"]',
      );
      expect(overflowEntryEl).not.toBeNull();
      expect(pinButtonEl).not.toBeNull();
      const overflowEntryRect = overflowEntryEl!.getBoundingClientRect();
      const pinRect = pinButtonEl!.getBoundingClientRect();
      expect(pinRect.width).toBeGreaterThanOrEqual(24);
      expect(pinRect.height).toBeGreaterThanOrEqual(24);
      expect(overflowEntryRect.right).toBeLessThanOrEqual(pinRect.left + 0.5);
    });
    await pinButton.click();

    await expect
      .element(screen.getByRole("button", { name: "Open plugin Plugin Four" }))
      .toBeVisible();
    expect(
      screen.container
        .querySelector('[data-sidebar-plugins="true"]')
        ?.querySelector('[data-plugin-sidebar-entry="fixture.four"]'),
    ).not.toBeNull();
  });

  it("pins inline utility plugins via keyboard context menu and PluginsSettingsPanel toggle", async () => {
    using _scope = pluginTestScope();

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: [
          {
            pluginId: "fixture.inline",
            title: "Inline Plugin",
            icon: "layers",
            slots: ["sidebar", "main"],
            status: "enabled",
          },
          {
            pluginId: "fixture.disabled",
            title: "Disabled Plugin",
            icon: "shield",
            slots: ["sidebar", "main"],
            status: "disabled",
          },
          {
            pluginId: "fixture.unhealthy",
            title: "Paused Plugin",
            icon: "clock",
            slots: ["sidebar", "main"],
            status: "safe_disabled",
          },
          {
            pluginId: "fixture.nosidebar",
            title: "Main Only Plugin",
            icon: "rocket",
            slots: ["main"],
            status: "enabled",
          },
        ],
      }),
    });

    const router = createPluginTestRouter("/settings/plugins", { sidebarWidth: 260 });
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const inlineButton = screen.getByRole("button", { name: "Open plugin Inline Plugin" });
    await expect.element(inlineButton).toBeVisible();
    await expect
      .element(inlineButton)
      .toHaveAttribute("aria-keyshortcuts", "Shift+F10 ContextMenu");

    const inlineEl = inlineButton.element() as HTMLElement;
    inlineEl.focus();
    expect(document.activeElement).toBe(inlineEl);

    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    const pinMenuItem = page.getByRole("menuitem", { name: "Pin to top" });
    await expect.element(pinMenuItem).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(pinMenuItem).not.toBeInTheDocument();
    await vi.waitFor(() => expect(document.activeElement).toBe(inlineEl));

    await userEvent.keyboard("{ContextMenu}");
    await expect.element(pinMenuItem).toBeVisible();

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector(
          '[data-sidebar-plugins="true"] [data-plugin-sidebar-entry="fixture.inline"]',
        ),
      ).not.toBeNull(),
    );

    const settingsPinToggle = screen.getByRole("button", {
      name: "Pin to sidebar: Inline Plugin",
    });
    await expect.element(settingsPinToggle).toBeVisible();
    await expect.element(settingsPinToggle).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(settingsPinToggle)
      .toHaveAttribute("data-plugin-settings-pin", "fixture.inline");

    expect(
      screen.container.querySelector('[data-plugin-settings-pin="fixture.disabled"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-plugin-settings-pin="fixture.unhealthy"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-plugin-settings-pin="fixture.nosidebar"]'),
    ).toBeNull();

    (settingsPinToggle.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(settingsPinToggle).toHaveAttribute("aria-pressed", "false");
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-sidebar-plugins="true"]')).toBeNull(),
    );

    await userEvent.keyboard(" ");
    await expect.element(settingsPinToggle).toHaveAttribute("aria-pressed", "true");
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector(
          '[data-sidebar-plugins="true"] [data-plugin-sidebar-entry="fixture.inline"]',
        ),
      ).not.toBeNull(),
    );
  });

  it("opens PluginInstallDialog from empty state and installs a plugin without manual reload", async () => {
    using _scope = pluginTestScope();
    let installed = false;
    const installCalls: Array<{
      readonly spec: string;
      readonly link?: boolean;
      readonly acceptRisk?: boolean;
    }> = [];

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: installed
          ? [
              {
                pluginId: "fixture.installed",
                title: "Installed Plugin",
                slots: ["sidebar", "main"],
                status: "enabled",
              },
            ]
          : [],
      }),
      installPlugin: async (request) => {
        installCalls.push(request);
        installed = true;
        return {
          plugin: {
            id: "fixture.installed",
            packageName: "@refresh-fixtures/installed",
            title: "Installed Plugin",
            version: "1.0.0",
            source: { kind: "npm", spec: request.spec },
            status: "enabled",
          },
        };
      },
    });

    const router = createPluginTestRouter("/settings/plugins");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByText("No plugins installed.")).toBeVisible();
    const emptyTrigger = screen.container.querySelector<HTMLButtonElement>(
      '[data-plugin-install-trigger="empty"]',
    );
    expect(emptyTrigger).not.toBeNull();
    await act(async () => {
      emptyTrigger!.click();
    });

    const specInput = page.getByLabelText("Plugin source");
    await expect.element(specInput).toBeVisible();
    // Browse folder is hidden in plain web browsers without desktopBridge.
    expect(document.body.textContent).not.toContain("Browse folder");

    await specInput.fill("@refresh-fixtures/installed");
    await page.getByRole("button", { name: "Install", exact: true }).click();

    await expect.element(screen.getByText("Installed Plugin")).toBeVisible();
    expect(installCalls).toEqual([{ spec: "@refresh-fixtures/installed" }]);
    await expect.element(specInput).not.toBeInTheDocument();
  });

  it("handles incompatibility retry, inline errors, duplicate submits, and desktop Browse folder", async () => {
    using _scope = pluginTestScope();
    const previousBridge = window.desktopBridge;
    const pickFolder = vi.fn(async () => "/tmp/local-plugin");
    window.desktopBridge = {
      ...previousBridge,
      pickFolder,
    } as NonNullable<typeof window.desktopBridge>;
    using _restoreBridge = {
      [Symbol.dispose]() {
        if (previousBridge === undefined) {
          delete window.desktopBridge;
        } else {
          window.desktopBridge = previousBridge;
        }
      },
    };

    let installed = false;
    let releasePending: (() => void) | undefined;
    const calls: Array<{
      readonly spec: string;
      readonly link?: boolean;
      readonly acceptRisk?: boolean;
    }> = [];

    setPluginHostOverridesForTests({
      fetchPlugins: async () => ({
        hostVersion: "0.1.15",
        plugins: installed
          ? [
              {
                pluginId: "fixture.local",
                title: "Local Plugin",
                slots: ["main"],
                status: "enabled",
              },
            ]
          : [],
      }),
      installPlugin: async (request) => {
        calls.push(request);
        if (request.spec === "bad/spec") {
          await new Promise<void>((resolve) => {
            releasePending = resolve;
          });
          throw new PluginInstallError({
            detail: "Could not resolve plugin source.",
            code: "invalid_source",
            status: 400,
          });
        }
        if (!request.acceptRisk) {
          throw new PluginInstallError({
            detail: "Incompatible Refresh host version 0.1.15; plugin requires ^9.0.0.",
            code: "incompatible_host_version",
            incompatible: true,
            status: 409,
          });
        }
        installed = true;
        return {
          plugin: {
            id: "fixture.local",
            packageName: "@refresh-fixtures/local",
            title: "Local Plugin",
            version: "0.1.0",
            source: { kind: "local", path: request.spec, link: request.link === true },
            status: "enabled",
            acceptedRisk: true,
          },
        };
      },
    });

    const router = createPluginTestRouter("/settings/plugins");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const headerTrigger = screen.container.querySelector<HTMLButtonElement>(
      '[data-plugin-install-trigger="header"]',
    );
    expect(headerTrigger).not.toBeNull();
    await act(async () => {
      headerTrigger!.click();
    });

    const specInput = page.getByLabelText("Plugin source");
    await expect.element(specInput).toBeVisible();

    // Test invalid source error and duplicate submit guard.
    await specInput.fill("bad/spec");
    const installButton = page.getByRole("button", { name: "Install", exact: true });
    await installButton.click();
    await expect.element(page.getByText("Installing…")).toBeVisible();
    expect(calls).toHaveLength(1);
    releasePending?.();
    await expect.element(page.getByText("Could not resolve plugin source.")).toBeVisible();

    // Test desktop Browse folder + Link local directory + incompatibility retry.
    const browseButton = page.getByRole("button", { name: "Browse folder" });
    await expect.element(browseButton).toBeVisible();
    await browseButton.click();
    expect(pickFolder).toHaveBeenCalledTimes(1);
    await expect.element(specInput).toHaveValue("/tmp/local-plugin");

    await page.getByRole("switch", { name: "Link local directory" }).click();
    await page.getByRole("button", { name: "Install", exact: true }).click();

    await expect.element(page.getByText("Incompatible Refresh host version")).toBeVisible();
    await expect
      .element(page.getByText("Incompatible Refresh host version 0.1.15; plugin requires ^9.0.0."))
      .toBeVisible();

    await page.getByRole("button", { name: "Install anyway" }).click();
    await expect.element(screen.getByText("Local Plugin")).toBeVisible();
    expect(calls).toEqual([
      { spec: "bad/spec" },
      { spec: "/tmp/local-plugin", link: true },
      { spec: "/tmp/local-plugin", link: true, acceptRisk: true },
    ]);
  });

  it("enforces central motion policy, lazy kubai-icons controllers, and picker tab semantics", async () => {
    using _scope = pluginTestScope();
    __resetClientSettingsPersistenceForTests();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, animatePluginIcons: true });
    using _settingsCleanup = {
      [Symbol.dispose]() {
        __resetClientSettingsPersistenceForTests();
      },
    };

    const originalMatchMedia = window.matchMedia.bind(window);
    let reducedMotion = false;
    const reducedMotionListeners = new Set<(event: MediaQueryListEvent) => void>();
    const setReducedMotion = (next: boolean) => {
      reducedMotion = next;
      const event = {
        matches: next,
        media: "(prefers-reduced-motion: reduce)",
      } as MediaQueryListEvent;
      for (const listener of Array.from(reducedMotionListeners)) {
        listener(event);
      }
    };
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      if (query !== "(prefers-reduced-motion: reduce)") {
        return originalMatchMedia(query);
      }
      return {
        get matches() {
          return reducedMotion;
        },
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
          if (typeof listener === "function") {
            reducedMotionListeners.add(listener as (event: MediaQueryListEvent) => void);
          }
        },
        removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
          if (typeof listener === "function") {
            reducedMotionListeners.delete(listener as (event: MediaQueryListEvent) => void);
          }
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    });

    const animateSpy = vi.mocked(kubaiIcons.animate);
    animateSpy.mockClear();

    let resolveSuggestions!: (value: PluginIconSuggestResponse) => void;
    setPluginHostOverridesForTests({
      suggestIcon: () =>
        new Promise((resolve) => {
          resolveSuggestions = resolve;
        }),
    });

    await using _screen = await render(
      <PluginIconPickerDialog
        plugin={{
          pluginId: "fixture.icon-picker",
          title: "Icon Picker Fixture",
          icon: "kubai:duotone:puzzle",
        }}
        onClose={() => {}}
      />,
    );

    const tablist = page.getByRole("tablist", { name: "Icon type" });
    await expect.element(tablist).toBeVisible();
    const kubaiTab = page.getByRole("tab", { name: "Kubai" });
    const lucideTab = page.getByRole("tab", { name: "Lucide" });
    const emojiTab = page.getByRole("tab", { name: "Emoji" });
    await expect.element(kubaiTab).toHaveAttribute("aria-selected", "true");
    await expect.element(kubaiTab).toHaveAttribute("aria-controls");
    const tabpanel = page.getByRole("tabpanel");
    await expect.element(tabpanel).toBeVisible();

    const styleGroup = page.getByRole("group", { name: "Kubai icon style" });
    await expect.element(styleGroup).toBeVisible();

    // Wait for Kubai SVGs to mount in the grid, then verify zero controllers were created eagerly.
    const firstGridOption = tabpanel.getByRole("button").first();
    await expect.element(firstGridOption).toBeVisible();
    await vi.waitFor(
      () => {
        expect(firstGridOption.element().querySelector("span > svg")).not.toBeNull();
      },
      { timeout: 10_000 },
    );
    expect(animateSpy).toHaveBeenCalledTimes(0);

    // Switching styles must not create controllers eagerly either.
    await styleGroup.getByRole("button", { name: "Line" }).click();
    await vi.waitFor(
      () => {
        expect(firstGridOption.element().querySelector("span > svg")).not.toBeNull();
      },
      { timeout: 10_000 },
    );
    await styleGroup.getByRole("button", { name: "Layered" }).click();
    await vi.waitFor(
      () => {
        expect(firstGridOption.element().querySelector("span > svg")).not.toBeNull();
      },
      { timeout: 10_000 },
    );
    expect(animateSpy).toHaveBeenCalledTimes(0);

    // Focusing an icon lazily creates one controller; live OS reduced motion destroys it.
    (firstGridOption.element() as HTMLElement).focus();
    expect(animateSpy).toHaveBeenCalledTimes(1);
    const createdController = animateSpy.mock.results[0]?.value as kubaiIcons.KubaiController;
    const destroySpy = vi.spyOn(createdController, "destroy");
    expect(destroySpy).toHaveBeenCalledTimes(0);

    // Trigger Smart match while in-flight to verify spinner classes and reduced-motion pause.
    await page.getByRole("button", { name: "Smart match" }).click();
    await vi.waitFor(() => {
      const spinnerSvg = document.querySelector("svg.motion-safe\\:visible-animate-spin");
      expect(spinnerSvg).not.toBeNull();
      expect(spinnerSvg?.getAttribute("aria-hidden")).toBe("true");
    });

    await act(async () => {
      setReducedMotion(true);
    });
    await vi.waitFor(() => {
      expect(destroySpy).toHaveBeenCalledTimes(1);
    });

    // Hovering or focusing while reduced motion is active must not create new controllers.
    firstGridOption.element().dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    expect(animateSpy).toHaveBeenCalledTimes(1);

    // Resolve Smart match and verify recommended chips include focus-visible ring classes.
    await act(async () => {
      resolveSuggestions({
        pluginId: "fixture.icon-picker",
        method: "local",
        suggestions: [{ icon: "kubai:duotone:rocket", name: "rocket", category: "development" }],
      });
    });
    const recommendedChip = page.getByRole("button", { name: "Rocket" }).first();
    await expect.element(recommendedChip).toBeVisible();
    expect(recommendedChip.element().className).toContain(
      "outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    );

    // Re-enable OS motion, then disable ClientSettings.animatePluginIcons: all picker icons stay static.
    await act(async () => {
      setReducedMotion(false);
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, animatePluginIcons: false });
    });
    recommendedChip.element().dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    firstGridOption.element().dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    expect(animateSpy).toHaveBeenCalledTimes(1);

    // Keyboard arrow navigation switches between Kubai, Lucide, and Emoji tabs.
    (kubaiTab.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(lucideTab).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByPlaceholder("Search Lucide icons…")).toBeVisible();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(emojiTab).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByPlaceholder("Type or paste an emoji…")).toBeVisible();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(lucideTab).toHaveAttribute("aria-selected", "true");

    // Explicit animated={false} and trigger="none" overrides stay static even when motion is enabled.
    await act(async () => {
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, animatePluginIcons: true });
    });
    const duotoneStyle: KubaiPluginIconStyle = "duotone";
    await using overrideScreen = await render(
      <div>
        <button type="button" data-testid="static-animated-false">
          <KubaiPluginIcon style={duotoneStyle} name="puzzle" animated={false} trigger="parent" />
        </button>
        <button type="button" data-testid="static-trigger-none">
          <KubaiPluginIcon style={duotoneStyle} name="puzzle" trigger="none" />
        </button>
      </div>,
    );
    await vi.waitFor(() => {
      expect(
        overrideScreen.getByTestId("static-animated-false").element().querySelector("svg"),
      ).not.toBeNull();
      expect(
        overrideScreen.getByTestId("static-trigger-none").element().querySelector("svg"),
      ).not.toBeNull();
    });
    overrideScreen
      .getByTestId("static-animated-false")
      .element()
      .dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    overrideScreen
      .getByTestId("static-trigger-none")
      .element()
      .dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    expect(animateSpy).toHaveBeenCalledTimes(1);
  });
});

it("shows the Refresh bundle ID, URL protocols and CLI in About", async () => {
  await using screen = await render(<AboutSettingsNotice />);
  await expect.element(screen.getByText("Bundle ID", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("app.refresh-agents.desktop", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("URL protocol", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("refresh://", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("refresh-dev://", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("CLI", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("refresh", { exact: true })).toBeVisible();
});
