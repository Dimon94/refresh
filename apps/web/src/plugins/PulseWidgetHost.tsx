import { Link } from "@tanstack/react-router";
import { HOME_WIDGETS_CONTRACT_VERSION } from "@t3tools/contracts/plugins";
import { HomePulseTone } from "@t3tools/contracts/bots";
import * as Schema from "effect/Schema";
import { T, useGT, useLocale } from "gt-react";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";

import type { HomePulseCardItem } from "../bots/HomePulseCardShell";
import { Button } from "../components/ui/button";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginErrorDetails } from "./PluginErrorDetails";
import {
  clearPluginWidgetError,
  pluginSlotProps,
  recordPluginWidgetError,
  usePluginHostSnapshot,
} from "./pluginHostStore";
import type {
  LoadedPluginEntry,
  PluginHomeWidgetDefinition,
  PluginHomeWidgetSnapshot,
} from "./types";
import {
  clampWidgetLoadTimeoutMs,
  clampWidgetRefreshIntervalMs,
  initialWidgetCell,
  reduceWidgetCell,
  type WidgetCellEvent,
  type WidgetCellState,
} from "./widgetCellReducer";

export interface PluginPulseCardsResult {
  readonly cards: ReadonlyArray<HomePulseCardItem>;
  readonly refreshing: boolean;
  readonly refreshAll: () => Promise<void>;
}

function WidgetFailure({ message }: { message: string }) {
  const chinese = useLocale().startsWith("zh");
  return (
    <div role="alert" className="space-y-2 text-sm">
      <p>
        {chinese ? (
          <T>无法加载此卡片，其他功能不受影响。</T>
        ) : (
          <T>This card could not load. Other features are still available.</T>
        )}
      </p>
      <PluginErrorDetails error={message} />
      <Link to="/settings/plugins" className="text-primary underline">
        {chinese ? <T>插件设置</T> : <T>Plugin settings</T>}
      </Link>
    </div>
  );
}

const decodeWidgetSnapshot = Schema.decodeUnknownSync(
  Schema.Struct({
    summary: Schema.String,
    tone: HomePulseTone,
    badgeCount: Schema.optional(Schema.Finite),
    defaultCollapsed: Schema.optional(Schema.Boolean),
    order: Schema.optional(Schema.Finite),
    metrics: Schema.optional(
      Schema.Array(
        Schema.Struct({
          label: Schema.String,
          value: Schema.String,
          tone: Schema.optional(HomePulseTone),
        }),
      ),
    ),
    data: Schema.optional(Schema.Unknown),
  }),
);

const widgetErrors = { recordPluginWidgetError, clearPluginWidgetError };

class WidgetCell {
  private state: WidgetCellState;
  private controller: AbortController | undefined;
  private unsubscribe: (() => void) | undefined;
  private poll: number | undefined;
  private disposed = false;
  private invalidated = false;
  item: HomePulseCardItem;

  constructor(
    public plugin: LoadedPluginEntry,
    readonly widget: PluginHomeWidgetDefinition,
    readonly id: string,
    loading: string,
    private readonly publish: () => void,
    private readonly errors: typeof widgetErrors,
  ) {
    this.state = initialWidgetCell(
      { id, title: widget.title, ...(widget.order === undefined ? {} : { order: widget.order }) },
      loading,
    );
    const fault = plugin.widgetErrors?.find((error) => error.widgetId === widget.id);
    if (fault) {
      this.state = reduceWidgetCell(
        this.state,
        fault.stage === "render"
          ? { type: "render_err", message: fault.message }
          : { type: "refresh_err", generation: this.state.generation, message: fault.message },
      );
    }
    this.item = this.makeItem();
  }

  get refreshing() {
    return this.state.refreshing;
  }

  private loadContext() {
    const { pluginId, apiBaseUrl, fetch } = pluginSlotProps(this.plugin);
    return { pluginId, widgetId: this.widget.id, title: this.widget.title, apiBaseUrl, fetch };
  }

  private dispatch(event: WidgetCellEvent) {
    if (this.disposed) return;
    this.state = reduceWidgetCell(this.state, event);
    this.item = this.makeItem();
    this.publish();
  }

  private fail(stage: "render" | "refresh", error: unknown) {
    if (this.disposed || this.state.degraded) return;
    const controller = this.controller;
    this.controller = undefined;
    this.invalidated = false;
    window.clearInterval(this.poll);
    const message = error instanceof Error ? error.message : String(error);
    this.dispatch(
      stage === "render"
        ? { type: "render_err", message }
        : { type: "refresh_err", generation: this.state.generation, message },
    );
    controller?.abort();
    this.errors.recordPluginWidgetError(this.plugin, {
      widgetId: this.widget.id,
      widgetTitle: this.widget.title,
      stage,
      message,
    });
  }

