import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  InboxPayload,
  InboxRejectionCode,
  type DecideInboxInput,
  type EnvironmentId,
  type InboxItem,
  type InboxState,
} from "@t3tools/contracts";

import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Button } from "../components/ui/button";
import { Label } from "../components/ui/label";
import { SidebarInset } from "../components/ui/sidebar";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages } from "./messages";
import {
  deskLedgerAtom,
  inboxEnvironment,
  primaryPendingBadgeCountAtom,
  useDeskCommand,
} from "./state";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { isDeskItemHidden, type OptimisticItemKey } from "./OptimisticDeskLedger";
import { ArchiveThreadAction, HomeInterrupts } from "./HomeInterrupts";
import { usePluginPulseCards } from "../plugins/PulseWidgetHost";
import { useNowMinute } from "../hooks/useNowMinute";
import { HomePulseSection, useRunningPulseCard } from "./HomeRunning";
import { useProjects, useQuietThreadShell } from "../state/entities";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { isElectron } from "../env";
import { openCommandPalette } from "../commandPaletteBus";

const pageSize = 20;
const isInboxPayload = Schema.is(InboxPayload);
const presetDefaultReasons: Partial<Record<InboxRejectionCode, string>> = {
  wrong_timing: "Not right now",
  insufficient_basis: "Insufficient basis",
  risk_too_high: "Risk or cost too high",
  out_of_scope: "Out of scope",
};

