import { useAtomValue } from "@effect/atom-react";
import {
  INBOX_PRESET_DEFAULT_REASONS,
  isAlreadyDecidedRpcError,
  isInboxDecisionInputValid,
  parseInboxCardPayload,
  type InboxCardModel,
} from "@t3tools/client-runtime/inbox-cards";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { InboxRejectionCode, type DecideInboxInput, type InboxItem } from "@t3tools/contracts/bots";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleSlashIcon,
  HandIcon,
  XIcon,
} from "lucide-react";
import { use, useId, useRef, useState } from "react";

import { TimelineRowCtx } from "../components/chat/timelineRowContext";
import { RelativeTime } from "../components/RelativeTime";
import { Alert, AlertAction, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
import { Label } from "../components/ui/label";
import { Spinner } from "../components/ui/spinner";
import { Textarea } from "../components/ui/textarea";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages } from "./messages";
import { inboxEnvironment } from "./state";

type InboxDecision = NonNullable<InboxItem["decision"]>;

function decisionMeta(decision: InboxDecision) {
  switch (decision.kind) {
    case "adopted":
      return {
        Icon: CheckCircle2Icon,
        label: botsMessages.inboxAdopted,
        iconClassName: "text-success",
        badgeVariant: "success" as const,
      };
    case "rejected":
      return {
        Icon: XIcon,
        label: botsMessages.inboxRejected,
        iconClassName: "text-destructive",
        badgeVariant: "error" as const,
      };
    case "dismissed":
      return {
        Icon: CircleSlashIcon,
        label: botsMessages.inboxDismissed,
        iconClassName: "text-muted-foreground",
        badgeVariant: "secondary" as const,
      };
  }
}

