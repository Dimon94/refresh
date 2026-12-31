import {
  inboxRunTarget,
  isBotBackgroundRunThread,
  isEmptyBotConversationThread,
} from "@t3tools/client-runtime/state/bots";
import { useAtomValue } from "@effect/atom-react";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  InboxPayload,
  InboxRejectionCode,
  parseBotConversationThreadId,
  type DecideInboxInput,
  type HomePulseCardActions,
  type InboxItem,
  type InboxState,
} from "@t3tools/contracts/bots";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";

import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  ChevronRightIcon,
  MessageSquareDashedIcon,
  PlusIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { openCommandPalette } from "../commandPaletteBus";
import ChatView from "../components/ChatView";
import { RelativeTime } from "../components/RelativeTime";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
import { Label } from "../components/ui/label";
import { SidebarInset } from "../components/ui/sidebar";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../components/ui/tabs";
import { Textarea } from "../components/ui/textarea";
import { ThreadTopStatusLabel } from "../components/sidebar/SidebarThreadRow";
import { isElectron } from "../env";
import { useScratchProject } from "../hooks/useScratchProject";
import { useNowMinute } from "../hooks/useNowMinute";
import { useMarkThreadVisited } from "../hooks/useThreadActions";
import { cn } from "../lib/utils";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { openPluginThread } from "../plugins/openThread";
import { openPluginMainView } from "../plugins/pluginHostStore";
import { usePluginPulseCards } from "../plugins/PulseWidgetHost";
import { useProjects, useQuietThreadShell } from "../state/entities";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { HomeDisclosureRow } from "./HomeDisclosureRow";
import { ArchiveThreadAction, HomeInterrupts, useDeskInterruptCards } from "./HomeInterrupts";
import { type HomePulseCardItem, sortHomePulseCards } from "./HomePulseCardShell";
import { HomePulseSection, useRunningPulseCard } from "./HomeRunning";
import { botsMessages } from "./messages";
import { isDeskItemHidden, type OptimisticItemKey } from "./OptimisticDeskLedger";
import {
  activeDeskThreads,
  botEnvironment,
  deskLedgerAtom,
  inboxEnvironment,
  openBotDialog,
  primaryBotsAtom,
  useDeskCommand,
} from "./state";
import { type AttentionThread, useAttentionThreads } from "./useAttentionThreads";
import { useHomeDraft } from "./useHomeDraft";
import { buildThreadRouteParams } from "../threadRoutes";

const pageSize = 20;
const recentThreadLimit = 6;
const isInboxPayload = Schema.is(InboxPayload);
const presetDefaultReasons: Partial<Record<InboxRejectionCode, string>> = {
  wrong_timing: "Not right now",
  insufficient_basis: "Insufficient basis",
  risk_too_high: "Risk or cost too high",
  out_of_scope: "Out of scope",
};

type HomePanelTab = "triage" | "recent" | "history";

