import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  IsoDateTime,
  MessageId,
  type RunId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import type { PluginMainNavigationTarget } from "./plugins.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ScheduleChecks } from "./scheduledTask.ts";

export { ScheduleChecks };
export const DEFAULT_BOT_RUNTIME_MODE: RuntimeMode = "approval-required";
export const BotAutonomyMode = Schema.Literals(["manual", "supervised", "auto"]);
export type BotAutonomyMode = typeof BotAutonomyMode.Type;
export const DEFAULT_BOT_AUTONOMY_MODE: BotAutonomyMode = "auto";

const UNSUPPORTED_BOT_PROVIDERS = new Set(["devReplay", "replay", "t3code_no_provider"]);

export const isBotProviderDriver = (driver: string) => {
  const trimmed = driver.trim();
  return trimmed.length > 0 && !UNSUPPORTED_BOT_PROVIDERS.has(trimmed);
};

export const isBuiltInBotTemplateId = (id: string) => id === "probe" || id === "upstream-sync";

export const isBotCredentialReferenceName = (value: string) =>
  /^[A-Z][A-Z0-9_]{1,63}$/.test(value) && !/\s/.test(value);

export const BotId = TrimmedNonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;
export const ScheduleId = TrimmedNonEmptyString.pipe(Schema.brand("ScheduleId"));
export type ScheduleId = typeof ScheduleId.Type;
export const BotRunId = TrimmedNonEmptyString.pipe(Schema.brand("BotRunId"));
export type BotRunId = typeof BotRunId.Type;
export const runMessageId = (id: BotRunId) => MessageId.make(`bot-run:${id}:prompt`);

export function isBotRunPrompt(message: {
  readonly id?: string;
  readonly createdBy?: string;
  readonly creationSource?: string;
}) {
  return (
    message.createdBy === "system" &&
    message.creationSource === "server" &&
    /^bot-run:[^:]+:prompt$/.test(message.id ?? "")
  );
}
export const CredentialRef = Schema.String.pipe(Schema.brand("CredentialRef"));
export type CredentialRef = typeof CredentialRef.Type;

// Token names follow Pi Bot v0.2.0. See docs/plugins/pi-bot/NOTICE.
export const AvatarShape = Schema.Literals([
  "blob",
  "pill",
  "drop",
  "pebble",
  "flower",
  "cloud",
  "ghost",
  "cat",
  "hex",
  "circle",
  "bean",
  "tri",
  "donut",
  "cube",
  "star",
  "cushion",
  "crescent",
  "twin",
  "refresh",
]);
export type AvatarShape = typeof AvatarShape.Type;
export const AvatarMaterial = Schema.Literals([
  "clay",
  "plush",
  "iridescent",
  "glazed",
  "spiky",
  "ceramic",
  "knitted",
  "glass",
  "crystal",
  "terrazzo",
  "wireframe",
  "holographic",
]);
export type AvatarMaterial = typeof AvatarMaterial.Type;
export const AvatarAppearanceMode = Schema.Literals(["fixed", "auto"]);
export type AvatarAppearanceMode = typeof AvatarAppearanceMode.Type;
export const AvatarColor = Schema.Literals([
  "orange",
  "amber",
  "blue",
  "violet",
  "pink",
  "teal",
  "green",
  "brown",
  "ink",
  "gray",
]);
export type AvatarColor = typeof AvatarColor.Type;
export const AvatarEyes = Schema.Literals([
  "marks",
  "dot",
  "oval",
  "pixel",
  "sleepy",
  "squint",
  "smile",
  "wink",
  "tired",
  "none",
]);
export type AvatarEyes = typeof AvatarEyes.Type;
export const AvatarAccessory = Schema.Literals(["loupe", "bolt", "visor", "quill", "code"]);
export type AvatarAccessory = typeof AvatarAccessory.Type;
export const AvatarCustomColor = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));
export type AvatarCustomColor = typeof AvatarCustomColor.Type;
export const AvatarRunningMotion = Schema.Literals([
  "orbital-scan",
  "helix",
  "holo-grid",
  "charge",
  "gyro",
  "beat",
  "breathe",
  "none",
]);
export type AvatarRunningMotion = typeof AvatarRunningMotion.Type;
export const BotAvatar = Schema.Struct({
  shape: AvatarShape,
  color: AvatarColor,
  eyes: AvatarEyes,
  accessory: Schema.optionalKey(AvatarAccessory),
  customColor: Schema.optionalKey(AvatarCustomColor),
  material: Schema.optionalKey(AvatarMaterial),
  appearanceMode: Schema.optionalKey(AvatarAppearanceMode),
  runningMotion: Schema.optionalKey(AvatarRunningMotion),
});
export type BotAvatar = typeof BotAvatar.Type;

const isAvatarShape = Schema.is(AvatarShape);
const DisplayAvatar = Schema.Struct({
  ...BotAvatar.fields,
  unknownShape: Schema.optionalKey(Schema.String),
});
export const DisplayBotAvatar = Schema.Struct({
  ...BotAvatar.fields,
  shape: Schema.NonEmptyString,
}).pipe(
  Schema.decodeTo(
    DisplayAvatar,
    SchemaTransformation.transform({
      decode: ({ shape, ...rest }): typeof DisplayAvatar.Type =>
        isAvatarShape(shape)
          ? { ...rest, shape }
          : { ...rest, shape: "donut", unknownShape: shape },
      encode: ({ unknownShape, ...avatar }) => ({ ...avatar, shape: unknownShape ?? avatar.shape }),
    }),
  ),
);

const ScheduleDefinition = Schema.Struct({
  cron: Schema.String,
  prompt: Schema.String,
  /** Skip an occurrence while the Bot's last one is unfinished. Defaults to true. */
  skipIfRunning: Schema.optionalKey(Schema.Boolean),
  ...ScheduleChecks.fields,
});
const ScheduleSkip = Schema.Struct({
  status: Schema.Literals(["skipped_precheck", "skipped_gate"]),
  reason: Schema.String,
});
export const BotScheduleResult = Schema.Union([
  Schema.Struct({ ...ScheduleSkip.fields, dueAt: IsoDateTime, runId: BotRunId }),
  Schema.Struct({
    status: Schema.Literals(["running", "succeeded", "silent_failure", "errored", "timed_out"]),
    dueAt: IsoDateTime,
    runId: BotRunId,
  }),
  Schema.Struct({ status: Schema.Literal("skipped"), dueAt: IsoDateTime, reason: Schema.String }),
]);
export type BotScheduleResult = typeof BotScheduleResult.Type;

export const BotSchedule = Schema.Struct({
  ...ScheduleDefinition.fields,
  id: ScheduleId,
  enabled: Schema.Boolean,
  nextDueAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  lastResult: Schema.optionalKey(Schema.NullOr(BotScheduleResult)),
});
export type BotSchedule = typeof BotSchedule.Type;

export const BotSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("template"), templateId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("manual") }),
]);
export type BotSource = typeof BotSource.Type;
export const BotCreator = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("plugin"), pluginId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("agent"), threadId: ThreadId }),
]);
export const TopicSubscriptions = Schema.Array(
  Schema.Struct({
    topic: Schema.String,
    sourceBotId: Schema.optionalKey(BotId),
  }),
);
const subscriptions = Schema.optionalKey(TopicSubscriptions);
export const BotModelMember = Schema.Struct({
  id: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  selection: ModelSelection,
});
export type BotModelMember = typeof BotModelMember.Type;
export const BotModelPools = Schema.Struct({
  brain: Schema.Array(BotModelMember),
  small: Schema.Array(BotModelMember),
  runRole: Schema.Literals(["brain", "small"]),
});
export type BotModelPools = typeof BotModelPools.Type;
export const BotModelAttempt = Schema.Struct({
  phase: Schema.Literals(["gate", "run"]),
  role: Schema.Literals(["brain", "small"]),
  memberId: Schema.String,
  selection: ModelSelection,
  at: IsoDateTime,
  status: Schema.Literals(["skipped", "starting", "started", "failed"]),
  reason: Schema.optionalKey(Schema.String),
});
export type BotModelAttempt = typeof BotModelAttempt.Type;
const deniedToolPart =
  /(?:^|_)(?:bash|sh|zsh|powershell|shell|command|cmd|exec|execute|write|edit|multiedit|notebookedit|publish|apply_patch)(?:_|$)/;
export const BotAutoApprovedTools = Schema.Array(
  Schema.String.check(
    Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/),
    Schema.makeFilter((name) => !deniedToolPart.test(name)),
  ),
);
export const DELEGATED_TASK_MOUNT_ID = "bot-mail";
export const DELEGATED_TASK_SEND_TOOL = "plugin_delegated_task_send";
export const DELEGATED_TASK_STATUS_TOOL = "plugin_delegated_task_status";
export const TaskReportStatus = Schema.Literals(["completed", "failed", "needs_input"]);
export type TaskReportStatus = typeof TaskReportStatus.Type;
export const BotGateVerdict = Schema.Literals(["pass", "block"]);
export type BotGateVerdict = typeof BotGateVerdict.Type;
export const BotFailureClass = Schema.Literals([
  "runtime_transient",
  "runtime_fatal",
  "dispatch_invalid",
  "quality_rejected",
  "stalled",
]);
export type BotFailureClass = typeof BotFailureClass.Type;
export const TaskReportArtifact = Schema.Struct({
  url: TrimmedNonEmptyString,
  title: Schema.optionalKey(Schema.String),
});
export type TaskReportArtifact = typeof TaskReportArtifact.Type;
export const TaskReport = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  rootTaskId: TrimmedNonEmptyString,
  parentTaskId: Schema.NullOr(TrimmedNonEmptyString),
  requesterBotId: BotId,
  executorBotId: BotId,
  executorThreadId: Schema.NullOr(ThreadId),
  executorRunId: BotRunId,
  status: TaskReportStatus,
  gateVerdict: Schema.optionalKey(BotGateVerdict),
  failureClass: Schema.optionalKey(BotFailureClass),
  summary: Schema.String,
  artifacts: Schema.Array(TaskReportArtifact),
  questions: Schema.Array(Schema.String),
  metadata: Schema.optionalKey(Schema.String),
  synthesized: Schema.Boolean,
});
export type TaskReport = typeof TaskReport.Type;
export const DelegatedTaskSender = Schema.Struct({
  mounted: Schema.Boolean,
  paused: Schema.Boolean,
  tripped: Schema.Boolean,
  undeliveredReports: NonNegativeInt,
  lastUndeliveredReason: Schema.optionalKey(Schema.String),
});
export type DelegatedTaskSender = typeof DelegatedTaskSender.Type;
export const DelegatedTaskAction = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["pause", "resume", "reset"]) }),
  Schema.Struct({ action: Schema.Literal("setMounted"), mounted: Schema.Boolean }),
]);
export type DelegatedTaskAction = typeof DelegatedTaskAction.Type;
export const botOutcomeDispatchFields = {
  scopeRevision: Schema.optionalKey(PositiveInt),
  criterionId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(60))),
};
export const DelegatedTaskSendInput = Schema.Struct({
  ...botOutcomeDispatchFields,
  toBotId: BotId,
  text: TrimmedNonEmptyString,
  dispatchKey: Schema.optionalKey(TrimmedNonEmptyString),
  metadata: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8000))),
  inReplyTo: Schema.optionalKey(TrimmedNonEmptyString),
  outcomeTodoId: Schema.optionalKey(TrimmedNonEmptyString.pipe(Schema.brand("BotUserTodoId"))),
  trackOutcomeTitle: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DelegatedTaskSendInput = typeof DelegatedTaskSendInput.Type;
