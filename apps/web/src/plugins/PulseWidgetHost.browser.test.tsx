import { createContext, use, useState } from "react";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { expect, it, vi } from "vite-plus/test";
import { HOME_WIDGETS_CONTRACT_VERSION } from "@t3tools/contracts";

import { act, fakeTimers, render } from "../../test/render";
import { HomePulseContainer } from "../bots/HomePulseCardShell";
import { usePluginPulseCards } from "./PulseWidgetHost";
import {
  clearPluginWidgetError,
  pluginSlotProps,
  recordPluginWidgetError,
  usePluginHostSnapshot,
} from "./pluginHostStore";
import type {
  LoadedPluginEntry,
  PluginHomeWidgetDefinition,
  PluginHomeWidgetRenderProps,
  PluginHomeWidgetSnapshot,
} from "./types";

vi.mock("./pluginHostStore", () => ({
  usePluginHostSnapshot: vi.fn(),
  pluginSlotProps: vi.fn(),
  recordPluginWidgetError: vi.fn(),
  clearPluginWidgetError: vi.fn(),
}));

const Catalog = createContext<readonly LoadedPluginEntry[]>([]);
function setup() {
  vi.clearAllMocks();
  vi.mocked(usePluginHostSnapshot).mockImplementation(function useCatalog() {
    return {
      plugins: use(Catalog),
      status: "ready",
      errors: [],
      fetchError: null,
      hostVersion: "1",
    };
  });
  vi.mocked(pluginSlotProps).mockImplementation(({ pluginId, title }) => ({
    pluginId,
    title,
    fetch: vi.fn(),
    openMain: vi.fn(),
    openThread: vi.fn(),
    apiBaseUrl: "/api/plugins/" + pluginId,
  }));
}

function widget(
  id: string,
  overrides: Partial<PluginHomeWidgetDefinition> = {},
): PluginHomeWidgetDefinition {
  return {
    id,
    title: id,
    load: () => ({ summary: id + " ready", tone: "neutral" }),
    render: ({ snapshot }) => <span>{String(snapshot.data ?? "Body " + id)}</span>,
    ...overrides,
  };
}

function plugin(
  pluginId: string,
  widgets: readonly PluginHomeWidgetDefinition[],
): LoadedPluginEntry {
  return {
    pluginId,
    title: pluginId,
    activationId: "v1",
    loadState: "loaded",
    status: "enabled",
    slots: ["homeWidgets"],
    declaredSlots: ["homeWidgets"],
    module: { slots: { homeWidgets: { contractVersion: HOME_WIDGETS_CONTRACT_VERSION, widgets } } },
  };
}

function Desk() {
  const { cards, refreshing, refreshAll } = usePluginPulseCards();
  return (
    <main aria-busy={refreshing}>
      <button onClick={() => void refreshAll()}>Refresh all</button>
      {cards.map((card) => (
        <article key={card.id} aria-label={card.id} data-tone={card.tone}>
          <button aria-expanded={card.open} onClick={() => card.onOpenChange?.(!card.open)}>
            {card.title}
          </button>
          <span>{card.sourceLabel}</span>
          <span>{card.summary}</span>
          {card.metrics?.map((metric) => (
            <span key={metric.label}>
              {metric.label} {metric.value}
            </span>
          ))}
          {card.headerAction}
          {card.open && card.render({ openThread: async () => false })}
        </article>
      ))}
    </main>
  );
}

function PulseShell() {
  const result = usePluginPulseCards();
  return (
    <HomePulseContainer
      {...result}
      actions={{ openThread: async () => false }}
      renderCard={(card, actions) => card.render(actions)}
    />
  );
}

const desk = (plugins: ReadonlyArray<LoadedPluginEntry>) => (
  <Catalog value={plugins}>
    <Desk />
  </Catalog>
);

