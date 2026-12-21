import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { useProject } from "../state/entities";
import { botsMessages } from "./messages";
import { botEnvironment } from "./state";

const memoryEntries = ["MEMORY.md", "memory/"];

export function BotHome({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const m = useMessages();
  const project = useProject(scopeProjectRef(environmentId, bot.homeProjectId));
  return (
    <div className="grid min-w-0 gap-5 text-sm">
      <SettingsSection title={m(botsMessages.home)}>
        <SettingsRow
          title={m(botsMessages.templateDirectory)}
          description={
            <code className="break-all font-mono text-xs text-muted-foreground">
              {project?.workspaceRoot ?? m(botsMessages.none)}
            </code>
          }
        />
        <SettingsRow
          title={m(botsMessages.homeDetails)}
          control={
            <div className="flex flex-wrap gap-1.5">
              {memoryEntries.map((entry) => (
                <Badge key={entry} variant="secondary" size="sm">
                  <span className="font-mono">{entry}</span>
                </Badge>
              ))}
            </div>
          }
        />
      </SettingsSection>
      {bot.source.kind === "template" ? (
        <BotTemplateDefinition environmentId={environmentId} templateId={bot.source.templateId} />
      ) : null}
    </div>
  );
}

function BotTemplateDefinition({
  environmentId,
  templateId,
}: {
  environmentId: EnvironmentId;
  templateId: string;
}) {
  const m = useMessages();
  const templateAtom = botEnvironment.template({ environmentId, input: { templateId } });
  const result = useAtomValue(templateAtom);
  const refreshTemplate = useAtomRefresh(templateAtom);
  return (
    <SettingsSection title={m(botsMessages.templateDefinition)}>
      {AsyncResult.isSuccess(result) ? (
        <>
          <div className="px-3 py-3 sm:px-4">
            <pre className="max-h-48 overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs">
              {JSON.stringify(result.value.manifest, null, 2)}
            </pre>
          </div>
          {(
            [
              [botsMessages.soul, result.value.soul],
              [botsMessages.prompt, result.value.prompt],
            ] as const
          ).map(([label, value]) =>
            value === undefined ? null : (
              <details key={label} className="min-w-0 px-3 py-2.5 sm:px-4">
                <summary className="cursor-pointer text-sm font-medium text-foreground">
                  {m(label)}
                </summary>
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-3 text-xs">
                  {value}
                </pre>
              </details>
            ),
          )}
        </>
      ) : result._tag === "Failure" ? (
        <SettingsRow
          title={
            <span role="alert" className="text-destructive-foreground">
              {m(botsMessages.templateFailed)}
            </span>
          }
          control={
            <Button type="button" size="xs" variant="outline" onClick={refreshTemplate}>
              {m(botsMessages.avatarRetry)}
            </Button>
          }
        />
      ) : (
        <SettingsRow title={m(botsMessages.loading)} />
      )}
    </SettingsSection>
  );
}