function InboxCard({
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
  const source = useAtomValue(
    inboxEnvironment.source({ environmentId, input: { messageId: item.message.id } }),
  );
  const submitDecision = useAtomCommand(inboxEnvironment.decide, { reportFailure: false });
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [reasonCode, setReasonCode] = useState<InboxRejectionCode | undefined>(undefined);
  const [reasonRequired, setReasonRequired] = useState(false);
  const run = useDeskCommand();
  const key: OptimisticItemKey = `inbox:${environmentId}:${item.message.id}`;
  const entry = useAtomValue(deskLedgerAtom).get(key);
  const origin = AsyncResult.getOrElse(source, () => undefined);
  const thread = origin?.kind === "thread" ? { environmentId, threadId: origin.threadId } : null;
  const shell = useQuietThreadShell(thread);
  const payload = item.message.payload;
  if (!isInboxPayload(payload) || (!item.decision && isDeskItemHidden(entry))) return null;
  const sourceMessage = AsyncResult.isFailure(source)
    ? botsMessages.inboxSourceFailed
    : origin?.kind === "deleted"
      ? botsMessages.inboxSourceDeleted
      : origin?.kind === "forbidden"
        ? botsMessages.inboxSourceForbidden
        : origin?.kind === "none"
          ? botsMessages.inboxSourceNone
          : null;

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
    <article className="grid min-w-0 gap-3 rounded-2xl border border-border/70 bg-card p-4 sm:p-5">
      <h2 className="text-base font-semibold wrap-anywhere">
        {thread ? (
          <Link
            to="/$environmentId/$threadId"
            params={thread}
            className="underline-offset-4 hover:underline"
          >
            {payload.title}
          </Link>
        ) : (
          payload.title
        )}
      </h2>
      <p className="whitespace-pre-wrap text-sm wrap-anywhere">{payload.detail}</p>
      <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="font-medium">{m(botsMessages.inboxBasis)}</dt>
        <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">{payload.basis}</dd>
        <dt className="font-medium">{m(botsMessages.inboxProposedAction)}</dt>
        <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
          {payload.proposedAction}
        </dd>
      </dl>
      {thread && (
        <Link
          to="/$environmentId/$threadId"
          params={thread}
          className="inline-flex w-fit items-center gap-1 text-sm font-medium underline-offset-4 hover:underline"
        >
          {m(botsMessages.inboxOpenSource)}
          <ArrowUpRightIcon className="size-3.5" aria-hidden />
        </Link>
      )}
      {shell && (
        <div>
          <ArchiveThreadAction thread={shell} source />
        </div>
      )}
      {sourceMessage && <p className="text-sm text-muted-foreground">{m(sourceMessage)}</p>}
      {item.decision ? (
        <div className="grid gap-1 border-t border-border pt-3 text-sm">
          <p className="font-medium">
            {m(
              item.decision.kind === "adopted"
                ? botsMessages.inboxAdopted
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
        <div className="grid gap-2 border-t border-border pt-3">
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
                <legend className="mb-2 text-sm font-medium">{m(botsMessages.inboxReason)}</legend>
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
            </div>
          )}
          {(reasonRequired || entry?.error) && (
            <p role="alert" className="text-sm text-destructive">
              {reasonRequired ? m(botsMessages.inboxReasonRequired) : entry?.error}
            </p>
          )}
        </div>
      )}
    </article>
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
    <section
      className="grid gap-3"
      aria-label={m(state === "pending" ? botsMessages.inboxPending : botsMessages.inboxDecided)}
    >
      {AsyncResult.isInitial(data) && (
        <p role="status" className="text-sm text-muted-foreground">
          {m(botsMessages.loading)}
        </p>
      )}
      {AsyncResult.isFailure(data) && (
        <p role="alert" className="text-sm text-destructive">
          {m(botsMessages.inboxLoadFailed)}
        </p>
      )}
      {AsyncResult.isSuccess(data) && empty && (
        <p className="rounded-xl border border-dashed border-border p-5 text-sm text-muted-foreground">
          {m(state === "pending" ? botsMessages.inboxEmptyPending : botsMessages.inboxEmptyDecided)}
        </p>
      )}
      {visible.map((item) => (
        <InboxCard page={page} key={item.message.id} item={item} environmentId={environmentId} />
      ))}
      {(beforeSeq !== undefined || nextCursor !== undefined) && (
        <div className="flex flex-wrap justify-between gap-2">
          <Button
            size="sm-pill"
            variant="outline"
            disabled={beforeSeq === undefined}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            {m(botsMessages.inboxPrevious)}
          </Button>
          <Button
            size="sm-pill"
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
    </section>
  );
}

function Greeting({ alerts }: { alerts: number }) {
  const gt = useGT();
  const pending = useAtomValue(primaryPendingBadgeCountAtom);
  const hour = new Date(useNowMinute() + ":00Z").getHours();
  return (
    <div className="grid gap-1.5">
      <h1 className="font-serif text-3xl tracking-tight sm:text-4xl">
        {hour < 12 ? gt`Good morning` : hour < 18 ? gt`Good afternoon` : gt`Good evening`}
      </h1>
      <p className="text-sm tabular-nums text-muted-foreground">
        {gt`Pending: ${{ pending }} · Alerts: ${{ alerts }}`}
      </p>
    </div>
  );
}

export function HomeDesk() {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  return environmentId ? (
    <ConnectedHome key={environmentId} environmentId={environmentId} />
  ) : (
    <HomeWorkbench environmentId={null} alerts={0} />
  );
}

function ConnectedHome({ environmentId }: { environmentId: EnvironmentId }) {
  const plugins = usePluginPulseCards();
  const running = useRunningPulseCard(environmentId);
  const alerts =
    plugins.cards.filter((card) => card.tone !== "neutral").length +
    Number(running.tone !== "neutral");
  return (
    <HomeWorkbench environmentId={environmentId} alerts={alerts}>
      <HomePulseSection environmentId={environmentId} running={running} plugins={plugins} />
    </HomeWorkbench>
  );
}

function HomeWorkbench({
  environmentId,
  alerts,
  children,
}: {
  environmentId: EnvironmentId | null;
  alerts: number;
  children?: ReactNode;
}) {
  const m = useMessages();
  const projects = useProjects();
  const [state, setState] = useState<InboxState>("pending");
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, m(botsMessages.homeDesk))}
      role="main"
      className="scrollbar-gutter-both min-h-0 overflow-auto"
    >
      {isElectron && <WorkspacePageHeader electron />}
      <div className="mx-auto grid w-full max-w-3xl gap-7 px-4 py-6 sm:px-6 sm:py-10">
        <header className="flex items-center justify-between gap-3">
          <Greeting alerts={alerts} />
          {!projects.some(
            (project) => project.environmentId === environmentId && !project.archivedAt,
          ) && (
            <Button
              size="sm-pill"
              variant="outline"
              onClick={() => openCommandPalette({ open: "add-project" })}
            >
              {m(botsMessages.addProject)}
            </Button>
          )}
        </header>
        {environmentId && <HomeInterrupts environmentId={environmentId} />}
        <section data-home-zone="inbox" aria-label={m(botsMessages.inbox)} className="grid gap-3">
          <header>
            <h2 className="text-lg font-semibold">{m(botsMessages.inbox)}</h2>
          </header>
          <ToggleGroup
            aria-label={m(botsMessages.inbox)}
            value={[state]}
            onValueChange={([next]) => {
              if (next === "pending" || next === "decided") setState(next);
            }}
          >
            <Toggle value="pending">{m(botsMessages.inboxPending)}</Toggle>
            <Toggle value="decided">{m(botsMessages.inboxDecided)}</Toggle>
          </ToggleGroup>
          {environmentId ? (
            <InboxList
              key={`${environmentId}:${state}`}
              environmentId={environmentId}
              state={state}
            />
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {m(botsMessages.loading)}
            </p>
          )}
        </section>
        {children}
      </div>
    </SidebarInset>
  );
}
