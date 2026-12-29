import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { projectStructuredMemory } from "@t3tools/client-runtime/state/bots";
import {
  GLOBAL_STRUCTURED_MEMORY_SCOPE,
  StructuredMemoryKind,
  botStructuredMemoryScope,
  type Bot,
  type StructuredMemoryRecord,
  type StructuredMemoryScope,
} from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { GlobeIcon, BotIcon, PlusIcon, PencilIcon, Undo2Icon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { SettingsGroup } from "../components/settings/SettingsGroup";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectItem,
  SelectPopup,
} from "../components/ui/select";
import { useAtomCommand } from "../state/use-atom-command";
import { botEnvironment } from "./state";
import { botsMessages } from "./messages";

type Draft = Pick<StructuredMemoryRecord, "content" | "key" | "kind">;
type ProfileField = "about" | "instructions";

export function BotStructuredMemory({
  bot,
  environmentId,
  field,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  field?: ProfileField;
}) {
  return (
    <div className="grid min-w-0 gap-4">
      {!field && (
        <MemoryScope environmentId={environmentId} scope={GLOBAL_STRUCTURED_MEMORY_SCOPE} />
      )}
      <MemoryScope
        key={bot.id}
        environmentId={environmentId}
        scope={botStructuredMemoryScope(bot.id)}
        name={bot.name}
        {...(field ? { field } : {})}
      />
    </div>
  );
}

