import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  userInputDraftKey,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  togglePendingUserInputOptionSelection,
  setPendingUserInputCustomAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useState } from "react";

import { ApprovalText } from "../components/chat/ApprovalText";
import { ComposerPendingApprovalActions } from "../components/chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../components/chat/PushHooksApprovalDetails";
import { usePendingUserInputDraft } from "../components/chat/usePendingThreadRequests";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
  questionAttachmentDraftId,
} from "../questionAttachments";
import { useComposerDraftStore } from "../composerDraftStore";
import { answerContextRecords, projectPendingUserInputAnswer } from "../pendingUserInput";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  activeDeskThreads,
  archiveKey,
  deskInterrupts,
  deskLedgerAtom,
  requestKey,
  useDeskCommand,
} from "./state";
import { isDeskItemHidden } from "./OptimisticDeskLedger";
import { botsMessages } from "./messages";

export function ArchiveThreadAction({
  thread,
  source = false,
}: {
  thread: EnvironmentThreadShell;
  source?: boolean;
}) {
  const m = useMessages();
  const { environmentId, id: threadId } = thread;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const archive = useOrchestrationCommand(threadEnvironment.archive, { reportFailure: false });
  const submit = useDeskCommand();
  const key = archiveKey(environmentId, threadId);
  const entry = useAtomValue(deskLedgerAtom).get(key);
  if (
    thread.archivedAt ||
    thread.deletedAt ||
    !threadRuntimeCanArchive(thread.runtime) ||
    isDeskItemHidden(entry)
  )
    return null;
  return (
    <>
      <Button
        size="sm-pill"
        variant="outline"
        disabled={!canOperate}
        onClick={() =>
          void submit(
            key,
            Atom.make((get) =>
              get(activeDeskThreads(environmentId)).some((t) => t.id === threadId),
            ),
            () => archive({ environmentId, input: { threadId } }),
          )
        }
      >
        {m(source ? botsMessages.archiveSource : botsMessages.archiveThread)}
      </Button>
      {entry?.error && (
        <p role="alert" className="text-sm text-destructive">
          {entry.error}
        </p>
      )}
    </>
  );
}