function InboxRowSource({
  environmentId,
  message,
}: {
  environmentId: EnvironmentId;
  message: InboxItem["message"];
}) {
  const m = useMessages();
  const primary = useAtomValue(primaryEnvironmentIdAtom);
  const botsResult = useAtomValue(
    primary === environmentId ? primaryBotsAtom : botEnvironment.list({ environmentId, input: {} }),
  );
  const bots = botsResult ? AsyncResult.getOrElse(botsResult, () => []) : [];
  const source = useAtomValue(
    inboxEnvironment.source({ environmentId, input: { messageId: message.id } }),
  );
  const origin = AsyncResult.getOrElse(source, () => undefined);
  const thread = origin?.kind === "thread" ? { environmentId, threadId: origin.threadId } : null;
  const shell = useQuietThreadShell(thread);
  const runTarget = inboxRunTarget(message);
  const target = origin?.kind === "none" ? runTarget : null;
  const sourceBot =
    thread === null
      ? undefined
      : ((runTarget ? bots.find((candidate) => candidate.id === runTarget.botId) : undefined) ??
        (() => {
          const parsed = parseBotConversationThreadId(thread.threadId);
          return parsed ? bots.find((candidate) => candidate.id === parsed.botId) : undefined;
        })() ??
        (shell
          ? bots.find((candidate) => candidate.homeProjectId === shell.projectId)
          : undefined));
  const sourceBotId =
    sourceBot?.id ??
    runTarget?.botId ??
    (thread ? parseBotConversationThreadId(thread.threadId)?.botId : undefined);
  const sourceMessage = AsyncResult.isFailure(source)
    ? botsMessages.inboxSourceFailed
    : origin?.kind === "deleted"
      ? botsMessages.inboxSourceDeleted
      : origin?.kind === "forbidden"
        ? botsMessages.inboxSourceForbidden
        : origin?.kind === "none"
          ? botsMessages.inboxSourceNone
          : null;

  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        {target && (
          <Button
            size="xs"
            variant="outline"
            onClick={() => openBotDialog("manage", { environmentId, ...target, tab: "runs" })}
          >
            {m(botsMessages.runDetails)}
          </Button>
        )}
        {thread &&
          (sourceBotId ? (
            <Link
              to="/bots/$environmentId/$botId"
              params={{ environmentId, botId: sourceBotId }}
              search={
                sourceBot?.conversationThreadId === thread.threadId
                  ? {}
                  : { threadId: thread.threadId }
              }
              className="inline-flex w-fit items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              {m(botsMessages.inboxOpenSource)}
              <ArrowUpRightIcon className="size-3.5" aria-hidden />
            </Link>
          ) : (
            <Link
              to="/$environmentId/$threadId"
              params={thread}
              className="inline-flex w-fit items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              {m(botsMessages.inboxOpenSource)}
              <ArrowUpRightIcon className="size-3.5" aria-hidden />
            </Link>
          ))}
        {shell && <ArchiveThreadAction thread={shell} source />}
      </div>
      {!target && sourceMessage && (
        <p className="text-xs text-muted-foreground">{m(sourceMessage)}</p>
      )}
    </>
  );
}

