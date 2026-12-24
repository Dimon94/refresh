import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  isBotCredentialReferenceName,
  type Bot,
  type BotAvatar as BotAvatarContract,
  type BotModelPools,
  type TemplateManifest,
} from "@t3tools/contracts/bots";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { DialogFooter, DialogPanel } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useAtomCommand } from "../state/use-atom-command";
import { BotAvatarField } from "./BotAvatarCustomizer";
import {
  BotModelField,
  poolIssue,
  singleModel,
  useDefaultBotModelSelection,
} from "./BotModelField";
import { botsMessages } from "./messages";
import { botEnvironment, closeBotDialog } from "./state";

const emptyTemplates: readonly TemplateManifest[] = [];
const defaultNewBotAvatar: BotAvatarContract = {
  shape: "blob",
  color: "orange",
  eyes: "oval",
};

export function NewBotForm({
  environmentId,
  initialTemplateId,
  onCreate,
  onCancel,
}: {
  environmentId: EnvironmentId;
  initialTemplateId: string | undefined;
  onCreate: (bot: Bot) => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const result = useAtomValue(botEnvironment.templates({ environmentId, input: {} }));
  const templates = AsyncResult.getOrElse(result, () => emptyTemplates);
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(botEnvironment.create, { reportFailure: false });
  const defaultModelSelection = useDefaultBotModelSelection(environmentId);
  const [blank, setBlank] = useState(false);
  const [templateId, setTemplateId] = useState(initialTemplateId ?? "");
  const [name, setName] = useState<string>();
  const [customAvatar, setCustomAvatar] = useState<BotAvatarContract | undefined>(undefined);
  const [draftPools, setPools] = useState<BotModelPools>();
  const [soul, setSoul] = useState("");
  const [prompt, setPrompt] = useState("");
  const [refs, setRefs] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"credentials" | "save" | null>(null);
  const template = templates.find((item) => item.id === templateId);
  const displayRefs = refs ?? (blank ? "" : (template?.credentialRefs.join(", ") ?? ""));
  const displayName = name ?? (blank ? "" : (template?.displayName ?? ""));
  const displayAvatar =
    customAvatar ??
    (blank ? defaultNewBotAvatar : (template?.defaultAvatar ?? defaultNewBotAvatar));
  const model =
    draftPools ??
    (!blank ? template?.defaultModelPools : undefined) ??
    singleModel(defaultModelSelection);
  const issue = poolIssue(model, blank ? [] : (template?.defaultSchedules ?? []));
  const ready =
    !issue &&
    displayName.trim() !== "" &&
    (blank ? soul.trim() !== "" && prompt.trim() !== "" : !!template);
  const choices = templates.map((item) => ({ value: item.id, label: item.displayName }));

  const openProviderSetup = (instanceId: ProviderInstanceId) => {
    closeBotDialog();
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId },
    });
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!canCreate || !ready || busy) return;
        const credentialRefs = displayRefs
          .split(",")
          .map((ref) => ref.trim())
          .filter(Boolean);
        if (credentialRefs.some((ref) => !isBotCredentialReferenceName(ref))) {
          setError("credentials");
          return;
        }
        setBusy(true);
        setError(null);
        const response = await create({
          environmentId,
          input: {
            name: displayName,
            ...(customAvatar ? { avatar: customAvatar } : {}),
            ...(draftPools || !template?.defaultModelPools
              ? { modelPools: draftPools ?? model }
              : {}),
            credentialRefs,
            from: blank
              ? { kind: "manual", prompt: [soul.trim(), prompt.trim()].join("\n\n") }
              : { kind: "template", templateId },
          },
        });
        setBusy(false);
        if (response._tag === "Success") onCreate(response.value);
        else setError("save");
      }}
    >
      <DialogPanel>
        <div className="grid gap-5">
          <div className="flex items-center justify-between gap-2">
            <ToggleGroup
              aria-label={m(botsMessages.settingsSourceSection)}
              value={[blank ? "blank" : "template"]}
              onValueChange={(next) => {
                const mode = next[0];
                if (mode !== "template" && mode !== "blank") return;
                setPools(undefined);
                setBlank(mode === "blank");
                setName(undefined);
                setRefs(undefined);
              }}
            >
              <Toggle value="template">{m(botsMessages.fromTemplate)}</Toggle>
              <Toggle value="blank">{m(botsMessages.blankBot)}</Toggle>
            </ToggleGroup>
          </div>

          {!blank ? (
            <SettingsSection title={m(botsMessages.settingsTemplateSection)}>
              <SettingsRow
                title={m(botsMessages.templates)}
                control={
                  <Select
                    items={choices}
                    value={templateId || null}
                    onValueChange={(id) => {
                      setPools(undefined);
                      setTemplateId(id ?? "");
                      setName(undefined);
                      setRefs(undefined);
                    }}
                  >
                    <SelectTrigger id="bot-template" className="w-full sm:w-64">
                      <SelectValue placeholder={m(botsMessages.chooseTemplate)} />
                    </SelectTrigger>
                    <SelectPopup>
                      {choices.map((choice) => (
                        <SelectItem key={choice.value} value={choice.value}>
                          {choice.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
              {result._tag === "Failure" ? (
                <SettingsRow
                  title={
                    <span role="alert" className="text-destructive">
                      {m(botsMessages.templateFailed)}
                    </span>
                  }
                />
              ) : null}
              {template ? (
                <>
                  <SettingsRow
                    title={m(botsMessages.schedule)}
                    description={
                      template.defaultSchedules
                        .map(({ cron, prompt: schedulePrompt }) => `${cron} · ${schedulePrompt}`)
                        .join("\n") || m(botsMessages.none)
                    }
                  />
                  <SettingsRow
                    title={m(botsMessages.topics)}
                    description={template.allowedTopics.join(", ") || m(botsMessages.none)}
                  />
                </>
              ) : null}
            </SettingsSection>
          ) : null}

          <SettingsSection title={m(botsMessages.settingsIdentitySection)}>
            <SettingsRow
              title={m(botsMessages.botName)}
              control={
                <Input
                  id="new-bot-name"
                  aria-label={m(botsMessages.botName)}
                  value={displayName}
                  disabled={!canCreate || busy}
                  onChange={(event) => setName(event.target.value)}
                  className="w-full sm:w-64"
                  required
                />
              }
            />
            <BotAvatarField
              value={displayAvatar}
              onChange={setCustomAvatar}
              disabled={!canCreate || busy}
            />
          </SettingsSection>

          {blank ? (
            <SettingsSection title={m(botsMessages.settingsInstructionsSection)} variant="plain">
              <div className="grid gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="bot-persona">{m(botsMessages.soul)}</Label>
                  <Textarea
                    id="bot-persona"
                    value={soul}
                    placeholder={m(botsMessages.soulPlaceholder)}
                    onChange={(event) => setSoul(event.target.value)}
                    required
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="bot-prompt">{m(botsMessages.prompt)}</Label>
                  <Textarea
                    id="bot-prompt"
                    value={prompt}
                    placeholder={m(botsMessages.promptPlaceholder)}
                    onChange={(event) => setPrompt(event.target.value)}
                    required
                  />
                </div>
              </div>
            </SettingsSection>
          ) : null}

          <SettingsSection title={m(botsMessages.settingsModelsSection)} variant="plain">
            <BotModelField
              value={model}
              onChange={setPools}
              reset={() => setPools(undefined)}
              isDirty={draftPools !== undefined}
              issue={issue}
              environmentId={environmentId}
              disabled={busy || !canCreate}
              onOpenProviderSetup={openProviderSetup}
            />
          </SettingsSection>

          <SettingsSection title={m(botsMessages.settingsAccessSection)}>
            <SettingsRow
              title={m(botsMessages.credentials)}
              description={m(botsMessages.credentialsHint)}
              control={
                <Input
                  id="new-bot-credentials"
                  aria-label={m(botsMessages.credentials)}
                  value={displayRefs}
                  disabled={!canCreate || busy}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setRefs(event.target.value)}
                  className="w-full sm:w-64"
                />
              }
            />
          </SettingsSection>

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {m(error === "credentials" ? botsMessages.credentialError : botsMessages.saveFailed)}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          {m(botsMessages.cancel)}
        </Button>
        <Button type="submit" disabled={!ready || !canCreate || busy}>
          {m(botsMessages.createBot)}
        </Button>
      </DialogFooter>
    </form>
  );
}
