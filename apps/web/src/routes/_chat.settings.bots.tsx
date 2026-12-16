import { useAtomValue } from "@effect/atom-react";
import { createFileRoute } from "@tanstack/react-router";
import {
  AuthFilesystemReadScope,
  isBuiltInBotTemplateId,
  type Bot,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useState } from "react";

import { BotAvatar } from "../bots/BotAvatar";
import { LiveBotAvatarCustomizer } from "../bots/BotAvatarCustomizer";
import { botsMessages } from "../bots/messages";
import { botEnvironment, openBotDialog } from "../bots/state";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

const emptyBots: readonly Bot[] = [];

function TemplateDetails({
  templateId,
  environmentId,
}: {
  templateId: string;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const result = useAtomValue(botEnvironment.template({ environmentId, input: { templateId } }));
  const bots = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const usedBy = AsyncResult.getOrElse(bots, () => emptyBots)
    .filter((bot) => bot.source.kind === "template" && bot.source.templateId === templateId)
    .map(({ name }) => name);

  if (result._tag !== "Success") {
    return (
      <p className="text-sm text-muted-foreground">
        {m(result._tag === "Failure" ? botsMessages.templateFailed : botsMessages.loading)}
      </p>
    );
  }

  const { manifest, version, source } = result.value;
  return (
    <SettingsSection
      title={manifest.displayName}
      titleAction={
        <Button
          size="sm"
          variant="outline"
          disabled={!canCreate}
          onClick={() => openBotDialog("new", { templateId })}
        >
          {m(botsMessages.createFromTemplate)}
        </Button>
      }
    >
      <SettingsRow
        title={m(botsMessages.templateSource)}
        description={m(source === "built-in" ? botsMessages.builtIn : botsMessages.imported)}
      />
      <SettingsRow
        title={m(botsMessages.templateVersion)}
        description={
          <code className="break-all">{version.kind === "git" ? version.sha : version.sha256}</code>
        }
      />
      <SettingsRow
        title={m(botsMessages.defaultSchedules)}
        description={
          manifest.defaultSchedules.length ? (
            <p className="whitespace-pre-line">
              {manifest.defaultSchedules
                .map(({ cron, prompt }) => `${cron} · ${prompt}`)
                .join("\n")}
            </p>
          ) : (
            m(botsMessages.none)
          )
        }
      />
      <SettingsRow
        title={m(botsMessages.topics)}
        description={manifest.allowedTopics.join(", ") || m(botsMessages.none)}
      />
      <SettingsRow
        title={m(botsMessages.credentials)}
        description={manifest.credentialRefs.join(", ") || m(botsMessages.none)}
      />
      <SettingsRow
        title={m(botsMessages.usedBy)}
        description={usedBy.join(", ") || m(botsMessages.none)}
      />
    </SettingsSection>
  );
}

function ImportTemplateDialog({
  environmentId,
  onClose,
  onImport,
}: {
  environmentId: EnvironmentId;
  onClose: () => void;
  onImport: (templateId: string) => void;
}) {
  const m = useMessages();
  const [dir, setDir] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const importTemplate = useAtomCommand(botEnvironment.importTemplate, { reportFailure: false });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{m(botsMessages.importTemplate)}</DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!dir.trim() || busy) return;
            setBusy(true);
            setFailed(false);
            const result = await importTemplate({ environmentId, input: { dir: dir.trim() } });
            setBusy(false);
            if (result._tag === "Success") onImport(result.value.id);
            else setFailed(true);
          }}
        >
          <DialogPanel>
            <div className="grid gap-1.5">
              <Label htmlFor="bot-template-dir">{m(botsMessages.templateDirectory)}</Label>
              <Input
                id="bot-template-dir"
                required
                value={dir}
                onChange={(event) => setDir(event.target.value)}
              />
            </div>
            {failed && (
              <p role="alert" className="text-sm text-destructive">
                {m(botsMessages.importFailed)}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {m(botsMessages.cancel)}
            </Button>
            <Button type="submit" disabled={busy || !dir.trim()}>
              {m(botsMessages.importTemplate)}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function TemplateSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const canImport = useAtomValue(botEnvironment.importTemplate.permissionAtom(environmentId));
  const canReadDirectory = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const templates = useAtomValue(botEnvironment.templates({ environmentId, input: {} }));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  return (
    <>
      <SettingsSection
        title={m(botsMessages.templates)}
        titleAction={
          <Button
            size="sm"
            variant="outline"
            disabled={!canImport || !canReadDirectory}
            onClick={() => setImportOpen(true)}
          >
            {m(botsMessages.importTemplate)}
          </Button>
        }
      >
        {templates._tag === "Success" ? (
          templates.value.map((template) => (
            <SettingsRow
              key={template.id}
              title={template.displayName}
              description={[template.id, ...template.defaultSchedules.map(({ cron }) => cron)].join(
                " · ",
              )}
              status={m(
                isBuiltInBotTemplateId(template.id) ? botsMessages.builtIn : botsMessages.imported,
              )}
              control={
                <div className="flex flex-wrap gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setSelectedId(template.id)}>
                    {m(botsMessages.viewTemplate)}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canCreate}
                    onClick={() => openBotDialog("new", { templateId: template.id })}
                  >
                    {m(botsMessages.newBot)}
                  </Button>
                </div>
              }
            />
          ))
        ) : (
          <SettingsRow
            title={m(
              templates._tag === "Failure" ? botsMessages.templateFailed : botsMessages.loading,
            )}
          />
        )}
      </SettingsSection>
      {selectedId && (
        <TemplateDetails key={selectedId} templateId={selectedId} environmentId={environmentId} />
      )}
      {importOpen && (
        <ImportTemplateDialog
          environmentId={environmentId}
          onClose={() => setImportOpen(false)}
          onImport={(id) => {
            setImportOpen(false);
            setSelectedId(id);
          }}
        />
      )}
    </>
  );
}

function BotsAppearanceSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const bots = AsyncResult.getOrElse(botsResult, () => emptyBots);

  return (
    <SettingsSection
      title={m(botsMessages.name)}
      titleAction={
        <Button
          size="sm"
          variant="outline"
          disabled={!canCreate}
          onClick={() => openBotDialog("new")}
        >
          {m(botsMessages.newBot)}
        </Button>
      }
    >
      {botsResult._tag !== "Success" ? (
        <SettingsRow
          title={m(botsResult._tag === "Failure" ? botsMessages.loadFailed : botsMessages.loading)}
        />
      ) : bots.length === 0 ? (
        <SettingsRow title={m(botsMessages.empty)} />
      ) : (
        bots.map((bot) => {
          const isExpanded = expandedBotId === bot.id;
          return (
            <div key={bot.id} data-settings-bot-row={bot.id}>
              <SettingsRow
                title={
                  <span className="inline-flex items-center gap-2.5">
                    <BotAvatar avatar={bot.avatar} />
                    <span>{bot.name}</span>
                  </span>
                }
                description={`${bot.modelSelection.model} · ${m(bot.status === "enabled" ? botsMessages.enabled : botsMessages.disabled)}`}
                control={
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant={isExpanded ? "secondary" : "outline"}
                      onClick={() => setExpandedBotId(isExpanded ? null : bot.id)}
                    >
                      {m(isExpanded ? botsMessages.avatarHide : botsMessages.avatarCustomize)}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => openBotDialog("manage", { botId: bot.id, environmentId })}
                    >
                      {m(botsMessages.settings)}
                    </Button>
                  </div>
                }
              />
              {isExpanded ? (
                <div className="border-t border-border bg-muted/20 px-4 py-3">
                  <LiveBotAvatarCustomizer bot={bot} environmentId={environmentId} />
                </div>
              ) : null}
            </div>
          );
        })
      )}
    </SettingsSection>
  );
}

function BotSettings() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    <SettingsPageContainer>
      {environmentId && (
        <>
          <BotsAppearanceSettings key={`bots-${environmentId}`} environmentId={environmentId} />
          <TemplateSettings key={environmentId} environmentId={environmentId} />
        </>
      )}
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/bots")({
  component: BotSettings,
});