function InboxRow({
  item,
  environmentId,
  page,
}: {
  item: InboxItem;
  environmentId: EnvironmentId;
  page: ReturnType<typeof inboxEnvironment.list>;
}) {
  const m = useMessages();
  const reasonId = useId();
  const canDecide = useAtomValue(inboxEnvironment.decide.permissionAtom(environmentId));
  const submitDecision = useAtomCommand(inboxEnvironment.decide, { reportFailure: false });
  const [expanded, setExpanded] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [reasonCode, setReasonCode] = useState<InboxRejectionCode | undefined>(undefined);
  const [reasonRequired, setReasonRequired] = useState(false);
  const run = useDeskCommand();
  const key: OptimisticItemKey = `inbox:${environmentId}:${item.message.id}`;
  const entry = useAtomValue(deskLedgerAtom).get(key);
  const payload = item.message.payload;
  if (!isInboxPayload(payload)) return null;
  const hidden = !item.decision && isDeskItemHidden(entry);
  const open = expanded || rejecting || reasonRequired || Boolean(entry?.error);

  async function decide(decision: DecideInboxInput) {
    if (
      decision.kind === "rejected" &&
      (decision.reasonCode === undefined || decision.reasonCode === "other") &&
      !decision.reason.trim()
    ) {
      setReasonRequired(true);
      return;
    }
    setReasonRequired(false);
    await run(
      key,
      Atom.make((get) => {
        const projection = get(page);
        return AsyncResult.isSuccess(projection)
          ? projection.value.some((row) => row.message.id === item.message.id && !row.decision)
          : null;
      }),
      () => submitDecision({ environmentId, input: { messageId: item.message.id, decision } }),
    );
  }

  return (
    <HomeDisclosureRow
      hidden={hidden}
      open={open}
      onOpenChange={setExpanded}
      indicatorClassName={item.decision ? "bg-muted-foreground/40" : "bg-warning"}
      header={
        <>
          <span className="truncate text-sm font-medium text-foreground">{payload.title}</span>
          {item.decision && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {m(
                item.decision.kind === "adopted"
                  ? botsMessages.inboxAdopted
                  : item.decision.kind === "dismissed"
                    ? botsMessages.inboxDismissed
                    : botsMessages.inboxRejected,
              )}
            </span>
          )}
        </>
      }
      actions={
        !item.decision && !open ? (
          <Button
            size="xs"
            variant="outline"
            disabled={!canDecide}
            onClick={() => void decide({ kind: "adopted" })}
          >
            {m(botsMessages.inboxAdopt)}
          </Button>
        ) : undefined
      }
    >
      <div className="grid gap-3 border-t border-border/50 bg-muted/20 px-4 py-3 text-sm">
        <p className="whitespace-pre-wrap wrap-anywhere text-foreground">{payload.detail}</p>
        <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
          <dt className="font-medium">{m(botsMessages.inboxBasis)}</dt>
          <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
            {payload.basis}
          </dd>
          <dt className="font-medium">{m(botsMessages.inboxProposedAction)}</dt>
          <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
            {payload.proposedAction}
          </dd>
        </dl>
        {open && <InboxRowSource environmentId={environmentId} message={item.message} />}
        {item.decision ? (
          <div className="grid gap-1 border-t border-border/60 pt-2.5 text-sm">
            <p className="font-medium">
              {m(
                item.decision.kind === "adopted"
                  ? botsMessages.inboxAdopted
                  : item.decision.kind === "dismissed"
                    ? botsMessages.inboxDismissed
                    : botsMessages.inboxRejected,
              )}
            </p>
            {item.decision.kind === "rejected" && (
              <>
                {item.decision.reasonCode && (
                  <strong className="block">{m(botsMessages[item.decision.reasonCode])}</strong>
                )}
                {(!item.decision.reasonCode ||
                  (item.decision.reason !== presetDefaultReasons[item.decision.reasonCode] &&
                    item.decision.reason !== m(botsMessages[item.decision.reasonCode]))) && (
                  <p className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
                    {item.decision.reason}
                  </p>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="grid gap-2 border-t border-border/60 pt-2.5">
            {rejecting ? (
              <form
                className="grid gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void decide(
                    reasonCode === undefined
                      ? { kind: "rejected", reason: reason.trim() }
                      : { kind: "rejected", reasonCode, reason: reason.trim() },
                  );
                }}
              >
                <fieldset className="grid gap-2">
                  <legend className="mb-2 text-sm font-medium">
                    {m(botsMessages.inboxReason)}
                  </legend>
                  <div className="flex flex-wrap gap-2">
                    {InboxRejectionCode.literals.map((code) => (
                      <Button
                        key={code}
                        type="button"
                        size="sm-pill"
                        aria-pressed={reasonCode === code}
                        variant={reasonCode === code ? "secondary" : "outline"}
                        onClick={() => {
                          setReasonCode((current) => (current === code ? undefined : code));
                          setReasonRequired(false);
                        }}
                      >
                        {m(botsMessages[code])}
                      </Button>
                    ))}
                  </div>
                </fieldset>
                <Label htmlFor={reasonId}>{m(botsMessages.note)}</Label>
                <Textarea
                  id={reasonId}
                  rows={2}
                  aria-required={reasonCode === undefined || reasonCode === "other"}
                  aria-invalid={reasonRequired}
                  value={reason}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setReasonRequired(false);
                  }}
                />
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" variant="destructive" size="sm-pill" disabled={!canDecide}>
                    {m(botsMessages.inboxReject)}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm-pill"
                    onClick={() => {
                      setRejecting(false);
                      setReasonRequired(false);
                    }}
                  >
                    {m(botsMessages.cancel)}
                  </Button>
                </div>
              </form>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm-pill"
                  disabled={!canDecide}
                  onClick={() => void decide({ kind: "adopted" })}
                >
                  {m(botsMessages.inboxAdopt)}
                </Button>
                <Button
                  variant="outline"
                  size="sm-pill"
                  disabled={!canDecide}
                  onClick={() => setRejecting(true)}
                >
                  {m(botsMessages.inboxReject)}
                </Button>
                <Button
                  variant="ghost-muted"
                  size="sm-pill"
                  disabled={!canDecide}
                  onClick={() => void decide({ kind: "dismissed" })}
                >
                  {m(botsMessages.inboxDismiss)}
                </Button>
              </div>
            )}
            {(reasonRequired || entry?.error) && (
              <p role="alert" className="text-sm text-destructive">
                {reasonRequired ? m(botsMessages.inboxReasonRequired) : entry?.error}
              </p>
            )}
          </div>
        )}
      </div>
    </HomeDisclosureRow>
  );
}

