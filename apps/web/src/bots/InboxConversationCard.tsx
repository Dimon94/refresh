import { useAtomValue } from "@effect/atom-react";
import {
  INBOX_PRESET_DEFAULT_REASONS,
  isAlreadyDecidedRpcError,
  isInboxDecisionInputValid,
  parseInboxCardPayload,
  type InboxCardModel,
} from "@t3tools/client-runtime/inbox-cards";
import { InboxRejectionCode, type DecideInboxInput, type InboxItem } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleSlashIcon,
  HandIcon,
  InfoIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { use, useId, useRef, useState } from "react";

import { RelativeTime } from "../components/RelativeTime";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Label } from "../components/ui/label";
import { Spinner } from "../components/ui/spinner";
import { Textarea } from "../components/ui/textarea";
import { TimelineRowCtx } from "../components/chat/timelineRowContext";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages } from "./messages";
import { inboxEnvironment } from "./state";

function InboxCardDetails({ card }: { card: InboxCardModel }) {
  const m = useMessages();
  return (
    <dl className="grid gap-2 text-xs sm:grid-cols-[max-content_1fr] sm:gap-x-4">
      <dt className="font-medium text-foreground">{m(botsMessages.inboxBasis)}</dt>
      <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">{card.basis}</dd>
      {card.tried ? (
        <>
          <dt className="font-medium text-foreground">{m(botsMessages.inboxTried)}</dt>
          <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">{card.tried}</dd>
        </>
      ) : null}
      {card.diagnostic ? (
        <>
          <dt className="font-medium text-foreground">{m(botsMessages.inboxDiagnostic)}</dt>
          <dd className="min-w-0">
            <pre className="max-h-32 overflow-auto rounded-md bg-muted/50 px-2 py-1.5 font-mono text-2xs leading-4 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
              {card.diagnostic}
            </pre>
          </dd>
        </>
      ) : null}
      {card.task ? (
        <>
          <dt className="font-medium text-foreground">{m(botsMessages.inboxSourceLabel)}</dt>
          <dd className="text-muted-foreground">
            {card.proposerName ? `${card.proposerName} · ` : ""}
            {card.task.taskId}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

export function InboxConversationCard({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: InboxItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const card = parseInboxCardPayload(item);
  const canDecide = useAtomValue(inboxEnvironment.decide.permissionAtom(environmentId));
  const submitDecision = useAtomCommand(inboxEnvironment.decide, { reportFailure: false });
  const headingId = useId();
  const detailsId = useId();
  const reasonId = useId();
  const reasonErrorId = useId();

  const [expanded, setExpanded] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reasonCode, setReasonCode] = useState<InboxRejectionCode | undefined>(undefined);
  const [reason, setReason] = useState("");
  const [reasonRequired, setReasonRequired] = useState(false);
  const [submittingKind, setSubmittingKind] = useState<DecideInboxInput["kind"] | null>(null);
  const [failedDecision, setFailedDecision] = useState<DecideInboxInput | null>(null);
  const [alreadyDecidedAttempt, setAlreadyDecidedAttempt] = useState<
    DecideInboxInput["kind"] | null
  >(null);
  const inFlightRef = useRef(false);

  if (card === null) return null;

  const decision = item.decision;
  const resolved = decision !== null;
  const busy = submittingKind !== null;
  const botLabel = card.proposerName ?? m(botsMessages.groupSenderBot);
  const noteRequired = reasonCode === undefined || reasonCode === "other";

  const consequenceCopy =
    card.consequenceKind === "task"
      ? gt`After you adopt or reject, ${{ botLabel }} will continue; dismissing stops this task.`
      : gt`After you adopt or reject, ${{ botLabel }} will continue; dismissing stops follow-up on this item.`;

  const runDecision = async (input: DecideInboxInput) => {
    if (inFlightRef.current || !canDecide) return;
    if (!isInboxDecisionInputValid(input)) {
      setReasonRequired(true);
      return;
    }
    inFlightRef.current = true;
    setReasonRequired(false);
    setFailedDecision(null);
    setAlreadyDecidedAttempt(null);
    setSubmittingKind(input.kind);

    const result = await submitDecision({
      environmentId,
      input: { messageId: item.message.id, decision: input },
    }).finally(() => {
      inFlightRef.current = false;
      setSubmittingKind(null);
    });

    if (result._tag === "Success") {
      setRejecting(false);
      return;
    }

    const failure = squashAtomCommandFailure(result);
    if (isAlreadyDecidedRpcError(failure)) {
      setRejecting(false);
      setAlreadyDecidedAttempt(input.kind);
      if (card.anchorThreadId !== null) {
        appAtomRegistry.refresh(
          inboxEnvironment.forThread({
            environmentId,
            input: { threadId: card.anchorThreadId },
          }),
        );
      }
      return;
    }

    setFailedDecision(input);
  };

  const statusBadge =
    decision === null ? (
      <Badge variant="warning" size="sm">
        {m(botsMessages.inboxCardPendingBadge)}
      </Badge>
    ) : decision.kind === "adopted" ? (
      <Badge variant="success" size="sm">
        {m(botsMessages.inboxAdopted)}
      </Badge>
    ) : decision.kind === "rejected" ? (
      <Badge variant="error" size="sm">
        {m(botsMessages.inboxRejected)}
      </Badge>
    ) : (
      <Badge variant="secondary" size="sm">
        {m(botsMessages.inboxDismissed)}
      </Badge>
    );

  const HeaderIcon =
    decision === null
      ? HandIcon
      : decision.kind === "adopted"
        ? CheckCircle2Icon
        : decision.kind === "rejected"
          ? XIcon
          : CircleSlashIcon;

  return (
    <section
      data-inbox-card={item.message.id}
      data-inbox-status={decision?.kind ?? "pending"}
      aria-labelledby={headingId}
      className="my-2 flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-start gap-2 px-2.5 pt-2 pb-1.5">
        <HeaderIcon
          aria-hidden
          className={cn("mt-0.5 size-4 shrink-0", resolved ? "text-icon-muted" : "text-warning")}
        />
        <h3
          id={headingId}
          className={cn(
            "min-w-0 flex-1 text-sm font-medium wrap-anywhere",
            resolved ? "text-muted-foreground" : "text-foreground",
            !expanded && "line-clamp-3",
          )}
        >
          {card.title}
        </h3>
        <span className="flex h-5 shrink-0 items-center">{statusBadge}</span>
      </div>

      <div
        className={cn(
          "flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5",
          resolved && "border-border/60 bg-transparent pt-1.5 pb-2",
        )}
      >
        {alreadyDecidedAttempt !== null ? (
          <Alert variant="info" size="compact">
            <InfoIcon className="size-4" aria-hidden />
            <AlertDescription>{m(botsMessages.inboxAlreadyDecidedNotice)}</AlertDescription>
          </Alert>
        ) : null}

        {resolved ? (
          <>
            <div className="grid gap-0.5 px-1 text-xs text-muted-foreground">
              <p>
                {decision.kind === "adopted"
                  ? gt`Adopted · ${{ botLabel }} has resumed.`
                  : decision.kind === "rejected"
                    ? gt`Rejected · ${{ botLabel }} has resumed with your feedback.`
                    : card.consequenceKind === "task"
                      ? m(botsMessages.inboxDismissedTaskNote)
                      : m(botsMessages.inboxDismissedEscalationNote)}{" "}
                <RelativeTime timestamp={decision.at} />
              </p>
              {decision.kind === "rejected" ? (
                <p className="wrap-anywhere">
                  {m(botsMessages.inboxReasonLabel)}:{" "}
                  {[
                    decision.reasonCode ? m(botsMessages[decision.reasonCode]) : null,
                    !decision.reasonCode ||
                    (decision.reason !== INBOX_PRESET_DEFAULT_REASONS[decision.reasonCode] &&
                      decision.reason !== m(botsMessages[decision.reasonCode]))
                      ? decision.reason
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              ) : null}
            </div>
            <div className="px-0.5">
              <Button
                type="button"
                variant="ghost-muted"
                size="xs"
                className="-ms-1"
                aria-expanded={expanded}
                aria-controls={detailsId}
                onClick={() => setExpanded((current) => !current)}
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn("transition-transform", expanded && "rotate-90")}
                />
                {expanded ? m(botsMessages.inboxHideDetails) : m(botsMessages.inboxShowDetails)}
              </Button>
            </div>
            {expanded ? (
              <div id={detailsId} className="grid gap-2.5 px-1">
                <p className="text-xs text-foreground wrap-anywhere">
                  <span className="font-medium">{m(botsMessages.inboxProposedAction)}: </span>
                  {card.proposedAction}
                </p>
                <InboxCardDetails card={card} />
              </div>
            ) : null}
          </>
        ) : (
          <>
            <div className="grid gap-1.5 px-1">
              <p
                className={cn(
                  "text-xs whitespace-pre-wrap text-muted-foreground wrap-anywhere",
                  !expanded && "line-clamp-3",
                )}
              >
                {card.detail}
              </p>
              <p className="text-xs text-foreground wrap-anywhere">
                <span className="font-medium">{m(botsMessages.inboxProposedAction)}: </span>
                {card.proposedAction}
              </p>
            </div>

            <div className="px-0.5">
              <Button
                type="button"
                variant="ghost-muted"
                size="xs"
                className="-ms-1"
                aria-expanded={expanded}
                aria-controls={detailsId}
                onClick={() => setExpanded((current) => !current)}
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn("transition-transform", expanded && "rotate-90")}
                />
                {expanded ? m(botsMessages.inboxHideDetails) : m(botsMessages.inboxShowDetails)}
              </Button>
            </div>

            {expanded ? (
              <div id={detailsId} className="px-1">
                <InboxCardDetails card={card} />
              </div>
            ) : null}

            {failedDecision !== null ? (
              <Alert variant="error" size="compact">
                <CircleAlertIcon className="size-4" aria-hidden />
                <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
                  <AlertDescription>{m(botsMessages.inboxSubmitFailed)}</AlertDescription>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy || !canDecide}
                    onClick={() => void runDecision(failedDecision)}
                  >
                    <RotateCcwIcon aria-hidden />
                    {m(botsMessages.avatarRetry)}
                  </Button>
                </div>
              </Alert>
            ) : null}

            {rejecting ? (
              <form
                className="grid gap-2"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  void runDecision(
                    reasonCode === undefined
                      ? { kind: "rejected", reason: reason.trim() }
                      : { kind: "rejected", reasonCode, reason: reason.trim() },
                  );
                }}
              >
                <fieldset
                  className="grid gap-2"
                  aria-describedby={reasonRequired ? reasonErrorId : undefined}
                  disabled={busy}
                >
                  <legend className="mb-1.5 text-xs font-medium text-foreground">
                    {m(botsMessages.inboxReason)}
                  </legend>
                  <div className="flex flex-wrap gap-1.5">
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
                  aria-required={noteRequired}
                  aria-invalid={reasonRequired}
                  aria-describedby={reasonRequired ? reasonErrorId : undefined}
                  value={reason}
                  disabled={busy}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setReasonRequired(false);
                  }}
                />
                {reasonRequired ? (
                  <p
                    id={reasonErrorId}
                    role="alert"
                    className="flex items-center gap-1.5 text-xs text-destructive"
                  >
                    <CircleAlertIcon className="size-3.5 shrink-0" aria-hidden />
                    {m(botsMessages.inboxReasonRequired)}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center justify-end gap-1">
                  <Button
                    type="button"
                    variant="ghost-muted"
                    size="sm"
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
                    size="sm"
                    disabled={busy || !canDecide}
                  >
                    {submittingKind === "rejected" ? <Spinner className="size-3.5" /> : null}
                    {submittingKind === "rejected"
                      ? m(botsMessages.inboxSubmittingReject)
                      : m(botsMessages.inboxConfirmReject)}
                  </Button>
                </div>
              </form>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border/60 pt-2">
                <p className="min-w-0 flex-1 basis-56 px-1 text-xs text-muted-foreground">
                  {consequenceCopy}
                </p>
                <div className="flex flex-wrap items-center justify-end gap-1">
                  <Button
                    type="button"
                    variant="ghost-muted"
                    size="sm"
                    disabled={busy || !canDecide}
                    onClick={() => void runDecision({ kind: "dismissed" })}
                  >
                    {submittingKind === "dismissed" ? <Spinner className="size-3.5" /> : null}
                    {submittingKind === "dismissed"
                      ? m(botsMessages.inboxSubmittingDismiss)
                      : m(botsMessages.inboxDismiss)}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || !canDecide}
                    onClick={() => {
                      setRejecting(true);
                      setFailedDecision(null);
                    }}
                  >
                    {m(botsMessages.inboxReject)}
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    disabled={busy || !canDecide}
                    onClick={() => void runDecision({ kind: "adopted" })}
                  >
                    {submittingKind === "adopted" ? <Spinner className="size-3.5" /> : null}
                    {submittingKind === "adopted"
                      ? m(botsMessages.inboxSubmittingAdopt)
                      : m(botsMessages.inboxAdopt)}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function InboxCardTimelineRow({ item }: { readonly item: InboxItem }) {
  const ctx = use(TimelineRowCtx);
  if (!ctx.activeThreadEnvironmentId) return null;
  return <InboxConversationCard environmentId={ctx.activeThreadEnvironmentId} item={item} />;
}