export const DelegatedTaskReplyTo = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("group"), groupId: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("run"), runId: BotRunId }),
]);
export type DelegatedTaskReplyTo = typeof DelegatedTaskReplyTo.Type;
export const DelegatedTaskSendResult = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  rootTaskId: TrimmedNonEmptyString,
  runId: BotRunId,
  replyTo: DelegatedTaskReplyTo,
  deduped: Schema.Boolean,
  outcomeTodoId: Schema.optionalKey(TrimmedNonEmptyString.pipe(Schema.brand("BotUserTodoId"))),
});
export type DelegatedTaskSendResult = typeof DelegatedTaskSendResult.Type;
export const DelegatedTaskState = Schema.Literals([
  "running",
  "pending",
  "delivered",
  "failed",
  "closed",
]);
export type DelegatedTaskState = typeof DelegatedTaskState.Type;
export const DelegatedTaskChainNode = Schema.Struct({
  id: TrimmedNonEmptyString,
  rootTaskId: TrimmedNonEmptyString,
  parentTaskId: Schema.NullOr(TrimmedNonEmptyString),
  fromBotId: BotId,
  toBotId: BotId,
  runId: BotRunId,
  executorThreadId: Schema.NullOr(ThreadId),
  dispatchKey: Schema.NullOr(Schema.String),
  metadata: Schema.NullOr(Schema.String),
  replyTo: DelegatedTaskReplyTo,
  text: Schema.String,
  state: DelegatedTaskState,
  receiptStatus: Schema.NullOr(Schema.String),
  receiptSummary: Schema.NullOr(Schema.String),
  report: Schema.NullOr(TaskReport),
  createdAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  failureReason: Schema.NullOr(Schema.String),
  failureClass: Schema.optionalKey(Schema.NullOr(BotFailureClass)),
  attempts: NonNegativeInt,
});
export type DelegatedTaskChainNode = typeof DelegatedTaskChainNode.Type;
export const DelegatedTaskChain = Schema.Struct({
  rootTaskId: TrimmedNonEmptyString,
  tasks: Schema.Array(DelegatedTaskChainNode),
});
export type DelegatedTaskChain = typeof DelegatedTaskChain.Type;
export const DelegatedTaskListFilter = Schema.Struct({
  rootTaskId: Schema.optionalKey(TrimmedNonEmptyString),
  fromBotId: Schema.optionalKey(BotId),
  toBotId: Schema.optionalKey(BotId),
  state: Schema.optionalKey(DelegatedTaskState),
  limit: Schema.optionalKey(PositiveInt),
});
export type DelegatedTaskListFilter = typeof DelegatedTaskListFilter.Type;
export const BOT_DEFAULT_MAX_RUNS_PER_HOUR = 20;
export const BOT_MAX_RUNS_PER_HOUR_LIMIT = 200;
export const BotMaxRunsPerHour = PositiveInt.check(
  Schema.isLessThanOrEqualTo(BOT_MAX_RUNS_PER_HOUR_LIMIT),
);
export const BotWakeBreaker = Schema.Struct({
  maxRunsPerHour: BotMaxRunsPerHour,
  /** Set while background runs are stopped; only an explicit reset clears it. */
  trippedAt: Schema.NullOr(IsoDateTime),
  trippedReason: Schema.NullOr(Schema.String),
});
export type BotWakeBreaker = typeof BotWakeBreaker.Type;
export const Bot = Schema.Struct({
  autoApprovedTools: Schema.optionalKey(BotAutoApprovedTools),
  modelPools: Schema.optionalKey(BotModelPools),
  topicSubscriptions: subscriptions,
  mail: Schema.optionalKey(DelegatedTaskSender),
  wakeBreaker: Schema.optionalKey(BotWakeBreaker),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  autonomyMode: Schema.optionalKey(BotAutonomyMode),
  pinnedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** Refresh session thread IDs launched by, handed to, or actively delegated by this Bot. */
  assignedThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  id: BotId,
  name: Schema.String,
  avatar: DisplayBotAvatar,
  homeProjectId: ProjectId,
  conversationThreadId: Schema.NullOr(ThreadId),
  modelSelection: ModelSelection,
  credentialRefs: Schema.Array(Schema.String),
  allowedTopics: Schema.Array(Schema.String),
  schedules: Schema.Array(BotSchedule),
  source: BotSource,
  status: Schema.Literals(["disabled", "enabled", "deleted"]),
  createdBy: BotCreator,
});
export type Bot = typeof Bot.Type;

const BotSettings = Schema.Struct({
  modelPools: Schema.optionalKey(BotModelPools),
  topicSubscriptions: subscriptions,
  name: Schema.optionalKey(Schema.String),
  avatar: Schema.optionalKey(BotAvatar),
  modelSelection: Schema.optionalKey(ModelSelection),
  credentialRefs: Schema.optionalKey(Schema.Array(Schema.String)),
  allowedTopics: Schema.optionalKey(Schema.Array(Schema.String)),
  schedules: Schema.optionalKey(Schema.Array(ScheduleDefinition)),
});
/**
 * One entry of the complete list a patch saves. With an id, omitted enabled, precheck and gate
 * keep their stored values. Without one, it reuses an identical Schedule or adds a disabled one.
 */
export const BotScheduleEdit = Schema.Struct({
  ...ScheduleDefinition.fields,
  id: Schema.optionalKey(ScheduleId),
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type BotScheduleEdit = typeof BotScheduleEdit.Type;
export const BotPatch = Schema.Struct({
  ...BotSettings.fields,
  schedules: Schema.optionalKey(Schema.Array(BotScheduleEdit)),
  mail: Schema.optionalKey(DelegatedTaskAction),
  maxRunsPerHour: Schema.optionalKey(BotMaxRunsPerHour),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  autonomyMode: Schema.optionalKey(BotAutonomyMode),
  pinned: Schema.optionalKey(Schema.Boolean),
});
export type BotPatch = typeof BotPatch.Type;
export const CreateBotInput = Schema.Struct({
  ...BotSettings.fields,
  autonomyMode: Schema.optionalKey(BotAutonomyMode),
  from: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("template"), templateId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("manual"), prompt: Schema.String }),
  ]),
});
export type CreateBotInput = typeof CreateBotInput.Type;

export const TemplateManifest = Schema.Struct({
  autoApprovedTools: Schema.optionalKey(BotAutoApprovedTools),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  autonomyMode: Schema.optionalKey(BotAutonomyMode),
  defaultModelPools: Schema.optionalKey(BotModelPools),
  defaultPinned: Schema.optionalKey(Schema.Boolean),
  topicSubscriptions: subscriptions,
  id: Schema.String,
  displayName: Schema.String,
  defaultAvatar: Schema.optionalKey(BotAvatar),
  allowedTopics: Schema.Array(Schema.String),
  defaultSchedules: Schema.Array(ScheduleDefinition),
  credentialRefs: Schema.Array(Schema.String),
});
export type TemplateManifest = typeof TemplateManifest.Type;
export const TemplateVersion = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("git"), sha: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("digest"), sha256: Schema.String }),
]);
export type TemplateVersion = typeof TemplateVersion.Type;
export const BotTemplateDetail = Schema.Struct({
  manifest: TemplateManifest,
  version: TemplateVersion,
  source: Schema.Literals(["built-in", "imported"]),
  soul: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
});
export const LoadedTemplate = Schema.Struct({
  manifest: TemplateManifest,
  soul: Schema.String,
  prompt: Schema.String,
  version: TemplateVersion,
  dir: Schema.String,
});
export type LoadedTemplate = typeof LoadedTemplate.Type;
export const ImportTemplateOptions = Schema.Struct({
  syncExistingBots: Schema.optionalKey(Schema.Boolean),
});
export type ImportTemplateOptions = typeof ImportTemplateOptions.Type;