function InboxList({ environmentId, state }: { environmentId: EnvironmentId; state: InboxState }) {
  const m = useMessages();
  const [cursors, setCursors] = useState<readonly number[]>([]);
  const beforeSeq = cursors.at(-1);
  const page = inboxEnvironment.list({
    environmentId,
    input: {
      state,
      page: { limit: pageSize + 1, ...(beforeSeq === undefined ? {} : { beforeSeq }) },
    },
  });
  const data = useAtomValue(page);
  const items = AsyncResult.getOrElse(data, () => []);
  const visible = items.slice(0, pageSize);
  const ledger = useAtomValue(deskLedgerAtom);
  const empty = !visible.some(
    (item) =>
      item.decision || !isDeskItemHidden(ledger.get(`inbox:${environmentId}:${item.message.id}`)),
  );
  const nextCursor = items.length > pageSize ? visible.at(-1)?.message.seq : undefined;
  return (
    <div
      data-home-zone={state === "pending" ? "inbox" : "inbox-history"}
      aria-label={m(state === "pending" ? botsMessages.inboxPending : botsMessages.inboxDecided)}
    >
      {AsyncResult.isInitial(data) && (
        <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
          {m(botsMessages.loading)}
        </p>
      )}
      {AsyncResult.isFailure(data) && (
        <div className="p-3">
          <Alert variant="error" size="compact">
            <AlertDescription>{m(botsMessages.inboxLoadFailed)}</AlertDescription>
          </Alert>
        </div>
      )}
      {AsyncResult.isSuccess(data) && empty && state === "decided" && (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          {m(botsMessages.inboxEmptyDecided)}
        </p>
      )}
      {visible.map((item) => (
        <InboxRow page={page} key={item.message.id} item={item} environmentId={environmentId} />
      ))}
      {(beforeSeq !== undefined || nextCursor !== undefined) && (
        <div className="flex flex-wrap justify-between gap-2 border-t border-border/70 px-3.5 py-2.5">
          <Button
            size="xs"
            variant="outline"
            disabled={beforeSeq === undefined}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            {m(botsMessages.inboxPrevious)}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={nextCursor === undefined}
            onClick={() => {
              if (nextCursor !== undefined) setCursors([...cursors, nextCursor]);
            }}
          >
            {m(botsMessages.inboxNext)}
          </Button>
        </div>
      )}
    </div>
  );
}

function AlertPulseRow({
  card,
  actions,
}: {
  card: HomePulseCardItem;
  actions: HomePulseCardActions;
}) {
  const [open, setOpen] = useState(false);
  const metrics = card.metrics?.slice(0, 4);
  return (
    <HomeDisclosureRow
      ariaLabel={card.title}
      tone={card.tone}
      open={open}
      onOpenChange={setOpen}
      indicatorClassName={card.tone === "critical" ? "bg-destructive" : "bg-warning"}
      header={
        <>
          <span className="truncate text-sm font-medium text-foreground">{card.title}</span>
          <span className="truncate text-xs text-muted-foreground">{card.summary}</span>
        </>
      }
    >
      <div className="border-t border-border/50 bg-muted/20">
        {metrics && metrics.length > 0 && (
          <dl
            className={cn(
              "grid grid-cols-2 gap-px border-b border-border/60 bg-border/60",
              metrics.length === 3 && "sm:grid-cols-3",
              metrics.length === 4 && "sm:grid-cols-4",
            )}
          >
            {metrics.map((metric) => (
              <div key={metric.label} className="min-w-0 bg-card px-3.5 py-2.5">
                <dt className="text-xs text-muted-foreground">{metric.label}</dt>
                <dd
                  className={cn(
                    "mt-0.5 wrap-anywhere text-base font-semibold tabular-nums",
                    metric.tone === "critical" && "text-destructive",
                    metric.tone === "attention" && "text-warning-foreground",
                  )}
                >
                  {metric.value}
                </dd>
              </div>
            ))}
          </dl>
        )}
        <div className="p-3.5">{open && card.render(actions)}</div>
      </div>
    </HomeDisclosureRow>
  );
}

