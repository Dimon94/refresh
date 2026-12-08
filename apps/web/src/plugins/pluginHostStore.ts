import {
  PLUGIN_ACTIVE_LIST_ENDPOINT,
  PluginConfigSchema,
  PluginStatus,
  type PluginSlotKind,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";

import {
  ALLOWED_PLUGIN_SLOTS,
  isAllowedPluginSlot,
  type LoadedPluginEntry,
  type PluginClientModule,
  type PluginHostErrorRecord,
  type PluginHostSnapshot,
  type PluginSlotComponent,
} from "./types";

interface RawPluginDescriptor {
  readonly pluginId: string;
  readonly title: string;
  readonly icon?: string;
  readonly clientUrl?: string;
  readonly slots: ReadonlyArray<string>;
  readonly status: PluginStatus;
  readonly lastError?: string;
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
  clientUrl: Schema.optionalKey(Schema.String),
  slots: Schema.Array(Schema.String),
  status: PluginStatus,
  lastError: Schema.optionalKey(Schema.String),
  configSchema: Schema.optionalKey(PluginConfigSchema),
});

const RawPluginsResponseSchema = Schema.Struct({
  hostVersion: Schema.String,
  plugins: Schema.Array(RawPluginDescriptorSchema),
});

const decodeRawPluginsResponse = Schema.decodeUnknownSync(RawPluginsResponseSchema);

export interface PluginHostOverrides {
  readonly fetchPlugins?: () => Promise<RawPluginsResponse>;
  readonly importModule?: (clientUrl: string) => Promise<unknown>;
}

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
const listeners = new Set<() => void>();
const toastedRenderErrorPluginIds = new Set<string>();
const activePluginToastIds = new Set<ReturnType<typeof toastManager.add>>();

