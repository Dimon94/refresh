import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  isBotCredentialReferenceName,
  type Bot,
  type BotModelPools,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { useAtomCommand } from "../state/use-atom-command";
import { BotAvatar } from "./BotAvatar";
import { BotAvatarCustomizer } from "./BotAvatarCustomizer";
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
  const canUpdate = useAtomValue(botEnvironment.update.permissionAtom(environmentId));
  const update = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const [name, setName] = useState(bot.name);
  const [avatar, setAvatar] = useState(bot.avatar);
  const [draftPools, setPools] = useState<BotModelPools>();
  const model = draftPools ?? bot.modelPools ?? singleModel(bot.modelSelection);
  const issue = draftPools || bot.modelPools ? poolIssue(model, bot.schedules) : null;
  const [refs, setRefs] = useState(bot.credentialRefs.join(", "));
  const [topics, setTopics] = useState(bot.allowedTopics.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"credentials" | "save" | null>(null);

  return (
    <form
      className="grid gap-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (issue || !canUpdate || busy) return;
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
              credentialRefs,
              allowedTopics: commaList(topics),
            },
          },
        });
        setBusy(false);
        if (result._tag === "Failure") setError("save");
      }}
    >
      <div className="grid gap-1.5">
        <Label htmlFor="bot-settings-name">{m(botsMessages.botName)}</Label>
        <Input
          id="bot-settings-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
        />
      </div>
      <div className="grid gap-1.5">
        <div className="flex items-center justify-between">
          <Label>{m(botsMessages.avatar)}</Label>
          <BotAvatar avatar={avatar} />
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <BotAvatarCustomizer value={avatar} onChange={setAvatar} disabled={!canUpdate || busy} />
        </div>
      </div>
      <BotModelField
        value={model}
        onChange={setPools}
        reset={() => setPools(undefined)}
        issue={issue}
        environmentId={environmentId}
        disabled={busy || !canUpdate}
      />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium">
          {m(msg("Auto-approved tools for delegated Runs"))}
        </span>
        <div className="text-xs break-all text-muted-foreground">
          {bot.autoApprovedTools?.length
            ? bot.autoApprovedTools.map((tool) => (
                <div key={tool}>
                  {tool === "refresh_bots" ? [tool, "emit", "refresh.inbox"].join(" → ") : tool}
                </div>
              ))
            : m(botsMessages.none)}
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="bot-settings-credentials">{m(botsMessages.credentials)}</Label>
        <Input
          id="bot-settings-credentials"
          value={refs}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setRefs(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="bot-settings-topics">{m(botsMessages.topics)}</Label>
        <Input
          id="bot-settings-topics"
          value={topics}
          onChange={(event) => setTopics(event.target.value)}
        />
      </div>
      {bot.source.kind === "template" && (
        <TemplateSource
          templateId={bot.source.templateId}
          environmentId={environmentId}
          onNavigate={onNavigate}
        />
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {m(error === "credentials" ? botsMessages.credentialError : botsMessages.saveFailed)}
        </p>
      )}
      <div>
        <Button type="submit" size="sm" disabled={!!issue || !canUpdate || busy || !name.trim()}>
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
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      <dt className="text-muted-foreground">{m(botsMessages.templateSource)}</dt>
      <dd>
        <Link to="/settings/bots" onClick={onNavigate} className="underline">
          {templateId}
        </Link>
      </dd>
      {version && (
        <>
          <dt className="text-muted-foreground">{m(botsMessages.templateVersion)}</dt>
          <dd>
            <code className="break-all text-xs">
              {version.kind === "git" ? version.sha : version.sha256}
            </code>
          </dd>
        </>
      )}
    </dl>
  );
}