function AttentionThreadRow({ item }: { item: AttentionThread }) {
  const { thread, status, topStatus, wokeAt } = item;
  const m = useMessages();
  const project = useProjects().find(
    (candidate) =>
      candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
  );
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const markThreadVisited = useMarkThreadVisited();
  const target = scopeThreadRef(thread.environmentId, thread.id);
  const clearsWhenRead =
    topStatus.icon === "done" ||
    topStatus.icon === "woke" ||
    (status === "failed" && thread.latestRun?.status === "failed");
  return (
    <article className="flex items-center gap-2.5 border-b border-border/70 px-3.5 py-2.5 transition-colors last:border-b-0 hover:bg-accent/40">
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(target)}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{thread.title}</span>
        {project && (
          <span className="max-w-28 shrink-0 truncate text-xs text-muted-foreground">
            {project.title}
          </span>
        )}
        <span className="shrink-0 text-xs tabular-nums">
          <ThreadTopStatusLabel topStatus={topStatus} status={status} thread={thread} />
        </span>
      </Link>
      {clearsWhenRead && (
        <Button
          size="xs"
          variant="outline"
          disabled={thread.lastVisitedAt !== undefined && !canOperate}
          onClick={() => {
            const seen = [thread.updatedAt, thread.latestRun?.completedAt, wokeAt]
              .map((timestamp) => (timestamp ? Date.parse(timestamp) : Number.NaN))
              .filter(Number.isFinite);
            markThreadVisited(target, new Date(Math.max(...seen)).toISOString());
          }}
        >
          {m(botsMessages.homeMarkRead)}
        </Button>
      )}
    </article>
  );
}

function RecentThreadsList({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const primary = useAtomValue(primaryEnvironmentIdAtom);
  const botsResult = useAtomValue(
    primary === environmentId ? primaryBotsAtom : botEnvironment.list({ environmentId, input: {} }),
  );
  const bots = botsResult ? AsyncResult.getOrElse(botsResult, () => []) : [];
  const botHomeProjectIds = new Set(bots.map((bot) => bot.homeProjectId));
  const threads = useAtomValue(activeDeskThreads(environmentId));
  const projects = useProjects();
  const projectById = new Map(projects.map((project) => [project.id, project.title]));
  const recent = threads
    .filter(
      (thread) =>
        !thread.lineage.sideChat &&
        !isEmptyBotConversationThread(thread) &&
        !isBotBackgroundRunThread(thread, botHomeProjectIds),
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, recentThreadLimit);

  if (recent.length === 0) {
    return (
      <p className="px-4 py-4 text-sm text-muted-foreground">{m(botsMessages.homeRecentEmpty)}</p>
    );
  }

  return (
    <div data-home-zone="recent" className="divide-y divide-border/70">
      {recent.map((thread) => {
        const botConversation = parseBotConversationThreadId(thread.id);
        const content = (
          <>
            <span className="min-w-0 truncate font-medium text-foreground">{thread.title}</span>
            <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
              {projectById.get(thread.projectId) && (
                <span className="max-w-28 truncate">{projectById.get(thread.projectId)}</span>
              )}
              <RelativeTime timestamp={thread.updatedAt} />
            </span>
          </>
        );
        return botConversation ? (
          <Link
            key={thread.id}
            to="/bots/$environmentId/$botId"
            params={{ environmentId, botId: botConversation.botId }}
            search={{}}
            className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm transition-colors hover:bg-accent/40"
          >
            {content}
          </Link>
        ) : (
          <Link
            key={thread.id}
            to="/$environmentId/$threadId"
            params={{ environmentId, threadId: thread.id }}
            className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm transition-colors hover:bg-accent/40"
          >
            {content}
          </Link>
        );
      })}
    </div>
  );
}

function Greeting({ isColdStart }: { isColdStart: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const hour = new Date(useNowMinute() + ":00Z").getHours();
  return (
    <h1 className="text-center font-serif text-3xl tracking-tight sm:text-4xl">
      {isColdStart
        ? m(botsMessages.homeColdTitle)
        : hour < 12
          ? gt`Good morning`
          : hour < 18
            ? gt`Good afternoon`
            : gt`Good evening`}
    </h1>
  );
}

export function HomeDesk() {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  return environmentId ? (
    <ConnectedHome key={environmentId} environmentId={environmentId} />
  ) : (
    <DisconnectedHome />
  );
}

function DisconnectedHome() {
  const m = useMessages();
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, m(botsMessages.homeDesk))}
      role="main"
      className="scrollbar-gutter-both min-h-0 overflow-auto"
    >
      {isElectron && <WorkspacePageHeader electron />}
      <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center gap-6 px-4 py-8 sm:px-6 sm:py-12">
        <Greeting isColdStart={false} />
        <p className="text-center text-sm text-muted-foreground">
          {m(botsMessages.homeComposerDisconnected)}
        </p>
      </div>
    </SidebarInset>
  );
}

