import { useAtomValue } from "@effect/atom-react";
import {
  BOT_AUTONOMY_MODES,
  botAutonomyModeConfig,
  resolveBotAutonomyMode,
} from "@t3tools/client-runtime/state/bots";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  BOT_MAX_RUNS_PER_HOUR_LIMIT,
  DEFAULT_BOT_RUNTIME_MODE,
  isBotCredentialReferenceName,
  type Bot,
  type BotAutonomyMode,
  type BotModelPools,
} from "@t3tools/contracts/bots";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";

import { useMessages } from "gt-react";
import { useState } from "react";

import { runtimeModeConfig, runtimeModeOptions } from "../components/chat/runtimeModeConfig";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs";
import { toastManager } from "../components/ui/toast";
import { useAtomCommand } from "../state/use-atom-command";

import { BotModelField, poolIssue, singleModel } from "./BotModelField";
import { botsMessages } from "./messages";
import { botEnvironment } from "./state";

const commaList = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

export function BotSettingsForm({
  bot,
  environmentId,
  onNavigate,
  section,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  section: "identity" | "models" | "advanced";
  onNavigate: () => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const [name, setName] = useState(bot.name);

  const [draftPools, setPools] = useState<BotModelPools>();
  const model = draftPools ?? bot.modelPools ?? singleModel(bot.modelSelection);
  const issue =
    section === "models" && (draftPools || bot.modelPools) ? poolIssue(model, bot.schedules) : null;
  const initialRefs = bot.credentialRefs.join(", ");
  const initialTopics = bot.allowedTopics.join(", ");
  const initialRuntimeMode = bot.runtimeMode ?? DEFAULT_BOT_RUNTIME_MODE;
  const initialAutonomyMode = resolveBotAutonomyMode(bot);
  const [refs, setRefs] = useState(initialRefs);
  const [topics, setTopics] = useState(initialTopics);
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>(initialRuntimeMode);
  const [autonomyMode, setAutonomyMode] = useState<BotAutonomyMode>(initialAutonomyMode);
  const initialLimit = bot.wakeBreaker ? String(bot.wakeBreaker.maxRunsPerHour) : "";
  const [limit, setLimit] = useState(initialLimit);
  const maxRunsPerHour = Number(limit);
  const limitInvalid =
    section === "advanced" &&
    bot.wakeBreaker !== undefined &&
    !(
      Number.isInteger(maxRunsPerHour) &&
      maxRunsPerHour >= 1 &&
      maxRunsPerHour <= BOT_MAX_RUNS_PER_HOUR_LIMIT
    );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"credentials" | "save" | null>(null);

  const isDirty =
    name !== bot.name ||
    draftPools !== undefined ||
    refs !== initialRefs ||
    topics !== initialTopics ||
    runtimeMode !== initialRuntimeMode ||
    autonomyMode !== initialAutonomyMode ||
    limit !== initialLimit;

  const openProviderSetup = (instanceId: ProviderInstanceId) => {
    onNavigate();
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId },
    });
  };

  const discard = () => {
    setName(bot.name);

    setPools(undefined);
    setRefs(initialRefs);
    setTopics(initialTopics);
    setRuntimeMode(initialRuntimeMode);
    setAutonomyMode(initialAutonomyMode);
    setLimit(initialLimit);
    setError(null);
  };

  return (
    <form
      className="grid min-w-0 gap-5"
      onSubmit={async (event) => {
        event.preventDefault();
        if (issue || limitInvalid || !canUpdate || busy || !isDirty) return;
        const credentialRefs = commaList(refs);
        if (
          section === "advanced" &&
          credentialRefs.some((ref) => !isBotCredentialReferenceName(ref))
        ) {
          setError("credentials");
          return;
        }
        setError(null);
        setBusy(true);
        const result = await update({
          environmentId,
          input: {
            botId: bot.id,
            patch: {
              ...(section === "identity" ? { name } : {}),
              ...(draftPools ? { modelPools: draftPools } : {}),
              ...(runtimeMode !== initialRuntimeMode ? { runtimeMode } : {}),
              ...(autonomyMode !== initialAutonomyMode ? { autonomyMode } : {}),
              ...(limit !== initialLimit ? { maxRunsPerHour } : {}),
              ...(section === "advanced"
                ? { credentialRefs, allowedTopics: commaList(topics) }
                : {}),
            },
          },
        });
        setBusy(false);
        if (result._tag === "Failure") {
          setError("save");
          return;
        }
        setPools(undefined);
        toastManager.add({ type: "success", title: m(botsMessages.settingsSaved) });
      }}
    >
      {section === "identity" && (
        <SettingsSection title={m(botsMessages.settingsIdentitySection)}>
          <SettingsRow
            title={m(botsMessages.botName)}
            control={
              <Input
                id="bot-settings-name"
                aria-label={m(botsMessages.botName)}
                value={name}
                disabled={!canUpdate || busy}
                onChange={(event) => setName(event.target.value)}
                className="w-full sm:w-64"
                required
              />
            }
          />
        </SettingsSection>
      )}

      {section === "models" && (
        <SettingsSection title={m(botsMessages.settingsModelsSection)} variant="plain">
          <BotModelField
            value={model}
            onChange={setPools}
            reset={() => setPools(undefined)}
            isDirty={draftPools !== undefined}
            issue={issue}
            environmentId={environmentId}
            disabled={busy || !canUpdate}
            onOpenProviderSetup={openProviderSetup}
          />
        </SettingsSection>
      )}

      {section === "advanced" && (
        <>
          {bot.wakeBreaker ? (
            <SettingsSection title={m(botsMessages.settingsWakeSection)}>
              <SettingsRow
                title={m(botsMessages.hourlyLimit)}
                description={m(botsMessages.hourlyLimitHint)}
                status={
                  limitInvalid ? (
                    <span role="alert" className="text-destructive">
                      {m(botsMessages.hourlyLimitInvalid)}
                    </span>
                  ) : undefined
                }
                control={
                  <Input
                    id="bot-settings-hourly-limit"
                    type="number"
                    min={1}
                    max={BOT_MAX_RUNS_PER_HOUR_LIMIT}
                    step={1}
                    aria-label={m(botsMessages.hourlyLimit)}
                    aria-invalid={limitInvalid}
                    value={limit}
                    disabled={!canUpdate || busy}
                    onChange={(event) => setLimit(event.target.value)}
                    className="w-full sm:w-24"
                  />
                }
              />
              <SettingsRow
                title={m(botsMessages.coalescing)}
                description={m(botsMessages.coalescingHint)}
                control={
                  <Badge variant="secondary" size="sm">
                    {m(botsMessages.alwaysOn)}
                  </Badge>
                }
              />
            </SettingsSection>
          ) : null}

          <SettingsSection title={m(botsMessages.settingsAccessSection)}>
            <SettingsRow
              title={m(botsMessages.autonomyMode)}
              description={m(botAutonomyModeConfig[autonomyMode].description)}
              control={
                <Tabs
                  value={autonomyMode}
                  onValueChange={(value) => {
                    if (!canUpdate || busy) return;
                    if (value === "manual" || value === "supervised" || value === "auto") {
                      setAutonomyMode(value);
                    }
                  }}
                >
                  <TabsList
                    variant="segmented"
                    size="sm"
                    aria-label={m(botsMessages.autonomyMode)}
                    data-bot-autonomy-mode-tabs
                  >
                    {BOT_AUTONOMY_MODES.map((mode) => (
                      <TabsTab
                        key={mode}
                        value={mode}
                        disabled={!canUpdate || busy}
                        data-bot-autonomy-mode={mode}
                      >
                        {m(botAutonomyModeConfig[mode].label)}
                      </TabsTab>
                    ))}
                  </TabsList>
                </Tabs>
              }
            />
            <SettingsRow
              title={m(botsMessages.runtimeMode)}
              description={m(botsMessages.runtimeModeHint)}
              control={
                <div className="w-full sm:w-64">
                  <Select
                    value={runtimeMode}
                    disabled={!canUpdate || busy}
                    onValueChange={(value) => {
                      if (
                        value === "approval-required" ||
                        value === "auto-accept-edits" ||
                        value === "auto" ||
                        value === "full-access"
                      ) {
                        setRuntimeMode(value);
                      }
                    }}
                  >
                    <SelectTrigger
                      id="bot-settings-runtime-mode"
                      size="sm"
                      className="w-full min-w-0"
                      aria-label={m(botsMessages.runtimeMode)}
                    >
                      <SelectValue>{m(runtimeModeConfig[runtimeMode].label)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {runtimeModeOptions.map((mode) => (
                        <SelectItem key={mode} value={mode}>
                          <div className="flex flex-col gap-0.5">
                            <span>{m(runtimeModeConfig[mode].label)}</span>
                            <span className="text-xs text-muted-foreground">
                              {m(runtimeModeConfig[mode].description)}
                            </span>
                          </div>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              }
            />
            <SettingsRow
              title={m(botsMessages.credentials)}
              description={m(botsMessages.credentialsHint)}
              control={
                <Input
                  id="bot-settings-credentials"
                  aria-label={m(botsMessages.credentials)}
                  value={refs}
                  disabled={!canUpdate || busy}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setRefs(event.target.value)}
                  className="w-full sm:w-64"
                />
              }
            />
            <SettingsRow
              title={m(botsMessages.topics)}
              description={m(botsMessages.topicsHint)}
              control={
                <Input
                  id="bot-settings-topics"
                  aria-label={m(botsMessages.topics)}
                  value={topics}
                  disabled={!canUpdate || busy}
                  onChange={(event) => setTopics(event.target.value)}
                  className="w-full sm:w-64"
                />
              }
            />
            <SettingsRow
              title={m(botsMessages.autoApprovedTools)}
              description={m(botsMessages.autoApprovedToolsHint)}
              control={
                bot.autoApprovedTools?.length ? (
                  <div className="flex max-w-xs flex-wrap justify-end gap-1">
                    {bot.autoApprovedTools.map((tool) => (
                      <Badge key={tool} variant="secondary" size="sm">
                        <span className="font-mono">
                          {tool === "refresh_bots"
                            ? [tool, "emit", "refresh.inbox"].join(" → ")
                            : tool}
                        </span>
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">{m(botsMessages.none)}</span>
                )
              }
            />
          </SettingsSection>

          {bot.source.kind === "template" ? (
            <TemplateSource
              templateId={bot.source.templateId}
              environmentId={environmentId}
              onNavigate={onNavigate}
            />
          ) : null}
        </>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {m(error === "credentials" ? botsMessages.credentialError : botsMessages.saveFailed)}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-3">
        {isDirty ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={discard}>
            {m(botsMessages.discardChanges)}
          </Button>
        ) : null}
        <Button
          type="submit"
          size="sm"
          disabled={!isDirty || !!issue || limitInvalid || !canUpdate || busy || !name.trim()}
        >
          {m(botsMessages.save)}
        </Button>
      </div>
    </form>
  );
}

function TemplateSource({
  templateId,
  environmentId,
  onNavigate,
}: {
  templateId: string;
  environmentId: EnvironmentId;
  onNavigate: () => void;
}) {
  const m = useMessages();
  const result = useAtomValue(botEnvironment.template({ environmentId, input: { templateId } }));
  const version = result._tag === "Success" ? result.value.version : null;
  return (
    <SettingsSection title={m(botsMessages.settingsTemplateSection)}>
      <SettingsRow
        title={m(botsMessages.templateSource)}
        control={
          <Button
            size="xs"
            variant="outline"
            render={<Link to="/settings/bots" onClick={onNavigate} />}
          >
            {templateId}
          </Button>
        }
      />
      {version ? (
        <SettingsRow
          title={m(botsMessages.templateVersion)}
          description={
            <code className="break-all font-mono text-xs">
              {version.kind === "git" ? version.sha : version.sha256}
            </code>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