function clearPluginErrorToasts(): void {
  toastedRenderErrorPluginIds.clear();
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

function validateClientModule(
  rawModule: unknown,
):
  | { readonly ok: true; readonly module: PluginClientModule }
  | { readonly ok: false; readonly reason: string } {
  if (typeof rawModule !== "object" || rawModule === null) {
    return { ok: false, reason: "Plugin client module did not export an object." };
  }
  const candidateSlots = (rawModule as { readonly slots?: unknown }).slots;
  if (candidateSlots === undefined) {
    return { ok: true, module: {} };
  }
  if (
    typeof candidateSlots !== "object" ||
    candidateSlots === null ||
    Array.isArray(candidateSlots)
  ) {
    return { ok: false, reason: 'Plugin client module "slots" export must be an object.' };
  }
  const slotEntries = Object.entries(candidateSlots as Record<string, unknown>);
  const unknownSlots = slotEntries.map(([key]) => key).filter((key) => !isAllowedPluginSlot(key));
  if (unknownSlots.length > 0) {
    return { ok: false, reason: unknownSlotMessage(unknownSlots) };
  }
  const validatedSlots: Partial<Record<PluginSlotKind, PluginSlotComponent>> = {};
  for (const [key, value] of slotEntries) {
    if (value === undefined) continue;
    if (typeof value !== "function") {
      return { ok: false, reason: `Plugin slot "${key}" export must be a function component.` };
    }
    if (isAllowedPluginSlot(key)) {
      validatedSlots[key] = value as PluginSlotComponent;
    }
  }
  return { ok: true, module: { slots: validatedSlots } };
}

async function defaultFetchPlugins(): Promise<RawPluginsResponse> {
  const response = await fetch(PLUGIN_ACTIVE_LIST_ENDPOINT, {
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch plugins (${response.status} ${response.statusText}).`);
  }
  const json: unknown = await response.json();
  return decodeRawPluginsResponse(json);
}

async function defaultImportModule(clientUrl: string): Promise<unknown> {
  return import(/* @vite-ignore */ clientUrl);
}

function normalizeEntry(
  raw: RawPluginDescriptor,
  errors: PluginHostErrorRecord[],
): LoadedPluginEntry {
  const unknownSlots = raw.slots.filter((slot) => !isAllowedPluginSlot(slot));
  const validSlots = raw.slots.filter(isAllowedPluginSlot);
  if (unknownSlots.length > 0) {
    const reason = unknownSlotMessage(unknownSlots);
    errors.push(recordError(raw.pluginId, "manifest", reason));
    return {
      pluginId: raw.pluginId,
      title: raw.title,
      ...(raw.icon !== undefined ? { icon: raw.icon } : {}),
      ...(raw.clientUrl !== undefined ? { clientUrl: raw.clientUrl } : {}),
      slots: [],
      declaredSlots: raw.slots,
      status: raw.status,
      ...(raw.lastError !== undefined ? { lastError: raw.lastError } : {}),
      ...(raw.configSchema !== undefined ? { configSchema: raw.configSchema } : {}),
      loadState: "rejected",
      loadError: reason,
    };
  }

  const shouldLoadClient = raw.status === "enabled" && raw.clientUrl !== undefined;
  return {
    pluginId: raw.pluginId,
    title: raw.title,
    ...(raw.icon !== undefined ? { icon: raw.icon } : {}),
    ...(raw.clientUrl !== undefined ? { clientUrl: raw.clientUrl } : {}),
    slots: validSlots,
    declaredSlots: raw.slots,
    status: raw.status,
    ...(raw.lastError !== undefined ? { lastError: raw.lastError } : {}),
    ...(raw.configSchema !== undefined ? { configSchema: raw.configSchema } : {}),
    loadState: shouldLoadClient ? "loading" : raw.status === "enabled" ? "loaded" : "idle",
  };
}

async function runLoad(generation: number): Promise<void> {
  const fetchFn = overrides.fetchPlugins ?? defaultFetchPlugins;
  const importFn = overrides.importModule ?? defaultImportModule;

  setSnapshot({
    ...snapshot,
    status: "loading",
    fetchError: null,
  });

  let response: RawPluginsResponse;
  try {
    response = await fetchFn();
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
  const entries = response.plugins.map((raw) => normalizeEntry(raw, initialErrors));
  clearPluginErrorToasts();

  setSnapshot({
    status: "ready",
    hostVersion: response.hostVersion,
    plugins: entries,
    errors: initialErrors,
    fetchError: null,
  });

  const toImport = entries.filter(
    (entry) => entry.loadState === "loading" && entry.clientUrl !== undefined,
  );
  if (toImport.length === 0) return;

  await Promise.all(
    toImport.map(async (entry) => {
      const clientUrl = entry.clientUrl!;
      try {
        const rawModule = await importFn(clientUrl);
        if (generation !== loadGeneration) return;
        const validated = validateClientModule(rawModule);
        if (!validated.ok) {
          const errorEntry = recordError(entry.pluginId, "load", validated.reason);
          setSnapshot({
            ...snapshot,
            plugins: snapshot.plugins.map((item) =>
              item.pluginId === entry.pluginId
                ? { ...item, slots: [], loadState: "rejected", loadError: validated.reason }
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
              ? { ...item, loadState: "loaded", module: validated.module }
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
              ? { ...item, loadState: "error", loadError: message }
              : item,
          ),
          errors: [...snapshot.errors, errorEntry],
        });
      }
    }),
  );
}

export function ensurePluginsLoaded(): Promise<void> {
  if (snapshot.status === "ready") {
    return inflightLoad ?? Promise.resolve();
  }
  if (inflightLoad !== null) {
    return inflightLoad;
  }
  const generation = ++loadGeneration;
  const promise = runLoad(generation).finally(() => {
    if (inflightLoad === promise) {
      inflightLoad = null;
    }
  });
  inflightLoad = promise;
  return promise;
}

export function reloadPlugins(): Promise<void> {
  const generation = ++loadGeneration;
  const promise = runLoad(generation).finally(() => {
    if (inflightLoad === promise) {
      inflightLoad = null;
    }
  });
  inflightLoad = promise;
  return promise;
}

export function recordPluginRenderError(pluginId: string, error: unknown): void {
  const message = formatError(error);
  const errorEntry = recordError(pluginId, "render", message);
  const pluginEntry = snapshot.plugins.find((item) => item.pluginId === pluginId);
  setSnapshot({
    ...snapshot,
    plugins: snapshot.plugins.map((item) =>
      item.pluginId === pluginId ? { ...item, renderError: message } : item,
    ),
    errors: [...snapshot.errors, errorEntry],
  });

  if (!toastedRenderErrorPluginIds.has(pluginId)) {
    toastedRenderErrorPluginIds.add(pluginId);
    const title = pluginEntry?.title ?? pluginId;
    const toastId = toastManager.add({
      type: "error",
      title: m(msg`Plugin "${{ title }}" ran into an error`),
      description: m(
        msg`It was hidden from the sidebar so Refresh stays usable. Open Plugin settings for details.`,
      ),
      data: {
        hideCopyButton: true,
      },
    });
    activePluginToastIds.add(toastId);
  }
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
  clearPluginErrorToasts();
  setSnapshot(INITIAL_SNAPSHOT);
}