it("S2 shows a quiet first load and expands only abnormal or explicitly expanded cards", async () => {
  setup();
  const pending = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const active = plugin("Weather", [
    widget("Normal", { load: () => pending.promise }),
    widget("Alert", { load: () => ({ tone: "attention", summary: "Storm" }) }),
    widget("Open", {
      load: () => ({ tone: "neutral", summary: "Forecast", defaultCollapsed: false }),
    }),
  ]);
  await using screen = await render(
    desk([
      active,
      { ...active, pluginId: "Disabled", status: "disabled" },
      { ...active, pluginId: "Loading", loadState: "loading" },
      { ...active, pluginId: "Broken", renderError: "broken" },
      { ...active, pluginId: "Undeclared", slots: ["main"] },
    ]),
  );
  expect(screen.getByRole("article").all()).toHaveLength(3);
  const card = screen.getByRole("article", { name: "plugin:Weather:Normal" });
  await expect.element(card.getByText("Loading…")).toBeVisible();
  await expect.element(card.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Body Alert")).toBeVisible();
  await expect.element(screen.getByText("Body Open")).toBeVisible();
  await act(() => pending.resolve({ tone: "neutral", summary: "Clear" }));
  await expect.element(card.getByText("Clear")).toBeVisible();
  await expect.element(card.getByText("Body Normal")).not.toBeInTheDocument();
});

it("S3 supersedes an old load, preserves body and metrics, and opens a manually closed card on escalation", async () => {
  setup();
  const slow = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const fresh = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const load = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockResolvedValueOnce({
      tone: "attention",
      summary: "First",
      data: "original body",
      metrics: [{ label: "Count", value: "3" }],
    })
    .mockReturnValueOnce(slow.promise)
    .mockReturnValueOnce(fresh.promise)
    .mockResolvedValueOnce({ tone: "critical", summary: "Escalated" });
  const subscribe = vi.fn<NonNullable<PluginHomeWidgetDefinition["subscribe"]>>(() => vi.fn());
  await using screen = await render(desk([plugin("P", [widget("Inbox", { load, subscribe })])]));
  const card = screen.getByRole("article");
  const toggle = card.getByRole("button", { name: "Inbox" });
  await screen.getByRole("button", { name: "Refresh all" }).click();
  await expect.element(screen.getByRole("main")).toHaveAttribute("aria-busy", "true");
  await expect.element(card.getByText("original body")).toBeVisible();
  await expect.element(card.getByText("Count 3")).toBeVisible();
  await toggle.click();
  const invalidate = subscribe.mock.calls[0]![1];
  await screen.getByRole("button", { name: "Refresh all" }).click();
  expect(load.mock.calls[1]![0].signal.aborted).toBe(true);
  await act(() =>
    fresh.resolve({
      tone: "attention",
      summary: "Fresh",
      metrics: [{ label: "Count", value: "4" }],
    }),
  );
  await act(() => slow.resolve({ tone: "critical", summary: "Obsolete" }));
  await expect.element(card.getByText("Fresh")).toBeVisible();
  await expect.element(card.getByText("Count 4")).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("main")).toHaveAttribute("aria-busy", "false");
  await act(invalidate);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(card.getByText("Escalated")).toBeVisible();
});

it("S3 pauses polling while hidden, catches up once and retires subscriptions on reactivation and removal", async () => {
  setup();
  using _time = fakeTimers();
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const stalled = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const load = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockResolvedValue({ tone: "neutral", summary: "Current" });
  const unsubscribe = vi.fn();
  const subscribe = vi.fn(() => unsubscribe);
  const a = plugin("A", [widget("Clock", { load, subscribe, refreshIntervalMs: 1 })]);
  const b = plugin("B", [widget("Clock")]);
  await using screen = await render(desk([a, b]));
  expect(load).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTime(4999));
  expect(load).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTime(1));
  expect(load).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("hidden");
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await act(() => vi.advanceTimersByTime(60000));
  expect(load).toHaveBeenCalledTimes(2);
  load.mockReturnValueOnce(stalled.promise);
  visibility.mockReturnValue("visible");
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(load).toHaveBeenCalledTimes(3);
  await screen.rerender(desk([{ ...a, activationId: "v2" }, b]));
  expect(load.mock.calls[2]![0].signal.aborted).toBe(true);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(subscribe).toHaveBeenCalledTimes(2);
  await act(() => stalled.reject(new Error("old activation")));
  expect(recordPluginWidgetError).not.toHaveBeenCalled();
  await screen.rerender(desk([b]));
  await act(() => vi.advanceTimersByTime(15000));
  expect(load).toHaveBeenCalledTimes(4);
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  await expect.element(screen.getByRole("article", { name: "plugin:B:Clock" })).toBeVisible();
});