export const BotRunTrigger = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("topic"),
    topic: Schema.String,
    messageId: Schema.String,
    seq: PositiveInt,
  }),
  Schema.Struct({ kind: Schema.Literal("schedule"), scheduleId: ScheduleId, dueAt: IsoDateTime }),
  Schema.Struct({
    kind: Schema.Literal("webhook"),
    taskId: TrimmedNonEmptyString,
    deliveryId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ kind: Schema.Literal("manual"), by: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("plugin"), pluginId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    threadId: ThreadId,
    dispatchGroupId: Schema.optionalKey(TrimmedNonEmptyString),
    commitmentId: Schema.optionalKey(TrimmedNonEmptyString),
    mailId: Schema.optionalKey(TrimmedNonEmptyString),
    rootTaskId: Schema.optionalKey(TrimmedNonEmptyString),
    parentTaskId: Schema.optionalKey(TrimmedNonEmptyString),
    replyMailId: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);
export type BotRunTrigger = typeof BotRunTrigger.Type;
const terminalOutcomes = [
  ScheduleSkip,
  Schema.Struct({ status: Schema.Literal("succeeded"), summary: Schema.String }),
  Schema.Struct({ status: Schema.Literal("silent_failure") }),
  Schema.Struct({ status: Schema.Literal("errored"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("timed_out") }),
] as const;
export const BotRunOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("running") }),
  ...terminalOutcomes,
]);
export type BotRunOutcome = typeof BotRunOutcome.Type;
export const BotRunEndedNotification = Schema.Struct({
  botId: BotId,
  runId: BotRunId,
  outcome: Schema.Union(terminalOutcomes),
  endedAt: IsoDateTime,
});
export type BotRunEndedNotification = typeof BotRunEndedNotification.Type;
export const BotRunNotificationDisposition = Schema.Literals([
  "quiet",
  "notified",
  "unread_only",
  "none",
]);
export type BotRunNotificationDisposition = typeof BotRunNotificationDisposition.Type;
export const BotRunHandoff = Schema.Literals(["summary", "wake_conversation"]);
export type BotRunHandoff = typeof BotRunHandoff.Type;
export const BotRun = Schema.Struct({
  modelAttempts: Schema.optionalKey(Schema.Array(BotModelAttempt)),
  id: BotRunId,
  botId: BotId,
  trigger: BotRunTrigger,
  input: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  threadState: Schema.optionalKey(Schema.Literals(["opened", "not_started", "deleted"])),
  templateVersion: Schema.NullOr(TemplateVersion),
  startedAt: IsoDateTime,
  startReceivedAt: Schema.NullOr(IsoDateTime),
  finishReceivedAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
  outcome: BotRunOutcome,
  failureClass: Schema.optionalKey(BotFailureClass),
  yieldedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  yieldSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  outputCount: NonNegativeInt,
  /** Background wakes carried by this Run. */
  coalescedCount: Schema.optionalKey(PositiveInt),
  quiet: Schema.optionalKey(Schema.Boolean),
  notificationDisposition: Schema.optionalKey(BotRunNotificationDisposition),
});
export type BotRun = typeof BotRun.Type;
export const RunStartReceipt = Schema.Struct({
  botRunId: BotRunId,
  homeDir: Schema.String,
  memoryFile: Schema.String,
  templateDir: Schema.String,
  templateVersion: Schema.String,
  credentialRefs: Schema.Array(Schema.String),
  allowedTopics: Schema.Array(Schema.String),
  input: Schema.NullOr(Schema.String),
});
export type RunStartReceipt = typeof RunStartReceipt.Type;
export const BotRunPage = Schema.Struct({
  beforeId: Schema.optionalKey(BotRunId),
  scheduleId: Schema.optionalKey(ScheduleId),
  filter: Schema.optionalKey(Schema.Literals(["pending", "failed", "result", "precheck"])),
  hideQuiet: Schema.optionalKey(Schema.Boolean),
  before: Schema.optionalKey(IsoDateTime),
  limit: PositiveInt,
});
export type BotRunPage = typeof BotRunPage.Type;

export const MessageSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("bot_run"), botRunId: BotRunId, botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("plugin"), pluginId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({
    kind: Schema.Literal("host"),
    run: Schema.optionalKey(Schema.Struct({ botId: BotId, runId: BotRunId })),
  }),
]);
export type MessageSource = typeof MessageSource.Type;
export const TopicMessage = Schema.Struct({
  id: Schema.String,
  seq: PositiveInt,
  topic: Schema.String,
  source: MessageSource,
  dedupeKey: Schema.String,
  payload: Schema.Unknown,
  createdAt: IsoDateTime,
});
export type TopicMessage = typeof TopicMessage.Type;
export const EmitInput = Schema.Struct({
  topic: Schema.String,
  payload: Schema.Unknown,
  dedupeKey: Schema.optionalKey(Schema.String),
  dedupeScope: Schema.optionalKey(Schema.Literal("bot")),
  supersede: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  ),
});
export type EmitInput = typeof EmitInput.Type;
export const TopicEmitResult = Schema.Struct({ message: TopicMessage, duplicate: Schema.Boolean });
export type TopicEmitResult = typeof TopicEmitResult.Type;
export const TopicPage = Schema.Struct({
  afterSeq: Schema.optionalKey(NonNegativeInt),
  limit: PositiveInt,
});
export type TopicPage = typeof TopicPage.Type;