  readonly refresh = async (): Promise<void> => {
    if (this.disposed || this.state.degraded) return;
    this.invalidated = false;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.dispatch({ type: "refresh_start" });
    const { generation } = this.state;
    const timeoutMs = clampWidgetLoadTimeoutMs(this.widget.loadTimeoutMs);
    const timer = window.setTimeout(
      () => controller.abort(new Error(`Widget load timed out after ${timeoutMs} ms.`)),
      timeoutMs,
    );
    const aborted = Promise.withResolvers<void>();
    const onAbort = () => aborted.resolve();
    controller.signal.addEventListener("abort", onAbort);
    try {
      const snapshot = await Promise.race([
        aborted.promise,
        this.widget.load({ ...this.loadContext(), signal: controller.signal }),
      ]);
      if (this.controller !== controller) return;
      controller.signal.throwIfAborted();
      const {
        summary,
        tone,
        badgeCount,
        defaultCollapsed,
        order = this.widget.order,
        metrics,
        data,
      } = decodeWidgetSnapshot(snapshot);
      this.dispatch({
        type: "refresh_ok",
        generation,
        descriptor: {
          summary,
          tone,
          ...(badgeCount === undefined ? {} : { badgeCount }),
          ...(defaultCollapsed === undefined ? {} : { defaultCollapsed }),
          id: this.id,
          title: this.widget.title,
          ...(order === undefined ? {} : { order }),
        },
        ...(metrics === undefined
          ? {}
          : {
              metrics: metrics.map(({ label, value, tone }) =>
                tone === undefined ? { label, value } : { label, value, tone },
              ),
            }),
        data,
      });
      this.errors.clearPluginWidgetError(this.plugin.pluginId, this.widget.id);
    } catch (error) {
      if (this.controller === controller) this.fail("refresh", error);
    } finally {
      window.clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      if (this.controller === controller) {
        this.controller = undefined;
        if (this.invalidated) this.invalidate();
      }
    }
  };

  private readonly invalidate = () => {
    if (this.disposed || this.state.degraded || document.visibilityState !== "visible") return;
    if (this.controller) this.invalidated = true;
    else void this.refresh();
  };

  private readonly pollIfIdle = () => {
    if (!this.controller) this.invalidate();
  };

  visibilityChanged() {
    window.clearInterval(this.poll);
    if (this.state.degraded || document.visibilityState !== "visible") return;
    const interval = clampWidgetRefreshIntervalMs(this.widget.refreshIntervalMs);
    if (interval !== null) this.poll = window.setInterval(this.pollIfIdle, interval);
    this.invalidate();
  }

  start() {
    this.visibilityChanged();
    if (!this.unsubscribe && !this.state.degraded) {
      try {
        this.unsubscribe = this.widget.subscribe?.(this.loadContext(), this.invalidate);
      } catch (error) {
        this.fail("refresh", error);
      }
    }
  }

  dispose() {
    this.disposed = true;
    window.clearInterval(this.poll);
    const controller = this.controller;
    this.controller = undefined;
    controller?.abort();
    try {
      this.unsubscribe?.();
    } catch (error) {
      console.error(`[refresh/plugins] Could not unsubscribe ${this.id}`, error);
    }
  }

  updatePlugin(plugin: LoadedPluginEntry) {
    if (plugin === this.plugin) return;
    this.plugin = plugin;
    this.item = this.makeItem();
  }

  private reporterFor(retryNonce: number) {
    return (error: unknown) => {
      if (this.state.retryNonce === retryNonce) this.fail("render", error);
    };
  }

  private reportError = this.reporterFor(0);

  private readonly retry = () => {
    if (this.disposed || !this.state.degraded) return;
    this.reportError = this.reporterFor(this.state.retryNonce + 1);
    this.dispatch({ type: "retry" });
    this.start();
  };