function InboxCardDetails({
  card,
  showProposedAction,
}: {
  card: InboxCardModel;
  showProposedAction: boolean;
}) {
  const m = useMessages();
  return (
    <dl className="grid gap-2 border-t border-border/60 pt-3 text-sm sm:grid-cols-[max-content_1fr]">
      {showProposedAction ? (
        <>
          <dt className="font-medium text-foreground">{m(botsMessages.inboxProposedAction)}</dt>
          <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
            {card.proposedAction}
          </dd>
        </>
      ) : null}
      <dt className="font-medium text-foreground">{m(botsMessages.inboxBasis)}</dt>
      <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">{card.basis}</dd>
      {card.tried !== null ? (
        <>
          <dt className="font-medium text-foreground">{m(botsMessages.inboxTried)}</dt>
          <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">{card.tried}</dd>
        </>
      ) : null}
      {card.diagnostic !== null ? (
        <>
          <dt className="font-medium text-foreground">{m(botsMessages.inboxDiagnostic)}</dt>
          <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
            {card.diagnostic}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

function InboxDetailsToggle({
  card,
  showProposedAction,
  open,
  onOpenChange,
}: {
  card: InboxCardModel;
  showProposedAction: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const m = useMessages();
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger render={<Button type="button" size="xs" variant="ghost-muted" />}>
        {open ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
        {m(open ? botsMessages.inboxHideDetails : botsMessages.inboxShowDetails)}
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <InboxCardDetails card={card} showProposedAction={showProposedAction} />
      </CollapsiblePanel>
    </Collapsible>
  );
}

function InboxCardSource({ card }: { card: InboxCardModel }) {
  const m = useMessages();
  if (card.proposerName === null && card.sourcePluginId === null) return null;
  return (
    <p className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      {card.proposerName !== null ? (
        <span className="wrap-anywhere">{card.proposerName}</span>
      ) : (
        <>
          <span>{m(botsMessages.inboxSourceLabel)}</span>
          <span className="wrap-anywhere">{card.sourcePluginId}</span>
        </>
      )}
    </p>
  );
}

function DecidedInboxContent({
  card,
  decision,
  headingId,
  detailsOpen,
  onDetailsOpenChange,
}: {
  card: InboxCardModel;
  decision: InboxDecision;
  headingId: string;
  detailsOpen: boolean;
  onDetailsOpenChange: (open: boolean) => void;
}) {
  const m = useMessages();
  const meta = decisionMeta(decision);
  const Icon = meta.Icon;
  return (
    <>
      <header className="flex min-w-0 items-start gap-2">
        <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", meta.iconClassName)} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={headingId} className="min-w-0 font-semibold text-foreground wrap-anywhere">
              {card.title}
            </h3>
            <Badge size="sm" variant={meta.badgeVariant}>
              {m(meta.label)}
            </Badge>
          </div>
        </div>
      </header>
      <div className="grid gap-1 text-muted-foreground">
        <p className="flex flex-wrap items-center gap-1.5">
          <span>{m(meta.label)}</span>
          <span aria-hidden="true">·</span>
          <RelativeTime timestamp={decision.at} />
        </p>
        {decision.kind === "dismissed" ? <p>{m(botsMessages.inboxDismissedNote)}</p> : null}
        {decision.kind === "rejected" ? (
          <div className="grid gap-0.5">
            {decision.reasonCode ? (
              <strong className="font-medium text-foreground">
                {m(botsMessages[decision.reasonCode])}
              </strong>
            ) : null}
            {(!decision.reasonCode ||
              (decision.reason !== INBOX_PRESET_DEFAULT_REASONS[decision.reasonCode] &&
                decision.reason !== m(botsMessages[decision.reasonCode]))) &&
            decision.reason.length > 0 ? (
              <p className="whitespace-pre-wrap wrap-anywhere">{decision.reason}</p>
            ) : null}
          </div>
        ) : null}
      </div>
      <InboxDetailsToggle
        card={card}
        showProposedAction
        open={detailsOpen}
        onOpenChange={onDetailsOpenChange}
      />
    </>
  );
}

export function InboxConversationCard({
  environmentId,
  item,
  threadId,
}: {
  environmentId: EnvironmentId;
  item: InboxItem;
  threadId?: ThreadId | undefined;
}) {
  const m = useMessages();
  const headingId = useId();
  const reasonId = useId();
  const card = parseInboxCardPayload(item);
  const decision = item.decision;
  const canDecide = useAtomValue(inboxEnvironment.decide.permissionAtom(environmentId));
  const submitDecision = useAtomCommand(inboxEnvironment.decide, { reportFailure: false });
  const inFlightRef = useRef(false);
  const [submittingKind, setSubmittingKind] = useState<DecideInboxInput["kind"] | null>(null);
  const [failedDecision, setFailedDecision] = useState<DecideInboxInput | null>(null);
  const [alreadyDecidedAttempt, setAlreadyDecidedAttempt] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [reasonCode, setReasonCode] = useState<InboxRejectionCode | undefined>(undefined);
  const [reasonRequired, setReasonRequired] = useState(false);

  if (card === null) return null;

  const busy = submittingKind !== null;
  const actionsDisabled = !canDecide || busy || alreadyDecidedAttempt;

  async function decide(input: DecideInboxInput) {
    if (inFlightRef.current) return;
    if (!isInboxDecisionInputValid(input)) {
      setReasonRequired(true);
      return;
    }
    setReasonRequired(false);
    setFailedDecision(null);
    setAlreadyDecidedAttempt(false);
    inFlightRef.current = true;
    setSubmittingKind(input.kind);
    const result = await submitDecision({
      environmentId,
      input: { messageId: item.message.id, decision: input },
    }).catch((error: unknown) => {
      inFlightRef.current = false;
      setSubmittingKind(null);
      throw error;
    });
    inFlightRef.current = false;
    setSubmittingKind(null);
    if (AsyncResult.isSuccess(result)) {
      setRejecting(false);
      setReason("");
      setReasonCode(undefined);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    if (isAlreadyDecidedRpcError(squashAtomCommandFailure(result))) {
      setAlreadyDecidedAttempt(true);
      setRejecting(false);
      const refreshThreadId = threadId ?? card?.anchorThreadId ?? null;
      if (refreshThreadId !== null) {
        appAtomRegistry.refresh(
          inboxEnvironment.forThread({
            environmentId,
            input: { threadId: refreshThreadId },
          }),
        );
      }
      return;
    }
    setFailedDecision(input);
  }

  return (
    <section
      data-inbox-card={item.message.id}
      data-inbox-status={decision?.kind ?? "pending"}
      aria-labelledby={headingId}
      className="grid gap-3 rounded-xl border border-border/70 bg-card p-4 text-sm shadow-xs"
    >
      {decision !== null ? (
        <DecidedInboxContent
          card={card}
          decision={decision}
          headingId={headingId}
          detailsOpen={detailsOpen}
          onDetailsOpenChange={setDetailsOpen}
        />
      ) : (
        <>
          <header className="flex min-w-0 items-start gap-2">
            <HandIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 id={headingId} className="min-w-0 font-semibold text-foreground wrap-anywhere">
                  {card.title}
                </h3>
                <Badge size="sm" variant="warning">
                  {m(botsMessages.inboxCardPendingBadge)}
                </Badge>
              </div>
              <InboxCardSource card={card} />
            </div>
          </header>

          <p className="whitespace-pre-wrap wrap-anywhere text-foreground">{card.detail}</p>

          <div className="grid gap-1 rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-xs font-medium text-muted-foreground">
              {m(botsMessages.inboxProposedAction)}
            </p>
            <p className="whitespace-pre-wrap wrap-anywhere text-foreground">
              {card.proposedAction}
            </p>
          </div>

          <InboxDetailsToggle
            card={card}
            showProposedAction={false}
            open={detailsOpen}
            onOpenChange={setDetailsOpen}
          />

          {failedDecision !== null ? (
            <Alert variant="error" size="compact">
              <AlertDescription>{m(botsMessages.inboxDecisionFailed)}</AlertDescription>
              <AlertAction>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={actionsDisabled}
                  onClick={() => void decide(failedDecision)}
                >
                  {m(botsMessages.inboxRetry)}
                </Button>
              </AlertAction>
            </Alert>
          ) : alreadyDecidedAttempt ? (
            <Alert variant="info" size="compact">
              <AlertDescription>{m(botsMessages.inboxAlreadyDecidedNotice)}</AlertDescription>
            </Alert>
          ) : null}

          {rejecting ? (
            <form
              className="grid gap-2 border-t border-border/60 pt-3"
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
                <legend className="mb-1 text-sm font-medium">{m(botsMessages.inboxReason)}</legend>
                <div className="flex flex-wrap gap-2">
                  {InboxRejectionCode.literals.map((code) => (
                    <Button
                      key={code}
                      type="button"
                      size="sm-pill"
                      aria-pressed={reasonCode === code}
                      variant={reasonCode === code ? "secondary" : "outline"}
                      disabled={actionsDisabled}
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
              <Label htmlFor={reasonId}>{m(botsMessages.inboxReasonLabel)}</Label>
              <Textarea
                id={reasonId}
                rows={2}
                aria-required={reasonCode === undefined || reasonCode === "other"}
                aria-invalid={reasonRequired}
                value={reason}
                disabled={actionsDisabled}
                onChange={(event) => {
                  setReason(event.target.value);
                  setReasonRequired(false);
                }}
              />
              {reasonRequired ? (
                <Alert variant="error" size="compact">
                  <AlertDescription>{m(botsMessages.inboxReasonRequired)}</AlertDescription>
                </Alert>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm-pill"
                  disabled={busy}
                  onClick={() => {
                    setRejecting(false);
                    setReasonRequired(false);
                  }}
                >
                  {m(botsMessages.cancel)}
                </Button>
                <Button
                  type="submit"
                  variant="destructive"
                  size="sm-pill"
                  disabled={actionsDisabled}
                >
                  {submittingKind === "rejected" ? <Spinner size="sm" /> : null}
                  {m(
                    submittingKind === "rejected"
                      ? botsMessages.inboxSubmittingReject
                      : botsMessages.inboxConfirmReject,
                  )}
                </Button>
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm-pill"
                variant="ghost-muted"
                disabled={actionsDisabled}
                onClick={() => void decide({ kind: "dismissed" })}
              >
                {submittingKind === "dismissed" ? <Spinner size="sm" /> : null}
                {m(
                  submittingKind === "dismissed"
                    ? botsMessages.inboxSubmittingDismiss
                    : botsMessages.inboxDismiss,
                )}
              </Button>
              <Button
                type="button"
                size="sm-pill"
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => setRejecting(true)}
              >
                {m(botsMessages.inboxReject)}
              </Button>
              <Button
                type="button"
                size="sm-pill"
                disabled={actionsDisabled}
                onClick={() => void decide({ kind: "adopted" })}
              >
                {submittingKind === "adopted" ? <Spinner size="sm" /> : null}
                {m(
                  submittingKind === "adopted"
                    ? botsMessages.inboxSubmittingAdopt
                    : botsMessages.inboxAdopt,
                )}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function InboxCardTimelineRow({
  item,
  earlier,
  threadId,
}: {
  item: InboxItem;
  earlier: ReadonlyArray<InboxItem>;
  threadId?: ThreadId | undefined;
}) {
  const m = useMessages();
  const environmentId = use(TimelineRowCtx).activeThreadEnvironmentId;
  const [open, setOpen] = useState(false);
  const card = (
    <InboxConversationCard environmentId={environmentId} item={item} threadId={threadId} />
  );
  if (earlier.length === 0) return card;
  return (
    <div className="grid gap-2">
      {card}
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger render={<Button type="button" size="xs" variant="ghost-muted" />}>
          {open ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
          {m(botsMessages.inboxEarlierDecisions)}{" "}
          <span className="tabular-nums">{earlier.length}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel animate={false}>
          <div className="grid gap-2 pt-2">
            {earlier.map((entry) => (
              <InboxConversationCard
                key={entry.message.id}
                environmentId={environmentId}
                item={entry}
                threadId={threadId}
              />
            ))}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