export const ActivityPayload = Schema.Struct({
  summary: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  basis: Schema.String,
  undo: Schema.optionalKey(
    Schema.Struct({
      hint: Schema.String,
      data: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
export type ActivityPayload = typeof ActivityPayload.Type;
export const InboxPayload = Schema.Struct({
  title: Schema.String,
  detail: Schema.String,
  basis: Schema.String,
  proposedAction: Schema.String,
  tried: Schema.optionalKey(Schema.String),
  diagnostic: Schema.optionalKey(Schema.String),
  anchorThreadId: Schema.optionalKey(ThreadId),
  targetBotId: Schema.optionalKey(BotId),
  proposerBotId: Schema.optionalKey(BotId),
  proposerName: Schema.optionalKey(Schema.String),
});
export type InboxPayload = typeof InboxPayload.Type;
const ActivityUndo = Schema.Struct({ at: IsoDateTime, by: Schema.Literal("user") });
export const ActivityItem = Schema.Struct({
  message: TopicMessage,
  undone: Schema.NullOr(ActivityUndo),
});
export type ActivityItem = typeof ActivityItem.Type;
export const ActivitySummary = Schema.Struct({
  id: TopicMessage.fields.id,
  seq: TopicMessage.fields.seq,
  topic: TopicMessage.fields.topic,
  source: TopicMessage.fields.source,
  createdAt: TopicMessage.fields.createdAt,
  summary: Schema.String,
  undoable: Schema.Boolean,
  undone: Schema.NullOr(ActivityUndo),
});
export type ActivitySummary = typeof ActivitySummary.Type;

export const BotProbeReport = Schema.Struct({
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      passed: Schema.Boolean,
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type BotProbeReport = typeof BotProbeReport.Type;

const AdoptInbox = Schema.Struct({ kind: Schema.Literal("adopted") });
const DismissInbox = Schema.Struct({ kind: Schema.Literal("dismissed") });
export const InboxRejectionCode = Schema.Literals([
  "wrong_timing",
  "insufficient_basis",
  "risk_too_high",
  "out_of_scope",
  "other",
]);
export type InboxRejectionCode = typeof InboxRejectionCode.Type;
const RejectInbox = Schema.Struct({
  kind: Schema.Literal("rejected"),
  reason: Schema.String,
  reasonCode: Schema.optionalKey(InboxRejectionCode),
});
export const DecideInboxInput = Schema.Union([AdoptInbox, RejectInbox, DismissInbox]);
export type DecideInboxInput = typeof DecideInboxInput.Type;
const InboxDecision = Schema.Union([
  Schema.Struct({ ...AdoptInbox.fields, at: IsoDateTime }),
  Schema.Struct({ ...RejectInbox.fields, at: IsoDateTime }),
  Schema.Struct({ ...DismissInbox.fields, at: IsoDateTime }),
]);
export const InboxItem = Schema.Struct({
  message: TopicMessage,
  decision: Schema.NullOr(InboxDecision),
  proposerName: Schema.optionalKey(Schema.String),
});
export type InboxItem = typeof InboxItem.Type;
export const ActivityUndoneNotification = Schema.Struct({
  message: TopicMessage,
  undone: ActivityUndo,
});
export type ActivityUndoneNotification = typeof ActivityUndoneNotification.Type;
export const InboxDecidedNotification = Schema.Struct({
  message: TopicMessage,
  decision: InboxDecision,
});
export type InboxDecidedNotification = typeof InboxDecidedNotification.Type;
export const DeskFilter = Schema.Struct({
  botId: Schema.optionalKey(BotId),
  sourceKind: Schema.optionalKey(Schema.Literals(["bot_run", "thread", "plugin", "user", "host"])),
  topic: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(IsoDateTime),
});
export type DeskFilter = typeof DeskFilter.Type;
export const DeskPage = Schema.Struct({
  beforeSeq: Schema.optionalKey(PositiveInt),
  limit: PositiveInt,
});
export type DeskPage = typeof DeskPage.Type;
export const InboxState = Schema.Literals(["pending", "decided"]);
export type InboxState = typeof InboxState.Type;
export const InboxSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("deleted") }),
  Schema.Struct({ kind: Schema.Literal("forbidden") }),
  Schema.Struct({ kind: Schema.Literal("none") }),
]);
export type InboxSource = typeof InboxSource.Type;

export const HomePulseTone = Schema.Literals(["neutral", "attention", "critical"]);
export type HomePulseTone = typeof HomePulseTone.Type;

export interface HomePulseCardDescriptor {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly tone: HomePulseTone;
  readonly badgeCount?: number;
  readonly defaultCollapsed?: boolean;
  readonly order?: number;
}

export interface HomePulseCardActions {
  readonly openThread: (threadId: ThreadId) => Promise<boolean>;
  readonly openPluginMain?: (
    pluginId: string,
    target?: PluginMainNavigationTarget,
  ) => Promise<boolean>;
}

export const BotThreadLink = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  relation: Schema.Literals(["conversation", "run", "launched", "handed_to"]),
  at: IsoDateTime,
});
export type BotThreadLink = typeof BotThreadLink.Type;
export const BotThreadAction = Schema.Literals(["send", "stop", "end"]);
export type BotThreadAction = typeof BotThreadAction.Type;
export const BotConversation = Schema.Struct({ threadId: ThreadId, created: Schema.Boolean });
export type BotConversation = typeof BotConversation.Type;
export const BotConversationClearResult = Schema.Struct({
  settledThreadId: Schema.NullOr(ThreadId),
});
export type BotConversationClearResult = typeof BotConversationClearResult.Type;

const botHomeProjectPrefix = "bot-home:";
const botConversationThreadPrefix = "bot-conversation:";

export const botHomeProjectId = (botId: BotId): ProjectId =>
  ProjectId.make(`${botHomeProjectPrefix}${botId}`);

export const isBotHomeProject = (projectId: ProjectId): boolean =>
  projectId.startsWith(botHomeProjectPrefix);

export const botConversationThreadId = (botId: BotId, ordinal: number): ThreadId =>
  ThreadId.make(`${botConversationThreadPrefix}${botId}:${ordinal}`);

export const isBotConversationThread = (threadId: ThreadId): boolean =>
  threadId.startsWith(botConversationThreadPrefix);

export function parseBotConversationThreadId(
  threadId: ThreadId,
): { readonly botId: BotId; readonly ordinal: string } | null {
  if (!isBotConversationThread(threadId)) return null;
  const separator = threadId.lastIndexOf(":");
  const ordinal = threadId.slice(separator + 1);
  return separator > botConversationThreadPrefix.length && /^[1-9][0-9]*$/.test(ordinal)
    ? { botId: BotId.make(threadId.slice(botConversationThreadPrefix.length, separator)), ordinal }
    : null;
}

const botPromiseRecoveryMessagePrefix = "message:bot-promise-recovery:";

export const botPromiseRecoveryMessageId = (runId: RunId): MessageId =>
  MessageId.make(`${botPromiseRecoveryMessagePrefix}${runId}`);

export const isBotPromiseRecoveryMessage = (message: {
  readonly messageId?: MessageId;
  readonly createdBy?: string;
  readonly creationSource?: string;
}): boolean =>
  message.createdBy === "agent" &&
  message.creationSource === "server" &&
  message.messageId?.startsWith(botPromiseRecoveryMessagePrefix) === true;

export interface PluginBotBus {
  publish(
    topic: string,
    payload: unknown,
    opts?: { dedupeKey?: string; supersede?: readonly string[] },
  ): Promise<TopicMessage>;
  subscribe(topic: string, handler: (message: TopicMessage) => void | Promise<void>): () => void;
  read(
    topic: string,
    page?: { afterSeq?: number; limit?: number },
  ): Promise<readonly TopicMessage[]>;
}
export interface BotScheduleProbeSuccess {
  readonly runId: BotRunId;
  readonly dueAt: IsoDateTime;
  readonly revision: string;
}

export type BotScheduleProbe = (
  input: {
    readonly botId: BotId;
    readonly scheduleId: ScheduleId;
    readonly dueAt: IsoDateTime;
    /** A completed occurrence's observation. The probe still checks item receipts and due times. */
    readonly previousSuccess?: BotScheduleProbeSuccess;
  },
  signal: AbortSignal,
) => Promise<
  | { hasWork: false; reason: string }
  // With revisions enabled, use an opaque version starting with an alphanumeric character.
  // Versions are at most 128 ASCII letters, digits, dots, underscores, colons or hyphens.
  | { hasWork: true; signal: string; revision?: string }
  | { exitCode: number; stdout: string }
>;
export type BotFollowUpEvidence =
  | { readonly status: "open" | "not_adopted"; nextEligibleAt: string; blocked: boolean }
  | { readonly status: "fulfilled" | "cancelled" }
  | { readonly status: "escalated"; inboxItemId: string }
  | { readonly status: "failed"; reason: string };

/** @deprecated Use BotFollowUpEvidence. */
export type CeoFollowUpEvidence = BotFollowUpEvidence;

export interface BotScheduleProbeOptions {
  /** Enables observation revisions for an ungated cron probe. */
  readonly revisions?: boolean;
}

export interface PluginBots {
  registerProbe(
    botId: BotId,
    name: string,
    probe: BotScheduleProbe,
    options?: BotScheduleProbeOptions,
  ): () => void;
  list(): Promise<readonly Bot[]>;
  openConversation(botId: BotId): Promise<{ threadId: ThreadId }>;
  importTemplate(dir: string, options?: ImportTemplateOptions): Promise<TemplateManifest>;
  create(input: CreateBotInput): Promise<Bot>;
  setEnabled(botId: BotId, enabled: boolean): Promise<Bot>;
  runNow(botId: BotId, input?: string): Promise<BotRun>;
  getRun(runId: BotRunId): Promise<BotRun>;
  readBotActivity?(botId: string): Promise<{ lastActiveAt: string | null } | undefined>;
  readBotFollowUp?(
    botId: string,
    subjectId: string,
    openedAt: string,
  ): Promise<BotFollowUpEvidence | undefined>;
  readTaskChain?(rootTaskIdOrTaskId: string): Promise<DelegatedTaskChain | null>;
  listDelegatedTasks?(filter?: DelegatedTaskListFilter): Promise<readonly DelegatedTaskChainNode[]>;
  /** @deprecated Use readBotActivity. */
  readCeoActivity?(botId: string): Promise<{ lastActiveAt: string | null } | undefined>;
  /** @deprecated Use readBotFollowUp. */
  readCeoFollowUp?(
    botId: string,
    subjectId: string,
    openedAt: string,
  ): Promise<CeoFollowUpEvidence | undefined>;
}

export const REFRESH_BOTS_MCP_TOOL = "refresh_bots";
export const BOT_TODO_UPSERT_MCP_TOOL = "bot_todo_upsert";
export const BOT_TODO_COMPLETE_MCP_TOOL = "bot_todo_complete";
export const BOT_TODO_LIST_MCP_TOOL = "bot_todo_list";
export const BotScheduleSetEnabledInput = Schema.Struct({
  botId: BotId,
  scheduleId: ScheduleId,
  enabled: Schema.Boolean,
});
const OptionalRunId = { runId: Schema.optionalKey(BotRunId) };
const coordinatorScope = { groupId: TrimmedNonEmptyString };
export const BotDispatchIncompletenessCauses = Schema.Array(
  Schema.Literals(["truncated", "missing_identity", "target_removed", "target_deleted"]),
);
export type BotDispatchIncompletenessCauses = typeof BotDispatchIncompletenessCauses.Type;
export const BotDispatchHistory = Schema.Struct({
  ...coordinatorScope,
  botId: BotId,
  complete: Schema.Boolean,
  incompletenessCauses: BotDispatchIncompletenessCauses.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  receipts: Schema.Array(
    Schema.Struct({
      runId: BotRunId,
      dispatchId: TrimmedNonEmptyString,
      dispatchedAt: IsoDateTime,
    }),
  ),
});
export type BotDispatchHistory = typeof BotDispatchHistory.Type;

export interface BotDispatchScope {
  readonly coordinatorBotId: BotId;
  readonly coordinatorTemplateId: string | null;
  readonly groups: readonly {
    readonly groupId: string;
    readonly blocked: boolean;
    readonly targets: readonly (BotDispatchHistory & {
      readonly templateId: string | null;
      readonly enabled: boolean;
      readonly running: boolean;
    })[];
  }[];
}

export const BotControlRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list_bots"), ...coordinatorScope }),
  Schema.Struct({
    action: Schema.Literal("list_runs"),
    ...coordinatorScope,
    botId: BotId,
    dispatchHistory: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("trigger_bot"),
    ...coordinatorScope,
    botId: BotId,
    dispatchId: TrimmedNonEmptyString,
    input: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("repair_stuck_run"),
    ...coordinatorScope,
    botId: BotId,
    runId: BotRunId,
    observedRevision: TrimmedNonEmptyString,
  }),
]);
export type BotControlRequest = typeof BotControlRequest.Type;
export const BotCommitmentWake = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("deadline") }),
  Schema.Struct({
    kind: Schema.Literal("topic"),
    topic: TrimmedNonEmptyString,
    sourceBotId: Schema.optionalKey(BotId),
  }),
]);
export type BotCommitmentWake = typeof BotCommitmentWake.Type;

export type BotCommitmentOutcome =
  | { readonly kind: "fulfilled"; readonly evidence: string }
  | { readonly kind: "cancelled"; readonly reason: string };

export const CoordinatorFollowUp = Schema.Struct({
  action: Schema.Literal("follow_up"),
  groupId: TrimmedNonEmptyString,
  botId: BotId,
  subjectId: TrimmedNonEmptyString,
  openedAt: IsoDateTime,
  input: TrimmedNonEmptyString,
  escalation: InboxPayload,
});
export type CoordinatorFollowUp = typeof CoordinatorFollowUp.Type;
// DD-955: without groupId the host sends, paces and escalates the follow-up as a delegated task.
export const CoordinatorMailFollowUp = Schema.Struct({
  action: Schema.Literal("follow_up"),
  botId: BotId,
  subjectId: TrimmedNonEmptyString,
  openedAt: IsoDateTime,
  input: TrimmedNonEmptyString,
  escalation: InboxPayload,
});
export type CoordinatorMailFollowUp = typeof CoordinatorMailFollowUp.Type;

export type BotCoordinatorAction =
  | Extract<BotControlRequest, { action: "trigger_bot" }>
  | CoordinatorFollowUp
  | CoordinatorMailFollowUp
  | { action: "escalate_inbox"; groupId: string; dedupeKey: string; payload: unknown };
export const BotWakeBlockReason = Schema.Literals([
  "none",
  "bot_disabled",
  "run_in_progress",
  "held_by_conversation",
  "wake_breaker_tripped",
  "cooldown",
  "coalescing",
]);
export type BotWakeBlockReason = typeof BotWakeBlockReason.Type;

export const BotWakeQueueStatus = Schema.Struct({
  botId: BotId,
  queuedCount: NonNegativeInt,
  batchCount: NonNegativeInt,
  earliestReadyAt: Schema.NullOr(IsoDateTime),
  blockReason: BotWakeBlockReason,
});
export type BotWakeQueueStatus = typeof BotWakeQueueStatus.Type;

export const GLOBAL_STRUCTURED_MEMORY_SCOPE = "global";

export const isStructuredMemoryScope = (value: string): boolean =>
  value === GLOBAL_STRUCTURED_MEMORY_SCOPE ||
  (value.startsWith("bot:") && value.length > 4 && !/\s/.test(value));

export const botStructuredMemoryScope = (botId: BotId): StructuredMemoryScope =>
  `bot:${botId}` as StructuredMemoryScope;

export const StructuredMemoryId = TrimmedNonEmptyString.pipe(Schema.brand("StructuredMemoryId"));
export type StructuredMemoryId = typeof StructuredMemoryId.Type;

export const StructuredMemoryScope = TrimmedNonEmptyString.check(
  Schema.makeFilter(isStructuredMemoryScope),
);
export type StructuredMemoryScope = typeof StructuredMemoryScope.Type;

export const StructuredMemoryKind = Schema.Literals(["preference", "decision", "fact", "episode"]);
export type StructuredMemoryKind = typeof StructuredMemoryKind.Type;

export const StructuredMemoryStatus = Schema.Literals(["confirmed", "superseded", "revoked"]);
export type StructuredMemoryStatus = typeof StructuredMemoryStatus.Type;

