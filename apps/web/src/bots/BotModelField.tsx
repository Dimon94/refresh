import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@t3tools/contracts/model";
import { isBotProviderDriver, type Bot, type BotModelPools } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ScheduleChecks } from "@t3tools/contracts/scheduledTask";
import {
  createModelSelection,
  modelSelectionsEqual,
  pickModelSelection,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { msg, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../components/chat/TraitsPicker";
import { getTriggerDisplayModelName } from "../components/chat/providerIconUtils";
import { SettingsGroup } from "../components/settings/SettingsGroup";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Switch } from "../components/ui/switch";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { randomUUID } from "../lib/utils";
import { getCustomModelOptionsByInstance } from "../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";
import { botsMessages } from "./messages";

const fallbackSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_TEXT_GENERATION_MODEL,
};

const roleLabels = { brain: msg("Brain"), small: msg("Small brain") } as const;
const roles = ["brain", "small"] as const;

export function singleModel(selection: ModelSelection = fallbackSelection): BotModelPools {
  return { runRole: "brain", brain: [{ id: "primary", enabled: true, selection }], small: [] };
}

export function poolIssue(pools: BotModelPools, schedules: readonly ScheduleChecks[]) {
  const active = pools[pools.runRole].filter((row) => row.enabled);
  const gates =
    pools.runRole === "brain"
      ? pools.small.filter((row) => row.enabled).map((row) => row.selection)
      : schedules.flatMap((row) => (row.gate ? [row.gate.model] : []));
  if (!active.length || (schedules.some((s) => s.gate) && !gates.length))
    return msg("Enable a model for each active pool.");
  for (const rows of [pools.brain, pools.small]) {
    if (
      rows.some(
        (row, i) =>
          row.enabled &&
          rows
            .slice(0, i)
            .some((prev) => prev.enabled && modelSelectionsEqual(prev.selection, row.selection)),
      )
    )
      return msg("Duplicate model and effort in this pool.");
  }
  if (
    schedules.some((s) => s.gate) &&
    active.some((row) =>
      gates.some((g) => g.model.toLowerCase() === row.selection.model.toLowerCase()),
    )
  )
    return msg("Gate and Run models must differ.");
  return null;
}

function useBotProviders(environmentId: EnvironmentId) {
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  return providers.filter(
    (p) => isBotProviderDriver(p.instanceId) && isBotProviderDriver(p.driver),
  );
}

export function useDefaultBotModelSelection(environmentId: EnvironmentId): ModelSelection {
  const settings = useEnvironmentSettings(environmentId);
  const providers = useBotProviders(environmentId);
  return (
    resolveDefaultProviderModelSelection(providers, settings.defaultModelSelection) ??
    settings.defaultModelSelection ??
    fallbackSelection
  );
}

export function useBotModelDisplay(
  bot: Pick<Bot, "modelSelection" | "modelPools">,
  environmentId: EnvironmentId,
) {
  const settings = useEnvironmentSettings(environmentId);
  const providers = useBotProviders(environmentId);
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const activePool = bot.modelPools
    ? bot.modelPools[bot.modelPools.runRole].filter((r) => r.enabled)
    : [];
  const primary = activePool[0]?.selection ?? bot.modelSelection;
  const extraCount = Math.max(0, activePool.length - 1);
  const entry = entries.find((p) => p.instanceId === primary.instanceId);
  const resolvedSlug = entry
    ? resolveSelectableModel(entry.driverKind, primary.model, entry.models)
    : null;
  const matchedModel = entry?.models.find((item) => item.slug === (resolvedSlug ?? primary.model));
  const label = matchedModel
    ? getTriggerDisplayModelName(matchedModel, entry?.driverKind)
    : primary.model;
  const fullLabel = extraCount > 0 ? `${label} +${extraCount}` : label;
  return { entry, label, extraCount, fullLabel };
}

