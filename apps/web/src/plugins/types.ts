import type {
  HOME_WIDGETS_CONTRACT_VERSION,
  PluginConfigSchema,
  PluginFailureStage,
  PluginHomeWidgetMetric,
  PluginMainNavigationEvent,
  PluginMainNavigationTarget,
  PluginSlotKind,
  PluginStatus,
} from "@t3tools/contracts/plugins";
import type { HomePulseTone } from "@t3tools/contracts/bots";
import type { Component, ComponentType, FunctionComponent } from "react";

export const ALLOWED_PLUGIN_SLOTS = [
  "sidebar",
  "main",
  "config",
  "homeWidgets",
] as const satisfies ReadonlyArray<PluginSlotKind>;

const ALLOWED_PLUGIN_SLOT_SET: ReadonlySet<string> = new Set(ALLOWED_PLUGIN_SLOTS);

export function isAllowedPluginSlot(slot: string): slot is PluginSlotKind {
  return ALLOWED_PLUGIN_SLOT_SET.has(slot);
}

export interface PluginSlotProps {
  readonly pluginId: string;
  readonly title: string;
  readonly apiBaseUrl: string;
  readonly fetch: PluginFetch;
  readonly openThread: (threadId: string) => Promise<boolean>;
  readonly openMain: (target?: PluginMainNavigationTarget) => Promise<boolean>;
  readonly navigation?: PluginMainNavigationEvent;
}

export interface PluginFetchInit {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

/** Calls the plugin's own API through the connected environment; every HTTP status resolves. */
export type PluginFetch = (path: string, init?: PluginFetchInit) => Promise<Response>;

export type PluginSlotComponent = ComponentType<PluginSlotProps>;

export interface PluginWidgetErrorRecord {
  readonly widgetId: string;
  readonly widgetTitle: string;
  readonly stage: "refresh" | "render";
  readonly message: string;
  readonly timestamp: number;
}

export interface PluginHomeWidgetSnapshot<TData = unknown> {
  readonly summary: string;
  readonly tone: HomePulseTone;
  readonly badgeCount?: number;
  readonly defaultCollapsed?: boolean;
  readonly order?: number;
  readonly metrics?: ReadonlyArray<PluginHomeWidgetMetric>;
  readonly data?: TData;
}

export interface PluginHomeWidgetLoadContext {
  readonly pluginId: string;
  readonly widgetId: string;
  readonly title: string;
  readonly apiBaseUrl: string;
  readonly fetch: PluginFetch;
  readonly signal: AbortSignal;
}

export interface PluginHomeWidgetRenderProps<TData = unknown> extends PluginSlotProps {
  readonly widgetId: string;
  readonly snapshot: PluginHomeWidgetSnapshot<TData>;
  readonly refreshing: boolean;
  readonly canOpenMain: boolean;
  readonly refresh: () => Promise<void>;
  readonly reportError: (error: unknown) => void;
}

// A contribution erases each card's data type. The host renders each card with its own load result.
type RegisteredHomeWidgetRender =
  | {
      render(props: PluginHomeWidgetRenderProps): ReturnType<FunctionComponent>;
    }["render"]
  | typeof Component<PluginHomeWidgetRenderProps, unknown>;

interface HomeWidgetDefinitionFields<TData> {
  readonly id: string;
  readonly title: string;
  readonly order?: number;
  readonly refreshIntervalMs?: number;
  readonly loadTimeoutMs?: number;
  readonly load: (
    ctx: PluginHomeWidgetLoadContext,
  ) => Promise<PluginHomeWidgetSnapshot<TData>> | PluginHomeWidgetSnapshot<TData>;
  readonly subscribe?: (
    ctx: Omit<PluginHomeWidgetLoadContext, "signal">,
    onInvalidate: () => void,
  ) => () => void;
}

export type PluginHomeWidgetDefinition<TData = unknown> = unknown extends TData
  ? HomeWidgetDefinitionFields<unknown> & { readonly render: RegisteredHomeWidgetRender }
  : HomeWidgetDefinitionFields<TData> & {
      readonly render: ComponentType<PluginHomeWidgetRenderProps<TData>>;
    };

export interface PluginHomeWidgetsContribution {
  readonly contractVersion: typeof HOME_WIDGETS_CONTRACT_VERSION;
  readonly widgets: ReadonlyArray<PluginHomeWidgetDefinition>;
}

export interface PluginClientSlots {
  readonly sidebar?: PluginSlotComponent;
  readonly main?: PluginSlotComponent;
  readonly config?: PluginSlotComponent;
  readonly homeWidgets?: PluginHomeWidgetsContribution;
}

export interface PluginClientModule {
  readonly slots?: PluginClientSlots;
}

export type PluginLoadState = "idle" | "loading" | "loaded" | "rejected" | "error";

export interface LoadedPluginEntry {
  readonly pluginId: string;
  readonly title: string;
  readonly icon?: string;
  readonly defaultIcon?: string;
  readonly iconOverride?: string;
  readonly sidebarPinned?: boolean;
  readonly clientUrl?: string;
  readonly activationId?: string;
  readonly slots: ReadonlyArray<PluginSlotKind>;
  readonly declaredSlots: ReadonlyArray<string>;
  readonly status: PluginStatus;
  readonly lastError?: string;
  readonly lastErrorStack?: string;
  readonly safeModeStage?: Exclude<PluginFailureStage, "render">;
  readonly configSchema?: PluginConfigSchema;
  readonly loadState: PluginLoadState;
  readonly loadError?: string;
  readonly renderError?: string;
  readonly widgetErrors?: ReadonlyArray<PluginWidgetErrorRecord>;
  readonly navigation?: PluginMainNavigationEvent;
  readonly module?: PluginClientModule;
}

export interface PluginHostErrorRecord {
  readonly pluginId: string;
  readonly stage: "manifest" | "load" | "render";
  readonly message: string;
  readonly timestamp: number;
}

export interface PluginHostSnapshot {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly hostVersion: string | null;
  readonly plugins: ReadonlyArray<LoadedPluginEntry>;
  readonly errors: ReadonlyArray<PluginHostErrorRecord>;
  readonly fetchError: string | null;
}
