import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  DEFAULT_BOT_RUNTIME_MODE,
  isBotCredentialReferenceName,
  type Bot,
  type BotModelPools,
  type EnvironmentId,
  type ProviderInstanceId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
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
import { toastManager } from "../components/ui/toast";
import { useAtomCommand } from "../state/use-atom-command";
import { BotAvatarField } from "./BotAvatarCustomizer";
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
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  onNavigate: () => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const [draftName, setDraftName] = useState<string>();
  const [draftAvatar, setDraftAvatar] = useState<Bot["avatar"]>();
  const [draftPools, setPools] = useState<BotModelPools>();
  const name = draftName ?? bot.name;
  const avatar = draftAvatar ?? bot.avatar;
  const model = draftPools ?? bot.modelPools ?? singleModel(bot.modelSelection);
  const issue = draftPools || bot.modelPools ? poolIssue(model, bot.schedules) : null;
  const initialRefs = bot.credentialRefs.join(", ");
  const initialTopics = bot.allowedTopics.join(", ");
  const initialRuntimeMode = bot.runtimeMode ?? DEFAULT_BOT_RUNTIME_MODE;
  const [draftRefs, setDraftRefs] = useState<string>();
  const [draftTopics, setDraftTopics] = useState<string>();
  const [draftRuntimeMode, setDraftRuntimeMode] = useState<RuntimeMode>();
  const refs = draftRefs ?? initialRefs;
  const topics = draftTopics ?? initialTopics;
  const runtimeMode = draftRuntimeMode ?? initialRuntimeMode;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"credentials" | "save" | null>(null);

  const isDirty =
    name !== bot.name ||
    !Equal.equals(avatar, bot.avatar) ||
    draftPools !== undefined ||
    refs !== initialRefs ||
    topics !== initialTopics ||
    runtimeMode !== initialRuntimeMode;

  const openProviderSetup = (instanceId: ProviderInstanceId) => {
    onNavigate();
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId },
    });
  };

  const resetDrafts = () => {
    setDraftName(undefined);
    setDraftAvatar(undefined);
    setPools(undefined);
    setDraftRefs(undefined);
    setDraftTopics(undefined);
    setDraftRuntimeMode(undefined);
  };

  const discard = () => {
    resetDrafts();
    setError(null);
  };

  return (
    <form
      className="grid min-w-0 gap-5"
      onSubmit={async (event) => {
        event.preventDefault();
        if (issue || !canUpdate || busy || !isDirty) return;
        const credentialRefs = commaList(refs);
        if (credentialRefs.some((ref) => !isBotCredentialReferenceName(ref))) {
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
              name,
              avatar,
              ...(draftPools ? { modelPools: draftPools } : {}),
              ...(runtimeMode !== initialRuntimeMode ? { runtimeMode } : {}),
              credentialRefs,
              allowedTopics: commaList(topics),
            },
          },
        });
        setBusy(false);
        if (result._tag === "Failure") {
          setError("save");
          return;
        }
        resetDrafts();
        toastManager.add({ type: "success", title: m(botsMessages.settingsSaved) });
      }}
    >
      <SettingsSection title={m(botsMessages.settingsIdentitySection)}>
        <SettingsRow
          title={m(botsMessages.botName)}
          control={
            <Input
              id="bot-settings-name"
              aria-label={m(botsMessages.botName)}
              value={name}
              disabled={!canUpdate || busy}
              onChange={(event) => {
                const next = event.target.value;
                setDraftName(next === bot.name ? undefined : next);
              }}
              className="w-full sm:w-64"
              required
            />
          }
        />
        <BotAvatarField
          value={avatar}
          onChange={(next) => setDraftAvatar(Equal.equals(next, bot.avatar) ? undefined : next)}
          disabled={!canUpdate || busy}
        />
      </SettingsSection>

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

      <SettingsSection title={m(botsMessages.settingsAccessSection)}>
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
                    setDraftRuntimeMode(value === initialRuntimeMode ? undefined : value);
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
              onChange={(event) => {
                const next = event.target.value;
                setDraftRefs(next === initialRefs ? undefined : next);
              }}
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
              onChange={(event) => {
                const next = event.target.value;
                setDraftTopics(next === initialTopics ? undefined : next);
              }}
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
                      {tool === "refresh_bots" ? [tool, "emit", "refresh.inbox"].join(" → ") : tool}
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

      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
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
          disabled={!isDirty || !!issue || !canUpdate || busy || !name.trim()}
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