export const StructuredMemoryRecord = Schema.Struct({
  memoryId: StructuredMemoryId,
  scope: StructuredMemoryScope,
  kind: StructuredMemoryKind,
  key: TrimmedNonEmptyString,
  content: Schema.String,
  status: StructuredMemoryStatus,
  source: Schema.String,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StructuredMemoryRecord = typeof StructuredMemoryRecord.Type;

export const StructuredMemoryConfirmInput = Schema.Struct({
  scope: StructuredMemoryScope,
  kind: StructuredMemoryKind,
  key: TrimmedNonEmptyString,
  content: TrimmedNonEmptyString,
  source: Schema.optionalKey(TrimmedNonEmptyString),
});
export type StructuredMemoryConfirmInput = typeof StructuredMemoryConfirmInput.Type;

export const StructuredMemorySupersedeInput = Schema.Struct({
  scope: StructuredMemoryScope,
  key: TrimmedNonEmptyString,
  content: TrimmedNonEmptyString,
  kind: Schema.optionalKey(StructuredMemoryKind),
  source: Schema.optionalKey(TrimmedNonEmptyString),
});
export type StructuredMemorySupersedeInput = typeof StructuredMemorySupersedeInput.Type;

export const StructuredMemoryRevokeInput = Schema.Struct({
  scope: StructuredMemoryScope,
  key: TrimmedNonEmptyString,
  source: Schema.optionalKey(TrimmedNonEmptyString),
});
export type StructuredMemoryRevokeInput = typeof StructuredMemoryRevokeInput.Type;

export const StructuredMemoryListInput = Schema.Struct({
  scope: Schema.optionalKey(StructuredMemoryScope),
  botId: Schema.optionalKey(BotId),
  kind: Schema.optionalKey(StructuredMemoryKind),
  status: Schema.optionalKey(StructuredMemoryStatus),
  includeGlobal: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
});
export type StructuredMemoryListInput = typeof StructuredMemoryListInput.Type;

export const StructuredMemorySearchInput = Schema.Struct({
  query: TrimmedNonEmptyString,
  scope: Schema.optionalKey(StructuredMemoryScope),
  botId: Schema.optionalKey(BotId),
  kind: Schema.optionalKey(StructuredMemoryKind),
  status: Schema.optionalKey(StructuredMemoryStatus),
  includeGlobal: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
});
export type StructuredMemorySearchInput = typeof StructuredMemorySearchInput.Type;

export const BotUserTodoId = TrimmedNonEmptyString.pipe(Schema.brand("BotUserTodoId"));
export type BotUserTodoId = typeof BotUserTodoId.Type;

export const BotUserTodoActiveStatus = Schema.Literals(["pending", "in_progress", "waiting"]);
export type BotUserTodoActiveStatus = typeof BotUserTodoActiveStatus.Type;

export const BotUserTodoStatus = Schema.Literals([
  "pending",
  "in_progress",
  "waiting",
  "completed",
  "cancelled",
]);
export type BotUserTodoStatus = typeof BotUserTodoStatus.Type;

export const BotUserTodoCompletedBy = Schema.Literals(["bot", "user"]);
export type BotUserTodoCompletedBy = typeof BotUserTodoCompletedBy.Type;

const BotOutcomeCriterionId = TrimmedNonEmptyString.check(Schema.isMaxLength(60));
export const BotOutcomeCriterion = Schema.Struct({
  id: BotOutcomeCriterionId,
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  required: Schema.Boolean,
  check: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("delivery_contains"),
        text: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
      }),
      Schema.Struct({
        kind: Schema.Literal("git_head"),
        commitSha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)),
      }),
    ]),
  ),
});
export type BotOutcomeCriterion = typeof BotOutcomeCriterion.Type;

const botOutcomeScopeFields = {
  scopeRevision: Schema.optionalKey(PositiveInt),
  criteria: Schema.optionalKey(Schema.Array(BotOutcomeCriterion).check(Schema.isMaxLength(32))),
  scopeReady: Schema.optionalKey(Schema.Boolean),
};

const botOutcomeCompleteFields = {
  scopeRevision: Schema.optionalKey(PositiveInt),
  selfCheckExcerpt: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
};

const BotOutcomeRecoveryReason = Schema.Literals([
  "scope_unready",
  "dispatch_unconfirmed",
  "result_pending",
  "result_blocked",
  "evidence_missing",
  "delivery_missing",
]);
export type BotOutcomeRecoveryReason = typeof BotOutcomeRecoveryReason.Type;

const BotOutcomeRecovery = Schema.Struct({
  reason: BotOutcomeRecoveryReason,
  owner: Schema.Literal("bot"),
  resumeOn: Schema.Literals(["scope", "dispatch_receipt", "source_result", "evidence", "delivery"]),
});
export type BotOutcomeRecovery = typeof BotOutcomeRecovery.Type;

export const BotUserTodo = Schema.Struct({
  recovery: Schema.optionalKey(BotOutcomeRecovery),
  scopeRevision: Schema.optionalKey(PositiveInt),
  scopeReady: Schema.optionalKey(Schema.Boolean),
  acceptance: Schema.optionalKey(Schema.Literals(["verified", "self_check", "manual", "unknown"])),
  id: BotUserTodoId,
  botId: BotId,
  title: TrimmedNonEmptyString,
  status: BotUserTodoStatus,
  resultSummary: Schema.NullOr(Schema.String),
  dedupeKey: Schema.NullOr(Schema.String),
  originThreadId: Schema.NullOr(ThreadId),
  originMessageId: Schema.NullOr(MessageId),
  linkedRunId: Schema.NullOr(BotRunId),
  linkedTaskId: Schema.NullOr(Schema.String),
  completedBy: Schema.NullOr(BotUserTodoCompletedBy),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type BotUserTodo = typeof BotUserTodo.Type;

export const BotUserTodoUpsertInput = Schema.Struct({
  ...botOutcomeScopeFields,
  id: Schema.optionalKey(BotUserTodoId),
  botId: Schema.optionalKey(BotId),
  title: TrimmedNonEmptyString,
  status: Schema.optionalKey(BotUserTodoActiveStatus),
  resultSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  dedupeKey: Schema.optionalKey(TrimmedNonEmptyString),
  originThreadId: Schema.optionalKey(ThreadId),
  originMessageId: Schema.optionalKey(MessageId),
  linkedRunId: Schema.optionalKey(BotRunId),
  linkedTaskId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotUserTodoUpsertInput = typeof BotUserTodoUpsertInput.Type;

export const BotUserTodoCompleteInput = Schema.Struct({
  ...botOutcomeCompleteFields,
  id: BotUserTodoId,
  botId: Schema.optionalKey(BotId),
  resultSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  completedBy: Schema.optionalKey(BotUserTodoCompletedBy),
});
export type BotUserTodoCompleteInput = typeof BotUserTodoCompleteInput.Type;

export const BotUserTodoListInput = Schema.Struct({
  id: Schema.optionalKey(BotUserTodoId),
  botId: Schema.optionalKey(BotId),
  includeHistory: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
});
export type BotUserTodoListInput = typeof BotUserTodoListInput.Type;

export const BotUserTodoHistoryInput = Schema.Struct({
  botId: BotId,
  limit: Schema.optionalKey(PositiveInt),
});
export type BotUserTodoHistoryInput = typeof BotUserTodoHistoryInput.Type;

export const BotUserTodoToggleInput = Schema.Struct({
  botId: BotId,
  id: BotUserTodoId,
  completed: Schema.Boolean,
  resultSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type BotUserTodoToggleInput = typeof BotUserTodoToggleInput.Type;

export const BotUserTodoDismissInput = Schema.Struct({
  botId: BotId,
  id: BotUserTodoId,
});
export type BotUserTodoDismissInput = typeof BotUserTodoDismissInput.Type;

export const BotUserTodoClientUpsertInput = Schema.Struct({
  ...botOutcomeScopeFields,
  id: Schema.optionalKey(BotUserTodoId),
  botId: BotId,
  title: TrimmedNonEmptyString,
  status: Schema.optionalKey(BotUserTodoActiveStatus),
  resultSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  dedupeKey: Schema.optionalKey(TrimmedNonEmptyString),
  originThreadId: Schema.optionalKey(ThreadId),
  originMessageId: Schema.optionalKey(MessageId),
  linkedRunId: Schema.optionalKey(BotRunId),
  linkedTaskId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotUserTodoClientUpsertInput = typeof BotUserTodoClientUpsertInput.Type;

const describedTrimmed = (description: string) =>
  Schema.String.annotate({ description }).pipe(Schema.decodeTo(TrimmedNonEmptyString));

const describedTodoId = (description: string) =>
  Schema.String.annotate({ description }).pipe(Schema.decodeTo(BotUserTodoId));

export const BotTodoUpsertMcpInput = Schema.Struct({
  ...botOutcomeScopeFields,
  title: describedTrimmed("Concise user-facing outcome title (1-120 chars)."),
  id: Schema.optionalKey(describedTodoId("Existing outcome id to update.")),
  dedupeKey: Schema.optionalKey(
    describedTrimmed("Stable per-request key so retries update instead of duplicating."),
  ),
  status: Schema.optionalKey(
    BotUserTodoActiveStatus.annotate({
      description: "'in_progress' (default), 'waiting' (blocked on user), or 'pending'.",
    }),
  ),
  resultSummary: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description: "Optional 1-line progress or blocker note.",
    }),
  ),
});
export type BotTodoUpsertMcpInput = typeof BotTodoUpsertMcpInput.Type;

export const BotTodoCompleteMcpInput = Schema.Struct({
  ...botOutcomeCompleteFields,
  id: describedTodoId("Outcome id from <bot_open_todos>, bot_todo_upsert, or bot_todo_list."),
  resultSummary: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description: "Concise 1-line verified outcome summary.",
    }),
  ),
});
export type BotTodoCompleteMcpInput = typeof BotTodoCompleteMcpInput.Type;

export const BotTodoListMcpInput = Schema.Struct({
  id: Schema.optionalKey(BotUserTodoId),
  includeHistory: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Include older completed outcomes (default false).",
    }),
  ),
  limit: Schema.optionalKey(
    PositiveInt.annotate({
      description: "Max items to return (default 100).",
    }),
  ),
});
export type BotTodoListMcpInput = typeof BotTodoListMcpInput.Type;

export const BotBoardItemId = TrimmedNonEmptyString.pipe(Schema.brand("BotBoardItemId"));
export type BotBoardItemId = typeof BotBoardItemId.Type;

