import { randomUUID } from "../lib/utils";
import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_TEXT_GENERATION_MODEL,
  isBotProviderDriver,
  ProviderInstanceId,
  type BotModelPools,
  type ModelSelection,
  type EnvironmentId,
  type ScheduleChecks,
} from "@t3tools/contracts";
import { createModelSelection, modelSelectionsEqual } from "@t3tools/shared/model";
import { msg, useMessages } from "gt-react";
import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../components/chat/TraitsPicker";
import { Button } from "../components/ui/button";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../modelSelection";
import { providerInstanceEntriesFor } from "../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";

const fallback = {
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_TEXT_GENERATION_MODEL,
};
export function singleModel(selection: ModelSelection = fallback): BotModelPools {
  return { runRole: "brain", brain: [{ id: "primary", enabled: true, selection }], small: [] };
}
const labels = { brain: msg("Brain"), small: msg("Small brain") };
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

export function BotModelField({
  value,
  onChange,
  environmentId,
  issue,
  reset,
  disabled,
}: {
  value: BotModelPools;
  onChange: (value: BotModelPools) => void;
  environmentId: EnvironmentId;
  issue: ReturnType<typeof poolIssue>;
  reset: () => void;
  disabled: boolean;
}) {
  const m = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const providers = (
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS
  ).filter((p) => isBotProviderDriver(p.driver));
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const roles = ["brain", "small"] as const;
  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{m(msg("Model priority"))}</strong>
        <label>
          {m(msg("Main Run"))}{" "}
          <select
            className="rounded border bg-background p-1"
            value={value.runRole}
            onChange={(e) =>
              onChange({ ...value, runRole: e.target.value === "small" ? "small" : "brain" })
            }
          >
            {roles.map((k) => (
              <option key={k} value={k}>
                {m(labels[k])}
              </option>
            ))}
          </select>
        </label>
      </div>
      {roles.map((k) => {
        const rows = value[k];
        const update = (members: typeof rows) => onChange({ ...value, [k]: members });
        const move = (i: number, j: number) => {
          const copy = [...rows];
          copy.splice(j, 0, ...copy.splice(i, 1));
          update(copy);
        };
        return (
          <section key={k} className="min-w-0 overflow-hidden rounded-xl border">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <strong>{m(labels[k])}</strong>
              <span className="text-xs text-muted-foreground">
                {m(msg("In order"))} · {rows.filter((r) => r.enabled).length}/{rows.length}{" "}
                {m(msg("Enabled"))}
              </span>
            </div>
            {rows.map((row, i) => {
              const { instanceId, model, options } = row.selection;
              const entry = entries.find((p) => p.instanceId === instanceId);
              const select = (selection: ModelSelection) =>
                update(rows.map((r) => (r === row ? { ...r, selection } : r)));
              return (
                <div
                  key={row.id}
                  className="flex flex-wrap items-center gap-1 border-t bg-muted/30 px-2 py-2"
                >
                  <span className="px-1 text-xs tabular-nums">
                    {m(msg("Member"))} {i + 1}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      update(rows.map((r) => (r === row ? { ...r, enabled: !r.enabled } : r)))
                    }
                  >
                    {row.enabled ? m(msg("Disable")) : m(msg("Enable"))}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={m(msg("Move up"))}
                    disabled={!i}
                    onClick={() => move(i, i - 1)}
                  >
                    ↑
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={m(msg("Move down"))}
                    disabled={i === rows.length - 1}
                    onClick={() => move(i, i + 1)}
                  >
                    ↓
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => update(rows.filter((r) => r !== row))}
                  >
                    {m(msg("Delete"))}
                  </Button>
                  <div
                    className={`flex min-w-0 flex-1 basis-48 flex-wrap items-center gap-1 rounded-lg bg-muted p-1 ${row.enabled ? "" : "opacity-60"}`}
                  >
                    {(!entry || !entry.enabled) && (
                      <span className="break-all text-xs text-destructive">
                        {instanceId} · {model}
                      </span>
                    )}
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
                      onInstanceModelChange={(id, slug) => {
                        if (id !== instanceId || slug !== model)
                          select(createModelSelection(id, slug));
                      }}
                    />
                    {entry && (
                      <TraitsPicker
                        provider={entry.driverKind}
                        models={entry.models}
                        model={model}
                        modelOptions={options ?? []}
                        allowPromptInjectedEffort={false}
                        includePlanAgent={false}
                        disabled={disabled}
                        onModelOptionsChange={(next) =>
                          select(createModelSelection(instanceId, model, next))
                        }
                      />
                    )}
                  </div>
                </div>
              );
            })}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="m-1"
              onClick={() =>
                update([
                  ...rows,
                  {
                    id: randomUUID(),
                    enabled: true,
                    selection: rows.at(-1)?.selection ?? value.brain[0]?.selection ?? fallback,
                  },
                ])
              }
            >
              ＋ {m(msg("Add member"))}
            </Button>
          </section>
        );
      })}
      {issue && (
        <p role="alert" className="text-destructive">
          {m(issue)}
        </p>
      )}
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {value.runRole === "brain"
            ? m(msg("Existing gates use the small brain for this Bot only."))
            : m(msg("Existing gates keep their own models for this Bot."))}
        </span>
        <Button type="button" size="sm" variant="outline" onClick={reset}>
          {m(msg("Undo changes"))}
        </Button>
      </div>
    </fieldset>
  );
}
