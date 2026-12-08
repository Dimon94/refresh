import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { SidebarProvider } from "../components/ui/sidebar";
import { ToastProvider } from "../components/ui/toast";
import { act, render } from "../../test/render";
import { resetPluginKeepAliveForTests } from "./keepAlive";
import { PluginMainPage } from "./PluginMainPage";
import {
  getPluginHostSnapshot,
  recordPluginRenderError,
  resetPluginHostForTests,
  setPluginHostOverridesForTests,
} from "./pluginHostStore";
import { PluginsSettingsPanel } from "./PluginsSettingsPanel";
import { SidebarPluginsSection } from "./SidebarPluginsSection";

function createPluginTestRouter(initialPath = "/", { withToast = false } = {}) {
  const rootRoute = createRootRoute({
    component: function RootLayout() {
      const content = (
        <SidebarProvider>
          <div className="flex h-dvh w-full">
            <aside className="w-60 shrink-0">
              <SidebarPluginsSection />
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
    component: PluginsSettingsPanel,
  });

  const routeTree = rootRoute.addChildren([indexRoute, pluginMainRoute, settingsPluginsRoute]);
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

function pluginTestScope(): Disposable {
  resetPluginKeepAliveForTests();
  resetPluginHostForTests();
  return {
    [Symbol.dispose]() {
      resetPluginKeepAliveForTests();
      resetPluginHostForTests();
      vi.restoreAllMocks();
    },
  };
}

describe("Refresh web plugin host", () => {
  it("renders a sidebar entry, navigates to the plugin main page, and keeps state alive across navigation", async () => {
    using _scope = pluginTestScope();
    let mountCount = 0;

    function StatefulMainSlot({ pluginId }: { readonly pluginId: string }) {
      const [count, setCount] = useState(0);
      const [note, setNote] = useState("");
      useEffect(() => {
        mountCount += 1;
      }, []);
      return (
        <div data-testid={`main-slot-${pluginId}`}>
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
            clientUrl: "/api/plugins/fixture.valid/client/client.mjs",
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

    await sidebarEntry.click();
    await expect.element(screen.getByTestId("main-slot-fixture.valid")).toBeVisible();
    await expect.element(screen.getByTestId("plugin-counter")).toHaveTextContent("Count: 2");
    await expect.element(screen.getByTestId("plugin-note-input")).toHaveValue("keep-alive-state");
    expect(mountCount).toBe(1);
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
            lastError: "Plugin activation threw: Boom on startup",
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
    await expect.element(screen.getByText("Safe disabled")).toBeVisible();
    await expect.element(screen.getByText("Load error")).toBeVisible();

    for (const [summary, diagnostic] of [
      ["Disabled in safe mode", "Plugin activation threw: Boom on startup"],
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
      recordPluginRenderError("fixture.render-throw", new Error("Repeated crash signal"));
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
});