type Submit = (execute: () => Promise<AtomCommandResult<unknown, unknown>>) => Promise<void>;
function Approval({
  thread,
  request,
  disabled,
  submit,
}: {
  thread: ScopedThreadRef;
  request: ThreadPendingApproval;
  disabled: boolean;
  submit: Submit;
}) {
  const m = useMessages();
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [feedback, setFeedback] = useState("");
  return (
    <>
      {request.pushHooks ? (
        <>
          <p>{m(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={request.pushHooks} />
        </>
      ) : (
        <ApprovalText text={request.detail || request.requestKind} />
      )}
      {request.appName && <p>{request.appName}</p>}
      {request.reason && <p>{request.reason}</p>}
      {request.fullAccessOverride && (
        <p>{fullAccessOverrideExplanation(request.fullAccessOverride, m)}</p>
      )}
      {request.supportsFeedback && (
        <Textarea
          aria-label={m(botsMessages.feedback)}
          placeholder={m(botsMessages.feedback)}
          value={feedback}
          disabled={disabled}
          onChange={(e) => setFeedback(e.target.value)}
        />
      )}
      <div className="flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={thread.environmentId}
          requestId={request.requestId}
          options={request.options}
          isResponding={false}
          canRespond={request.responseCapability === "live"}
          disabled={disabled}
          onRespondToApproval={(requestId, decision) =>
            submit(() =>
              respond({
                environmentId: thread.environmentId,
                input: {
                  threadId: thread.threadId,
                  requestId,
                  decision,
                  ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
                },
              }),
            )
          }
        />
      </div>
    </>
  );
}

function Question({
  thread,
  request,
  disabled,
  submit,
}: {
  thread: ScopedThreadRef;
  request: ThreadPendingUserInput;
  disabled: boolean;
  submit: Submit;
}) {
  const m = useMessages();
  const { environmentId, threadId } = thread;
  const { requestId } = request;
  const key = userInputDraftKey(environmentId, threadId, requestId);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismiss = useOrchestrationCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const {
    activePendingProgress: progress,
    activePendingResolvedAnswers: answers,
    activePendingDraftAnswers: drafts,
  } = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: request,
    supportsQuestionAttachments: false,
  });
  const question = progress?.activeQuestion;
  if (!progress || !question) return null;
  const updateAnswer = (draft: PendingUserInputDraftAnswer) =>
    usePendingUserInputAnswers.setState((current) => ({
      [key]: { ...current[key], [question.id]: draft },
    }));
  const setIndex = (index: number) => usePendingUserInputQuestionIndex.setState({ [key]: index });
  const answer = () => {
    if (!answers) return;
    const store = useComposerDraftStore.getState();
    const providerAnswers = Object.fromEntries(
      Object.entries(answers).map(([id, value]) => [
        id,
        projectPendingUserInputAnswer(
          value,
          answerContextRecords(
            store.getComposerDraft(
              questionAttachmentDraftId(environmentId, threadId, requestId, id),
            ),
            store.getComposerDraft(thread),
          ),
        ),
      ]),
    );
    void submit(() =>
      respond({ environmentId, input: { threadId, requestId, answers: providerAnswers } }),
    );
  };
  return (
    <>
      <fieldset disabled={disabled} className="grid gap-2">
        <legend className="mb-2 font-medium">{question.question}</legend>
        {question.options.map((option) => {
          const value = option.value ?? option.label;
          return (
            <label key={value} className="flex items-start gap-2 text-sm">
              <input
                type={question.multiSelect ? "checkbox" : "radio"}
                name={key + question.id}
                checked={
                  !progress.usingCustomAnswer && progress.selectedOptionValues.includes(value)
                }
                onChange={() =>
                  updateAnswer(
                    togglePendingUserInputOptionSelection(question, drafts[question.id], value),
                  )
                }
              />
              <span>
                {option.label}
                {option.description && option.description !== option.label && (
                  <span className="block text-muted-foreground">{option.description}</span>
                )}
              </span>
            </label>
          );
        })}
        {question.allowCustomAnswer !== false && (
          <Textarea
            aria-label={m(botsMessages.customAnswer)}
            placeholder={m(botsMessages.customAnswer)}
            value={progress.customAnswer}
            onChange={(e) =>
              updateAnswer(
                setPendingUserInputCustomAnswer(question, drafts[question.id], e.target.value),
              )
            }
          />
        )}
      </fieldset>
      {Object.values(drafts).some((draft) => draft.attachmentsBlocked) && (
        <p className="text-sm text-muted-foreground">{m(botsMessages.attachmentHint)}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {progress.questionIndex > 0 && (
          <Button
            variant="outline"
            size="sm-pill"
            onClick={() => setIndex(progress.questionIndex - 1)}
          >
            {m(botsMessages.previousQuestion)}
          </Button>
        )}
        <Button
          size="sm-pill"
          disabled={disabled || !(progress.isLastQuestion ? answers : progress.canAdvance)}
          onClick={progress.isLastQuestion ? answer : () => setIndex(progress.questionIndex + 1)}
        >
          {m(progress.isLastQuestion ? botsMessages.submitAnswer : botsMessages.nextQuestion)}
        </Button>
        {request.dismissible && (
          <Button
            size="sm-pill"
            variant="ghost"
            disabled={disabled}
            onClick={() =>
              void submit(() => dismiss({ environmentId, input: { threadId, requestId } }))
            }
          >
            {m(botsMessages.dismiss)}
          </Button>
        )}
      </div>
    </>
  );
}

function InterruptCard({
  thread,
  request,
}: {
  thread: EnvironmentThreadShell;
  request: ThreadPendingApproval | ThreadPendingUserInput;
}) {
  const m = useMessages();
  const { environmentId, id: threadId } = thread;
  const ref = { environmentId, threadId };
  const key = requestKey(environmentId, threadId, request.requestId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const run = useDeskCommand();
  const entry = useAtomValue(deskLedgerAtom).get(key);
  const submit: Submit = (execute) =>
    run(
      key,
      Atom.make((get) => {
        const group = get(deskInterrupts(environmentId)).find(
          (candidate) => candidate.thread.id === threadId,
        );
        if (!group) return false;
        if (!group.requests) return null;
        return [...group.requests.approvals, ...group.requests.userInputs].some(
          (r) => r.requestId === request.requestId,
        );
      }),
      execute,
    );
  const stopped = request.responseCapability === "not_resumable";
  return (
    <article
      hidden={isDeskItemHidden(entry)}
      className="grid gap-3 rounded-2xl border border-border/70 bg-card shadow-xs p-4 sm:p-5"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">
          <Link to="/$environmentId/$threadId" params={ref}>
            {thread.title}
          </Link>
        </h3>
        <Link
          className="text-sm underline-offset-4 hover:underline"
          to="/$environmentId/$threadId"
          params={ref}
        >
          {m(botsMessages.openThread)}
        </Link>
      </header>
      {"questions" in request ? (
        <Question
          thread={ref}
          request={request}
          disabled={!canOperate || stopped}
          submit={submit}
        />
      ) : (
        <Approval
          thread={ref}
          request={request}
          disabled={!canOperate || stopped}
          submit={submit}
        />
      )}
      {stopped && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-muted-foreground">{m(botsMessages.stopped)}</p>
          <ArchiveThreadAction thread={thread} />
        </div>
      )}
      {entry?.error && (
        <p role="alert" className="text-sm text-destructive">
          {entry.error}
        </p>
      )}
    </article>
  );
}

export function HomeInterrupts({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const groups = useAtomValue(deskInterrupts(environmentId));
  const ledger = useAtomValue(deskLedgerAtom);
  const cards = groups.flatMap(({ thread, requests }) =>
    isDeskItemHidden(ledger.get(archiveKey(environmentId, thread.id))) || !requests
      ? []
      : [...requests.approvals, ...requests.userInputs].map((request) => ({ thread, request })),
  );
  const waiting = groups.some((group) => group.requests === null);
  return (
    <section
      data-home-zone="interrupt-resume"
      aria-label={m(botsMessages.interrupts)}
      className="grid gap-3"
    >
      <header>
        <h2 className="text-lg font-semibold">{m(botsMessages.interrupts)}</h2>
      </header>
      {cards.map(({ thread, request }) => (
        <InterruptCard
          key={requestKey(environmentId, thread.id, request.requestId)}
          thread={thread}
          request={request}
        />
      ))}
      {!cards.some(
        ({ thread, request }) =>
          !isDeskItemHidden(ledger.get(requestKey(environmentId, thread.id, request.requestId))),
      ) && (
        <p className="text-sm text-muted-foreground">
          {m(waiting ? botsMessages.loading : botsMessages.noInterrupts)}
        </p>
      )}
    </section>
  );
}