function ConnectedHome({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projects = useProjects();
  const homeDraft = useHomeDraft(environmentId);
  const threads = useAtomValue(activeDeskThreads(environmentId));
  const ledger = useAtomValue(deskLedgerAtom);
  const { visibleCount: interruptCount } = useDeskInterruptCards(environmentId);
  const pendingPage = inboxEnvironment.list({
    environmentId,
    input: { state: "pending", page: { limit: pageSize + 1 } },
  });
  const pendingData = useAtomValue(pendingPage);
  const pendingInboxFailed = AsyncResult.isFailure(pendingData);
  const pendingInboxCount = AsyncResult.getOrElse(pendingData, () => [])
    .slice(0, pageSize)
    .filter(
      (item) =>
        isInboxPayload(item.message.payload) &&
        !item.decision &&
        !isDeskItemHidden(ledger.get(`inbox:${environmentId}:${item.message.id}`)),
    ).length;

  const plugins = usePluginPulseCards();
  const running = useRunningPulseCard(environmentId);
  const allPulseCards = sortHomePulseCards([running, ...plugins.cards]);
  const alertCards = allPulseCards.filter((card) => card.tone !== "neutral");
  const attentionThreads = useAttentionThreads(environmentId);
  const triageCount =
    interruptCount + attentionThreads.length + pendingInboxCount + alertCards.length;
  const hasTriage = triageCount > 0 || pendingInboxFailed;

  const [selectedTab, setSelectedTab] = useState<HomePanelTab | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);

  const activeTab: HomePanelTab =
    selectedTab === "history"
      ? "history"
      : selectedTab === "recent"
        ? "recent"
        : hasTriage
          ? "triage"
          : "recent";

  const activeProjects = projects.filter(
    (project) => project.environmentId === environmentId && !project.archivedAt,
  );
  const recentCount = threads.filter((thread) => !thread.lineage.sideChat).length;
  const isColdStart = activeProjects.length === 0 && recentCount === 0 && !hasTriage;
  const hasInFlightTriage = [...ledger.values()].some((entry) => entry.phase === "in_flight");
  const showPanel = !isColdStart || activeTab === "history" || hasInFlightTriage;
  const hasCritical = alertCards.some((card) => card.tone === "critical");
  const runningCount = running.badgeCount ?? 0;
  const pluginCount = plugins.cards.length;

  const actions: HomePulseCardActions = {
    openThread: (threadId) =>
      openPluginThread(threadId, {
        environmentId,
        navigate: (params) => navigate({ to: "/$environmentId/$threadId", params }),
      }),
    openPluginMain: openPluginMainView,
  };

  const desk = (
    <>
      {showPanel && (
        <section
          aria-label={m(botsMessages.homeDesk)}
          className="overflow-hidden rounded-2xl border border-border/70 bg-card shadow-xs"
        >
          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              if (value === "triage" || value === "recent" || value === "history") {
                setSelectedTab(value);
              }
            }}
          >
            <header className="border-b border-border/70 px-3 py-2">
              <TabsList
                aria-label={m(botsMessages.homeDesk)}
                size="sm"
                className="flex w-full flex-wrap"
              >
                {hasTriage && (
                  <TabsTab value="triage">
                    {m(botsMessages.homeTabTriage)}
                    {triageCount > 0 && (
                      <span className="tabular-nums text-muted-foreground">{triageCount}</span>
                    )}
                  </TabsTab>
                )}
                <TabsTab value="recent">{m(botsMessages.homeTabRecent)}</TabsTab>
                <TabsTab value="history" className="ml-auto">
                  {m(botsMessages.homeHistory)}
                </TabsTab>
              </TabsList>
            </header>

            {(hasTriage || hasInFlightTriage) && (
              <TabsPanel value="triage" keepMounted={hasInFlightTriage} data-home-zone="triage">
                <HomeInterrupts environmentId={environmentId} />
                {attentionThreads.map((item) => (
                  <AttentionThreadRow
                    key={`${item.thread.environmentId}:${item.thread.id}`}
                    item={item}
                  />
                ))}
                <InboxList environmentId={environmentId} state="pending" />
                {alertCards.map((card) => (
                  <AlertPulseRow key={card.id} card={card} actions={actions} />
                ))}
              </TabsPanel>
            )}

            <TabsPanel value="recent">
              <RecentThreadsList environmentId={environmentId} />
            </TabsPanel>

            <TabsPanel value="history">
              <InboxList environmentId={environmentId} state="decided" />
            </TabsPanel>
          </Tabs>
        </section>
      )}

      <footer className="mt-auto grid gap-3 pt-2">
        <Collapsible open={statusOpen} onOpenChange={setStatusOpen}>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-2 tabular-nums">
              <span
                aria-hidden
                className={cn(
                  "size-1.5 rounded-full",
                  hasCritical
                    ? "bg-destructive"
                    : alertCards.length > 0
                      ? "bg-warning"
                      : "bg-success",
                )}
              />
              {gt`Running: ${{ runningCount }}`}
              {pluginCount > 0 && ` · ${gt`Plugins: ${{ pluginCount }}`}`}
            </span>
            <CollapsibleTrigger
              render={
                <Button size="xs" variant="ghost-muted">
                  {m(botsMessages.homeStatusToggle)}
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("size-3.5 transition-transform", statusOpen && "rotate-90")}
                  />
                </Button>
              }
            />
          </div>
          <CollapsiblePanel animate={false}>
            <div className="pt-3">
              <HomePulseSection environmentId={environmentId} running={running} plugins={plugins} />
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </footer>
    </>
  );

  if (homeDraft.promotedTo) {
    return (
      <Navigate
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(homeDraft.promotedTo)}
      />
    );
  }

  if (homeDraft.draftId && homeDraft.draftSession) {
    return (
      <SidebarInset
        {...workspaceAreaProps("home", 1, m(botsMessages.homeDesk))}
        role="main"
        className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      >
        {isElectron && <WorkspacePageHeader electron />}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ChatView
            key={homeDraft.draftId}
            draftId={homeDraft.draftId}
            environmentId={homeDraft.draftSession.environmentId}
            threadId={homeDraft.draftSession.threadId}
            routeKind="draft"
            hideHeader
            draftHeroFooter={<div className="grid gap-6">{desk}</div>}
          />
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, m(botsMessages.homeDesk))}
      role="main"
      className="scrollbar-gutter-both min-h-0 overflow-auto"
    >
      {isElectron && <WorkspacePageHeader electron />}
      <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col gap-6 px-4 py-8 sm:px-6 sm:py-12">
        <div className={cn("grid gap-5", isColdStart && "my-auto")}>
          <Greeting isColdStart={isColdStart} />
          {!homeDraft.hasProject && <HomeStartActions environmentId={environmentId} />}
        </div>
        {desk}
      </div>
    </SidebarInset>
  );
}

function HomeStartActions({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const scratchTarget = scratchEnvironmentId(environmentId);
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button
        size="sm-pill"
        variant="outline"
        onClick={() => openCommandPalette({ open: "add-project" })}
      >
        <PlusIcon className="size-3.5" aria-hidden />
        {m(botsMessages.addProject)}
      </Button>
      {scratchTarget && (
        <Button
          size="sm-pill"
          variant="outline"
          onClick={() => void startScratchThread(scratchTarget)}
        >
          <MessageSquareDashedIcon className="size-3.5" aria-hidden />
          {m(botsMessages.homeStartWithoutProject)}
        </Button>
      )}
      <Button
        size="sm-pill"
        variant="outline"
        onClick={() => openBotDialog("new", { environmentId })}
      >
        <BotIcon className="size-3.5" aria-hidden />
        {m(botsMessages.newBot)}
      </Button>
    </div>
  );
}
