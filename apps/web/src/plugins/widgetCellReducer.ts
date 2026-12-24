import type { HomePulseCardDescriptor } from "@t3tools/contracts/bots";
import type { PluginHomeWidgetMetric } from "@t3tools/contracts/plugins";

export type WidgetCellState<TData = unknown> = {
  readonly generation: number;
  readonly retryNonce: number;
  readonly hasLoaded: boolean;
  readonly refreshing: boolean;
  readonly userToggledOpen: boolean | null;
  readonly open: boolean;
  readonly descriptor: HomePulseCardDescriptor;
  readonly metrics?: ReadonlyArray<PluginHomeWidgetMetric>;
  readonly data: TData | undefined;
  readonly degraded: { readonly stage: "refresh" | "render"; readonly message: string } | null;
};

export type WidgetCellEvent<TData = unknown> =
  | { readonly type: "refresh_start" }
  | {
      readonly type: "refresh_ok";
      readonly generation: number;
      readonly descriptor: HomePulseCardDescriptor;
      readonly metrics?: ReadonlyArray<PluginHomeWidgetMetric>;
      readonly data: TData | undefined;
    }
  | { readonly type: "refresh_err"; readonly generation: number; readonly message: string }
  | { readonly type: "render_err"; readonly message: string }
  | { readonly type: "toggle_open"; readonly open: boolean }
  | { readonly type: "retry" };

export function initialWidgetCell(
  identity: Pick<HomePulseCardDescriptor, "id" | "title" | "order">,
  loading = "加载中…",
): WidgetCellState {
  return {
    generation: 0,
    retryNonce: 0,
    hasLoaded: false,
    refreshing: false,
    userToggledOpen: null,
    open: false,
    descriptor: { ...identity, tone: "neutral", summary: loading, defaultCollapsed: true },
    data: undefined,
    degraded: null,
  };
}

const severity = { neutral: 0, attention: 1, critical: 2 };

export function reduceWidgetCell<TData>(
  state: WidgetCellState<TData>,
  event: WidgetCellEvent<TData>,
): WidgetCellState<TData> {
  switch (event.type) {
    case "refresh_start":
      return { ...state, generation: state.generation + 1, refreshing: true };
    case "refresh_ok": {
      if (state.degraded || event.generation !== state.generation) return state;
      const { descriptor } = event;
      const preferred = state.userToggledOpen ?? state.open;
      const open = state.hasLoaded
        ? severity[descriptor.tone] > severity[state.descriptor.tone] || preferred
        : state.retryNonce > 0
          ? state.open
          : (state.userToggledOpen ??
            (descriptor.tone !== "neutral" || descriptor.defaultCollapsed === false));
      const { metrics: _previous, ...rest } = state;
      return {
        ...rest,
        hasLoaded: true,
        refreshing: false,
        descriptor,
        ...(event.metrics === undefined ? {} : { metrics: event.metrics }),
        data: event.data,
        degraded: null,
        open,
      };
    }
    case "refresh_err":
    case "render_err": {
      if (event.type === "refresh_err" && event.generation !== state.generation) return state;
      return {
        ...state,
        refreshing: false,
        descriptor: { ...state.descriptor, tone: "attention" },
        degraded: {
          stage: event.type === "render_err" ? "render" : "refresh",
          message: event.message,
        },
        open: true,
      };
    }
    case "toggle_open":
      return { ...state, open: event.open, userToggledOpen: event.open };
    case "retry":
      return { ...state, retryNonce: state.retryNonce + 1, degraded: null, hasLoaded: false };
  }
}

export function clampWidgetLoadTimeoutMs(ms?: number): number {
  return Math.min(30_000, Math.max(1_000, ms === undefined || Number.isNaN(ms) ? 10_000 : ms));
}

export function clampWidgetRefreshIntervalMs(ms?: number): number | null {
  return ms === undefined ? null : Math.max(5_000, ms);
}
