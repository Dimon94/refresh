import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId, DelegatedTaskReplyTo, WorkSessionTaskReport } from "./bots.ts";

export const WORK_SESSION_START_TOOL = "plugin_work_session_start";
export const WORK_SESSION_STATUS_TOOL = "plugin_work_session_status";

export const WorkSessionStartInput = Schema.Struct({
  projectId: ProjectId,
  text: TrimmedNonEmptyString,
  dispatchKey: Schema.optionalKey(TrimmedNonEmptyString),
  metadata: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8000))),
});
export type WorkSessionStartInput = typeof WorkSessionStartInput.Type;

export const WorkSessionStartResult = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  rootTaskId: TrimmedNonEmptyString,
  parentTaskId: Schema.NullOr(TrimmedNonEmptyString),
  projectId: ProjectId,
  scheduledTaskId: ScheduledTaskId,
  threadId: Schema.NullOr(ThreadId),
  replyTo: DelegatedTaskReplyTo,
  deduped: Schema.Boolean,
});
export type WorkSessionStartResult = typeof WorkSessionStartResult.Type;

export const WorkSessionState = Schema.Literals(["running", "pending", "delivered", "failed"]);
export type WorkSessionState = typeof WorkSessionState.Type;

export const WorkSessionRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  rootTaskId: TrimmedNonEmptyString,
  parentTaskId: Schema.NullOr(TrimmedNonEmptyString),
  requesterBotId: BotId,
  initiatingThreadId: ThreadId,
  projectId: ProjectId,
  scheduledTaskId: ScheduledTaskId,
  executorThreadId: Schema.NullOr(ThreadId),
  dispatchKey: Schema.NullOr(TrimmedNonEmptyString),
  metadata: Schema.NullOr(Schema.String),
  replyTo: DelegatedTaskReplyTo,
  text: Schema.String,
  state: WorkSessionState,
  report: Schema.NullOr(WorkSessionTaskReport),
  createdAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  failureReason: Schema.NullOr(Schema.String),
  attempts: NonNegativeInt,
});
export type WorkSessionRecord = typeof WorkSessionRecord.Type;
