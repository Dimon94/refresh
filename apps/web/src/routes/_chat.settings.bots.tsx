import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createFileRoute } from "@tanstack/react-router";
import {
  AuthFilesystemReadScope,
  isBuiltInBotTemplateId,
  type Bot,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import {
  BotIcon,
  FolderInputIcon,
  PaletteIcon,
  PlusIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { BotAvatar } from "../bots/BotAvatar";
import { LiveBotAvatarCustomizer } from "../bots/BotAvatarCustomizer";
import { BotModelSummary } from "../bots/BotModelField";
import { botsMessages } from "../bots/messages";
import { botEnvironment, openBotDialog } from "../bots/state";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Switch } from "../components/ui/switch";
import { toastManager } from "../components/ui/toast";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

const emptyBots: readonly Bot[] = [];

function TemplateDetails({
  templateId,
  environmentId,
  onClose,
}: {
  templateId: string;
  environmentId: EnvironmentId;
  onClose: () => void;
}) {
  const m = useMessages();
  const templateAtom = botEnvironment.template({ environmentId, input: { templateId } });
  const result = useAtomValue(templateAtom);
  const refreshTemplate = useAtomRefresh(templateAtom);
  const bots = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const usedBy = AsyncResult.getOrElse(bots, () => emptyBots)
    .filter((bot) => bot.source.kind === "template" && bot.source.templateId === templateId)
    .map(({ name }) => name);

  if (result._tag === "Failure") {
    return (
      <div className="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-card px-3 py-3 sm:px-4">
        <p role="alert" className="text-sm text-destructive-foreground">
          {m(botsMessages.templateFailed)}
        </p>
        <Button type="button" size="xs" variant="outline" onClick={refreshTemplate}>
          {m(botsMessages.avatarRetry)}
        </Button>
      </div>
    );
  }

  if (result._tag !== "Success") {
    return <p className="text-sm text-muted-foreground">{m(botsMessages.loading)}</p>;
  }

  const { manifest, version, source } = result.value;
  return (
    <SettingsSection
      title={manifest.displayName}
      headerAction={
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={!canCreate}
            onClick={() => openBotDialog("new", { templateId, environmentId })}
          >
            <PlusIcon />
            {m(botsMessages.createFromTemplate)}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(botsMessages.close)}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
      }
    >
      <SettingsRow
        title={m(botsMessages.templateSource)}
        control={
          <Badge variant="secondary" size="sm">
            {m(source === "built-in" ? botsMessages.builtIn : botsMessages.imported)}
          </Badge>
        }
      />
      <SettingsRow
        title={m(botsMessages.templateVersion)}
        description={
          <code className="break-all font-mono">
            {version.kind === "git" ? version.sha : version.sha256}
          </code>
        }
      />
      <SettingsRow
        title={m(botsMessages.defaultSchedules)}
        description={
          manifest.defaultSchedules.length ? (
            <span className="whitespace-pre-line">
              {manifest.defaultSchedules
                .map(({ cron, prompt }) => `${cron} · ${prompt}`)
                .join("\n")}
            </span>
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
            {failed ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {m(botsMessages.importFailed)}
              </p>
            ) : null}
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
  const templatesAtom = botEnvironment.templates({ environmentId, input: {} });
  const templates = useAtomValue(templatesAtom);
  const refreshTemplates = useAtomRefresh(templatesAtom);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const detailsPanelId = useId();
  return (
    <>
      <SettingsSection
        title={m(botsMessages.templates)}
        headerAction={
          <Button
            size="xs"
            variant="outline"
            disabled={!canImport || !canReadDirectory}
            onClick={() => setImportOpen(true)}
          >
            <FolderInputIcon />
            {m(botsMessages.importTemplate)}
          </Button>
        }
      >
        {templates._tag === "Success" ? (
          templates.value.map((template) => {
            const isSelected = selectedId === template.id;
            return (
              <SettingsRow
                key={template.id}
                title={
                  <span className="inline-flex items-center gap-2">
                    <span>{template.displayName}</span>
                    <Badge variant="secondary" size="sm">
                      {m(
                        isBuiltInBotTemplateId(template.id)
                          ? botsMessages.builtIn
                          : botsMessages.imported,
                      )}
                    </Badge>
                  </span>
                }
                description={[
                  template.id,
                  ...template.defaultSchedules.map(({ cron }) => cron),
                ].join(" · ")}
                control={
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="xs"
                      variant={isSelected ? "secondary" : "ghost"}
                      aria-expanded={isSelected}
                      aria-controls={detailsPanelId}
                      onClick={() => setSelectedId(isSelected ? null : template.id)}
                    >
                      {m(botsMessages.viewTemplate)}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canCreate}
                      onClick={() =>
                        openBotDialog("new", { templateId: template.id, environmentId })
                      }
                    >
                      <PlusIcon />
                      {m(botsMessages.newBot)}
                    </Button>
                  </div>
                }
              />
            );
          })
        ) : templates._tag === "Failure" ? (
          <SettingsRow
            title={
              <span role="alert" className="text-destructive-foreground">
                {m(botsMessages.templateFailed)}
              </span>
            }
            control={
              <Button type="button" size="xs" variant="outline" onClick={refreshTemplates}>
                {m(botsMessages.avatarRetry)}
              </Button>
            }
          />
        ) : (
          <SettingsRow title={m(botsMessages.loading)} />
        )}
      </SettingsSection>
      {selectedId ? (
        <div id={detailsPanelId}>
          <TemplateDetails
            key={selectedId}
            templateId={selectedId}
            environmentId={environmentId}
            onClose={() => setSelectedId(null)}
          />
        </div>
      ) : null}
      {importOpen ? (
        <ImportTemplateDialog
          environmentId={environmentId}
          onClose={() => setImportOpen(false)}
          onImport={(id) => {
            setImportOpen(false);
            setSelectedId(id);
          }}
        />
      ) : null}
    </>
  );
}

function BotSettingsRowItem({
  bot,
  environmentId,
  isExpanded,
  onToggleExpand,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  isExpanded: boolean;
  onToggleExpand: () => void;
}) {
  const m = useMessages();
  const canToggle = useAtomValue(botEnvironment.setEnabled.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setEnabled, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const customizerPanelId = useId();
  const enabled = bot.status === "enabled";

  const toggle = async (next: boolean) => {
    setBusy(true);
    const result = await setEnabled({ environmentId, input: { botId: bot.id, enabled: next } });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: m(botsMessages.saveFailed) });
    }
  };

  return (
    <SettingsRow
      data-settings-bot-row={bot.id}
      title={
        <span className="inline-flex min-w-0 items-center gap-2.5">
          <BotAvatar avatar={bot.avatar} />
          <span className="truncate">{bot.name}</span>
          <Badge variant={enabled ? "success" : "secondary"} size="sm">
            {m(enabled ? botsMessages.enabled : botsMessages.disabled)}
          </Badge>
        </span>
      }
      description={<BotModelSummary bot={bot} environmentId={environmentId} />}
      control={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant={isExpanded ? "secondary" : "ghost"}
            aria-expanded={isExpanded}
            aria-controls={customizerPanelId}
            onClick={onToggleExpand}
          >
            <PaletteIcon />
            {m(isExpanded ? botsMessages.avatarHide : botsMessages.avatarCustomize)}
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              openBotDialog("manage", { botId: bot.id, environmentId, tab: "settings" })
            }
          >
            <Settings2Icon />
            {m(botsMessages.settings)}
          </Button>
          <Switch
            aria-label={m(botsMessages.enabled)}
            checked={enabled}
            disabled={!canToggle || busy}
            onCheckedChange={(next) => void toggle(next)}
          />
        </div>
      }
    >
      {isExpanded ? (
        <div
          id={customizerPanelId}
          className="mt-3 mb-2 rounded-lg border border-border/60 bg-muted/20 p-3"
        >
          <LiveBotAvatarCustomizer bot={bot} environmentId={environmentId} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function BotsAppearanceSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const botsAtom = botEnvironment.list({ environmentId, input: {} });
  const botsResult = useAtomValue(botsAtom);
  const refreshBots = useAtomRefresh(botsAtom);
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const bots = AsyncResult.getOrElse(botsResult, () => emptyBots);

  return (
    <SettingsSection
      title={m(botsMessages.name)}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={!canCreate}
          onClick={() => openBotDialog("new", { environmentId })}
        >
          <PlusIcon />
          {m(botsMessages.newBot)}
        </Button>
      }
    >
      {botsResult._tag === "Failure" ? (
        <SettingsRow
          title={
            <span role="alert" className="text-destructive-foreground">
              {m(botsMessages.loadFailed)}
            </span>
          }
          control={
            <Button type="button" size="xs" variant="outline" onClick={refreshBots}>
              {m(botsMessages.avatarRetry)}
            </Button>
          }
        />
      ) : botsResult._tag !== "Success" ? (
        <SettingsRow title={m(botsMessages.loading)} />
      ) : bots.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>{m(botsMessages.empty)}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        bots.map((bot) => (
          <BotSettingsRowItem
            key={bot.id}
            bot={bot}
            environmentId={environmentId}
            isExpanded={expandedBotId === bot.id}
            onToggleExpand={() => setExpandedBotId(expandedBotId === bot.id ? null : bot.id)}
          />
        ))
      )}
    </SettingsSection>
  );
}

function BotSettings() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    <SettingsPageContainer>
      {environmentId ? (
        <>
          <BotsAppearanceSettings key={`bots-${environmentId}`} environmentId={environmentId} />
          <TemplateSettings key={environmentId} environmentId={environmentId} />
        </>
      ) : null}
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/bots")({
  component: BotSettings,
});
