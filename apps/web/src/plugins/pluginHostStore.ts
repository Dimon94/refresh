import {
  HOME_WIDGETS_CONTRACT_VERSION,
  PLUGIN_API_ROUTE_PREFIX,
  PLUGIN_HOST_INSTALL_ROUTE,
  PluginConfigSchema,
  PluginConfigReadResponse,
  PluginFailureStage,
  PluginIconSuggestResponse,
  PluginInstallErrorCode,
  PluginInstallErrorResponse,
  PluginInstallResponse,
  type PluginConfigValues,
  type PluginHostAction,
  type PluginInstallRequest,
  type PluginMainNavigationTarget,
  type PluginRenderFailure,
  pluginApiRoutePath,
  pluginConfigEndpointPath,
  pluginHostActionPath,
  PluginStatus,
  type PluginSlotKind,
} from "@t3tools/contracts/plugins";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { useRouter } from "@tanstack/react-router";
import { getMessages, msg } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { useAccessEnvironment } from "../components/settings/useAccessEnvironment";
import { toastManager } from "../components/ui/toast";
import {
  openPluginThread,
  type OpenPluginThreadContext,
  type PluginThreadRouteParams,
} from "./openThread";
import {
  createPluginFetch,
  fetchPluginResponse,
  fetchPluginText,
  importPluginModule,
  watchPluginCatalog,
} from "./pluginHttp";

import {
  ALLOWED_PLUGIN_SLOTS,
  isAllowedPluginSlot,
  type LoadedPluginEntry,
  type PluginClientModule,
  type PluginFetch,
  type PluginHomeWidgetsContribution,
  type PluginHostErrorRecord,
  type PluginHostSnapshot,
  type PluginSlotComponent,
  type PluginSlotProps,
  type PluginWidgetErrorRecord,
} from "./types";

interface RawPluginDescriptor {
  readonly pluginId: string;
  readonly title: string;
  readonly icon?: string;
  readonly defaultIcon?: string;
  readonly iconOverride?: string;
  readonly sidebarPinned?: boolean;
  readonly clientUrl?: string;
  readonly activationId?: string;
  readonly slots: ReadonlyArray<string>;
  readonly status: PluginStatus;
  readonly lastError?: string;
  readonly lastErrorStack?: string;
  readonly failureStage?: PluginFailureStage;
  readonly configSchema?: PluginConfigSchema;
}

interface RawPluginsResponse {
  readonly hostVersion: string;
  readonly plugins: ReadonlyArray<RawPluginDescriptor>;
}

const RawPluginDescriptorSchema = Schema.Struct({
  pluginId: Schema.String,
  title: Schema.String,
  icon: Schema.optionalKey(Schema.String),
  defaultIcon: Schema.optionalKey(Schema.String),
  iconOverride: Schema.optionalKey(Schema.String),
  sidebarPinned: Schema.optionalKey(Schema.Boolean),
  clientUrl: Schema.optionalKey(Schema.String),
  activationId: Schema.optionalKey(Schema.String),
  slots: Schema.Array(Schema.String),
  status: PluginStatus,
  lastError: Schema.optionalKey(Schema.String),
  lastErrorStack: Schema.optionalKey(Schema.String),
  failureStage: Schema.optionalKey(PluginFailureStage),
  configSchema: Schema.optionalKey(PluginConfigSchema),
});

const RawPluginsResponseSchema = Schema.Struct({
  hostVersion: Schema.String,
  plugins: Schema.Array(RawPluginDescriptorSchema),
});

const decodeRawPluginsResponse = Schema.decodeUnknownSync(RawPluginsResponseSchema);
const decodeCatalogEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(RawPluginsResponseSchema),
);

export interface PluginHostOverrides {
  readonly environmentId?: EnvironmentId | null;
  readonly fetchPlugins?: () => Promise<RawPluginsResponse>;
  readonly importModule?: (clientUrl: string) => Promise<unknown>;
  readonly readConfig?: (pluginId: string) => Promise<PluginConfigValues>;
  readonly writeConfig?: (pluginId: string, values: PluginConfigValues) => Promise<void>;
  readonly performAction?: (pluginId: string, action: PluginHostAction) => Promise<void>;
  readonly installPlugin?: (request: PluginInstallRequest) => Promise<PluginInstallResponse>;
  readonly setIcon?: (pluginId: string, icon: string | null) => Promise<void>;
  readonly suggestIcon?: (
    pluginId: string,
    description?: string,
  ) => Promise<PluginIconSuggestResponse>;
  readonly reportRenderFailure?: (pluginId: string, failure: PluginRenderFailure) => Promise<void>;
  readonly readThreadShell?: OpenPluginThreadContext["readShell"];
}