function MemoryScope({
  environmentId,
  scope,
  name,
  field,
}: {
  environmentId: EnvironmentId;
  scope: StructuredMemoryScope;
  name?: string;
  field?: ProfileField;
}) {
  const gt = useGT();
  const m = useMessages();
  const kinds = {
    preference: gt`Preference`,
    decision: gt`Decision`,
    fact: gt`Fact`,
    episode: gt`Episode`,
  };
  const query = botEnvironment.structuredMemories({ environmentId, input: { scope, limit: 500 } });
  const result = useAtomValue(query);
  const refresh = useAtomRefresh(query);
  const canAdd = useAtomValue(botEnvironment.confirmStructuredMemory.permissionAtom(environmentId));
  const canEdit = useAtomValue(
    botEnvironment.supersedeStructuredMemory.permissionAtom(environmentId),
  );
  const canRevoke = useAtomValue(
    botEnvironment.revokeStructuredMemory.permissionAtom(environmentId),
  );
  const add = useAtomCommand(botEnvironment.confirmStructuredMemory);
  const edit = useAtomCommand(botEnvironment.supersedeStructuredMemory);
  const revoke = useAtomCommand(botEnvironment.revokeStructuredMemory);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const { groups, active, retractedKeys } = projectStructuredMemory(
    result._tag === "Success" ? result.value : [],
  );
  const existing = field ? active.get("profile." + field) : undefined;
  const start = (entry?: Draft) => {
    setEditing(!!entry);
    setDraft(
      entry ?? {
        key: field ? "profile." + field : "",
        kind: field === "about" ? "fact" : field ? "decision" : "preference",
        content: "",
      },
    );
  };
  const save = async (entry: Draft) => {
    const input = { scope, key: entry.key.trim(), content: entry.content.trim(), kind: entry.kind };
    if (busy || !input.key || !input.content || (!editing && active.has(input.key))) return;
    setBusy(true);
    const answer = await (editing ? edit : add)({ environmentId, input });
    if (answer._tag === "Success") {
      setDraft(null);
      refresh();
    }
    setBusy(false);
  };
  const remove = async (key: string) => {
    setBusy(true);
    const answer = await revoke({ environmentId, input: { scope, key } });
    if (answer._tag === "Success") refresh();
    setBusy(false);
  };
  const duplicate = draft && !editing && active.has(draft.key.trim());
  return (
    <section data-memory-scope={scope} className="grid min-w-0 gap-2">
      <div className="flex items-center gap-2">
        {name ? <BotIcon className="size-4 shrink-0" /> : <GlobeIcon className="size-4 shrink-0" />}
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">
          {name ? gt`Only ${{ name }}` : gt`Global · All Bots`}
        </h3>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Refresh`}
          disabled={busy}
          onClick={refresh}
        >
          <RefreshCwIcon />
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={busy || !!draft || result._tag !== "Success" || (existing ? !canEdit : !canAdd)}
          onClick={() => start(existing)}
        >
          {existing ? <PencilIcon /> : <PlusIcon />}
          {existing ? gt`Edit` : gt`Add memory`}
        </Button>
      </div>
      {result._tag !== "Success" ? (
        <p className="text-xs text-muted-foreground">
          {m(result._tag === "Failure" ? botsMessages.memoryLoadFailed : botsMessages.loading)}
        </p>
      ) : (
        <>
          {draft && (
            <form
              className="grid gap-2 rounded-xl border p-3"
              onSubmit={(event) => {
                event.preventDefault();
                void save(draft);
              }}
            >
              {!field && (
                <div className="flex gap-2">
                  <Select
                    value={draft.kind}
                    disabled={busy}
                    onValueChange={(kind) => {
                      if (kind) setDraft({ ...draft, kind });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Memory type`}>
                      <SelectValue>{kinds[draft.kind]}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {StructuredMemoryKind.literals.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {kinds[kind]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Input
                    size="sm"
                    aria-label={gt`Memory key`}
                    placeholder={gt`Memory key`}
                    disabled={editing || busy}
                    value={draft.key}
                    onChange={(event) => setDraft({ ...draft, key: event.target.value })}
                    required
                  />
                </div>
              )}
              {duplicate && (
                <span
                  role="alert"
                  className="text-xs text-destructive"
                >{gt`This key already exists. Edit the existing memory.`}</span>
              )}
              <Textarea
                aria-label={gt`Content`}
                placeholder={gt`Content`}
                disabled={busy}
                value={draft.content}
                onChange={(event) => setDraft({ ...draft, content: event.target.value })}
                required
              />
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDraft(null)}
                >
                  {m(botsMessages.cancel)}
                </Button>
                <Button
                  type="submit"
                  size="xs"
                  disabled={
                    busy ||
                    !!duplicate ||
                    !draft.key.trim() ||
                    !draft.content.trim() ||
                    (editing ? !canEdit : !canAdd)
                  }
                >
                  {editing ? gt`Replace memory` : m(botsMessages.save)}
                </Button>
              </div>
            </form>
          )}
          {field ? (
            <p dir="auto" className="text-sm whitespace-pre-wrap text-muted-foreground">
              {existing?.content ?? m(botsMessages.memoryEmpty)}
            </p>
          ) : (
            <>
              {groups.length === 0 && !draft && (
                <p className="text-xs text-muted-foreground">{m(botsMessages.memoryEmpty)}</p>
              )}
              {groups.length > 0 && (
                <SettingsGroup className="bg-foreground/[0.035]">
                  {groups.map((group) => (
                    <div key={group.kind} className="grid gap-2 px-3 py-2.5">
                      <span className="text-2xs font-medium text-muted-foreground">
                        {kinds[group.kind]}
                      </span>
                      {group.entries.map((entry) => (
                        <div key={entry.key} className="flex min-w-0 items-center gap-2">
                          <div className="grid min-w-0 flex-1 gap-1">
                            <code className="text-xs font-medium break-all">{entry.key}</code>
                            <p
                              dir="auto"
                              className="text-xs break-words whitespace-pre-wrap text-muted-foreground"
                            >
                              {entry.content}
                            </p>
                          </div>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`Replace memory`}
                            title={gt`Replace memory`}
                            disabled={busy || !canEdit || !!draft}
                            onClick={() => start(entry)}
                          >
                            <PencilIcon />
                          </Button>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`Revoke memory`}
                            title={gt`Revoke memory`}
                            disabled={busy || !canRevoke || !!draft}
                            onClick={() => void remove(entry.key)}
                          >
                            <Undo2Icon />
                          </Button>
                        </div>
                      ))}
                    </div>
                  ))}
                </SettingsGroup>
              )}
              {retractedKeys.length > 0 && (
                <div
                  data-retracted-keys
                  className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                >
                  {gt`Revoked keys`}
                  {retractedKeys.map((key) => (
                    <code
                      key={key}
                      className="rounded-md bg-muted px-1.5 py-0.5 break-all line-through"
                    >
                      {key}
                    </code>
                  ))}
                </div>
              )}
            </>
          )}
          {result.value.length === 500 && (
            <span className="text-xs text-muted-foreground">{gt`Showing the latest 500 records.`}</span>
          )}
        </>
      )}
    </section>
  );
}
