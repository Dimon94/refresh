import { describe, expect, it } from "vite-plus/test";
import {
  clampWidgetLoadTimeoutMs,
  clampWidgetRefreshIntervalMs,
  initialWidgetCell,
  reduceWidgetCell,
  type WidgetCellState,
} from "./widgetCellReducer";

const initial = initialWidgetCell({ id: "plugin:fixture:mail", title: "Mail" });
function success(
  state: WidgetCellState,
  tone: "neutral" | "attention" | "critical",
  defaultCollapsed = true,
) {
  return reduceWidgetCell(state, {
    type: "refresh_ok",
    generation: state.generation,
    descriptor: { ...initial.descriptor, summary: "Mail checked", tone, defaultCollapsed },
    data: 7,
  });
}

describe("widget cell", () => {
  it("starts quietly and honors first-load severity, declared expansion and an early user choice", () => {
    expect(initial).toMatchObject({
      hasLoaded: false,
      open: false,
      descriptor: { tone: "neutral", summary: "加载中…", defaultCollapsed: true },
    });
    expect(success(initial, "neutral").open).toBe(false);
    expect(success(initial, "neutral", false).open).toBe(true);
    expect(success(initial, "attention").open).toBe(true);
    expect(success(initial, "critical").open).toBe(true);
    const closed = reduceWidgetCell(initial, { type: "toggle_open", open: false });
    expect(success(closed, "critical").open).toBe(false);
  });

  it("keeps the snapshot through refresh, drops stale outcomes and removes omitted metrics on success", () => {
    const loaded = reduceWidgetCell(initial, {
      type: "refresh_ok",
      generation: 0,
      descriptor: initial.descriptor,
      data: { count: 11 },
      metrics: [{ label: "Unread", value: "11" }],
    });
    const pending = reduceWidgetCell(reduceWidgetCell(loaded, { type: "refresh_start" }), {
      type: "refresh_start",
    });
    expect(pending).toMatchObject({ generation: 2, refreshing: true });
    expect(pending.descriptor).toBe(loaded.descriptor);
    expect(pending.data).toBe(loaded.data);
    expect(pending.metrics).toBe(loaded.metrics);
    expect(reduceWidgetCell(pending, { type: "refresh_err", generation: 1, message: "old" })).toBe(
      pending,
    );
    expect(
      reduceWidgetCell(pending, {
        type: "refresh_ok",
        generation: 1,
        descriptor: initial.descriptor,
        data: undefined,
      }),
    ).toBe(pending);
    const updated = success(pending, "neutral");
    expect(updated.metrics).toBeUndefined();
    expect(updated.refreshing).toBe(false);
  });

  it("respects a manual collapse on equal or lower severity and opens on escalation", () => {
    const closed = reduceWidgetCell(success(initial, "attention"), {
      type: "toggle_open",
      open: false,
    });
    expect(success(closed, "attention", false).open).toBe(false);
    expect(success(closed, "neutral", false).open).toBe(false);
    expect(success(closed, "critical").open).toBe(true);
  });

  it("surfaces both failure stages and increments the boundary key on each retry", () => {
    const failed = reduceWidgetCell(initial, {
      type: "refresh_err",
      generation: 0,
      message: "timeout",
    });
    expect(failed).toMatchObject({
      open: true,
      descriptor: { tone: "attention" },
      degraded: { stage: "refresh", message: "timeout" },
    });
    const retry = reduceWidgetCell(failed, { type: "retry" });
    expect(retry).toMatchObject({ retryNonce: 1, degraded: null });
    const crashed = reduceWidgetCell(success(retry, "neutral"), {
      type: "render_err",
      message: "render",
    });
    expect(crashed).toMatchObject({ open: true, degraded: { stage: "render", message: "render" } });
    expect(reduceWidgetCell(crashed, { type: "retry" }).retryNonce).toBe(2);
    expect(success(crashed, "neutral")).toBe(crashed);
    expect(success(retry, "neutral").open).toBe(true);
    const closed = reduceWidgetCell(retry, { type: "toggle_open", open: false });
    expect(success(closed, "neutral").open).toBe(false);
  });

  it("bounds deadlines and only enables polling when configured", () => {
    expect([undefined, 0, 1234, 31000].map(clampWidgetLoadTimeoutMs)).toEqual([
      10000, 1000, 1234, 30000,
    ]);
    expect([undefined, 0, 4999, 7500].map(clampWidgetRefreshIntervalMs)).toEqual([
      null,
      5000,
      5000,
      7500,
    ]);
  });
});