export function BotModelSummary({
  bot,
  environmentId,
}: {
  bot: Pick<Bot, "modelSelection" | "modelPools">;
  environmentId: EnvironmentId;
}) {
  const { entry, label, extraCount, fullLabel } = useBotModelDisplay(bot, environmentId);

  return (
    <SharedTooltipTrigger
      label={fullLabel}
      render={
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden" />
      }
    >
      {entry ? (
        <ProviderInstanceIcon
          driverKind={entry.driverKind}
          displayName={entry.displayName}
          accentColor={entry.accentColor}
          acpRegistryAgentId={entry.acpRegistryAgentId}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          size="compact"
        />
      ) : null}
      <span className="min-w-0 truncate">{label}</span>
      {extraCount > 0 ? (
        <span className="shrink-0 text-muted-foreground tabular-nums">+{extraCount}</span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

function nextCandidateSelection(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  existing: ReadonlyArray<ModelSelection>,
  requireTextGeneration: boolean,
  fallback: ModelSelection,
): ModelSelection {
  const ordered = [...entries].sort((a, b) => Number(b.enabled) - Number(a.enabled));
  for (const entry of ordered) {
    if (!entry.enabled) continue;
    for (const model of entry.models) {
      if (model.isLegacy) continue;
      if (requireTextGeneration && model.supportsTextGeneration === false) continue;
      const slug = model.slug.toLowerCase();
      if (slug === "auto" || slug === "default") continue;
      const candidate = createModelSelection(entry.instanceId, model.slug);
      if (!existing.some((item) => modelSelectionsEqual(item, candidate))) {
        return candidate;
      }
    }
  }
  return fallback;
}

export function BotModelField({
  value,
  onChange,
  environmentId,
  issue,
  reset,
  isDirty = true,
  disabled,
  onOpenProviderSetup,
}: {
  value: BotModelPools;
  onChange: (value: BotModelPools) => void;
  environmentId: EnvironmentId;
  issue: ReturnType<typeof poolIssue>;
  reset: () => void;
  isDirty?: boolean;
  disabled: boolean;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
}) {
  const m = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useBotProviders(environmentId);
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const defaultSelection =
    resolveDefaultProviderModelSelection(providers, settings.defaultModelSelection) ??
    settings.defaultModelSelection ??
    fallbackSelection;

  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{m(msg("Main Run"))}</div>
          <p className="text-xs text-muted-foreground">{m(botsMessages.mainRunHint)}</p>
        </div>
        <ToggleGroup
          aria-label={m(msg("Main Run"))}
          value={[value.runRole]}
          onValueChange={(next) => {
            const selected = next[0];
            if (selected === "brain" || selected === "small") {
              onChange({ ...value, runRole: selected });
            }
          }}
        >
          {roles.map((k) => (
            <Toggle key={k} value={k}>
              {m(roleLabels[k])}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>

      {roles.map((k) => {
        const rows = value[k];
        const enabledCount = rows.filter((r) => r.enabled).length;
        const isGatePool = k === "small" && value.runRole === "brain";
        const hint =
          k === "brain"
            ? botsMessages.brainPoolHint
            : value.runRole === "small"
              ? botsMessages.smallPoolMainHint
              : botsMessages.smallPoolHint;
        const update = (members: typeof rows) => onChange({ ...value, [k]: members });
        const move = (i: number, j: number) => {
          const copy = [...rows];
          copy.splice(j, 0, ...copy.splice(i, 1));
          update(copy);
        };
        const gateDisabledReason = isGatePool
          ? (instanceId: ProviderInstanceId, slug: string) => {
              const entry = entries.find((p) => p.instanceId === instanceId);
              const model = entry?.models.find((item) => item.slug === slug);
              return model?.supportsTextGeneration === false
                ? m(botsMessages.gateModelUnsupported)
                : null;
            }
          : undefined;

        return (
          <SettingsGroup key={k} data-bot-model-pool={k} className="min-w-0">
            <div className="flex items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">{m(roleLabels[k])}</div>
                <p className="text-xs text-muted-foreground">{m(hint)}</p>
              </div>
              <Badge variant={enabledCount > 0 ? "secondary" : "outline"} size="sm">
                <span className="tabular-nums">
                  {enabledCount}/{rows.length}
                </span>
              </Badge>
            </div>

            {rows.length === 0 ? (
              <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
                {m(botsMessages.noModelsInPool)}
              </div>
            ) : (
              rows.map((row, i) => {
                const { instanceId, model, options } = row.selection;
                const entry = entries.find((p) => p.instanceId === instanceId);
                const select = (selection: ModelSelection) =>
                  update(rows.map((r) => (r === row ? { ...r, selection } : r)));
                return (
                  <div
                    key={row.id}
                    data-bot-model-member={row.id}
                    className="flex flex-wrap items-center gap-2 px-3 py-2 sm:px-4"
                  >
                    <span className="w-5 shrink-0 text-center text-xs font-medium text-muted-foreground tabular-nums">
                      {i + 1}
                    </span>
                    <div
                      className={`flex min-w-0 flex-1 basis-56 flex-wrap items-center gap-1.5 ${row.enabled ? "" : "opacity-55"}`}
                    >
                      <ProviderModelPicker
                        environmentId={environmentId}
                        disabled={disabled}
                        activeInstanceId={instanceId}
                        model={model}
                        lockedProvider={null}
                        instanceEntries={entries}
                        modelOptionsByInstance={getCustomModelOptionsByInstance(
                          settings,
                          providers,
                          instanceId,
                          model,
                        )}
                        isComposerOwned={false}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        {...(gateDisabledReason
                          ? { getModelDisabledReason: gateDisabledReason }
                          : {})}
                        {...(onOpenProviderSetup ? { onOpenProviderSetup } : {})}
                        onInstanceModelChange={(id, slug) =>
                          select(pickModelSelection(row.selection, id, slug))
                        }
                      />
                      {entry ? (
                        <TraitsPicker
                          provider={entry.driverKind}
                          models={entry.models}
                          model={model}
                          modelOptions={options ?? []}
                          allowPromptInjectedEffort={false}
                          includePlanAgent={false}
                          disabled={disabled}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          onModelOptionsChange={(next) =>
                            select(createModelSelection(instanceId, model, next))
                          }
                        />
                      ) : null}
                      {!entry || !entry.enabled ? (
                        <Badge variant="error" size="sm">
                          {m(botsMessages.providerUnavailable)}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Switch
                        aria-label={m(botsMessages.toggleModelEnabled)}
                        checked={row.enabled}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          update(rows.map((r) => (r === row ? { ...r, enabled: checked } : r)))
                        }
                      />
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={m(msg("Move up"))}
                        disabled={disabled || i === 0}
                        onClick={() => move(i, i - 1)}
                      >
                        <ArrowUpIcon />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={m(msg("Move down"))}
                        disabled={disabled || i === rows.length - 1}
                        onClick={() => move(i, i + 1)}
                      >
                        <ArrowDownIcon />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={m(botsMessages.removeModel)}
                        disabled={disabled}
                        onClick={() => update(rows.filter((r) => r !== row))}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  </div>
                );
              })
            )}

            <div className="px-2 py-1.5 sm:px-3">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() =>
                  update([
                    ...rows,
                    {
                      id: randomUUID(),
                      enabled: true,
                      selection: nextCandidateSelection(
                        entries,
                        rows.map((r) => r.selection),
                        isGatePool,
                        rows.at(-1)?.selection ?? value.brain[0]?.selection ?? defaultSelection,
                      ),
                    },
                  ])
                }
              >
                <PlusIcon />
                {m(botsMessages.addModel)}
              </Button>
            </div>
          </SettingsGroup>
        );
      })}

      {issue ? (
        <p role="alert" className="px-1 text-xs text-destructive">
          {m(issue)}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
        <span>
          {value.runRole === "brain"
            ? m(msg("Existing gates use the small brain for this Bot only."))
            : m(msg("Existing gates keep their own models for this Bot."))}
        </span>
        {isDirty ? (
          <Button type="button" size="xs" variant="ghost" onClick={reset}>
            <RotateCcwIcon />
            {m(msg("Undo changes"))}
          </Button>
        ) : null}
      </div>
    </fieldset>
  );
}