const PLUGIN_INSTALL_TIMEOUT_MS = 180_000;

export class PluginInstallError extends Schema.TaggedError<PluginInstallError>()(
  "PluginInstallError",
  {
    detail: Schema.String,
    code: Schema.optionalKey(PluginInstallErrorCode),
    incompatible: Schema.optionalKey(Schema.Boolean),
    status: Schema.optionalKey(Schema.Number),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isPluginInstallError = Schema.is(PluginInstallError);

const INITIAL_SNAPSHOT: PluginHostSnapshot = {
  status: "idle",
  hostVersion: null,
  plugins: [],
  errors: [],
  fetchError: null,
};

let snapshot: PluginHostSnapshot = INITIAL_SNAPSHOT;
let loadGeneration = 0;
let inflightLoad: Promise<void> | null = null;
let overrides: PluginHostOverrides = {};
let hostEnvironmentId: EnvironmentId | null = null;
let hostConnected = false;
let openPluginSettings: (() => void) | undefined;
let navigateToPluginMain: ((pluginId: string) => Promise<unknown>) | undefined;
let navigateToPluginThread: ((params: PluginThreadRouteParams) => Promise<unknown>) | undefined;
const listeners = new Set<() => void>();
const toastedPluginIds = new Set<string>();
const toastedWidgetIds = new Map<string, Set<string>>();
const activePluginToastIds = new Set<ReturnType<typeof toastManager.add>>();
const pendingRenderReports = new Map<string, Promise<void>>();
const pendingClientImports = new Map<string, Promise<unknown>>();
const pluginActivationScopes = new WeakMap<LoadedPluginEntry, object>();

function clearPluginErrorToasts(): void {
  toastedPluginIds.clear();
  toastedWidgetIds.clear();
  for (const toastId of activePluginToastIds) {
    toastManager.close(toastId);
  }
  activePluginToastIds.clear();
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setSnapshot(next: PluginHostSnapshot): void {
  if (next.plugins !== snapshot.plugins) {
    const previousPlugins = new Map(snapshot.plugins.map((plugin) => [plugin.pluginId, plugin]));
    // Catalog and diagnostic updates replace entries. A host switch clears the previous snapshot.
    for (const plugin of next.plugins) {
      if (plugin.status !== "enabled" || pluginActivationScopes.has(plugin)) continue;
      const previous = previousPlugins.get(plugin.pluginId);
      const scope =
        previous?.status === "enabled" && previous.activationId === plugin.activationId
          ? pluginActivationScopes.get(previous)
          : undefined;
      pluginActivationScopes.set(plugin, scope ?? {});
    }
  }
  snapshot = next;
  emit();
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return typeof error === "string" && error.trim().length > 0
    ? error
    : // oxlint-disable-next-line t3code/no-untranslated-copy -- technical plugin diagnostic error message
      "Unknown plugin error.";
}

function recordError(
  pluginId: string,
  stage: PluginHostErrorRecord["stage"],
  message: string,
): PluginHostErrorRecord {
  console.error(`[refresh/plugins] (${pluginId}) [${stage}] ${message}`);
  return {
    pluginId,
    stage,
    message,
    timestamp: Date.now(),
  };
}

function unknownSlotMessage(unknownSlots: ReadonlyArray<string>): string {
  const joined = unknownSlots.map((slot) => `"${slot}"`).join(", ");
  // oxlint-disable-next-line t3code/no-untranslated-copy -- technical plugin diagnostic error message
  return `Unknown plugin slot ${joined}. Allowed slots: ${ALLOWED_PLUGIN_SLOTS.join(", ")}.`;
}

type ClientValidation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function validateHomeWidgets(value: unknown): ClientValidation<PluginHomeWidgetsContribution> {
  if (
    typeof value !== "object" ||
    value === null ||
    !("contractVersion" in value) ||
    value.contractVersion !== HOME_WIDGETS_CONTRACT_VERSION
  ) {
    return {
      ok: false,
      reason: `Plugin slot "homeWidgets" requires contractVersion ${HOME_WIDGETS_CONTRACT_VERSION}.`,
    };
  }
  if (!("widgets" in value) || !Array.isArray(value.widgets)) {
    return { ok: false, reason: 'Plugin slot "homeWidgets" requires a widgets array.' };
  }
  const ids = new Set<string>();
  for (const widget of value.widgets as ReadonlyArray<unknown>) {
    if (
      typeof widget !== "object" ||
      widget === null ||
      !("id" in widget) ||
      typeof widget.id !== "string" ||
      widget.id.trim().length === 0
    ) {
      return { ok: false, reason: 'Each "homeWidgets" widget requires a nonempty id.' };
    }
    if (ids.has(widget.id)) {
      return { ok: false, reason: `Duplicate "homeWidgets" widget id "${widget.id}".` };
    }
    if (
      !("title" in widget) ||
      typeof widget.title !== "string" ||
      widget.title.trim().length === 0 ||
      !("load" in widget) ||
      typeof widget.load !== "function" ||
      !("render" in widget) ||
      typeof widget.render !== "function"
    ) {
      return {
        ok: false,
        reason: `Widget "${widget.id}" requires a nonempty title and load and render functions.`,
      };
    }
    ids.add(widget.id);
  }
  return { ok: true, value: value as PluginHomeWidgetsContribution };
}

function validateClientModule(
  rawModule: unknown,
  declaredSlots: ReadonlyArray<PluginSlotKind>,
): ClientValidation<PluginClientModule> {
  if (typeof rawModule !== "object" || rawModule === null) {
    return { ok: false, reason: "Plugin client module did not export an object." };
  }
  const { slots: candidateSlots = {} } = rawModule as { readonly slots?: unknown };
  if (
    typeof candidateSlots !== "object" ||
    candidateSlots === null ||
    Array.isArray(candidateSlots)
  ) {
    return { ok: false, reason: 'Plugin client module "slots" export must be an object.' };
  }
  const slots = candidateSlots as Readonly<Record<string, unknown>>;
  const slotKeys = Object.keys(slots);
  const unknownSlots = slotKeys.filter((key) => !isAllowedPluginSlot(key));
  if (unknownSlots.length > 0) {
    return { ok: false, reason: unknownSlotMessage(unknownSlots) };
  }
  const validatedSlots: Partial<
    Record<Exclude<PluginSlotKind, "homeWidgets">, PluginSlotComponent>
  > = {};
  for (const key of slotKeys) {
    if (!isAllowedPluginSlot(key) || key === "homeWidgets") continue;
    const value = slots[key];
    if (value === undefined) continue;
    if (typeof value !== "function") {
      return { ok: false, reason: `Plugin slot "${key}" export must be a function component.` };
    }
    validatedSlots[key] = value as PluginSlotComponent;
  }
  if (declaredSlots.includes("homeWidgets")) {
    const homeWidgets = validateHomeWidgets(
      Object.hasOwn(slots, "homeWidgets") ? slots.homeWidgets : undefined,
    );
    if (!homeWidgets.ok) return homeWidgets;
    return { ok: true, value: { slots: { ...validatedSlots, homeWidgets: homeWidgets.value } } };
  }
  return { ok: true, value: { slots: validatedSlots } };
}

function connectedPluginEnvironment() {
  if (hostEnvironmentId === null) throw new Error("No connected plugin environment.");
  return hostEnvironmentId;
}

const pluginFetches = new Map<string, PluginFetch>();

function pluginFetch(pluginId: string): PluginFetch {
  let fetch = pluginFetches.get(pluginId);
  if (fetch === undefined) {
    fetch = (path, init) => createPluginFetch(connectedPluginEnvironment(), pluginId)(path, init);
    pluginFetches.set(pluginId, fetch);
  }
  return fetch;
}

function openHostPluginThread(threadId: string): Promise<boolean> {
  return openPluginThread(threadId, {
    environmentId: overrides.environmentId ?? hostEnvironmentId,
    ...(navigateToPluginThread === undefined ? {} : { navigate: navigateToPluginThread }),
    ...(overrides.readThreadShell === undefined ? {} : { readShell: overrides.readThreadShell }),
    onToast: (toastId) => {
      activePluginToastIds.add(toastId);
    },
  });
}

/** @public */
export function openPluginMainView(
  pluginId: string,
  target?: PluginMainNavigationTarget,
): Promise<boolean> {
  return navigateToMainSlot(
    snapshot.plugins.find((entry) => entry.pluginId === pluginId),
    target,
  );
}

async function navigateToMainSlot(
  plugin: LoadedPluginEntry | undefined,
  target?: PluginMainNavigationTarget,
): Promise<boolean> {
  const navigate = navigateToPluginMain;
  if (
    plugin?.status !== "enabled" ||
    isPluginUnhealthy(plugin) ||
    !plugin.slots.includes("main") ||
    plugin.module?.slots?.main === undefined ||
    navigate === undefined
  ) {
    return false;
  }
  const navigation = { ...target, seq: (plugin.navigation?.seq ?? 0) + 1 };
  setSnapshot({
    ...snapshot,
    plugins: snapshot.plugins.map((entry) => (entry === plugin ? { ...entry, navigation } : entry)),
  });
  await navigate(plugin.pluginId);
  return true;
}

/** @public */
export function recordPluginWidgetError(
  plugin: LoadedPluginEntry,
  error: Omit<PluginWidgetErrorRecord, "timestamp">,
): void {
  const { pluginId, activationId } = plugin;
  const current = snapshot.plugins.find((entry) => entry.pluginId === pluginId);
  if (
    current?.status !== "enabled" ||
    current.activationId !== activationId ||
    isPluginUnhealthy(current)
  ) {
    return;
  }

  const widgetErrors = (current.widgetErrors ?? []).filter(
    (record) => record.widgetId !== error.widgetId,
  );
  widgetErrors.push({ ...error, timestamp: Date.now() });
  setSnapshot({
    ...snapshot,
    plugins: snapshot.plugins.map((entry) =>
      entry === current ? { ...entry, widgetErrors } : entry,
    ),
  });

  let notified = toastedWidgetIds.get(pluginId);
  if (notified?.has(error.widgetId)) return;
  if (notified === undefined) {
    notified = new Set();
    toastedWidgetIds.set(pluginId, notified);
  }
  notified.add(error.widgetId);
  void getMessages().then((m) => {
    if (
      !toastedWidgetIds.get(pluginId)?.has(error.widgetId) ||
      toastedWidgetIds.get(pluginId) !== notified
    )
      return;
    const toastId = toastManager.add({
      type: "error",
      title: error.widgetTitle,
      description: error.message,
      actionProps: {
        children: m(msg`View in settings`),
        onClick: () => {
          toastManager.close(toastId);
          openPluginSettings?.();
        },
      },
      data: { hideCopyButton: true },
    });
    activePluginToastIds.add(toastId);
  });
}

/** @public */
export function clearPluginWidgetError(pluginId: string, widgetId: string): void {
  const plugin = snapshot.plugins.find((entry) => entry.pluginId === pluginId);
  if (!plugin?.widgetErrors?.some((error) => error.widgetId === widgetId)) return;
  const widgetErrors = plugin.widgetErrors.filter((error) => error.widgetId !== widgetId);
  setSnapshot({
    ...snapshot,
    plugins: snapshot.plugins.map((entry) =>
      entry === plugin ? { ...entry, widgetErrors } : entry,
    ),
  });
}

export function pluginSlotProps(plugin: LoadedPluginEntry): PluginSlotProps {
  const scope = pluginActivationScopes.get(plugin);
  return {
    pluginId: plugin.pluginId,
    title: plugin.title,
    apiBaseUrl: pluginApiRoutePath(plugin.pluginId),
    fetch: pluginFetch(plugin.pluginId),
    openThread: openHostPluginThread,
    openMain: async (target) => {
      const current = snapshot.plugins.find((entry) => entry.pluginId === plugin.pluginId);
      if (
        scope === undefined ||
        current === undefined ||
        pluginActivationScopes.get(current) !== scope
      ) {
        return false;
      }
      return navigateToMainSlot(current, target);
    },
    ...(plugin.navigation === undefined ? {} : { navigation: plugin.navigation }),
  };
}

async function defaultFetchPlugins(): Promise<RawPluginsResponse> {
  const json: unknown = JSON.parse(
    await fetchPluginText(
      connectedPluginEnvironment(),
      HttpClientRequest.get(PLUGIN_API_ROUTE_PREFIX),
    ),
  );
  return decodeRawPluginsResponse(json);
}

const decodeReadConfig = Schema.decodeUnknownSync(Schema.fromJsonString(PluginConfigReadResponse));
const decodeSuggestIcon = Schema.decodeUnknownSync(
  Schema.fromJsonString(PluginIconSuggestResponse),
);
const decodeInstallResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(PluginInstallResponse),
);
const decodeInstallErrorResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(PluginInstallErrorResponse),
);

function parsePluginInstallError(status: number, bodyText: string): PluginInstallError {
  const parsed = decodeInstallErrorResponse(bodyText);
  if (Option.isSome(parsed)) {
    return new PluginInstallError({
      detail: parsed.value.detail,
      ...(parsed.value.code === undefined ? {} : { code: parsed.value.code }),
      incompatible:
        parsed.value.incompatible === true || parsed.value.code === "incompatible_host_version",
      status,
    });
  }
  const fallback =
    bodyText.trim().length > 0 ? bodyText.trim() : `Plugin installation failed (HTTP ${status}).`;
  return new PluginInstallError({ detail: fallback, incompatible: false, status });
}

export async function installPluginFromSpec(
  request: PluginInstallRequest,
): Promise<PluginInstallResponse> {
  const environmentId = hostEnvironmentId;
  let result: PluginInstallResponse;
  if (overrides.installPlugin) {
    result = await overrides.installPlugin(request);
  } else {
    const response = await fetchPluginResponse(
      connectedPluginEnvironment(),
      HttpClientRequest.post(PLUGIN_HOST_INSTALL_ROUTE).pipe(
        HttpClientRequest.bodyJsonUnsafe(request),
      ),
      { timeoutMs: PLUGIN_INSTALL_TIMEOUT_MS },
    );
    const text = await response.text();
    if (!response.ok) {
      throw parsePluginInstallError(response.status, text);
    }
    result = decodeInstallResponse(text);
  }
  if (environmentId === hostEnvironmentId) {
    await reloadPlugins();
  }
  return result;
}

export async function setPluginIcon(pluginId: string, icon: string | null): Promise<void> {
  const environmentId = hostEnvironmentId;
  if (overrides.setIcon) {
    await overrides.setIcon(pluginId, icon);
  } else {
    await fetchPluginText(
      connectedPluginEnvironment(),
      HttpClientRequest.post(pluginHostActionPath(pluginId, "icon")).pipe(
        HttpClientRequest.bodyJsonUnsafe({ icon }),
      ),
    );
  }
  if (environmentId !== hostEnvironmentId) return;
  setSnapshot({
    ...snapshot,
    plugins: snapshot.plugins.map((plugin) => {
      if (plugin.pluginId !== pluginId) return plugin;
      const { iconOverride: _prevOverride, icon: _prevIcon, ...rest } = plugin;
      if (icon === null) {
        return plugin.defaultIcon === undefined ? rest : { ...rest, icon: plugin.defaultIcon };
      }
      return { ...rest, icon, iconOverride: icon };
    }),
  });
  await reloadPlugins();
}

export async function suggestPluginIcon(
  pluginId: string,
  description?: string,
): Promise<PluginIconSuggestResponse> {
  if (overrides.suggestIcon) return overrides.suggestIcon(pluginId, description);
  const text = await fetchPluginText(
    connectedPluginEnvironment(),
    HttpClientRequest.post(pluginHostActionPath(pluginId, "suggest-icon")).pipe(
      HttpClientRequest.bodyJsonUnsafe(description === undefined ? {} : { description }),
    ),
  );
  return decodeSuggestIcon(text);
}

export async function readPluginConfig(pluginId: string): Promise<PluginConfigValues> {
  if (overrides.readConfig) return overrides.readConfig(pluginId);
  const text = await fetchPluginText(
    connectedPluginEnvironment(),
    HttpClientRequest.get(pluginConfigEndpointPath(pluginId)),
  );
  return decodeReadConfig(text).values;
}

export async function writePluginConfig(
  pluginId: string,
  values: PluginConfigValues,
): Promise<void> {
  if (overrides.writeConfig) return overrides.writeConfig(pluginId, values);
  await fetchPluginText(
    connectedPluginEnvironment(),
    HttpClientRequest.post(pluginConfigEndpointPath(pluginId)).pipe(
      HttpClientRequest.bodyJsonUnsafe({ values }),
    ),
  );
}

export async function performPluginAction(
  pluginId: string,
  action: PluginHostAction,
): Promise<void> {
  const environmentId = hostEnvironmentId;
  await pendingRenderReports.get(pluginId);
  if (environmentId !== hostEnvironmentId) throw new Error("Plugin environment changed.");
  if (overrides.performAction) {
    await overrides.performAction(pluginId, action);
  } else {
    await fetchPluginText(
      connectedPluginEnvironment(),
      HttpClientRequest.post(pluginHostActionPath(pluginId, action)),
    );
  }
  if (environmentId !== hostEnvironmentId) return;
  if (action === "enable") {
    toastedPluginIds.delete(pluginId);
    setSnapshot({
      ...snapshot,
      plugins: snapshot.plugins.map((plugin) => {
        if (plugin.pluginId !== pluginId || plugin.status !== "enabled") return plugin;
        const { renderError: _renderError, ...entry } = plugin;
        return entry;
      }),
    });
  } else {
    toastedWidgetIds.delete(pluginId);
    setSnapshot({
      ...snapshot,
      plugins: snapshot.plugins.flatMap((plugin) => {
        if (plugin.pluginId !== pluginId) return [plugin];
        if (action === "uninstall") return [];
        return [{ ...withoutPluginActivationState(plugin), status: "disabled" }];
      }),
    });
  }
  await reloadPlugins();
}

function defaultImportModule(clientUrl: string): Promise<unknown> {
  return importPluginModule(connectedPluginEnvironment(), clientUrl);
}

function loadClientModule(
  plugin: LoadedPluginEntry,
  url: string,
  importModule: (url: string) => Promise<unknown>,
): Promise<unknown> {
  const key = JSON.stringify([hostEnvironmentId, plugin.pluginId, plugin.activationId, url]);
  const pending = pendingClientImports.get(key);
  if (pending !== undefined) return pending;
  const promise = importModule(url).finally(() => {
    if (pendingClientImports.get(key) === promise) pendingClientImports.delete(key);
  });
  pendingClientImports.set(key, promise);
  return promise;
}

function normalizeEntry(
  raw: RawPluginDescriptor,
  errors: PluginHostErrorRecord[],
): LoadedPluginEntry {
  const unknownSlots = raw.slots.filter((slot) => !isAllowedPluginSlot(slot));
  const validSlots = raw.slots.filter(isAllowedPluginSlot);
  const { activationId, failureStage, lastError, lastErrorStack, ...descriptor } = raw;
  const metadata = {
    ...descriptor,
    declaredSlots: raw.slots,
    ...(activationId === undefined ? {} : { activationId }),
    ...(lastError === undefined
      ? {}
      : failureStage === "render"
        ? { renderError: lastError }
        : {
            lastError,
            ...(lastErrorStack === undefined ? {} : { lastErrorStack }),
            ...(failureStage === undefined ? {} : { safeModeStage: failureStage }),
          }),
  };
  if (unknownSlots.length > 0) {
    const reason = unknownSlotMessage(unknownSlots);
    errors.push(recordError(raw.pluginId, "manifest", reason));
    return {
      ...metadata,
      slots: [],
      loadState: "rejected",
      loadError: reason,
    };
  }
  if (
    raw.status === "enabled" &&
    raw.clientUrl === undefined &&
    validSlots.includes("homeWidgets")
  ) {
    const reason = 'Plugin slot "homeWidgets" requires a client bundle.';
    errors.push(recordError(raw.pluginId, "load", reason));
    return { ...metadata, slots: [], loadState: "rejected", loadError: reason };
  }

  const shouldLoadClient = raw.status === "enabled" && raw.clientUrl !== undefined;
  return {
    ...metadata,
    slots: validSlots,
    loadState: shouldLoadClient ? "loading" : raw.status === "enabled" ? "loaded" : "idle",
  };
}

async function runLoad(
  generation: number,
  catalog?: RawPluginsResponse,
  expiredWidgetErrors?: ReadonlySet<PluginWidgetErrorRecord>,
): Promise<void> {
  const fetchFn = overrides.fetchPlugins ?? defaultFetchPlugins;
  const importFn = overrides.importModule ?? defaultImportModule;

  setSnapshot({
    ...snapshot,
    status: "loading",
    fetchError: null,
  });

  let response: RawPluginsResponse;
  try {
    response = catalog ?? (await fetchFn());
  } catch (error) {
    if (generation !== loadGeneration) return;
    setSnapshot({
      ...snapshot,
      status: "error",
      fetchError: formatError(error),
    });
    return;
  }

  if (generation !== loadGeneration) return;

  const initialErrors: PluginHostErrorRecord[] = [];
  const previousEntries = new Map(snapshot.plugins.map((plugin) => [plugin.pluginId, plugin]));
  const entries = response.plugins.map((raw) => {
    const previous = previousEntries.get(raw.pluginId);
    const normalized = normalizeEntry(raw, initialErrors);
    const previousSchema = previous?.configSchema;
    let entry =
      catalog !== undefined &&
      previousSchema !== undefined &&
      JSON.stringify(previousSchema) === JSON.stringify(normalized.configSchema)
        ? { ...normalized, configSchema: previousSchema }
        : normalized;
    if (
      entry.status === "enabled" &&
      previous?.activationId === entry.activationId &&
      previous?.renderError !== undefined
    ) {
      return { ...entry, loadState: "idle" as const, renderError: previous.renderError };
    }
    if (!isPluginUnhealthy(entry)) {
      toastedPluginIds.delete(entry.pluginId);
      if (
        entry.status === "enabled" &&
        previous?.status === "enabled" &&
        previous.activationId === entry.activationId
      ) {
        const { navigation } = previous;
        const widgetErrors =
          expiredWidgetErrors === undefined
            ? previous.widgetErrors
            : previous.widgetErrors?.filter((error) => !expiredWidgetErrors.has(error));
        entry = {
          ...entry,
          ...(widgetErrors === undefined || widgetErrors.length === 0 ? {} : { widgetErrors }),
          ...(navigation === undefined ? {} : { navigation }),
        };
      }
    }
    if (
      catalog !== undefined &&
      entry.loadState === "loading" &&
      previous?.loadState === "loaded" &&
      previous.activationId === entry.activationId &&
      previous.clientUrl === entry.clientUrl &&
      previous.module !== undefined
    ) {
      return { ...entry, loadState: "loaded" as const, module: previous.module };
    }
    return entry;
  });
  for (const pluginId of toastedWidgetIds.keys()) {
    const entry = entries.find((plugin) => plugin.pluginId === pluginId);
    if (
      entry?.status !== "enabled" ||
      entry.activationId !== previousEntries.get(pluginId)?.activationId
    ) {
      toastedWidgetIds.delete(pluginId);
    }
  }
  setSnapshot({
    status: "ready",
    hostVersion: response.hostVersion,
    plugins: entries,
    errors: initialErrors,
    fetchError: null,
  });

  for (const entry of entries) {
    if (entry.status === "safe_disabled") {
      showPluginErrorToast(entry.pluginId, entry.title, entry.renderError === undefined);
    } else if (entry.status === "enabled" && entry.renderError !== undefined) {
      persistPluginRenderFailure(entry, entry.renderError);
    }
  }

  const toImport = entries.filter(
    (entry) => entry.loadState === "loading" && entry.clientUrl !== undefined,
  );
  if (toImport.length === 0) return;

  await Promise.all(
    toImport.map(async (entry) => {
      const clientUrl = entry.clientUrl!;
      try {
        const rawModule = await loadClientModule(entry, clientUrl, importFn);
        if (generation !== loadGeneration) return;
        const validated = validateClientModule(rawModule, entry.slots);
        if (!validated.ok) {
          const errorEntry = recordError(entry.pluginId, "load", validated.reason);
          setSnapshot({
            ...snapshot,
            plugins: snapshot.plugins.map((item) =>
              item.pluginId === entry.pluginId
                ? {
                    ...withoutPluginActivationState(item),
                    slots: [],
                    loadState: "rejected",
                    loadError: validated.reason,
                  }
                : item,
            ),
            errors: [...snapshot.errors, errorEntry],
          });
          return;
        }
        setSnapshot({
          ...snapshot,
          plugins: snapshot.plugins.map((item) =>
            item.pluginId === entry.pluginId
              ? { ...item, loadState: "loaded", module: validated.value }
              : item,
          ),
        });
      } catch (error) {
        if (generation !== loadGeneration) return;
        const message = formatError(error);
        const errorEntry = recordError(entry.pluginId, "load", message);
        setSnapshot({
          ...snapshot,
          plugins: snapshot.plugins.map((item) =>
            item.pluginId === entry.pluginId
              ? { ...withoutPluginActivationState(item), loadState: "error", loadError: message }
              : item,
          ),
          errors: [...snapshot.errors, errorEntry],
        });
      }
    }),
  );
}

function ensurePluginsLoaded(): Promise<void> {
  if (snapshot.status === "ready") {
    return inflightLoad ?? Promise.resolve();
  }
  if (inflightLoad !== null) {
    return inflightLoad;
  }
  return startPluginLoad();
}

export function reloadPlugins(catalog?: RawPluginsResponse): Promise<void> {
  return startPluginLoad(catalog);
}

export function reloadPluginsFromSettings(): Promise<void> {
  const expiredWidgetErrors = new Set(
    snapshot.plugins.flatMap((plugin) => plugin.widgetErrors ?? []),
  );
  return startPluginLoad(undefined, expiredWidgetErrors);
}

function startPluginLoad(
  catalog?: RawPluginsResponse,
  expiredWidgetErrors?: ReadonlySet<PluginWidgetErrorRecord>,
): Promise<void> {
  const generation = ++loadGeneration;
  const promise = runLoad(generation, catalog, expiredWidgetErrors).finally(() => {
    if (inflightLoad === promise) {
      inflightLoad = null;
    }
  });
  inflightLoad = promise;
  return promise;
}

function withoutPluginActivationState(plugin: LoadedPluginEntry): LoadedPluginEntry {
  const { widgetErrors: _widgetErrors, navigation: _navigation, ...entry } = plugin;
  return entry;
}

export function recordPluginRenderError(plugin: LoadedPluginEntry, error: unknown): void {
  const { pluginId, activationId } = plugin;
  const current = snapshot.plugins.find((item) => item.pluginId === pluginId);
  if (current?.status !== "enabled" || current.activationId !== activationId) return;
  const message = formatError(error);
  const errorEntry = recordError(pluginId, "render", message);
  setSnapshot({
    ...snapshot,
    plugins: snapshot.plugins.map((item) =>
      item === current ? { ...withoutPluginActivationState(item), renderError: message } : item,
    ),
    errors: [...snapshot.errors, errorEntry],
  });

  showPluginErrorToast(pluginId, plugin.title, false);
  persistPluginRenderFailure(plugin, message);
}

function persistPluginRenderFailure(plugin: LoadedPluginEntry, message: string): void {
  const { pluginId, activationId } = plugin;
  if (activationId === undefined || pendingRenderReports.has(pluginId)) return;

  const environmentId = hostEnvironmentId;
  if (environmentId === null && !overrides.reportRenderFailure) return;
  const failure = { activationId, message: message.trim().slice(0, 4096).trimEnd() };
  const report = overrides.reportRenderFailure
    ? overrides.reportRenderFailure(pluginId, failure)
    : fetchPluginText(
        connectedPluginEnvironment(),
        HttpClientRequest.post(pluginHostActionPath(pluginId, "render-failure")).pipe(
          HttpClientRequest.bodyJsonUnsafe(failure),
        ),
      );
  const pending = report
    .then(async () => {
      if (environmentId === hostEnvironmentId) await reloadPlugins();
    })
    .catch((cause: unknown) => {
      console.error("[refresh/plugins] Could not persist plugin render failure", cause);
    })
    .finally(() => {
      if (pendingRenderReports.get(pluginId) === pending) pendingRenderReports.delete(pluginId);
    });
  pendingRenderReports.set(pluginId, pending);
}

function showPluginErrorToast(pluginId: string, title: string, safeMode: boolean): void {
  if (toastedPluginIds.has(pluginId)) return;
  toastedPluginIds.add(pluginId);
  void getMessages().then((m) => {
    if (!toastedPluginIds.has(pluginId)) return;
    const toastId = toastManager.add({
      type: "error",
      title: m(msg`Plugin "${{ title }}" ran into an error`),
      description: safeMode
        ? m(msg`Refresh disabled this plugin during startup.`)
        : m(
            msg`It was hidden from the sidebar so Refresh stays usable. Open Plugin settings for details.`,
          ),
      actionProps: {
        children: m(msg`View in settings`),
        onClick: () => {
          toastManager.close(toastId);
          openPluginSettings?.();
        },
      },
      data: { hideCopyButton: true },
    });
    activePluginToastIds.add(toastId);
  });
}

export function useLoadPluginHost(watchUpdates = false): void {
  const router = useRouter();
  const { environment } = useAccessEnvironment(null);
  const environmentId = environment?.environmentId ?? null;
  const connected = environment?.connection.phase === "connected";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the connected host used for plugin requests and toast navigation
  useEffect(() => {
    if (environmentId !== hostEnvironmentId) {
      hostEnvironmentId = environmentId;
      hostConnected = false;
      loadGeneration += 1;
      inflightLoad = null;
      clearPluginErrorToasts();
      pendingRenderReports.clear();
      setSnapshot(INITIAL_SNAPSHOT);
    }
    openPluginSettings = () => void router.navigate({ to: "/settings/plugins" });
    navigateToPluginMain = (pluginId) =>
      router.navigate({ to: "/plugins/$pluginId", params: { pluginId } });
    navigateToPluginThread = (params) =>
      router.navigate({ to: "/$environmentId/$threadId", params });
    if (connected && !hostConnected && snapshot.status !== "idle") {
      void reloadPlugins();
    } else if (connected || overrides.fetchPlugins) {
      void ensurePluginsLoaded();
    }
    hostConnected = connected;
  }, [connected, environmentId, router]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The mounted sidebar owns the connected host's catalog stream.
  useEffect(() => {
    if (!watchUpdates || !connected || environmentId === null || overrides.fetchPlugins) return;
    return watchPluginCatalog(environmentId, (data) => {
      if (environmentId !== hostEnvironmentId) return;
      const catalog = decodeCatalogEvent(data);
      if (Option.isNone(catalog)) return;
      void reloadPlugins(catalog.value);
    });
  }, [connected, environmentId, watchUpdates]);
}

export function isPluginUnhealthy(plugin: LoadedPluginEntry): boolean {
  return (
    plugin.status === "safe_disabled" ||
    plugin.loadError !== undefined ||
    plugin.renderError !== undefined
  );
}

export function getPluginHostSnapshot(): PluginHostSnapshot {
  return snapshot;
}

function subscribePluginHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePluginHostSnapshot(): PluginHostSnapshot {
  return useSyncExternalStore(subscribePluginHost, getPluginHostSnapshot, getPluginHostSnapshot);
}

export function setPluginHostOverridesForTests(next: PluginHostOverrides): void {
  overrides = next;
}

export function resetPluginHostForTests(): void {
  loadGeneration += 1;
  inflightLoad = null;
  overrides = {};
  pendingClientImports.clear();
  hostEnvironmentId = null;
  hostConnected = false;
  pendingRenderReports.clear();
  openPluginSettings = undefined;
  navigateToPluginMain = undefined;
  navigateToPluginThread = undefined;
  clearPluginErrorToasts();
  setSnapshot(INITIAL_SNAPSHOT);
}