export const BotBoardLane = Schema.Literals([
  "backlog",
  "needs_action",
  "in_progress",
  "done",
  "archived",
]);
export type BotBoardLane = typeof BotBoardLane.Type;

export const BotBoardItemKind = Schema.Literals(["outcome", "dispatch"]);
export type BotBoardItemKind = typeof BotBoardItemKind.Type;

export const BotBoardPriority = Schema.Literals([0, 1, 2]);
export type BotBoardPriority = typeof BotBoardPriority.Type;

export const BotBoardBlockerKind = Schema.Literals([
  "approval",
  "decision",
  "error",
  "stalled",
  "dependency",
  "review_rejected",
]);
export type BotBoardBlockerKind = typeof BotBoardBlockerKind.Type;

export const BotBoardStepStatus = Schema.Literals(["pending", "running", "completed"]);
export type BotBoardStepStatus = typeof BotBoardStepStatus.Type;

export const BotBoardStep = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  status: BotBoardStepStatus,
  parallelGroup: Schema.optionalKey(TrimmedNonEmptyString),
  stageSkill: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotBoardStep = typeof BotBoardStep.Type;

export const BotBoardStepInput = Schema.Struct({
  id: Schema.optionalKey(TrimmedNonEmptyString),
  text: TrimmedNonEmptyString,
  status: Schema.optionalKey(BotBoardStepStatus),
  parallelGroup: Schema.optionalKey(TrimmedNonEmptyString),
  stageSkill: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotBoardStepInput = typeof BotBoardStepInput.Type;

export const BotBoardSource = Schema.Literals([
  "explicit",
  "delegated_task",
  "work_session",
  "background_run",
  "inbox",
  "commitment",
]);
export type BotBoardSource = typeof BotBoardSource.Type;

export const BotBoardItem = Schema.Struct({
  id: BotBoardItemId,
  botId: BotId,
  parentItemId: Schema.NullOr(BotBoardItemId),
  kind: BotBoardItemKind,
  source: BotBoardSource,
  readOnly: Schema.Boolean,
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  projectName: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  lane: BotBoardLane,
  priority: BotBoardPriority,
  blockerKind: Schema.NullOr(BotBoardBlockerKind),
  blockerSummary: Schema.NullOr(Schema.String),
  outcomeSummary: Schema.NullOr(Schema.String),
  artifacts: Schema.Array(TaskReportArtifact),
  steps: Schema.Array(BotBoardStep),
  progressDone: NonNegativeInt,
  progressTotal: NonNegativeInt,
  activityPhase: Schema.NullOr(Schema.Literals(["thinking", "tool"])),
  activityLabel: Schema.NullOr(Schema.String),
  executorLabel: Schema.NullOr(Schema.String),
  linkedThreadId: Schema.NullOr(ThreadId),
  linkedDelegatedTaskId: Schema.NullOr(Schema.String),
  linkedRunId: Schema.NullOr(BotRunId),
  linkedCommitmentId: Schema.NullOr(Schema.String),
  linkedInboxId: Schema.NullOr(Schema.String),
  linkedTodoId: Schema.NullOr(Schema.String),
  elapsedSec: NonNegativeInt,
  idleSec: NonNegativeInt,
  stalled: Schema.Boolean,
  contextUsagePct: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  contextHigh: Schema.optionalKey(Schema.Boolean),
  createdBy: Schema.Literals(["user", "bot", "system"]),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
});
export type BotBoardItem = typeof BotBoardItem.Type;

export const BotBoardCounts = Schema.Struct({
  backlog: NonNegativeInt,
  needsAction: NonNegativeInt,
  inProgress: NonNegativeInt,
  doneToday: NonNegativeInt,
  stalled: NonNegativeInt,
  archived: NonNegativeInt,
});
export type BotBoardCounts = typeof BotBoardCounts.Type;

export const BotBoardSnapshot = Schema.Struct({
  botId: BotId,
  capturedAt: IsoDateTime,
  items: Schema.Array(BotBoardItem),
  counts: BotBoardCounts,
  awarenessSummary: Schema.String,
  awarenessMode: Schema.Literals(["snapshot", "delta", "noop"]),
  awarenessChars: NonNegativeInt,
  awarenessBudgetChars: PositiveInt,
});
export type BotBoardSnapshot = typeof BotBoardSnapshot.Type;

export const BotBoardSnapshotInput = Schema.Struct({
  botId: BotId,
  includeArchived: Schema.optionalKey(Schema.Boolean),
});
export type BotBoardSnapshotInput = typeof BotBoardSnapshotInput.Type;

export const BotBoardCreateInput = Schema.Struct({
  botId: BotId,
  title: TrimmedNonEmptyString,
  kind: Schema.optionalKey(BotBoardItemKind),
  lane: Schema.optionalKey(Schema.Literals(["backlog", "in_progress"])),
  projectId: Schema.optionalKey(ProjectId),
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  parentItemId: Schema.optionalKey(BotBoardItemId),
  priority: Schema.optionalKey(BotBoardPriority),
  steps: Schema.optionalKey(Schema.Array(BotBoardStepInput)),
  linkedThreadId: Schema.optionalKey(ThreadId),
  linkedDelegatedTaskId: Schema.optionalKey(TrimmedNonEmptyString),
  linkedRunId: Schema.optionalKey(BotRunId),
  linkedCommitmentId: Schema.optionalKey(TrimmedNonEmptyString),
  linkedInboxId: Schema.optionalKey(TrimmedNonEmptyString),
  linkedTodoId: Schema.optionalKey(TrimmedNonEmptyString),
  dedupeKey: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotBoardCreateInput = typeof BotBoardCreateInput.Type;

export const BotBoardUpdateInput = Schema.Struct({
  botId: BotId,
  itemId: BotBoardItemId,
  title: Schema.optionalKey(TrimmedNonEmptyString),
  priority: Schema.optionalKey(BotBoardPriority),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  branch: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  parentItemId: Schema.optionalKey(Schema.NullOr(BotBoardItemId)),
  steps: Schema.optionalKey(Schema.Array(BotBoardStepInput)),
  linkedThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  linkedDelegatedTaskId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  linkedRunId: Schema.optionalKey(Schema.NullOr(BotRunId)),
  linkedTodoId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type BotBoardUpdateInput = typeof BotBoardUpdateInput.Type;

export const BotBoardMoveInput = Schema.Struct({
  botId: BotId,
  itemId: BotBoardItemId,
  lane: Schema.Literals(["backlog", "needs_action", "in_progress", "done"]),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
  blockerKind: Schema.optionalKey(BotBoardBlockerKind),
});
export type BotBoardMoveInput = typeof BotBoardMoveInput.Type;

export const BotBoardApproveInput = Schema.Struct({
  botId: BotId,
  itemId: BotBoardItemId,
  resolution: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotBoardApproveInput = typeof BotBoardApproveInput.Type;

export const BotBoardDismissInput = Schema.Struct({
  botId: BotId,
  itemId: BotBoardItemId,
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotBoardDismissInput = typeof BotBoardDismissInput.Type;

export const BotBoardArchiveInput = Schema.Struct({
  botId: BotId,
  itemId: BotBoardItemId,
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotBoardArchiveInput = typeof BotBoardArchiveInput.Type;

export const BotBoardRestoreInput = Schema.Struct({
  botId: BotId,
  itemId: BotBoardItemId,
  targetLane: Schema.optionalKey(Schema.Literals(["backlog", "in_progress", "needs_action"])),
});
export type BotBoardRestoreInput = typeof BotBoardRestoreInput.Type;

export const RefreshBotsRequest = Schema.Union([
  ...BotControlRequest.members,
  Schema.Struct({ action: Schema.Literal("bot_recall"), text: TrimmedNonEmptyString }),
  Schema.Struct({ action: Schema.Literal("propose_inference"), text: TrimmedNonEmptyString }),
  Schema.Struct({ action: Schema.Literal("propose_observation"), text: TrimmedNonEmptyString }),
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("create"), input: CreateBotInput }),
  Schema.Struct({ action: Schema.Literal("setEnabled"), botId: BotId, enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("setPinned"), botId: BotId, pinned: Schema.Boolean }),
  Schema.Struct({
    action: Schema.Literal("wake_queue_status"),
    botId: Schema.optionalKey(BotId),
  }),
  Schema.Struct({
    action: Schema.Literal("memory_confirm"),
    ...StructuredMemoryConfirmInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("memory_supersede"),
    ...StructuredMemorySupersedeInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("memory_revoke"),
    ...StructuredMemoryRevokeInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("memory_list"),
    ...StructuredMemoryListInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("memory_search"),
    ...StructuredMemorySearchInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("todo_upsert"),
    ...BotUserTodoUpsertInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("todo_complete"),
    ...BotUserTodoCompleteInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("todo_list"),
    ...BotUserTodoListInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("setScheduleEnabled"),
    ...BotScheduleSetEnabledInput.fields,
  }),
  Schema.Struct({
    action: Schema.Literal("addSchedule"),
    botId: BotId,
    cron: Schema.String,
    prompt: Schema.String,
    enabled: Schema.Boolean,
    skipIfRunning: ScheduleDefinition.fields.skipIfRunning,
  }),
  Schema.Struct({
    action: Schema.Literal("setMaxRunsPerHour"),
    botId: BotId,
    maxRunsPerHour: BotMaxRunsPerHour,
  }),
  Schema.Struct({ action: Schema.Literal("resetWakeBreaker"), botId: BotId }),
  Schema.Struct({
    action: Schema.Literal("removeSchedule"),
    botId: BotId,
    scheduleId: ScheduleId,
  }),
  Schema.Struct({
    action: Schema.Literal("clearScheduleGate"),
    botId: BotId,
    scheduleId: ScheduleId,
  }),
  Schema.Struct({ action: Schema.Literal("runStart"), ...OptionalRunId }),
  Schema.Struct({
    action: Schema.Literal("runFinish"),
    ...OptionalRunId,
    summary: Schema.String,
    quiet: Schema.optionalKey(Schema.Boolean),
    handoff: Schema.optionalKey(BotRunHandoff),
    status: Schema.optionalKey(TaskReportStatus),
    gateVerdict: Schema.optionalKey(BotGateVerdict),
    artifacts: Schema.optionalKey(Schema.Array(TaskReportArtifact)),
    questions: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    action: Schema.Literal("run_yield"),
    ...OptionalRunId,
    summary: TrimmedNonEmptyString,
    artifacts: Schema.optionalKey(Schema.Array(TaskReportArtifact)),
    gateVerdict: Schema.optionalKey(BotGateVerdict),
  }),
  Schema.Struct({
    action: Schema.Literal("promise"),
    text: TrimmedNonEmptyString,
    topic: TrimmedNonEmptyString,
    botId: Schema.optionalKey(BotId),
    executionThreadId: Schema.optionalKey(ThreadId),
  }),
  Schema.Struct({
    action: Schema.Literal("fulfill"),
    input: TrimmedNonEmptyString,
    text: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("cancel"),
    input: TrimmedNonEmptyString,
    text: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("commitments"),
    input: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("task_chain"),
    taskId: Schema.optionalKey(TrimmedNonEmptyString),
    rootTaskId: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("emit"),
    ...EmitInput.fields,
    ...OptionalRunId,
    threadId: Schema.optionalKey(ThreadId),
  }),
  Schema.Struct({
    action: Schema.Literal("trigger"),
    botId: BotId,
    input: Schema.optionalKey(Schema.String),
    wait: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("probe"),
    timeoutMinutes: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({ action: Schema.Literal("listActivity"), filter: DeskFilter, page: DeskPage }),
  Schema.Struct({ action: Schema.Literal("listInbox"), state: InboxState, page: DeskPage }),
  Schema.Struct({ action: Schema.Literal("listGroups") }),
  Schema.Struct({
    action: Schema.Literal("createGroup"),
    name: TrimmedNonEmptyString,
    memberBotIds: Schema.Array(BotId),
  }),
  Schema.Struct({
    action: Schema.Literal("board_list"),
    lane: Schema.optionalKey(BotBoardLane),
    projectId: Schema.optionalKey(ProjectId),
    kind: Schema.optionalKey(BotBoardItemKind),
    query: Schema.optionalKey(TrimmedNonEmptyString),
    includeDoneSince: Schema.optionalKey(IsoDateTime),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    action: Schema.Literal("board_create"),
    title: TrimmedNonEmptyString,
    kind: Schema.optionalKey(BotBoardItemKind),
    lane: Schema.optionalKey(Schema.Literals(["backlog", "in_progress"])),
    projectId: Schema.optionalKey(ProjectId),
    branch: Schema.optionalKey(TrimmedNonEmptyString),
    parentItemId: Schema.optionalKey(BotBoardItemId),
    priority: Schema.optionalKey(BotBoardPriority),
    steps: Schema.optionalKey(Schema.Array(BotBoardStepInput)),
    linkedThreadId: Schema.optionalKey(ThreadId),
    linkedDelegatedTaskId: Schema.optionalKey(TrimmedNonEmptyString),
    linkedRunId: Schema.optionalKey(BotRunId),
    linkedCommitmentId: Schema.optionalKey(TrimmedNonEmptyString),
    linkedInboxId: Schema.optionalKey(TrimmedNonEmptyString),
    linkedTodoId: Schema.optionalKey(TrimmedNonEmptyString),
    dedupeKey: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("board_claim"),
    itemId: BotBoardItemId,
    linkedThreadId: Schema.optionalKey(ThreadId),
    linkedDelegatedTaskId: Schema.optionalKey(TrimmedNonEmptyString),
    linkedRunId: Schema.optionalKey(BotRunId),
  }),
  Schema.Struct({
    action: Schema.Literal("board_update"),
    itemId: BotBoardItemId,
    title: Schema.optionalKey(TrimmedNonEmptyString),
    priority: Schema.optionalKey(BotBoardPriority),
    projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
    branch: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    parentItemId: Schema.optionalKey(Schema.NullOr(BotBoardItemId)),
    steps: Schema.optionalKey(Schema.Array(BotBoardStepInput)),
    linkedThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
    linkedDelegatedTaskId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    linkedRunId: Schema.optionalKey(Schema.NullOr(BotRunId)),
    linkedTodoId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  Schema.Struct({
    action: Schema.Literal("board_block"),
    itemId: BotBoardItemId,
    blockerKind: BotBoardBlockerKind,
    reason: TrimmedNonEmptyString,
    proposedAction: Schema.optionalKey(TrimmedNonEmptyString),
    emitInbox: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("board_unblock"),
    itemId: BotBoardItemId,
    targetLane: Schema.optionalKey(Schema.Literals(["in_progress", "backlog"])),
    resolution: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("board_complete"),
    itemId: BotBoardItemId,
    outcomeSummary: Schema.optionalKey(TrimmedNonEmptyString),
    artifacts: Schema.optionalKey(Schema.Array(TaskReportArtifact)),
    gateVerdict: Schema.optionalKey(BotGateVerdict),
    settleCommitment: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("board_archive"),
    itemId: BotBoardItemId,
    reason: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("board_restore"),
    itemId: BotBoardItemId,
    targetLane: Schema.optionalKey(Schema.Literals(["backlog", "in_progress", "needs_action"])),
  }),
  Schema.Struct({
    action: Schema.Literal("sendGroupMessage"),
    groupId: Schema.String,
    text: TrimmedNonEmptyString,
    mentionBotIds: Schema.optionalKey(Schema.Array(BotId)),
  }),
]);
export type RefreshBotsRequest = typeof RefreshBotsRequest.Type;

export class BotNotImplementedError extends Schema.TaggedError<BotNotImplementedError>()(
  "BotNotImplementedError",
  { message: Schema.String },
) {
  static readonly stub = new BotNotImplementedError({ message: "Refresh Bots: 未实现" });
}

export class BotValidationError extends Schema.TaggedError<BotValidationError>()(
  "BotValidationError",
  { message: Schema.String },
) {}
export class TemplateError extends Schema.TaggedError<TemplateError>()("TemplateError", {
  message: Schema.String,
}) {}
export class BotNotFoundError extends Schema.TaggedError<BotNotFoundError>()("BotNotFoundError", {
  botId: BotId,
}) {}
export class BotStillEnabledError extends Schema.TaggedError<BotStillEnabledError>()(
  "BotStillEnabledError",
  { botId: BotId },
) {}
export class BotDeletedError extends Schema.TaggedError<BotDeletedError>()("BotDeletedError", {
  botId: BotId,
}) {}
export class BotConversationResetError extends Schema.TaggedError<BotConversationResetError>()(
  "BotConversationResetError",
  { botId: BotId, message: Schema.String },
) {}

export class BotBusyError extends Schema.TaggedError<BotBusyError>()("BotBusyError", {
  botId: BotId,
}) {
  override get message() {
    return "上一轮仍在运行";
  }
}

export class BotCircuitBreakerError extends Schema.TaggedError<BotCircuitBreakerError>()(
  "BotCircuitBreakerError",
  { botId: BotId, maxRunsPerHour: Schema.Int },
) {
  override get message() {
    return `已达到每小时 ${this.maxRunsPerHour} 次后台运行上限，需先解除熔断`;
  }
}
export class BotRunNotFoundError extends Schema.TaggedError<BotRunNotFoundError>()(
  "BotRunNotFoundError",
  { botRunId: BotRunId },
) {}
export class BotRunEndedError extends Schema.TaggedError<BotRunEndedError>()("BotRunEndedError", {
  botRunId: BotRunId,
}) {
  override get message() {
    return "Run 已结束";
  }
}
export class CredentialRefInvalid extends Schema.TaggedError<CredentialRefInvalid>()(
  "CredentialRefInvalid",
  {},
) {}
export class TopicNotAllowedError extends Schema.TaggedError<TopicNotAllowedError>()(
  "TopicNotAllowedError",
  { topic: Schema.String },
) {}
export class PayloadInvalidError extends Schema.TaggedError<PayloadInvalidError>()(
  "PayloadInvalidError",
  { message: Schema.String },
) {}
export class NotUndoableError extends Schema.TaggedError<NotUndoableError>()("NotUndoableError", {
  messageId: Schema.String,
}) {}
export class AlreadyUndoneError extends Schema.TaggedError<AlreadyUndoneError>()(
  "AlreadyUndoneError",
  { messageId: Schema.String },
) {}
export class AlreadyDecidedError extends Schema.TaggedError<AlreadyDecidedError>()(
  "AlreadyDecidedError",
  { messageId: Schema.String },
) {
  override get message() {
    return "已裁决";
  }
}
export class ReasonRequiredError extends Schema.TaggedError<ReasonRequiredError>()(
  "ReasonRequiredError",
  { messageId: Schema.String },
) {}
export class BotThreadNotLinkedError extends Schema.TaggedError<BotThreadNotLinkedError>()(
  "BotThreadNotLinkedError",
  { botId: BotId, threadId: ThreadId },
) {
  override get message() {
    return "这个会话不在 Bot 经手的会话中";
  }
}
export class BotThreadRunningError extends Schema.TaggedError<BotThreadRunningError>()(
  "BotThreadRunningError",
  { botId: BotId, threadId: ThreadId },
) {
  override get message() {
    return "会话仍在运行";
  }
}

export const BotThreadAttribution = Schema.Struct({
  id: BotId,
  name: Bot.fields.name,
  avatar: DisplayBotAvatar,
});
export type BotThreadAttribution = typeof BotThreadAttribution.Type;

export const BotThreadAttributionInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sender"), threadId: ThreadId }),
  Schema.Struct({
    kind: Schema.Literal("settlement"),
    threadId: ThreadId,
    settledAt: IsoDateTime,
  }),
]);
export type BotThreadAttributionInput = typeof BotThreadAttributionInput.Type;

export class BotHandoffThreadNotFoundError extends Schema.TaggedError<BotHandoffThreadNotFoundError>()(
  "BotHandoffThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message() {
    return "The thread to hand off was not found.";
  }
}

export { ActivityPhase } from "./orchestrationV2.ts";

export const BotGroupId = TrimmedNonEmptyString.pipe(Schema.brand("BotGroupId"));
export type BotGroupId = typeof BotGroupId.Type;
export const BotGroupMessageId = TrimmedNonEmptyString.pipe(Schema.brand("BotGroupMessageId"));
export type BotGroupMessageId = typeof BotGroupMessageId.Type;
export const BotGroupTurnId = TrimmedNonEmptyString.pipe(Schema.brand("BotGroupTurnId"));
export type BotGroupTurnId = typeof BotGroupTurnId.Type;

export const BotGroupStatus = Schema.Literals(["active", "archived"]);
export type BotGroupStatus = typeof BotGroupStatus.Type;

export const BotGroupTurnStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type BotGroupTurnStatus = typeof BotGroupTurnStatus.Type;

export const BotGroupMember = Schema.Struct({
  botId: BotId,
  threadId: Schema.NullOr(ThreadId),
  joinedAt: IsoDateTime,
});
export type BotGroupMember = typeof BotGroupMember.Type;

export const BotGroupTurn = Schema.Struct({
  id: BotGroupTurnId,
  groupId: BotGroupId,
  botId: BotId,
  sourceMessageId: BotGroupMessageId,
  threadId: Schema.NullOr(ThreadId),
  status: BotGroupTurnStatus,
  position: NonNegativeInt,
  errorReason: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
});
export type BotGroupTurn = typeof BotGroupTurn.Type;

export const BotGroup = Schema.Struct({
  legacyRelay: Schema.optionalKey(
    Schema.Struct({
      coordinatorBotId: BotId,
    }),
  ),
  id: BotGroupId,
  name: TrimmedNonEmptyString,
  epoch: PositiveInt,
  status: BotGroupStatus,
  memberBotIds: Schema.Array(BotId),
  members: Schema.Array(BotGroupMember),
  activeTurn: Schema.NullOr(BotGroupTurn),
  pendingQueue: Schema.Array(BotGroupTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotGroup = typeof BotGroup.Type;

export const BotGroupSender = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({
    kind: Schema.Literal("bot"),
    botId: BotId,
    threadId: Schema.NullOr(ThreadId),
  }),
]);
export type BotGroupSender = typeof BotGroupSender.Type;

export const BotGroupMessage = Schema.Struct({
  id: BotGroupMessageId,
  groupId: BotGroupId,
  seq: PositiveInt,
  sender: BotGroupSender,
  text: Schema.String,
  mentions: Schema.Array(BotId),
  turnId: Schema.NullOr(BotGroupTurnId),
  createdAt: IsoDateTime,
});
export type BotGroupMessage = typeof BotGroupMessage.Type;

export const BotGroupSnapshot = Schema.Struct({
  group: BotGroup,
  messages: Schema.Array(BotGroupMessage),
});
export type BotGroupSnapshot = typeof BotGroupSnapshot.Type;

export const BotGroupRoomStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: Schema.NullOr(BotGroupSnapshot),
  }),
  Schema.Struct({
    kind: Schema.Literal("delta"),
    group: BotGroup,
    appendedMessages: Schema.Array(BotGroupMessage),
  }),
]);
export type BotGroupRoomStreamEvent = typeof BotGroupRoomStreamEvent.Type;

function mergeBotGroupMessages(
  existing: ReadonlyArray<BotGroupMessage>,
  incoming: ReadonlyArray<BotGroupMessage>,
): ReadonlyArray<BotGroupMessage> {
  if (incoming.length === 0) return existing;
  const lastExistingSeq = existing.length > 0 ? existing[existing.length - 1]!.seq : -Infinity;
  let isStrictlyAppended = true;
  let prevSeq = lastExistingSeq;
  for (const message of incoming) {
    if (message.seq <= prevSeq) {
      isStrictlyAppended = false;
      break;
    }
    prevSeq = message.seq;
  }
  if (isStrictlyAppended) {
    return existing.length === 0 ? [...incoming] : [...existing, ...incoming];
  }

  const bySeq = new Map<number, BotGroupMessage>();
  for (const message of existing) {
    bySeq.set(message.seq, message);
  }
  for (const message of incoming) {
    bySeq.set(message.seq, message);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function applyBotGroupRoomStreamEvent(
  current: BotGroupSnapshot | null,
  event: BotGroupRoomStreamEvent,
): BotGroupSnapshot | null {
  if (event.kind === "snapshot") {
    return event.snapshot;
  }
  if (current === null) {
    return {
      group: event.group,
      messages: mergeBotGroupMessages([], event.appendedMessages),
    };
  }
  return {
    group: event.group,
    messages: mergeBotGroupMessages(current.messages, event.appendedMessages),
  };
}

export const CreateBotGroupInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  memberBotIds: Schema.Array(BotId),
});
export type CreateBotGroupInput = typeof CreateBotGroupInput.Type;

export const UpdateBotGroupInput = Schema.Struct({
  groupId: BotGroupId,
  name: Schema.optionalKey(TrimmedNonEmptyString),
  memberBotIds: Schema.optionalKey(Schema.Array(BotId)),
});
export type UpdateBotGroupInput = typeof UpdateBotGroupInput.Type;

export const SendBotGroupMessageInput = Schema.Struct({
  groupId: BotGroupId,
  text: TrimmedNonEmptyString,
  mentionBotIds: Schema.optionalKey(Schema.Array(BotId)),
});
export type SendBotGroupMessageInput = typeof SendBotGroupMessageInput.Type;

export const SendBotGroupMessageResult = Schema.Struct({
  message: BotGroupMessage,
  enqueuedTurns: Schema.Array(BotGroupTurn),
});
export type SendBotGroupMessageResult = typeof SendBotGroupMessageResult.Type;

export class BotGroupNotFoundError extends Schema.TaggedError<BotGroupNotFoundError>()(
  "BotGroupNotFoundError",
  { groupId: BotGroupId },
) {}

export class BotGroupArchivedError extends Schema.TaggedError<BotGroupArchivedError>()(
  "BotGroupArchivedError",
  { groupId: BotGroupId },
) {}

const botGroupThreadPrefix = "bot-group:";

export const botGroupThreadId = (groupId: BotGroupId, botId: BotId, epoch: number): ThreadId =>
  ThreadId.make(`${botGroupThreadPrefix}${groupId}:${botId}:${epoch}`);

export const isBotGroupThread = (threadId: ThreadId): boolean =>
  threadId.startsWith(botGroupThreadPrefix);

export function parseBotGroupThreadId(
  threadId: ThreadId,
): { readonly groupId: BotGroupId; readonly botId: BotId; readonly epoch: number } | null {
  if (!isBotGroupThread(threadId)) return null;
  const rest = threadId.slice(botGroupThreadPrefix.length);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const epochStr = rest.slice(lastColon + 1);
  if (!/^[1-9][0-9]*$/.test(epochStr)) return null;
  const beforeEpoch = rest.slice(0, lastColon);
  const midColon = beforeEpoch.lastIndexOf(":");
  if (midColon <= 0 || midColon >= beforeEpoch.length - 1) return null;
  const groupIdRaw = beforeEpoch.slice(0, midColon).trim();
  const botIdRaw = beforeEpoch.slice(midColon + 1).trim();
  if (!groupIdRaw || !botIdRaw) return null;
  return {
    groupId: BotGroupId.make(groupIdRaw),
    botId: BotId.make(botIdRaw),
    epoch: Number(epochStr),
  };
}

export const BOT_USER_PROFILE_MAX_CHARS = 4000;

export const BotMemoryFactOrigin = Schema.Literals(["explicit", "inferred", "execution", "legacy"]);
export type BotMemoryFactOrigin = typeof BotMemoryFactOrigin.Type;

export const BotMemoryFact = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  origin: BotMemoryFactOrigin,
  source: Schema.String,
  at: Schema.Number,
  pinned: Schema.Boolean,
  locked: Schema.Boolean,
  file: Schema.String,
});
export type BotMemoryFact = typeof BotMemoryFact.Type;

export const BotMemorySnapshot = Schema.Struct({
  facts: Schema.Array(BotMemoryFact),
  residentChars: NonNegativeInt,
  residentBudget: PositiveInt,
});
export type BotMemorySnapshot = typeof BotMemorySnapshot.Type;

export const BotMemorySetLockedInput = Schema.Struct({
  botId: BotId,
  factId: TrimmedNonEmptyString,
  locked: Schema.Boolean,
});
export type BotMemorySetLockedInput = typeof BotMemorySetLockedInput.Type;

export const BotUserProfile = Schema.Struct({
  content: Schema.String,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type BotUserProfile = typeof BotUserProfile.Type;

export const BotUserProfileSetInput = Schema.Struct({
  content: Schema.String,
});
export type BotUserProfileSetInput = typeof BotUserProfileSetInput.Type;

export const BotMentionId = TrimmedNonEmptyString.pipe(Schema.brand("BotMentionId"));
export type BotMentionId = typeof BotMentionId.Type;

export const BotMentionErrorCode = Schema.Literals([
  "usage_limit",
  "bot_disabled",
  "bot_deleted",
  "interrupted",
  "unknown",
]);
export type BotMentionErrorCode = typeof BotMentionErrorCode.Type;

export const BotMention = Schema.Struct({
  id: BotMentionId,
  originThreadId: ThreadId,
  afterMessageId: Schema.NullOr(MessageId),
  botId: BotId,
  botName: Schema.String,
  botAvatar: DisplayBotAvatar,
  instruction: Schema.String,
  contextMessageCount: NonNegativeInt,
  contextTruncated: Schema.Boolean,
  status: Schema.Literals(["queued", "running", "completed", "failed"]),
  attempt: PositiveInt,
  dmThreadId: Schema.NullOr(ThreadId),
  replyText: Schema.NullOr(Schema.String),
  errorCode: Schema.NullOr(BotMentionErrorCode),
  errorReason: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type BotMention = typeof BotMention.Type;

export const SummonBotInput = Schema.Struct({
  mentionId: BotMentionId,
  originThreadId: ThreadId,
  botId: BotId,
  instruction: TrimmedNonEmptyString,
});
export type SummonBotInput = typeof SummonBotInput.Type;

export const RetryBotMentionInput = Schema.Struct({
  mentionId: BotMentionId,
  attempt: PositiveInt,
});
export type RetryBotMentionInput = typeof RetryBotMentionInput.Type;

export class BotMentionNotFoundError extends Schema.TaggedError<BotMentionNotFoundError>()(
  "BotMentionNotFoundError",
  { mentionId: BotMentionId },
) {}

export class BotMentionRejectedError extends Schema.TaggedError<BotMentionRejectedError>()(
  "BotMentionRejectedError",
  {
    reason: Schema.Literals([
      "empty_instruction",
      "own_conversation",
      "thread_not_found",
      "not_retryable",
    ]),
  },
) {}
