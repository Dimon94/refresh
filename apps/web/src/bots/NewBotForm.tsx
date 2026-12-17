import { useAtomValue } from "@effect/atom-react";
import {
  isBotCredentialReferenceName,
  type Bot,
  type BotAvatar as BotAvatarContract,
  type EnvironmentId,
  type BotModelPools,
  type TemplateManifest,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useState } from "react";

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
import { useAtomCommand } from "../state/use-atom-command";
import { BotAvatar } from "./BotAvatar";
import { BotAvatarCustomizer } from "./BotAvatarCustomizer";
import { BotModelField, poolIssue, singleModel } from "./BotModelField";
import { botsMessages } from "./messages";
import { botEnvironment } from "./state";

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
  const result = useAtomValue(botEnvironment.templates({ environmentId, input: {} }));
  const templates = AsyncResult.getOrElse(result, () => emptyTemplates);
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(botEnvironment.create, { reportFailure: false });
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
  const model = draftPools ?? (!blank ? template?.defaultModelPools : undefined) ?? singleModel();
  const issue = poolIssue(model, blank ? [] : (template?.defaultSchedules ?? []));
  const ready =
    !issue &&
    displayName.trim() !== "" &&
    (blank ? soul.trim() !== "" && prompt.trim() !== "" : !!template);
  const choices = templates.map((item) => ({ value: item.id, label: item.displayName }));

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
            ...(draftPools ? { modelPools: draftPools } : {}),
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
        <div className="flex gap-2">
          <Button
            type="button"
            variant={blank ? "outline" : "secondary"}
            aria-pressed={!blank}
            onClick={() => {
              setPools(undefined);
              setBlank(false);
              setName(undefined);
              setRefs(undefined);
            }}
          >
            {m(botsMessages.fromTemplate)}
          </Button>
          <Button
            type="button"
            variant={blank ? "secondary" : "outline"}
            aria-pressed={blank}
            onClick={() => {
              setPools(undefined);
              setBlank(true);
              setName(undefined);
              setRefs(undefined);
            }}
          >
            {m(botsMessages.blankBot)}
          </Button>
        </div>
        {!blank ? (
          <div className="grid gap-1.5">
            <Label htmlFor="bot-template">{m(botsMessages.templates)}</Label>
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
              <SelectTrigger id="bot-template">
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
            {result._tag === "Failure" && <p role="alert">{m(botsMessages.templateFailed)}</p>}
            {template && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                <dt className="text-muted-foreground">{m(botsMessages.schedule)}</dt>
                <dd>
                  {template.defaultSchedules
                    .map(({ cron, prompt }) => `${cron} · ${prompt}`)
                    .join(", ") || m(botsMessages.none)}
                </dd>
                <dt className="text-muted-foreground">{m(botsMessages.topics)}</dt>
                <dd>{template.allowedTopics.join(", ") || m(botsMessages.none)}</dd>
              </dl>
            )}
          </div>
        ) : null}
        <div className="grid gap-1.5">
          <Label htmlFor="new-bot-name">{m(botsMessages.botName)}</Label>
          <Input
            id="new-bot-name"
            value={displayName}
            onChange={(event) => setName(event.target.value)}
            required
          />
        </div>
        <div className="grid gap-1.5">
          <div className="flex items-center justify-between">
            <Label>{m(botsMessages.avatar)}</Label>
            <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <span>{m(botsMessages.avatarPreview)}</span>
              <BotAvatar avatar={displayAvatar} />
            </span>
          </div>
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <BotAvatarCustomizer
              value={displayAvatar}
              onChange={setCustomAvatar}
              disabled={!canCreate || busy}
            />
          </div>
        </div>
        {blank && (
          <>
            <div className="grid gap-1.5">
              <Label htmlFor="bot-persona">{m(botsMessages.soul)}</Label>
              <Textarea
                id="bot-persona"
                value={soul}
                onChange={(event) => setSoul(event.target.value)}
                required
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="bot-prompt">{m(botsMessages.prompt)}</Label>
              <Textarea
                id="bot-prompt"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                required
              />
            </div>
          </>
        )}
        <BotModelField
          value={model}
          onChange={setPools}
          reset={() => setPools(undefined)}
          issue={issue}
          environmentId={environmentId}
          disabled={busy || !canCreate}
        />
        <div className="grid gap-1.5">
          <Label htmlFor="new-bot-credentials">{m(botsMessages.credentials)}</Label>
          <Input
            id="new-bot-credentials"
            value={displayRefs}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setRefs(event.target.value)}
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {m(error === "credentials" ? botsMessages.credentialError : botsMessages.saveFailed)}
          </p>
        )}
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