  private makeItem(): HomePulseCardItem {
    const { plugin, widget, state } = this;
    const { descriptor, metrics, degraded } = state;
    const { id, title, ...display } = descriptor;
    const snapshot: PluginHomeWidgetSnapshot = {
      ...display,
      ...(metrics === undefined ? {} : { metrics }),
      data: state.data,
    };
    const { reportError } = this;
    const Render = widget.render;
    return {
      id,
      title,
      ...display,
      summary: degraded && !state.hasLoaded ? "" : display.summary,
      sourceLabel: plugin.title,
      ...(metrics === undefined ? {} : { metrics }),
      open: state.open,
      onOpenChange: (open) => this.dispatch({ type: "toggle_open", open }),
      headerAction: degraded && (
        <Button variant="outline" size="xs-pill" onClick={this.retry}>
          <T>Retry</T>
        </Button>
      ),
      render: () =>
        degraded ? (
          <WidgetFailure message={degraded.message} />
        ) : (
          state.hasLoaded && (
            <PluginErrorBoundary
              key={plugin.activationId}
              pluginId={plugin.pluginId}
              slot="main"
              fallback={null}
              resetKeys={[plugin.activationId, widget.id, state.retryNonce]}
              onError={reportError}
            >
              <Render
                {...pluginSlotProps(plugin)}
                {...(plugin.navigation === undefined ? {} : { navigation: plugin.navigation })}
                widgetId={widget.id}
                snapshot={snapshot}
                refreshing={state.refreshing}
                canOpenMain={plugin.slots.includes("main")}
                refresh={this.refresh}
                reportError={reportError}
              />
            </PluginErrorBoundary>
          )
        ),
    };
  }
}

class PulseWidgetHost {
  constructor(private readonly errors: typeof widgetErrors) {}
  private cells = new Map<string, WidgetCell>();
  private readonly listeners = new Set<() => void>();
  private readonly refreshAll = async () => {
    await Promise.all(Array.from(this.cells.values(), (cell) => cell.refresh()));
  };
  private snapshot: PluginPulseCardsResult = {
    cards: [],
    refreshing: false,
    refreshAll: this.refreshAll,
  };

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = () => this.snapshot;

  private readonly publish = () => {
    const cells = Array.from(this.cells.values());
    this.snapshot = {
      cards: cells.map((cell) => cell.item),
      refreshing: cells.some((cell) => cell.refreshing),
      refreshAll: this.refreshAll,
    };
    for (const listener of this.listeners) listener();
  };

  sync(plugins: ReadonlyArray<LoadedPluginEntry>, loading: string) {
    const next = new Map<string, WidgetCell>();
    const added: WidgetCell[] = [];
    for (const plugin of plugins) {
      const contribution = plugin.module?.slots?.homeWidgets;
      if (
        plugin.status !== "enabled" ||
        plugin.loadState !== "loaded" ||
        plugin.renderError !== undefined ||
        !plugin.slots.includes("homeWidgets") ||
        contribution?.contractVersion !== HOME_WIDGETS_CONTRACT_VERSION ||
        !Array.isArray(contribution.widgets)
      )
        continue;
      for (const widget of contribution.widgets) {
        const id = `plugin:${plugin.pluginId}:${widget.id}`;
        const previous = this.cells.get(id);
        if (
          previous &&
          previous.widget === widget &&
          previous.plugin.activationId === plugin.activationId
        ) {
          previous.updatePlugin(plugin);
          next.set(id, previous);
        } else {
          const cell = new WidgetCell(plugin, widget, id, loading, this.publish, this.errors);
          next.set(id, cell);
          added.push(cell);
        }
      }
    }
    for (const [id, previous] of this.cells) {
      if (previous !== next.get(id)) previous.dispose();
    }
    this.cells = next;
    this.publish();
    for (const cell of added) cell.start();
  }

  readonly visibilityChanged = () => {
    for (const cell of this.cells.values()) cell.visibilityChanged();
  };

  dispose() {
    for (const cell of this.cells.values()) cell.dispose();
    this.cells.clear();
  }
}

export function usePluginPulseCards(): PluginPulseCardsResult {
  return usePulseCards(usePluginHostSnapshot().plugins, widgetErrors);
}

export function usePulseCards(
  plugins: readonly LoadedPluginEntry[],
  errors: typeof widgetErrors,
): PluginPulseCardsResult {
  const gt = useGT();
  const loading = gt`Loading…`;
  const [host] = useState(() => new PulseWidgetHost(errors));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the catalog determines which plugin subscriptions and requests are active
  useLayoutEffect(() => host.sync(plugins, loading), [host, plugins, loading]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop plugin requests and externally driven timers when the desk unmounts
  useLayoutEffect(() => {
    document.addEventListener("visibilitychange", host.visibilityChanged);
    return () => {
      document.removeEventListener("visibilitychange", host.visibilityChanged);
      host.dispose();
    };
  }, [host]);
  return useSyncExternalStore(host.subscribe, host.getSnapshot, host.getSnapshot);
}