function SeparateRootButton() {
  const [crash, setCrash] = useState(false);
  if (crash) throw new Error("independent root crashed");
  return <button onClick={() => setCrash(true)}>Crash separate root</button>;
}

it("S4 contains host and independent-root crashes, timeout and a folded card failure; one retry recovers each card", async () => {
  setup();
  using _time = fakeTimers();
  const hung = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const timeout = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockReturnValueOnce(hung.promise)
    .mockResolvedValue({
      tone: "neutral",
      summary: "Timer recovered",
      metrics: ["A", "B", "C", "D"].map((label) => ({ label, value: "1" })),
    });
  const folded = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockResolvedValueOnce({ tone: "neutral", summary: "Folded" })
    .mockImplementationOnce(() => {
      throw new Error("background failure");
    })
    .mockResolvedValue({ tone: "neutral", summary: "Background recovered" });
  const subscribe = vi.fn<NonNullable<PluginHomeWidgetDefinition["subscribe"]>>(() => vi.fn());
  const attachPluginRoot =
    vi.fn<
      (node: HTMLDivElement, reportError: PluginHomeWidgetRenderProps["reportError"]) => void
    >();
  let broken = true;
  const healthyLoad = vi.fn<PluginHomeWidgetDefinition["load"]>(() => ({
    tone: "neutral",
    summary: "Healthy",
    defaultCollapsed: false,
  }));
  const fixture = plugin("P", [
    widget("Healthy", { load: healthyLoad }),
    widget("Render", {
      load: () => ({ tone: "neutral", summary: "Renderer ready", defaultCollapsed: false }),
      render: (props) => {
        if (broken) throw new Error("host render crashed");
        return (
          <div
            data-testid="separate-root"
            ref={(node) => {
              if (node) attachPluginRoot(node, props.reportError);
            }}
          />
        );
      },
    }),
    widget("Timer", { load: timeout, loadTimeoutMs: 50, refreshIntervalMs: 5000 }),
    widget("Background", { load: folded, subscribe }),
  ]);
  await using screen = await render(
    <Catalog value={[fixture]}>
      <PulseShell />
    </Catalog>,
    { locale: "zh" },
  );
  const card = (id: string) => screen.getByRole("article", { name: id, exact: true });
  const retry = (id: string) => card(id).getByRole("button", { name: "重试" });
  const healthy = card("Healthy").getByText("Body Healthy").element();
  await expect
    .element(card("Background").getByRole("button"))
    .toHaveAttribute("aria-expanded", "false");
  await act(subscribe.mock.calls[0]![1]);
  await act(() => vi.advanceTimersByTime(1000));
  expect(timeout.mock.calls[0]![0].signal.aborted).toBe(true);
  await act(() => hung.resolve({ summary: "Too late", tone: "critical" }));
  await act(() => vi.advanceTimersByTime(5000));
  expect(timeout).toHaveBeenCalledTimes(1);
  for (const id of ["Render", "Timer", "Background"]) {
    await expect.element(retry(id)).toBeVisible();
    await expect
      .element(
        card(id)
          .getByRole("alert")
          .getByText("无法加载此卡片，其他功能不受影响。", { exact: true }),
      )
      .toBeVisible();
    await expect
      .element(card(id).getByRole("button", { name: "技术详情" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect
      .element(card(id).getByRole("link", { name: "插件设置" }))
      .toHaveAttribute("href", "/settings/plugins");
  }
  const errors = () =>
    vi
      .mocked(recordPluginWidgetError)
      .mock.calls.map(([, error]) => [error.widgetId, error.stage, error.message]);
  expect(errors()).toEqual(
    expect.arrayContaining([
      ["Render", "render", "host render crashed"],
      ["Timer", "refresh", expect.stringMatching(/timed out/)],
      ["Background", "refresh", "background failure"],
    ]),
  );
  vi.mocked(clearPluginWidgetError).mockClear();
  broken = false;
  await retry("Render").click();
  const [container, reportError] = attachPluginRoot.mock.lastCall!;
  await using separate = await render(
    <PluginErrorBoundary pluginId="P" slot="main" fallback={null} onError={reportError}>
      <SeparateRootButton />
    </PluginErrorBoundary>,
    { container },
  );
  await separate.getByRole("button", { name: "Crash separate root" }).click();
  await expect.element(retry("Render")).toBeVisible();
  expect(errors()).toContainEqual(["Render", "render", "independent root crashed"]);
  for (const id of ["Render", "Timer", "Background"]) {
    await retry(id).click();
    await expect.element(retry(id)).not.toBeInTheDocument();
    await expect.element(card(id).getByRole("alert")).not.toBeInTheDocument();
    expect(clearPluginWidgetError).toHaveBeenCalledWith("P", id);
  }
  await expect.element(card("Render").getByTestId("separate-root")).toBeInTheDocument();
  await expect.element(card("Timer").getByText("Timer recovered")).toBeVisible();
  await expect.element(card("Timer").getByText("Body Timer")).toBeVisible();
  for (const label of ["A", "B", "C", "D"])
    await expect.element(card("Timer").getByText(label, { exact: true })).toBeVisible();
  await expect.element(card("Background").getByText("Background recovered")).toBeVisible();
  expect(card("Healthy").getByText("Body Healthy").element()).toBe(healthy);
  expect(healthyLoad).toHaveBeenCalledTimes(1);
});

it("lets a six-second load finish across a five-second poll and coalesces invalidation while loading", async () => {
  setup();
  using _time = fakeTimers();
  const first = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const second = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const load = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValue({ summary: "Caught up", tone: "neutral" });
  const subscribe = vi.fn<NonNullable<PluginHomeWidgetDefinition["subscribe"]>>(() => vi.fn());
  await using screen = await render(
    desk([plugin("P", [widget("Slow", { load, subscribe, refreshIntervalMs: 5000 })])]),
  );
  await act(() => vi.advanceTimersByTime(6000));
  expect(load.mock.calls[0]![0].signal.aborted).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
  await act(() => first.resolve({ summary: "Ready", tone: "neutral" }));
  await expect.element(screen.getByText("Ready")).toBeVisible();
  await act(() => vi.advanceTimersByTime(4000));
  const invalidate = subscribe.mock.calls[0]![1];
  await act(() => {
    invalidate();
    invalidate();
  });
  expect(load).toHaveBeenCalledTimes(2);
  expect(load.mock.calls[1]![0].signal.aborted).toBe(false);
  await act(() => second.resolve({ summary: "Before invalidation", tone: "neutral" }));
  await expect.element(screen.getByText("Caught up")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(3);
});

it("keeps a cross-root fault through an in-flight load, polling, invalidation and tab restore until inline retry", async () => {
  setup();
  using _time = fakeTimers();
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const pending = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const load = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockResolvedValueOnce({ summary: "Ready", tone: "attention" })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ summary: "Recovered", tone: "neutral" });
  const subscribe = vi.fn<NonNullable<PluginHomeWidgetDefinition["subscribe"]>>(() => vi.fn());
  const card = widget("Render", {
    load,
    subscribe,
    refreshIntervalMs: 5000,
    render: ({ reportError }) => (
      <button onClick={() => reportError(new Error("cross-root error"))}>Report fault</button>
    ),
  });
  await using screen = await render(desk([plugin("P", [card])]));
  vi.mocked(clearPluginWidgetError).mockClear();
  await screen.getByRole("button", { name: "Refresh all" }).click();
  await screen.getByRole("button", { name: "Report fault" }).click();
  await act(() => pending.resolve({ summary: "Obsolete", tone: "neutral" }));
  await act(() => vi.advanceTimersByTime(15000));
  await act(subscribe.mock.calls[0]![1]);
  for (const state of ["hidden", "visible"] as const) {
    visibility.mockReturnValue(state);
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }
  await screen.getByRole("button", { name: "Refresh all" }).click();
  expect(load).toHaveBeenCalledTimes(2);
  expect(clearPluginWidgetError).not.toHaveBeenCalled();
  await screen.rerender(desk([]));
  const [, fault] = vi.mocked(recordPluginWidgetError).mock.calls[0]!;
  await screen.rerender(
    desk([{ ...plugin("P", [card]), widgetErrors: [{ ...fault, timestamp: 0 }] }]),
  );
  expect(load).toHaveBeenCalledTimes(2);
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByText("Recovered")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(3);
});

it("keeps a subscription setup failure local and re-subscribes on retry", async () => {
  setup();
  const unsubscribe = vi.fn();
  const subscribe = vi
    .fn<NonNullable<PluginHomeWidgetDefinition["subscribe"]>>()
    .mockImplementationOnce(() => {
      throw new Error("subscription unavailable");
    })
    .mockReturnValue(unsubscribe);
  const load = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockResolvedValue({ summary: "Subscribed", tone: "neutral" });
  await using screen = await render(desk([plugin("P", [widget("Inbox", { load, subscribe })])]));
  expect(clearPluginWidgetError).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByText("Subscribed")).toBeVisible();
  expect(subscribe).toHaveBeenCalledTimes(2);
  const reads = load.mock.calls.length;
  await act(subscribe.mock.calls[1]![1]);
  expect(load).toHaveBeenCalledTimes(reads + 1);
  await screen.unmount();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it("contains malformed plugin snapshots before they reach the host shell and preserves opaque data", async () => {
  setup();
  const invalid = [
    { metrics: {} },
    { summary: {} },
    { tone: "broken" },
    { metrics: [null] },
    { metrics: [{ label: "Count", value: {} }] },
    { metrics: [{ label: "Count", value: "1", tone: "hot" }] },
    { order: NaN },
    { badgeCount: {} },
    { defaultCollapsed: "yes" },
  ];
  const cards = invalid.map((fields, index) =>
    widget(String(index), {
      load: () => ({ tone: "neutral", summary: "invalid", ...fields }) as PluginHomeWidgetSnapshot,
    }),
  );
  const opaque = new Map([["count", 7]]);
  const healthy = widget("Valid", {
    load: () => ({ tone: "attention", summary: "Healthy", data: opaque }),
    render: ({ snapshot }) => (
      <span>{snapshot.data === opaque ? "Opaque data intact" : "Changed"}</span>
    ),
  });
  await using screen = await render(
    <PluginErrorBoundary pluginId="desk" slot="main" fallback={<p>Desk unavailable</p>}>
      <Catalog value={[plugin("P", [...cards, healthy])]}>
        <PulseShell />
      </Catalog>
    </PluginErrorBoundary>,
  );
  expect(
    vi.mocked(recordPluginWidgetError).mock.calls.map(([, e]) => [e.widgetId, e.stage]),
  ).toEqual(invalid.map((_, i) => [String(i), "refresh"]));
  expect(screen.getByRole("button", { name: "Retry" }).all()).toHaveLength(invalid.length);
  await expect.element(screen.getByText("Opaque data intact")).toBeVisible();
});
