import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveBotBoardDialogState,
  filterBotBoardItems,
  formatBotBoardShortId,
  groupBotBoardByLane,
  groupBotBoardByProject,
  summarizeBotBoardStepStages,
  type BotBoardFilterLane,
  type BotBoardViewMode,
} from "@t3tools/client-runtime/state/bot-board";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type Bot,
  type BotBoardItem,
  type BotBoardItemId,
  type BotBoardSnapshot,
  type BotId,
} from "@t3tools/contracts/bots";
import { ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { LayoutGridIcon, PlusIcon, RotateCcwIcon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../components/ui/empty";
import { Input } from "../components/ui/input";
import { ScrollArea } from "../components/ui/scroll-area";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs";
import { toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProjects } from "../state/entities";
import { useAtomCommand } from "../state/use-atom-command";
import { BotHeaderAvatar } from "./BotHeaderAvatar";
import { botBoardDialog, botEnvironment, closeBotBoardDialog } from "./state";

const LOADING_DELAY_MS = 250;

function formatElapsedShort(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours}h` : `${hours}h${rem}m`;
}

function blockerVariant(kind: BotBoardItem["blockerKind"]) {
  if (kind === "error" || kind === "stalled") return "error" as const;
  return "warning" as const;
}

function useDelayedLoading(loading: boolean): boolean {
  const [elapsed, setElapsed] = useState(false);
  if (!loading && elapsed) {
    setElapsed(false);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 250ms timer prevents loading skeleton flash on fast local RPC responses.
  useEffect(() => {
    if (!loading) {
      return;
    }
    const timer = window.setTimeout(() => setElapsed(true), LOADING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);
  return loading && elapsed;
}

export function BotDispatchBoardDialog() {
  const state = useAtomValue(botBoardDialog);
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) closeBotBoardDialog();
      }}
    >
      <DialogPopup className="sm:max-w-5xl">
        {state !== null ? (
          <BotDispatchBoardDialogBody
            key={`${state.environmentId}:${state.botId}`}
            environmentId={state.environmentId}
            botId={state.botId}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function BotDispatchBoardDialogBody({
  environmentId,
  botId,
}: {
  environmentId: EnvironmentId;
  botId: BotId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();

  const botsResult = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const bot: Bot | undefined = AsyncResult.isSuccess(botsResult)
    ? botsResult.value.find((candidate) => candidate.id === botId)
    : undefined;

  const boardResult = useAtomValue(
    botEnvironment.board.subscribe({ environmentId, input: { botId } }),
  );
  const canCreate = useAtomValue(botEnvironment.board.create.permissionAtom(environmentId));
  const canOperate = useAtomValue(botEnvironment.board.approve.permissionAtom(environmentId));

  const createCommand = useAtomCommand(botEnvironment.board.create, { reportFailure: false });
  const approveCommand = useAtomCommand(botEnvironment.board.approve, { reportFailure: false });
  const moveCommand = useAtomCommand(botEnvironment.board.move, { reportFailure: false });
  const archiveCommand = useAtomCommand(botEnvironment.board.archive, { reportFailure: false });

  const projects = useProjects();
  const envProjects = projects.filter((project) => project.environmentId === environmentId);
  const projectNameById = new Map<string, string>(
    envProjects.map((project) => [project.id, project.title] as const),
  );

  const [cachedSnapshot, setCachedSnapshot] = useState<BotBoardSnapshot | null>(null);
  if (AsyncResult.isSuccess(boardResult) && boardResult.value !== cachedSnapshot) {
    setCachedSnapshot(boardResult.value);
  }
  const activeSnapshot = AsyncResult.isSuccess(boardResult) ? boardResult.value : cachedSnapshot;

  const [filterLane, setFilterLane] = useState<BotBoardFilterLane>("all");
  const [viewMode, setViewMode] = useState<BotBoardViewMode>("kanban");
  const [query, setQuery] = useState("");
  const [showPrompt, setShowPrompt] = useState(false);
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newLane, setNewLane] = useState<"backlog" | "in_progress">("backlog");
  const [newProjectId, setNewProjectId] = useState<string>("");
  const [submittingCreate, setSubmittingCreate] = useState(false);
  const [busyItemId, setBusyItemId] = useState<BotBoardItemId | null>(null);

  const allItems = activeSnapshot?.items ?? [];
  const filteredItems = filterBotBoardItems(allItems, { lane: filterLane, query }, projectNameById);
  const hasActiveFilter = filterLane !== "all" || query.trim().length > 0;
  const uiState = deriveBotBoardDialogState({
    isInitial: boardResult._tag === "Initial",
    isFailure: boardResult._tag === "Failure",
    hasCachedSnapshot: cachedSnapshot !== null,
    totalVisibleItems: allItems.filter((item) => item.lane !== "archived").length,
    filteredItemsCount: filteredItems.length,
    hasActiveFilter,
  });
  const showSkeleton = useDelayedLoading(uiState === "loading");

  const lanes = groupBotBoardByLane(filteredItems);
  const repoGroups = groupBotBoardByProject(filteredItems, projectNameById, gt`General`);
  const counts = activeSnapshot?.counts;

  const openThread = (threadId: ThreadId) => {
    closeBotBoardDialog();
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  const handleRetry = () => {
    appAtomRegistry.refresh(botEnvironment.board.subscribe({ environmentId, input: { botId } }));
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newTitle.trim();
    if (!trimmed || submittingCreate || !canCreate) return;
    setSubmittingCreate(true);
    const result = await createCommand({
      environmentId,
      input: {
        botId,
        title: trimmed,
        lane: newLane,
        ...(newProjectId ? { projectId: ProjectId.make(newProjectId) } : {}),
      },
    });
    setSubmittingCreate(false);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not create task`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return;
    }
    setNewTitle("");
    setCreatingOpen(false);
  };

  const handleApprove = async (itemId: BotBoardItemId) => {
    if (!canOperate || busyItemId !== null) return;
    setBusyItemId(itemId);
    const result = await approveCommand({
      environmentId,
      input: { botId, itemId },
    });
    setBusyItemId(null);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not approve task`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const handleDispatch = async (itemId: BotBoardItemId) => {
    if (!canOperate || busyItemId !== null) return;
    setBusyItemId(itemId);
    const result = await moveCommand({
      environmentId,
      input: { botId, itemId, lane: "in_progress" },
    });
    setBusyItemId(null);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not start task`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const handleArchive = async (itemId: BotBoardItemId) => {
    if (!canOperate || busyItemId !== null) return;
    setBusyItemId(itemId);
    const result = await archiveCommand({
      environmentId,
      input: { botId, itemId },
    });
    setBusyItemId(null);
    if (!AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not archive task`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const renderCard = (item: BotBoardItem) => {
    const projectLabel =
      (item.projectId ? projectNameById.get(item.projectId) : undefined) ?? item.projectName;
    const shortId = formatBotBoardShortId(item.id);
    const fullId = `#${item.id}`;
    const isShortenedId = shortId !== fullId;
    const isBusy = busyItemId === item.id;
    const progressPercent =
      item.progressTotal > 0
        ? Math.min(100, Math.round((item.progressDone / item.progressTotal) * 100))
        : 0;
    const stageGroups = summarizeBotBoardStepStages(item.steps);

    return (
      <article
        key={item.id}
        data-board-card={item.id}
        className="flex min-w-0 flex-col gap-1.5 overflow-hidden rounded-lg border border-border bg-card p-2.5 text-xs"
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {item.lane === "needs_action" ? (
              <span className="shrink-0">
                <Badge size="sm" variant={blockerVariant(item.blockerKind)}>
                  {item.blockerKind === "approval"
                    ? gt`Approval`
                    : item.blockerKind === "stalled"
                      ? gt`Stalled`
                      : item.blockerKind === "error"
                        ? gt`Failed`
                        : item.blockerKind === "review_rejected"
                          ? gt`Review blocked`
                          : gt`Needs decision`}
                </Badge>
              </span>
            ) : item.lane === "in_progress" ? (
              <span className="shrink-0">
                <Badge size="sm" variant={item.activityPhase === "tool" ? "success" : "info"}>
                  {item.activityPhase === "tool" ? gt`Running tool` : gt`In progress`}
                </Badge>
              </span>
            ) : item.lane === "done" ? (
              <span className="shrink-0">
                <Badge size="sm" variant="success">
                  {gt`Done`}
                </Badge>
              </span>
            ) : null}
            {projectLabel ? (
              <span className="min-w-0 overflow-hidden">
                <Badge size="sm" variant="secondary">
                  <span dir="auto" className="block max-w-[7.5rem] truncate">
                    {projectLabel}
                  </span>
                </Badge>
              </span>
            ) : null}
            {item.lane === "in_progress" && item.contextHigh === true ? (
              <span className="shrink-0">
                <Badge size="sm" variant="warning">
                  {gt`Context high`}
                </Badge>
              </span>
            ) : null}
          </div>
          {isShortenedId ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    data-board-card-id={item.id}
                    className="min-w-0 max-w-[44%] shrink cursor-default truncate font-mono text-3xs text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                {shortId}
              </TooltipTrigger>
              <TooltipPopup side="top">
                <span dir="ltr" className="font-mono text-2xs">
                  {fullId}
                </span>
              </TooltipPopup>
            </Tooltip>
          ) : (
            <span
              data-board-card-id={item.id}
              className="min-w-0 max-w-[44%] shrink truncate font-mono text-3xs text-muted-foreground"
            >
              {shortId}
            </span>
          )}
        </div>

        {item.branch ? (
          <div className="flex min-w-0 items-center">
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    data-board-card-branch={item.id}
                    className="inline-flex min-w-0 max-w-full cursor-default focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <Badge size="sm" variant="outline">
                  <span dir="ltr" className="block max-w-[13rem] truncate font-mono">
                    {item.branch}
                  </span>
                </Badge>
              </TooltipTrigger>
              <TooltipPopup side="top">
                <span dir="ltr" className="font-mono text-2xs">
                  {item.branch}
                </span>
              </TooltipPopup>
            </Tooltip>
          </div>
        ) : null}

        <p dir="auto" className="break-words text-xs font-medium leading-snug text-foreground">
          {item.title}
        </p>

        {item.blockerSummary ? (
          <p className="break-words rounded-md bg-muted/60 px-2 py-1 text-2xs leading-relaxed text-muted-foreground">
            {item.blockerSummary}
          </p>
        ) : null}

        {item.lane === "in_progress" && item.activityLabel ? (
          <div className="flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 font-mono text-3xs text-foreground/85">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                item.activityPhase === "tool" ? "bg-success" : "bg-info",
              )}
            />
            <span className="min-w-0 flex-1 truncate">{item.activityLabel}</span>
          </div>
        ) : null}

        {item.progressTotal > 0 ? (
          <div className="flex items-center gap-2">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-border">
              <div
                className="h-full rounded-full bg-foreground/75 transition-[width] duration-200"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <span className="font-mono text-3xs tabular-nums text-muted-foreground">
              {item.progressDone}/{item.progressTotal}
            </span>
          </div>
        ) : null}

        {stageGroups.length > 0 ? (
          <div data-board-stage-groups className="flex flex-wrap items-center gap-1">
            {stageGroups.map((stage) => (
              <Badge
                key={stage.key}
                size="sm"
                variant={
                  stage.running > 0 ? "info" : stage.done === stage.total ? "success" : "outline"
                }
              >
                <span className="inline-flex max-w-full items-center gap-1 font-mono">
                  <span className="max-w-44 truncate">
                    {[stage.parallelGroup, stage.skills.length > 0 ? stage.skills.join("+") : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {stage.total > 1 ? (
                    <span className="shrink-0 tabular-nums">
                      {stage.done}/{stage.total}
                    </span>
                  ) : null}
                </span>
              </Badge>
            ))}
          </div>
        ) : null}

        {item.lane === "done" && item.outcomeSummary ? (
          <p className="truncate text-2xs text-muted-foreground">{item.outcomeSummary}</p>
        ) : null}

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="min-w-0 truncate text-2xs tabular-nums text-muted-foreground">
            {[item.executorLabel, formatElapsedShort(item.elapsedSec)].filter(Boolean).join(" · ")}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {item.lane === "needs_action" && !item.readOnly && canOperate ? (
              <Button
                type="button"
                size="micro"
                variant="outline"
                disabled={isBusy}
                onClick={() => void handleApprove(item.id)}
              >
                {gt`Approve`}
              </Button>
            ) : null}
            {item.lane === "backlog" && !item.readOnly && canOperate ? (
              <Button
                type="button"
                size="micro"
                variant="outline"
                disabled={isBusy}
                onClick={() => void handleDispatch(item.id)}
              >
                {gt`Dispatch`}
              </Button>
            ) : null}
            {item.linkedThreadId !== null ? (
              <Button
                type="button"
                size="micro"
                variant="ghost-muted"
                onClick={() => openThread(item.linkedThreadId!)}
              >
                {gt`Chat`}
              </Button>
            ) : null}
            {!item.readOnly && item.lane === "done" && canOperate ? (
              <Button
                type="button"
                size="micro"
                variant="ghost-muted"
                disabled={isBusy}
                onClick={() => void handleArchive(item.id)}
              >
                {gt`Archive`}
              </Button>
            ) : null}
          </div>
        </div>
      </article>
    );
  };

  const totalCount =
    (counts?.needsAction ?? 0) +
    (counts?.inProgress ?? 0) +
    (counts?.backlog ?? 0) +
    (counts?.doneToday ?? 0);

  return (
    <div
      className="flex h-[min(700px,calc(100vh-4rem))] min-h-0 flex-1 flex-col overflow-hidden"
      data-bot-dispatch-board-dialog={botId}
    >
      <DialogHeader>
        <div className="flex items-start justify-between gap-3 pe-8">
          <div className="flex min-w-0 items-center gap-2.5">
            {bot ? <BotHeaderAvatar bot={bot} environmentId={environmentId} size={26} /> : null}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle>
                  {bot ? gt`${{ name: bot.name }} · Dispatch board` : gt`Dispatch board`}
                </DialogTitle>
                <Badge size="sm" variant="secondary">
                  {gt`Agent memory`}
                </Badge>
              </div>
              <DialogDescription>
                <T>Live task state synced with BotAwarenessService without interrupting chat.</T>
              </DialogDescription>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={showPrompt ? "secondary" : "ghost"}
              aria-pressed={showPrompt}
              data-board-prompt-toggle
              onClick={() => setShowPrompt((prev) => !prev)}
            >
              {gt`Agent view`}
            </Button>
            {canCreate ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-board-new-toggle
                onClick={() => setCreatingOpen((prev) => !prev)}
              >
                <PlusIcon />
                {gt`New task`}
              </Button>
            ) : null}
          </div>
        </div>
      </DialogHeader>

      <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border px-6 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="w-52 max-w-full">
            <Input
              type="search"
              size="compact"
              data-board-search
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={gt`Filter tasks, repos, or #id…`}
              aria-label={gt`Filter dispatch board`}
            />
          </div>

          <Tabs
            value={filterLane}
            onValueChange={(value) => {
              if (
                value === "all" ||
                value === "needs_action" ||
                value === "in_progress" ||
                value === "backlog" ||
                value === "done"
              ) {
                setFilterLane(value);
              }
            }}
          >
            <TabsList variant="compact" size="compact">
              <TabsTab value="all">
                {gt`All`} <span className="tabular-nums">{totalCount}</span>
              </TabsTab>
              <TabsTab value="needs_action">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                {gt`Needs action`} <span className="tabular-nums">{counts?.needsAction ?? 0}</span>
              </TabsTab>
              <TabsTab value="in_progress">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
                {gt`In progress`} <span className="tabular-nums">{counts?.inProgress ?? 0}</span>
              </TabsTab>
              <TabsTab value="backlog">
                {gt`Backlog`} <span className="tabular-nums">{counts?.backlog ?? 0}</span>
              </TabsTab>
              <TabsTab value="done">
                {gt`Done today`} <span className="tabular-nums">{counts?.doneToday ?? 0}</span>
              </TabsTab>
            </TabsList>
          </Tabs>
        </div>

        <Tabs
          value={viewMode}
          onValueChange={(value) => {
            if (value === "kanban" || value === "repo") setViewMode(value);
          }}
        >
          <TabsList variant="segmented" size="sm">
            <TabsTab value="kanban" data-board-view="kanban">
              {gt`Board`}
            </TabsTab>
            <TabsTab value="repo" data-board-view="repo">
              {gt`By project`}
            </TabsTab>
          </TabsList>
        </Tabs>
      </div>

      {creatingOpen ? (
        <form
          onSubmit={(event) => void handleCreate(event)}
          data-board-create-form
          className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-5 py-2.5"
        >
          <div className="min-w-48 flex-1">
            <Input
              size="compact"
              autoFocus
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              placeholder={gt`Describe the task to dispatch or queue…`}
              aria-label={gt`Task title`}
              disabled={submittingCreate}
            />
          </div>
          {envProjects.length > 0 ? (
            <select
              aria-label={gt`Project`}
              value={newProjectId}
              onChange={(event) => setNewProjectId(event.target.value)}
              disabled={submittingCreate}
              className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring"
            >
              <option value="">{gt`General`}</option>
              {envProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.title}
                </option>
              ))}
            </select>
          ) : null}
          <Tabs
            value={newLane}
            onValueChange={(value) => {
              if (value === "backlog" || value === "in_progress") setNewLane(value);
            }}
          >
            <TabsList variant="segmented" size="sm">
              <TabsTab value="backlog">{gt`Backlog`}</TabsTab>
              <TabsTab value="in_progress">{gt`In progress`}</TabsTab>
            </TabsList>
          </Tabs>
          <Button type="submit" size="xs" disabled={!newTitle.trim() || submittingCreate}>
            {gt`Add`}
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setCreatingOpen(false)}>
            {gt`Cancel`}
          </Button>
        </form>
      ) : null}

      {showPrompt && activeSnapshot ? (
        <div
          data-board-prompt-preview
          className="mx-5 mt-3 rounded-lg border border-border bg-muted/60 px-3 py-2.5"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span>{gt`BotAwarenessService injected snapshot`}</span>
            <span className="font-mono tabular-nums">
              {activeSnapshot.awarenessChars} / {activeSnapshot.awarenessBudgetChars}
            </span>
          </div>
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-2xs leading-relaxed text-foreground">
            {activeSnapshot.awarenessSummary}
          </pre>
        </div>
      ) : null}

      {uiState === "error_recoverable" ? (
        <div
          role="alert"
          className="mx-5 mt-3 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs"
        >
          <span className="flex items-center gap-2 text-foreground">
            <Badge size="sm" variant="error">
              {gt`Sync interrupted`}
            </Badge>
            <span className="text-muted-foreground">
              {cachedSnapshot
                ? gt`Showing last cached snapshot. Retry to resume live updates.`
                : gt`Could not load the dispatch board.`}
            </span>
          </span>
          <Button type="button" size="xs" variant="outline" onClick={handleRetry}>
            <RotateCcwIcon />
            {gt`Retry`}
          </Button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-live="polite">
        {showSkeleton ? (
          <div data-board-loading className="grid flex-1 grid-cols-1 gap-3 p-5 md:grid-cols-3">
            {[0, 1, 2].map((col) => (
              <div
                key={col}
                className="flex flex-col gap-2 rounded-xl border border-border bg-muted/30 p-3"
              >
                <div className="h-4 w-24 animate-skeleton rounded bg-accent" />
                <div className="h-20 animate-skeleton rounded-lg bg-card" />
                <div className="h-16 animate-skeleton rounded-lg bg-card" />
              </div>
            ))}
          </div>
        ) : uiState === "empty_first_use" ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <LayoutGridIcon />
                </EmptyMedia>
                <EmptyTitle>{gt`No tasks on the dispatch board yet`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Tasks delegated by this Bot, active work sessions, and items you queue appear here automatically.`}
                </EmptyDescription>
              </EmptyHeader>
              {canCreate ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setCreatingOpen(true)}
                >
                  <PlusIcon />
                  {gt`Create first task`}
                </Button>
              ) : null}
            </Empty>
          </div>
        ) : uiState === "empty_filtered" ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{gt`No matching tasks`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Try clearing the search query or switching back to all lanes.`}
                </EmptyDescription>
              </EmptyHeader>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setFilterLane("all");
                  setQuery("");
                }}
              >
                {gt`Reset filters`}
              </Button>
            </Empty>
          </div>
        ) : viewMode === "kanban" ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden p-5 md:grid-cols-3">
            <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-muted/30">
              <div className="flex items-center justify-between border-b border-border px-3 py-2 text-xs font-medium">
                <span className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                  <span>{gt`Needs action`}</span>
                  <Badge size="sm" variant="secondary">
                    <span className="tabular-nums">{lanes.needsAction.length}</span>
                  </Badge>
                </span>
                <span className="text-2xs text-muted-foreground">{gt`Priority`}</span>
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-2 p-2.5">
                  {lanes.needsAction.length === 0 ? (
                    <p className="py-4 text-center text-2xs text-muted-foreground">
                      {gt`Nothing blocked`}
                    </p>
                  ) : (
                    lanes.needsAction.map(renderCard)
                  )}

                  {lanes.backlog.length > 0 ? (
                    <div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-2.5">
                      <div className="flex items-center justify-between px-0.5 text-2xs text-muted-foreground">
                        <span>{gt`Backlog (${{ count: lanes.backlog.length }})`}</span>
                        <span className="font-mono text-3xs">board_claim</span>
                      </div>
                      {lanes.backlog.map(renderCard)}
                    </div>
                  ) : null}
                </div>
              </ScrollArea>
            </section>

            <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-muted/30">
              <div className="flex items-center justify-between border-b border-border px-3 py-2 text-xs font-medium">
                <span className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
                  <span>{gt`In progress`}</span>
                  <Badge size="sm" variant="secondary">
                    <span className="tabular-nums">{lanes.inProgress.length}</span>
                  </Badge>
                </span>
                <span className="text-2xs text-muted-foreground">{gt`Live steps`}</span>
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-2 p-2.5">
                  {lanes.inProgress.length === 0 ? (
                    <p className="py-4 text-center text-2xs text-muted-foreground">
                      {gt`No active tasks`}
                    </p>
                  ) : (
                    lanes.inProgress.map(renderCard)
                  )}
                </div>
              </ScrollArea>
            </section>

            <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-muted/30">
              <div className="flex items-center justify-between border-b border-border px-3 py-2 text-xs font-medium">
                <span className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
                  <span>{gt`Done today`}</span>
                  <Badge size="sm" variant="secondary">
                    <span className="tabular-nums">{lanes.done.length}</span>
                  </Badge>
                </span>
                <span className="text-2xs text-muted-foreground">{gt`Daily rollup`}</span>
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-2 p-2.5">
                  {lanes.done.length === 0 ? (
                    <p className="py-4 text-center text-2xs text-muted-foreground">
                      {gt`No completed output yet`}
                    </p>
                  ) : (
                    lanes.done.map(renderCard)
                  )}
                </div>
              </ScrollArea>
            </section>
          </div>
        ) : (
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-3 p-5">
              {repoGroups.map((group) => (
                <section
                  key={group.key}
                  className="overflow-hidden rounded-xl border border-border bg-muted/30"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs">
                    <div className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                      <span className="truncate">{group.projectName}</span>
                      {group.branch ? (
                        <Badge size="sm" variant="outline">
                          <SharedTooltipTrigger
                            label={group.branch}
                            render={<span className="max-w-48 truncate font-mono" />}
                          >
                            {group.branch}
                          </SharedTooltipTrigger>
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {group.needsActionCount > 0 ? (
                        <Badge size="sm" variant="warning">
                          {gt`${{ count: group.needsActionCount }} needs action`}
                        </Badge>
                      ) : null}
                      {group.inProgressCount > 0 ? (
                        <Badge size="sm" variant="info">
                          {gt`${{ count: group.inProgressCount }} active`}
                        </Badge>
                      ) : null}
                      {group.doneCount > 0 ? (
                        <Badge size="sm" variant="success">
                          {gt`${{ count: group.doneCount }} done`}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-2 p-2.5 md:grid-cols-3">
                    {group.items.map(renderCard)}
                  </div>
                </section>
              ))}
            </div>
          </ScrollArea>
        )}
      </div>

      <DialogFooter>
        <div className="flex w-full items-center justify-between gap-3 text-2xs text-muted-foreground">
          <span className="truncate">
            {gt`Synced from delegated tasks, runs, commitments, and inbox`}
          </span>
          <span className="shrink-0">{gt`⌘⇧K toggle · Esc close`}</span>
        </div>
      </DialogFooter>
    </div>
  );
}
