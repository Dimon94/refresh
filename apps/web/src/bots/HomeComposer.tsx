import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import {
  ArrowUpIcon,
  BotIcon,
  ChevronDownIcon,
  FolderIcon,
  MessageSquareDashedIcon,
  PlusIcon,
} from "lucide-react";
import { useState } from "react";

import { openCommandPalette } from "../commandPaletteBus";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import { readLastUsedProjectKey, useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useProjects } from "../state/entities";
import { botsMessages } from "./messages";
import { openBotDialog } from "./state";

export function HomeComposer({ environmentId }: { environmentId: EnvironmentId | null }) {
  const m = useMessages();
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, openScratchProject, startScratchThread } = useScratchProject();
  const [prompt, setPrompt] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const activeProjects = projects.filter(
    (project) => project.environmentId === environmentId && !project.archivedAt,
  );
  const lastUsedKey = readLastUsedProjectKey();
  const selectedProject =
    activeProjects.find((project) => project.id === selectedProjectId) ??
    activeProjects.find(
      (project) =>
        scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === lastUsedKey,
    ) ??
    activeProjects[0] ??
    null;

  const scratchTarget = scratchEnvironmentId(environmentId);
  const disabled = !environmentId || submitting;

  async function submit(rawText: string) {
    const text = rawText.trim();
    if (!text || disabled) return;
    setSubmitting(true);
    try {
      if (selectedProject) {
        await handleNewThread(scopeProjectRef(selectedProject.environmentId, selectedProject.id), {
          prompt: text,
        });
        setPrompt("");
        return;
      }
      if (scratchTarget) {
        const scratch = await openScratchProject(scratchTarget);
        if (scratch) {
          await handleNewThread(scopeProjectRef(scratch.environmentId, scratch.id), {
            prompt: text,
          });
          setPrompt("");
        }
        return;
      }
      openCommandPalette({ open: "add-project" });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="grid gap-3">
      <div className="rounded-2xl border border-border/70 bg-card p-3 shadow-xs transition-colors focus-within:border-border">
        <textarea
          aria-label={m(botsMessages.homeComposerPlaceholder)}
          rows={2}
          disabled={disabled}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit(prompt);
            }
          }}
          placeholder={m(
            environmentId
              ? botsMessages.homeComposerPlaceholder
              : botsMessages.homeComposerDisconnected,
          )}
          className="w-full resize-none bg-transparent px-1 py-0.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
        />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedProject ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button size="sm-pill" variant="outline" disabled={disabled}>
                      <FolderIcon className="size-3.5" aria-hidden />
                      <span className="max-w-44 truncate">{selectedProject.title}</span>
                      <ChevronDownIcon className="size-3.5 text-muted-foreground" aria-hidden />
                    </Button>
                  }
                />
                <MenuPopup align="start">
                  {activeProjects.map((project) => (
                    <MenuItem key={project.id} onClick={() => setSelectedProjectId(project.id)}>
                      <FolderIcon className="size-3.5" aria-hidden />
                      <span className="truncate">{project.title}</span>
                    </MenuItem>
                  ))}
                  <MenuSeparator />
                  <MenuItem onClick={() => openCommandPalette({ open: "add-project" })}>
                    <PlusIcon className="size-3.5" aria-hidden />
                    <span>{m(botsMessages.addProject)}</span>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : (
              <Button
                size="sm-pill"
                variant="outline"
                disabled={!environmentId}
                onClick={() => openCommandPalette({ open: "add-project" })}
              >
                <PlusIcon className="size-3.5" aria-hidden />
                {m(botsMessages.addProject)}
              </Button>
            )}
          </div>
          <Button
            size="sm-pill"
            disabled={disabled || !prompt.trim()}
            onClick={() => void submit(prompt)}
          >
            <ArrowUpIcon className="size-3.5" aria-hidden />
            {m(botsMessages.homeComposerStart)}
          </Button>
        </div>
      </div>

      {activeProjects.length === 0 && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {scratchTarget && (
            <Button
              size="sm-pill"
              variant="outline"
              disabled={disabled}
              onClick={() => void startScratchThread(scratchTarget)}
            >
              <MessageSquareDashedIcon className="size-3.5" aria-hidden />
              {m(botsMessages.homeStartWithoutProject)}
            </Button>
          )}
          {environmentId && (
            <Button
              size="sm-pill"
              variant="outline"
              disabled={disabled}
              onClick={() => openBotDialog("new", { environmentId })}
            >
              <BotIcon className="size-3.5" aria-hidden />
              {m(botsMessages.newBot)}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
