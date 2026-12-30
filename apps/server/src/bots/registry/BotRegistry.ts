import {
  AvatarColor,
  AvatarEyes,
  AvatarShape,
  DELEGATED_TASK_MOUNT_ID,
  Bot,
  BotAutonomyMode,
  BotId,
  BotModelPools,
  BotAutoApprovedTools,
  BotNotFoundError,
  BotStillEnabledError,
  BotValidationError,
  TopicSubscriptions,
  isBotProviderDriver,
  DEFAULT_BOT_AUTONOMY_MODE,
  DEFAULT_BOT_RUNTIME_MODE,
  ScheduleId,
  type BotRunId,
  type BotAvatar,
  type BotPatch,
  type BotSchedule,
  type BotScheduleEdit,
  type CreateBotInput,
  type ImportTemplateOptions,
  type LoadedTemplate,
  type TemplateError,
  type TemplateManifest,
} from "@t3tools/contracts/bots";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ScheduleChecks } from "@t3tools/contracts/scheduledTask";
import { IsoDateTime, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { resolveSelectableModel, modelSelectionsEqual } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { botHomeDirectory, ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  BotBoardChanges,
  BotDatabase,
  BotMailChanges,
  BotThreadLinkChanges,
  DelegatedTaskWake,
  BotScheduleResults,
} from "../BotDatabase.ts";
import { syncBotHome } from "../home/BotHomeFiles.ts";
import { applyLegacyMailMounts, applyMailSenderAction, readMailSender } from "../mail/BotMail.ts";
import { isTopicName } from "../bus/TopicBus.ts";
import { cancelOnBotDeletion } from "../commitments/BotCommitments.ts";
import * as Wakes from "../run/wakeQueue.ts";
import { parseCredentialRef } from "../credentials/parseCredentialRef.ts";
import { parseCronExpression } from "../../scheduledTasks/Schedule.ts";
import {
  ScheduledTaskService,
  type ScheduledBotTask,
} from "../../scheduledTasks/ScheduledTaskService.ts";

const defaultTopics = ["refresh.activity", "refresh.inbox"];
const defaultModel = {
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_TEXT_GENERATION_MODEL,
};
const invalid = (message: string) => new BotValidationError({ message });
const avatarCodec = Schema.fromJsonString(Bot.fields.avatar);
const toolsCodec = Schema.fromJsonString(BotAutoApprovedTools);
const encodeTools = Schema.encodeSync(toolsCodec);
const poolsCodec = Schema.fromJsonString(BotModelPools);
const encodePools = Schema.encodeSync(poolsCodec);
const modelCodec = Schema.fromJsonString(Bot.fields.modelSelection);
const credentialsCodec = Schema.fromJsonString(Bot.fields.credentialRefs);
const topicsCodec = Schema.fromJsonString(Bot.fields.allowedTopics);
const decodeSubscriptions = Schema.decodeUnknownSync(Schema.fromJsonString(TopicSubscriptions));
const validChecks = Schema.is(Schema.toType(ScheduleChecks));
const encodeChecks = Schema.encodeSync(Schema.fromJsonString(ScheduleChecks));
const sourceCodec = Schema.fromJsonString(Bot.fields.source);
const creatorCodec = Schema.fromJsonString(Bot.fields.createdBy);
const decodeAvatar = Schema.decodeSync(avatarCodec);
const encodeAvatar = Schema.encodeSync(avatarCodec);
const encodeModel = Schema.encodeSync(modelCodec);
const encodeCredentials = Schema.encodeSync(credentialsCodec);
const encodeTopics = Schema.encodeSync(topicsCodec);
const encodeSource = Schema.encodeSync(sourceCodec);
const encodeCreator = Schema.encodeSync(creatorCodec);

const decodeRow = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Bot.fields.id,
    name: Bot.fields.name,
    avatar_json: avatarCodec,
    home_project_id: Bot.fields.homeProjectId,
    conversation_thread_id: Bot.fields.conversationThreadId,
    model_selection_json: modelCodec,
    auto_approved_tools_json: toolsCodec,
    model_pools_json: Schema.NullOr(poolsCodec),
    credential_refs_json: credentialsCodec,
    allowed_topics_json: topicsCodec,
    source_json: sourceCodec,
    status: Bot.fields.status,
    runtime_mode: Schema.NullOr(RuntimeMode),
    autonomy_mode: Schema.NullOr(BotAutonomyMode),
    pinned_at: Schema.NullOr(IsoDateTime),
    created_by_json: creatorCodec,
  }),
);
export const defaultBotAvatars = AvatarEyes.literals.flatMap((eyes) =>
  AvatarShape.literals
    .filter((shape) => shape !== "refresh")
    .flatMap((shape, index) =>
      AvatarColor.literals.map((_, offset) => ({
        shape,
        eyes,
        color: AvatarColor.literals[(index + offset) % AvatarColor.literals.length]!,
      })),
    ),
);

interface BotRow {
  runtime_mode: RuntimeMode | null;
  autonomy_mode: BotAutonomyMode | null;
  pinned_at: string | null;
  id: string;
  name: string;
  avatar_json: string;
  home_project_id: string;
  conversation_thread_id: string | null;
  model_selection_json: string;
  auto_approved_tools_json: string;
  model_pools_json: string | null;
  credential_refs_json: string;
  allowed_topics_json: string;
  subscriptions: string;
  source_json: string;
  manual_prompt: string | null;
  status: Bot["status"];
  created_by_json: string;
}

export const make = Effect.fn("BotRegistry.make")(function* (templates: {
  readonly list: () => Effect.Effect<readonly TemplateManifest[], TemplateError>;
  readonly load: (templateId: string) => Effect.Effect<LoadedTemplate, TemplateError>;
  readonly importDir: (sourceDir: string) => Effect.Effect<TemplateManifest, TemplateError>;
}) {
  const sql = yield* BotDatabase;
  const scheduleResults = yield* BotScheduleResults;
  const tasks = yield* ScheduledTaskService;
  const folders = yield* ManagedProjectFolders;
  const providers = yield* ProviderInstanceRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.sliding<void>(1);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const mailWake = yield* Effect.serviceOption(DelegatedTaskWake);
  const mailChanges = yield* Effect.serviceOption(BotMailChanges);
  const linkChanges = yield* Effect.serviceOption(BotThreadLinkChanges);
  const boardChanges = yield* Effect.serviceOption(BotBoardChanges);

  const syncHomeFiles = Effect.fn("BotRegistry.syncHomeFiles")(function* (input: {
    readonly botId: BotId;
    readonly name: string;
    readonly homeDir?: string | undefined;
    readonly soul?: string | undefined;
    readonly prompt?: string | undefined;
    readonly templateDir?: string | undefined;
  }) {
    if (fs._tag !== "Some" || path._tag !== "Some") return;
    const homeDir =
      input.homeDir ??
      (serverConfig._tag === "Some"
        ? botHomeDirectory(serverConfig.value.baseDir, input.botId, path.value)
        : undefined);
    if (homeDir === undefined) return;
    yield* syncBotHome({
      homeDir,
      name: input.name,
      soul: input.soul,
      prompt: input.prompt,
      templateDir: input.templateDir,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not sync Bot home files", {
          botId: input.botId,
          cause,
        }),
      ),
    );
  });
  if (serverSettings._tag === "Some")
    yield* applyLegacyMailMounts(sql, serverSettings.value).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "Delegated task legacy mount backfill failed; it retries next start",
          cause,
        ),
      ),
    );

  const readMail = Effect.fn("BotRegistry.readMail")(function* (
    botId: BotId,
    homeProjectId: Bot["homeProjectId"],
  ) {
    const mounted =
      serverSettings._tag === "Some"
        ? yield* serverSettings.value.getSettings.pipe(
            Effect.map(
              (settings) =>
                settings.projectSettingsOverrides[homeProjectId]?.plugins?.[
                  DELEGATED_TASK_MOUNT_ID
                ] === true,
            ),
            Effect.orElseSucceed(() => false),
          )
        : false;
    return yield* readMailSender(sql, botId, mounted);
  });

  const readWakeBreaker = Effect.fn("BotRegistry.readWakeBreaker")(function* (botId: BotId) {
    const { maxRunsPerHour, trippedAt, trippedReason } = yield* Wakes.readBreaker(
      sql,
      botId,
      yield* Clock.currentTimeMillis,
    );
    return {
      maxRunsPerHour,
      trippedAt: trippedAt === null ? null : DateTime.formatIso(DateTime.makeUnsafe(trippedAt)),
      trippedReason,
    };
  });

  const readRows = (id?: BotId) =>
    sql<BotRow>`
    SELECT bots.*, (
      SELECT json_group_array(CASE WHEN source = '' THEN json_object('topic',topic)
        ELSE json_object('topic',topic,'sourceBotId',source) END ORDER BY rowid)
      FROM bot_topic_rules WHERE bot_id = bots.id
    ) AS subscriptions
    FROM bots WHERE status <> 'deleted' ${id === undefined ? sql`` : sql`AND id = ${id}`}
    ORDER BY bots.rowid
  `.pipe(Effect.orDie);

  // Schedule rows live in the unified task store; the wire shape is composed here
  // from those rows plus the Bot run history they left behind. A Run that carried
  // several wakes names only the first, so the wake queue finds it for the others.
  // A busy skip has no Run, so the task row's own bookkeeping reports it instead.
  const composeSchedules = Effect.fn("BotRegistry.composeSchedules")(function* (
    bot: Bot,
    botTasks: readonly ScheduledBotTask[],
  ) {
    const ids = botTasks.map(({ task }) => task.id);
    const runRows =
      ids.length === 0
        ? []
        : yield* sql<{
            id: string;
            schedule_id: string;
            due_at: string | null;
            status: string;
            error_reason: string | null;
          }>`
        SELECT id, json_extract(trigger_json, '$.scheduleId') AS schedule_id,
          json_extract(trigger_json, '$.dueAt') AS due_at, status, error_reason, started_at
        FROM bot_runs
        WHERE bot_id = ${bot.id} AND json_extract(trigger_json, '$.kind') = 'schedule'
          AND json_extract(trigger_json, '$.scheduleId') IN ${sql.in(ids)}
        UNION
        SELECT r.id, json_extract(q.trigger_json, '$.scheduleId'),
          json_extract(q.trigger_json, '$.dueAt'), r.status, r.error_reason, r.started_at
        FROM bot_wake_queue q JOIN bot_runs r ON r.id = q.batch_run_id
        WHERE q.bot_id = ${bot.id} AND q.state = 'dispatched'
          AND json_extract(q.trigger_json, '$.kind') = 'schedule'
          AND json_extract(q.trigger_json, '$.scheduleId') IN ${sql.in(ids)}
        ORDER BY started_at DESC, id DESC
      `.pipe(Effect.orDie);
    const latestBySchedule = new Map<string, (typeof runRows)[number]>();
    for (const row of runRows) {
      if (!latestBySchedule.has(row.schedule_id)) latestBySchedule.set(row.schedule_id, row);
    }
    return botTasks.map((botTask) => {
      const run = latestBySchedule.get(botTask.task.id);
      const record = botTask.task;
      const lastResult =
        record.lastRunStatus === "skipped" &&
        record.lastRunAt !== null &&
        (run === undefined || run.due_at === null || record.lastRunAt > run.due_at)
          ? {
              status: "skipped" as const,
              dueAt: record.lastRunAt,
              reason: record.lastRunError ?? "Another Run was already in progress.",
            }
          : run !== undefined
            ? run.status === "skipped_precheck" || run.status === "skipped_gate"
              ? {
                  status: run.status as "skipped_precheck" | "skipped_gate",
                  dueAt: run.due_at ?? record.updatedAt,
                  runId: run.id as BotRunId,
                  reason: run.error_reason ?? "",
                }
              : {
                  status: run.status as
                    | "running"
                    | "succeeded"
                    | "silent_failure"
                    | "errored"
                    | "timed_out",
                  dueAt: run.due_at ?? record.updatedAt,
                  runId: run.id as BotRunId,
                }
            : null;
      const checks = record.checks ?? {};
      return {
        id: botTask.task.id as unknown as ScheduleId,
        cron: botTask.cron,
        prompt: record.prompt,
        skipIfRunning: record.skipIfRunning ?? true,
        ...(checks.precheck === undefined ? {} : { precheck: checks.precheck }),
        ...(checks.gate === undefined ? {} : { gate: checks.gate }),
        enabled: record.enabled,
        nextDueAt: bot.status === "enabled" && record.enabled ? (record.nextRunAt ?? null) : null,
        lastResult,
      } satisfies BotSchedule;
    });
  });

  const listBotTasksOrEmpty = Effect.fn("BotRegistry.listBotTasksOrEmpty")(function* (
    botId?: BotId,
  ) {
    return yield* tasks.listBotTasks(botId).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read Bot schedules from the unified task store", {
          cause,
        }).pipe(Effect.as([] as readonly ScheduledBotTask[])),
      ),
    );
  });

  const readAssignedThreadIds = Effect.fn("BotRegistry.readAssignedThreadIds")(function* (
    bots: ReadonlyArray<Pick<Bot, "id" | "conversationThreadId">>,
  ) {
    const result = new Map<BotId, ThreadId[]>();
    if (bots.length === 0) return result;
    const ids = bots.map((bot) => bot.id);
    const conversationByBot = new Map(bots.map((bot) => [bot.id, bot.conversationThreadId]));
    const [linkRows, delegatedRows, boardRows, ownRunRows] = yield* Effect.all(
      [
        sql<{ readonly bot_id: BotId; readonly thread_id: ThreadId }>`
          SELECT bot_id, thread_id
          FROM bot_thread_links
          WHERE bot_id IN ${sql.in(ids)} AND relation IN ('launched', 'handed_to')
          ORDER BY at DESC, thread_id DESC
        `.pipe(Effect.orDie),
        sql<{ readonly bot_id: BotId; readonly thread_id: ThreadId }>`
          SELECT t.from_bot_id AS bot_id, r.thread_id AS thread_id
          FROM delegated_tasks t
          JOIN bot_runs r ON r.id = t.run_id
          WHERE t.from_bot_id IN ${sql.in(ids)}
            AND t.state IN ('running', 'pending')
            AND r.thread_id IS NOT NULL
          ORDER BY t.created_at DESC, t.id DESC
        `.pipe(Effect.orDie),
        sql<{ readonly bot_id: BotId; readonly thread_id: ThreadId }>`
          SELECT bot_id, linked_thread_id AS thread_id
          FROM bot_board_items
          WHERE bot_id IN ${sql.in(ids)}
            AND lane IN ('in_progress', 'needs_action')
            AND linked_thread_id IS NOT NULL
          ORDER BY updated_at DESC, id DESC
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly bot_id: BotId; readonly thread_id: ThreadId }>,
          ),
        ),
        sql<{ readonly bot_id: BotId; readonly thread_id: ThreadId }>`
          SELECT bot_id, thread_id
          FROM bot_runs
          WHERE bot_id IN ${sql.in(ids)} AND thread_id IS NOT NULL
        `.pipe(Effect.orDie),
      ],
      { concurrency: "unbounded" },
    );

    const ownRunsByBot = new Map<BotId, Set<ThreadId>>();
    for (const row of ownRunRows) {
      let set = ownRunsByBot.get(row.bot_id);
      if (!set) {
        set = new Set();
        ownRunsByBot.set(row.bot_id, set);
      }
      set.add(row.thread_id);
    }

    const seenByBot = new Map<BotId, Set<ThreadId>>();
    const addCandidate = (botId: BotId, threadId: ThreadId) => {
      if (conversationByBot.get(botId) === threadId) return;
      if (ownRunsByBot.get(botId)?.has(threadId)) return;
      let seen = seenByBot.get(botId);
      if (!seen) {
        seen = new Set();
        seenByBot.set(botId, seen);
      }
      if (seen.has(threadId) || seen.size >= 50) return;
      seen.add(threadId);
      let list = result.get(botId);
      if (!list) {
        list = [];
        result.set(botId, list);
      }
      list.push(threadId);
    };

    for (const row of linkRows) addCandidate(row.bot_id, row.thread_id);
    for (const row of delegatedRows) addCandidate(row.bot_id, row.thread_id);
    for (const row of boardRows) addCandidate(row.bot_id, row.thread_id);
    return result;
  });

  const list = Effect.fn("BotRegistry.list")(function* () {
    const rows = yield* readRows();
    const baseBots = rows.map(botFromRow);
    const [allTasks, assignedByBot] = yield* Effect.all(
      [listBotTasksOrEmpty(), readAssignedThreadIds(baseBots)],
      { concurrency: "unbounded" },
    );
    const byBot = new Map<string, ScheduledBotTask[]>();
    for (const botTask of allTasks) {
      const group = byBot.get(botTask.botId) ?? [];
      group.push(botTask);
      byBot.set(botTask.botId, group);
    }
    return yield* Effect.forEach(baseBots, (bot) =>
      Effect.gen(function* () {
        const schedules = yield* composeSchedules(bot, byBot.get(bot.id) ?? []);
        const mail = yield* readMail(bot.id, bot.homeProjectId);
        const assignedThreadIds = assignedByBot.get(bot.id);
        return {
          ...bot,
          ...(assignedThreadIds?.length ? { assignedThreadIds } : {}),
          mail,
          schedules,
          wakeBreaker: yield* readWakeBreaker(bot.id),
        };
      }),
    );
  });

  const get = Effect.fn("BotRegistry.get")(function* (id: BotId) {
    const row = (yield* readRows(id))[0];
    if (!row) return yield* new BotNotFoundError({ botId: id });
    const bot = botFromRow(row);
    const [schedules, mail, assignedByBot, wakeBreaker] = yield* Effect.all(
      [
        listBotTasksOrEmpty(id).pipe(Effect.flatMap((botTasks) => composeSchedules(bot, botTasks))),
        readMail(bot.id, bot.homeProjectId),
        readAssignedThreadIds([bot]),
        readWakeBreaker(bot.id),
      ],
      { concurrency: "unbounded" },
    );
    const assignedThreadIds = assignedByBot.get(bot.id);
    return {
      ...bot,
      ...(assignedThreadIds?.length ? { assignedThreadIds } : {}),
      mail,
      schedules,
      wakeBreaker,
    };
  });

  const projectPool = Effect.fn("BotRegistry.projectPool")(function* (
    pools: BotModelPools,
    schedules: readonly ScheduleChecks[],
  ) {
    for (const members of [pools.brain, pools.small]) {
      const ids = new Set<string>();
      const choices: ModelSelection[] = [];
      for (const member of members) {
        if (ids.has(member.id)) return yield* invalid("Duplicate pool member id.");
        ids.add(member.id);
        if (!member.enabled) continue;
        const selection = member.selection;
        const driver =
          (yield* providers.getInstance(selection.instanceId))?.driverKind ?? selection.instanceId;
        if (!isBotProviderDriver(selection.instanceId) || !isBotProviderDriver(driver))
          return yield* invalid("Unsupported Bot provider.");
        if (["auto", "default"].includes(selection.model.toLowerCase()))
          return yield* invalid("Choose an explicit model.");
        if (choices.some((other) => modelSelectionsEqual(other, selection)))
          return yield* invalid("Duplicate enabled model selection.");
        choices.push(selection);
      }
    }
    const first = pools[pools.runRole].find((m) => m.enabled);
    if (!first) return yield* invalid("Enable at least one Run model.");
    if (schedules.some((s) => s.gate)) {
      const canonical = Effect.fnUntraced(function* (selection: ModelSelection) {
        const instance = yield* providers.getInstance(selection.instanceId);
        const snapshot = instance ? yield* instance.snapshot.getSnapshot : undefined;
        const resolved = snapshot
          ? resolveSelectableModel(snapshot.driver, selection.model, snapshot.models)
          : null;
        return (resolved ?? selection.model).toLowerCase();
      });
      const names = new Set(
        yield* Effect.forEach(
          pools[pools.runRole].filter((m) => m.enabled),
          (m) => canonical(m.selection),
        ),
      );
      const gates =
        pools.runRole === "brain"
          ? pools.small.filter((m) => m.enabled).map((m) => m.selection)
          : schedules.flatMap((s) => (s.gate ? [s.gate.model] : []));
      const gateNames = yield* Effect.forEach(gates, canonical);
      if (
        !gates.length ||
        gateNames.some((name) => names.has(name) || ["auto", "default"].includes(name))
      )
        return yield* invalid("Enable a gate model distinct from Run models.");
    }
    return first.selection;
  });
  const validate = Effect.fn("BotRegistry.validate")(function* (patch: BotPatch) {
    if (patch.name !== undefined && !patch.name.trim()) return yield* invalid("Enter a Bot name.");
    if (patch.modelSelection !== undefined) {
      const { instanceId } = patch.modelSelection;
      const driver = (yield* providers.getInstance(instanceId))?.driverKind ?? instanceId;
      if (!isBotProviderDriver(instanceId) || !isBotProviderDriver(driver)) {
        return yield* invalid("This model is not supported for Bots.");
      }
    }
    if (patch.credentialRefs?.some((ref) => typeof parseCredentialRef(ref) !== "string")) {
      return yield* invalid("Enter credential reference names such as GSC_TOKEN.");
    }
    if (
      patch.allowedTopics?.some(
        (topic) =>
          !isTopicName(topic) || (topic.startsWith("refresh.") && !defaultTopics.includes(topic)),
      )
    )
      return yield* invalid("Enter valid Bot topics.");
    for (const definition of patch.schedules ?? []) {
      const parsed = parseCronExpression(definition.cron);
      if (Result.isFailure(parsed))
        return yield* invalid(
          `Invalid cron expression "${definition.cron}": ${parsed.failure.message}`,
        );
      if (!definition.prompt.trim()) return yield* invalid("Enter a prompt for every Schedule.");
      if (!validChecks(definition))
        return yield* invalid("Enter a valid precheck and gate for every Schedule.");
    }
  });

  const write = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    sql.withTransaction(operation).pipe(
      Effect.catchTags({ SqlError: Effect.die }),
      Effect.tap(() => PubSub.publish(changes, undefined)),
      Effect.uninterruptible,
    );

  const setRules = Effect.fn("BotRegistry.setRules")(function* (
    id: BotId,
    rules: NonNullable<BotPatch["topicSubscriptions"]>,
  ) {
    const existing = yield* sql<{
      topic: string;
      source: string;
    }>`SELECT topic,source FROM bot_topic_rules WHERE bot_id = ${id}`.pipe(Effect.orDie);
    for (const { topic, source } of existing) {
      if (rules.some((r) => r.topic === topic && (r.sourceBotId ?? "") === source)) continue;
      yield* sql`DELETE FROM bot_topic_rules WHERE bot_id=${id} AND topic=${topic} AND source=${source}`.pipe(
        Effect.orDie,
      );
    }
    yield* sql`DELETE FROM bot_topic_pending AS p WHERE bot_id=${id} AND NOT EXISTS (
      SELECT 1 FROM bot_topic_rules r JOIN topic_messages m ON m.seq=p.seq
      WHERE r.bot_id=p.bot_id AND m.seq>r.active_after AND m.topic GLOB r.topic
      AND (r.source='' OR r.source=json_extract(m.payload_json,'$.botId'))
    )`.pipe(Effect.orDie);
    // Events already admitted to the wake queue left bot_topic_pending, so they unsubscribe here.
    yield* sql`DELETE FROM bot_wake_queue AS q WHERE bot_id=${id} AND state='queued'
      AND json_extract(q.trigger_json,'$.kind')='topic' AND NOT EXISTS (
      SELECT 1 FROM bot_topic_rules r JOIN topic_messages m ON m.seq=json_extract(q.trigger_json,'$.seq')
      WHERE r.bot_id=q.bot_id AND m.seq>r.active_after AND m.topic GLOB r.topic
      AND (r.source='' OR r.source=json_extract(m.payload_json,'$.botId'))
    )`.pipe(Effect.orDie);
    for (const { topic, sourceBotId } of rules) {
      const ended = topic === "refresh.bot.run.ended";
      if (
        (topic.startsWith("refresh.") && !ended && topic !== "refresh.inbox.decided") ||
        !isTopicName(topic.replace(/\.\*$/, ".wildcard")) ||
        (ended ? !sourceBotId : sourceBotId !== undefined)
      ) {
        return yield* invalid("Invalid topic subscription.");
      }
      if (sourceBotId) {
        const [valid] = yield* sql`
          WITH RECURSIVE upstream(id) AS (
            SELECT ${sourceBotId} UNION SELECT r.source FROM bot_topic_rules r
            JOIN upstream u ON r.bot_id=u.id WHERE r.source <> ''
          )
          SELECT id FROM bots WHERE id=${sourceBotId} AND status <> 'deleted'
            AND NOT EXISTS (SELECT 1 FROM upstream WHERE id=${id})
        `.pipe(Effect.orDie);
        if (!valid)
          return yield* invalid("Choose an existing source Bot without a subscription cycle.");
      }
      yield* sql`INSERT INTO bot_topic_rules(bot_id,topic,source,active_after,cursor)
        SELECT ${id},${topic},${sourceBotId ?? ""},watermark,watermark
        FROM (SELECT COALESCE(MAX(seq),0) AS watermark FROM topic_messages) WHERE true
        ON CONFLICT DO NOTHING`.pipe(Effect.orDie);
    }
  });

  // Bot rows commit first and the unified task row lands right after; a crash
  // between the two leaves a Bot whose next save re-creates the missing row.
  const saveSchedule = (
    botId: BotId,
    projectId: ProjectId,
    schedule: Pick<BotSchedule, "id" | "cron" | "prompt" | "enabled" | "skipIfRunning"> &
      ScheduleChecks,
  ) =>
    tasks
      .upsertBotTask({
        id: schedule.id as never,
        botId,
        projectId,
        cron: schedule.cron,
        prompt: schedule.prompt,
        enabled: schedule.enabled,
        ...(schedule.skipIfRunning === undefined ? {} : { skipIfRunning: schedule.skipIfRunning }),
        checks: {
          ...(schedule.precheck === undefined ? {} : { precheck: schedule.precheck }),
          ...(schedule.gate === undefined ? {} : { gate: schedule.gate }),
        },
      })
      .pipe(
        Effect.mapError((error) => invalid(error.message)),
        Effect.andThen(PubSub.publish(changes, undefined)),
      );

  const newSchedule = (
    definition: Pick<BotSchedule, "cron" | "prompt" | "skipIfRunning"> & ScheduleChecks,
    enabled = false,
  ) =>
    random.uuidV4().pipe(
      Effect.map((id) => ({ ...definition, id: ScheduleId.make(id), enabled })),
      Effect.orDie,
    );

  // Edits work from a read that fails: an unreadable store shown as an empty list would let a
  // save drop every Schedule it did not see.
  const readSchedules = Effect.fn("BotRegistry.readSchedules")(function* (bot: Bot) {
    const botTasks = yield* tasks
      .listBotTasks(bot.id)
      .pipe(Effect.mapError((error) => invalid(error.message)));
    return yield* composeSchedules(bot, botTasks);
  });

  const deleteSchedule = (id: ScheduleId) =>
    tasks.delete({ id: id as never }).pipe(
      Effect.mapError((error) => invalid(error.message)),
      Effect.andThen(PubSub.publish(changes, undefined)),
    );

  const planSchedules = Effect.fn("BotRegistry.planSchedules")(function* (
    current: readonly BotSchedule[],
    edits: readonly BotScheduleEdit[],
  ) {
    const remaining = new Map(current.map((schedule) => [schedule.id, schedule]));
    const kept = new Map<BotScheduleEdit, BotSchedule>();
    for (const edit of edits) {
      if (edit.id === undefined) continue;
      const stored = remaining.get(edit.id);
      if (!stored) return yield* invalid("The Schedule was not found on this Bot.");
      remaining.delete(edit.id);
      kept.set(edit, stored);
    }
    for (const edit of edits) {
      if (edit.id !== undefined) continue;
      const stored = [...remaining.values()].find(
        (schedule) =>
          schedule.cron === edit.cron &&
          schedule.prompt === edit.prompt &&
          encodeChecks(schedule) === encodeChecks(edit),
      );
      if (!stored) continue;
      remaining.delete(stored.id);
      kept.set(edit, stored);
    }
    const schedules = yield* Effect.forEach(edits, (edit) => {
      const stored = kept.get(edit);
      return stored
        ? Effect.succeed({ ...stored, ...edit, id: stored.id })
        : newSchedule(edit, edit.enabled);
    });
    const saved = schedules.filter((schedule) => {
      const stored = current.find(({ id }) => id === schedule.id);
      return (
        !stored ||
        stored.cron !== schedule.cron ||
        stored.prompt !== schedule.prompt ||
        stored.enabled !== schedule.enabled ||
        stored.skipIfRunning !== schedule.skipIfRunning ||
        encodeChecks(stored) !== encodeChecks(schedule)
      );
    });
    return { schedules, saved, removed: [...remaining.keys()] };
  });

  const create = Effect.fn("BotRegistry.create")(function* (
    input: CreateBotInput,
    by: Bot["createdBy"],
  ) {
    const from = input.from;
    const loadedTemplate =
      from.kind === "template" ? yield* templates.load(from.templateId) : undefined;
    const template = loadedTemplate?.manifest;
    const name = (input.name ?? template?.displayName ?? "").trim();
    const pools =
      input.modelPools ?? (input.modelSelection ? undefined : template?.defaultModelPools);
    const definitions = input.schedules ?? template?.defaultSchedules ?? [];
    const modelSelection = pools
      ? yield* projectPool(pools, definitions)
      : (input.modelSelection ?? defaultModel);
    const credentialRefs = input.credentialRefs ?? template?.credentialRefs ?? [];
    const allowedTopics = input.allowedTopics ?? [
      ...new Set([...defaultTopics, ...(template?.allowedTopics ?? [])]),
    ];
    yield* validate({
      name,
      modelSelection,
      credentialRefs,
      allowedTopics,
      schedules: definitions,
    });
    if (from.kind === "manual" && !from.prompt.trim()) return yield* invalid("Enter a Bot prompt.");
    const id = BotId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const { projectId, homeDir } = yield* folders
      .ensureBotHomeProject(id, name)
      .pipe(Effect.mapError(() => invalid("The Bot home directory could not be created.")));
    yield* syncHomeFiles({
      botId: id,
      name,
      homeDir,
      soul: loadedTemplate?.soul,
      prompt: loadedTemplate?.prompt ?? (from.kind === "manual" ? from.prompt : undefined),
      templateDir: loadedTemplate?.dir,
    });
    const schedules = yield* Effect.forEach(definitions, (definition) => newSchedule(definition));
    yield* write(
      Effect.gen(function* () {
        const occupied = new Set(
          (yield* readRows()).map((row) => avatarKey(decodeAvatar(row.avatar_json))),
        );
        const avatar =
          input.avatar ??
          [template?.defaultAvatar, ...defaultBotAvatars].find(
            (candidate) => candidate !== undefined && !occupied.has(avatarKey(candidate)),
          );
        if (!avatar) return yield* invalid("All Bot avatars are in use.");
        const source =
          from.kind === "template"
            ? ({ kind: "template", templateId: from.templateId } as const)
            : ({ kind: "manual" } as const);
        const pinnedAt =
          template?.defaultPinned === true
            ? DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis))
            : null;
        yield* sql`
        INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json, model_pools_json, runtime_mode, autonomy_mode, pinned_at, auto_approved_tools_json,
          credential_refs_json, allowed_topics_json, source_json, manual_prompt, status, created_by_json)
        VALUES (${id}, ${name}, ${encodeAvatar(avatar)}, ${projectId}, ${encodeModel(modelSelection)}, ${pools ? encodePools(pools) : null}, ${template?.runtimeMode ?? null}, ${input.autonomyMode ?? template?.autonomyMode ?? null}, ${pinnedAt}, ${encodeTools(template?.autoApprovedTools ?? [])},
          ${encodeCredentials(credentialRefs)}, ${encodeTopics(allowedTopics)}, ${encodeSource(source)},
          ${from.kind === "manual" ? from.prompt : null}, 'disabled', ${encodeCreator(by)})
      `.pipe(Effect.orDie);
        yield* setRules(id, input.topicSubscriptions ?? template?.topicSubscriptions ?? []);
      }),
    );
    yield* Effect.forEach(schedules, (schedule) => saveSchedule(id, projectId, schedule));
    return yield* get(id).pipe(Effect.catchTags({ BotNotFoundError: Effect.die }));
  });

  const update = Effect.fn("BotRegistry.update")(function* (
    id: BotId,
    patch: BotPatch,
    options?: { readonly preserveRefreshShape: boolean },
  ) {
    yield* validate(patch);
    const { bot: updated, plan } = yield* write(
      Effect.gen(function* () {
        const bot = yield* get(id);
        const plan = patch.schedules
          ? yield* planSchedules(yield* readSchedules(bot), patch.schedules)
          : undefined;
        const pools = patch.modelPools ?? bot.modelPools;
        if (
          bot.modelPools &&
          !patch.modelPools &&
          patch.modelSelection &&
          encodeModel(patch.modelSelection) !== encodeModel(bot.modelSelection)
        )
          return yield* invalid("Edit the Bot model pools instead.");
        const selection =
          pools && (patch.modelPools || plan)
            ? yield* projectPool(pools, plan?.schedules ?? bot.schedules)
            : (patch.modelSelection ?? bot.modelSelection);
        const avatar = patch.avatar
          ? {
              ...patch.avatar,
              ...(!patch.avatar.runningMotion && bot.avatar.runningMotion
                ? { runningMotion: bot.avatar.runningMotion }
                : {}),
              ...(options?.preserveRefreshShape &&
              bot.avatar.shape === "refresh" &&
              patch.avatar.shape === "donut"
                ? { shape: bot.avatar.shape }
                : {}),
            }
          : bot.avatar;
        const nextPinnedAt =
          patch.pinned === undefined
            ? (bot.pinnedAt ?? null)
            : patch.pinned
              ? (bot.pinnedAt ??
                DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)))
              : null;
        yield* sql`
        UPDATE bots SET runtime_mode = COALESCE(${patch.runtimeMode ?? null}, runtime_mode),
          autonomy_mode = COALESCE(${patch.autonomyMode ?? null}, autonomy_mode),
          pinned_at = ${nextPinnedAt},
          name = ${patch.name?.trim() ?? bot.name},
          avatar_json = ${encodeAvatar(avatar)},
          model_selection_json = ${encodeModel(selection)},model_pools_json=${pools ? encodePools(pools) : null},
          credential_refs_json = ${encodeCredentials(patch.credentialRefs ?? bot.credentialRefs)},
          allowed_topics_json = ${encodeTopics(patch.allowedTopics ?? bot.allowedTopics)}
        WHERE id = ${id}
      `.pipe(Effect.orDie);

        if (patch.topicSubscriptions !== undefined) yield* setRules(id, patch.topicSubscriptions);
        if (patch.maxRunsPerHour !== undefined)
          yield* Wakes.setMaxRunsPerHour(sql, id, patch.maxRunsPerHour);
        return { bot, plan };
      }),
    );
    if (patch.mail !== undefined) {
      if (patch.mail.action === "setMounted") {
        if (serverSettings._tag !== "Some") return yield* invalid("Server settings unavailable.");
        const current = yield* serverSettings.value.getSettings.pipe(
          Effect.mapError((error) => invalid(error.message)),
        );
        const existing = current.projectSettingsOverrides[updated.homeProjectId];
        yield* serverSettings.value
          .updateSettings({
            projectSettingsOverrides: {
              [updated.homeProjectId]: {
                ...existing,
                plugins: {
                  ...existing?.plugins,
                  [DELEGATED_TASK_MOUNT_ID]: patch.mail.mounted,
                },
              },
            },
          })
          .pipe(Effect.mapError((error) => invalid(error.message)));
      } else {
        yield* applyMailSenderAction(
          sql,
          id,
          patch.mail,
          mailChanges._tag === "Some" ? mailChanges.value : undefined,
        );
        if (patch.mail.action === "resume" && mailWake._tag === "Some") {
          yield* PubSub.publish(mailWake.value, id);
        }
      }
      yield* PubSub.publish(changes, undefined);
    }
    if (plan) {
      yield* Effect.forEach(plan.saved, (schedule) =>
        saveSchedule(id, updated.homeProjectId, schedule),
      );
      yield* Effect.forEach(plan.removed, deleteSchedule);
    }
    const refreshed = yield* get(id);
    if (patch.name !== undefined) {
      const [row] = yield* readRows(id);
      const loadedTemplate =
        refreshed.source.kind === "template"
          ? yield* templates
              .load(refreshed.source.templateId)
              .pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      yield* syncHomeFiles({
        botId: id,
        name: refreshed.name,
        soul: loadedTemplate?.soul,
        prompt: loadedTemplate?.prompt ?? row?.manual_prompt ?? undefined,
        templateDir: loadedTemplate?.dir,
      });
    }
    return refreshed;
  });

  const setEnabled = Effect.fn("BotRegistry.setEnabled")(function* (id: BotId, enabled: boolean) {
    return yield* write(
      Effect.gen(function* () {
        const bot = yield* get(id);
        const status: Bot["status"] = enabled ? "enabled" : "disabled";
        yield* sql`UPDATE bots SET status = ${status} WHERE id = ${id}`.pipe(Effect.orDie);
        if (bot.status !== status) {
          yield* sql`UPDATE bot_topic_rules SET cursor=(SELECT COALESCE(MAX(seq),0) FROM topic_messages) WHERE bot_id=${id}`.pipe(
            Effect.orDie,
          );
          yield* sql`DELETE FROM bot_topic_pending WHERE bot_id=${id}`.pipe(Effect.orDie);
          yield* sql`DELETE FROM bot_wake_queue WHERE bot_id=${id} AND state='queued'
            AND json_extract(trigger_json,'$.kind')='topic'`.pipe(Effect.orDie);
        }
        // Disabling a Bot only gates evaluation inside the runner; the unified
        // task rows keep their slots, so re-enabling resumes the cadence as before.
        return { ...bot, status };
      }),
    );
  });

  const setScheduleEnabled = Effect.fn("BotRegistry.setScheduleEnabled")(function* (
    botId: BotId,
    scheduleId: ScheduleId,
    enabled: boolean,
  ) {
    const botTasks = yield* tasks
      .listBotTasks(botId)
      .pipe(Effect.mapError((error) => invalid(error.message)));
    if (!botTasks.some(({ task }) => task.id === (scheduleId as string))) {
      return yield* invalid("The Schedule was not found on this Bot.");
    }
    yield* tasks
      .setBotTaskEnabled(scheduleId as never, botId, enabled)
      .pipe(Effect.mapError((error) => invalid(error.message)));
    yield* PubSub.publish(changes, undefined);
    return yield* get(botId);
  });

  const addSchedule = Effect.fn("BotRegistry.addSchedule")(function* (
    botId: BotId,
    { enabled, ...definition }: Pick<BotSchedule, "cron" | "prompt" | "enabled" | "skipIfRunning">,
  ) {
    yield* validate({ schedules: [definition] });
    const bot = yield* get(botId);
    yield* saveSchedule(botId, bot.homeProjectId, yield* newSchedule(definition, enabled));
    return yield* get(botId);
  });

  const removeSchedule = Effect.fn("BotRegistry.removeSchedule")(function* (
    botId: BotId,
    scheduleId: ScheduleId,
  ) {
    const schedules = yield* readSchedules(yield* get(botId));
    if (!schedules.some(({ id }) => id === scheduleId)) {
      return yield* invalid("The Schedule was not found on this Bot.");
    }
    yield* deleteSchedule(scheduleId);
    return yield* get(botId);
  });

  const clearScheduleGate = Effect.fn("BotRegistry.clearScheduleGate")(function* (
    botId: BotId,
    scheduleId: ScheduleId,
  ) {
    const bot = yield* get(botId);
    const schedules = yield* readSchedules(bot);
    const target = schedules.find(({ id }) => id === scheduleId);
    if (!target) {
      return yield* invalid("The Schedule was not found on this Bot.");
    }
    if (target.gate === undefined) return bot;
    const { gate: _removed, ...withoutGate } = target;
    yield* saveSchedule(botId, bot.homeProjectId, withoutGate);
    return yield* get(botId);
  });

  const remove = Effect.fn("BotRegistry.remove")(function* (id: BotId) {
    yield* write(
      Effect.gen(function* () {
        const bot = yield* get(id);
        if (bot.status === "enabled") return yield* new BotStillEnabledError({ botId: id });
        yield* sql`UPDATE bots SET status = 'deleted' WHERE id = ${id}`.pipe(Effect.orDie);
        yield* cancelOnBotDeletion(id).pipe(Effect.provideService(BotDatabase, sql));
      }),
    );
    yield* tasks.deleteBotTasks(id).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a removed Bot's schedules", {
          botId: id,
          cause: error,
        }),
      ),
    );
  });

  const reconcileTemplateSchedules = Effect.fn("BotRegistry.reconcileTemplateSchedules")(function* (
    current: readonly BotSchedule[],
    previousDefs: TemplateManifest["defaultSchedules"] | undefined,
    nextDefs: TemplateManifest["defaultSchedules"],
  ) {
    const previousIndexByScheduleId = new Map<ScheduleId, number>();
    if (previousDefs !== undefined) {
      const claimPrev = (
        predicate: (
          schedule: BotSchedule,
          def: TemplateManifest["defaultSchedules"][number],
        ) => boolean,
      ) => {
        for (const [index, def] of previousDefs.entries()) {
          if ([...previousIndexByScheduleId.values()].includes(index)) continue;
          const match = current.find(
            (schedule) => !previousIndexByScheduleId.has(schedule.id) && predicate(schedule, def),
          );
          if (match) previousIndexByScheduleId.set(match.id, index);
        }
      };
      claimPrev(
        (schedule, def) =>
          schedule.cron === def.cron &&
          schedule.prompt === def.prompt &&
          encodeChecks(schedule) === encodeChecks(def),
      );
      claimPrev((schedule, def) => schedule.cron === def.cron);
    }
    const managedIds = new Set(previousIndexByScheduleId.keys());
    const usedIds = new Set<ScheduleId>();
    const matchedByNextIndex = new Map<number, BotSchedule>();

    const matchPass = (
      predicate: (
        schedule: BotSchedule,
        def: TemplateManifest["defaultSchedules"][number],
        nextIndex: number,
      ) => boolean,
      managedFirst = false,
    ) => {
      const candidates = managedFirst
        ? [
            ...current.filter((schedule) => managedIds.has(schedule.id)),
            ...current.filter((schedule) => !managedIds.has(schedule.id)),
          ]
        : current;
      for (const [nextIndex, def] of nextDefs.entries()) {
        if (matchedByNextIndex.has(nextIndex)) continue;
        const match = candidates.find(
          (schedule) => !usedIds.has(schedule.id) && predicate(schedule, def, nextIndex),
        );
        if (!match) continue;
        usedIds.add(match.id);
        matchedByNextIndex.set(nextIndex, match);
      }
    };

    matchPass(
      (schedule, def) =>
        schedule.cron === def.cron &&
        schedule.prompt === def.prompt &&
        encodeChecks(schedule) === encodeChecks(def),
    );
    matchPass((schedule, def) => schedule.cron === def.cron, true);
    matchPass((schedule, def) => schedule.prompt === def.prompt, true);
    matchPass(
      (schedule, _def, nextIndex) => previousIndexByScheduleId.get(schedule.id) === nextIndex,
    );

    const syncedTemplateSchedules = yield* Effect.forEach(nextDefs, (def, nextIndex) => {
      const stored = matchedByNextIndex.get(nextIndex);
      if (stored === undefined) return newSchedule(def, false);
      return Effect.succeed<BotSchedule>({
        id: stored.id,
        cron: def.cron,
        prompt: def.prompt,
        enabled: stored.enabled,
        skipIfRunning: def.skipIfRunning ?? true,
        ...(def.precheck === undefined ? {} : { precheck: def.precheck }),
        ...(def.gate === undefined ? {} : { gate: def.gate }),
        ...(stored.nextDueAt === undefined ? {} : { nextDueAt: stored.nextDueAt }),
        ...(stored.lastResult === undefined ? {} : { lastResult: stored.lastResult }),
      });
    });

    const preservedCustom = current.filter(
      (schedule) => !usedIds.has(schedule.id) && !managedIds.has(schedule.id),
    );
    const removed = current
      .filter((schedule) => !usedIds.has(schedule.id) && managedIds.has(schedule.id))
      .map((schedule) => schedule.id);
    const schedules = [...syncedTemplateSchedules, ...preservedCustom];
    const saved = syncedTemplateSchedules.filter((schedule) => {
      const stored = current.find(({ id }) => id === schedule.id);
      return (
        !stored ||
        stored.cron !== schedule.cron ||
        stored.prompt !== schedule.prompt ||
        stored.enabled !== schedule.enabled ||
        stored.skipIfRunning !== schedule.skipIfRunning ||
        encodeChecks(stored) !== encodeChecks(schedule)
      );
    });
    return { schedules, saved, removed };
  });

  const syncBotFromTemplate = Effect.fn("BotRegistry.syncBotFromTemplate")(function* (
    bot: Bot,
    loaded: LoadedTemplate,
    previous: TemplateManifest | undefined,
    forceSync: boolean,
  ) {
    const manifest = loaded.manifest;
    const validScheduleDefs = manifest.defaultSchedules.every(
      (definition) =>
        Result.isSuccess(parseCronExpression(definition.cron)) &&
        definition.prompt.trim().length > 0 &&
        validChecks(definition),
    );
    const currentSchedules = yield* readSchedules(bot).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not read Bot schedules during template sync", {
          botId: bot.id,
          templateId: manifest.id,
          cause: error,
        }).pipe(Effect.as(null)),
      ),
    );
    const schedulePlan =
      validScheduleDefs && currentSchedules !== null
        ? yield* reconcileTemplateSchedules(
            currentSchedules,
            previous?.defaultSchedules,
            manifest.defaultSchedules,
          )
        : undefined;
    const nextSchedules = schedulePlan?.schedules ?? currentSchedules ?? bot.schedules;

    const prevPoolsEncoded = previous?.defaultModelPools
      ? encodePools(previous.defaultModelPools)
      : null;
    const nextPoolsEncoded = manifest.defaultModelPools
      ? encodePools(manifest.defaultModelPools)
      : null;
    const shouldSyncPools =
      manifest.defaultModelPools !== undefined &&
      (forceSync || bot.modelPools === undefined || prevPoolsEncoded !== nextPoolsEncoded);

    let nextPools = bot.modelPools;
    let nextSelection = bot.modelSelection;
    if (shouldSyncPools && manifest.defaultModelPools !== undefined) {
      const projected = yield* projectPool(manifest.defaultModelPools, nextSchedules).pipe(
        Effect.result,
      );
      if (projected._tag === "Success") {
        nextPools = manifest.defaultModelPools;
        nextSelection = projected.success;
      } else {
        yield* Effect.logWarning("Skipped template modelPools sync due to invalid pool", {
          botId: bot.id,
          templateId: manifest.id,
          reason: projected.failure.message,
        });
      }
    } else if (bot.modelPools !== undefined && schedulePlan !== undefined) {
      const projected = yield* projectPool(bot.modelPools, nextSchedules).pipe(Effect.result);
      if (projected._tag === "Success") nextSelection = projected.success;
    }

    const validAllowedTopic = (topic: string) =>
      isTopicName(topic) && (!topic.startsWith("refresh.") || defaultTopics.includes(topic));
    const nextAllowedTopics = mergeDeclarativeList(
      bot.allowedTopics,
      previous?.allowedTopics.filter(validAllowedTopic),
      manifest.allowedTopics.filter(validAllowedTopic),
      (topic) => topic,
      defaultTopics,
    );
    const nextCredentialRefs = mergeDeclarativeList(
      bot.credentialRefs,
      previous?.credentialRefs,
      manifest.credentialRefs,
      (ref) => ref,
    );
    const currentSubscriptions = bot.topicSubscriptions ?? [];
    const nextSubscriptions = mergeDeclarativeList(
      currentSubscriptions,
      previous?.topicSubscriptions,
      manifest.topicSubscriptions ?? [],
      subscriptionKey,
    );
    const subscriptionsChanged =
      manifest.topicSubscriptions !== undefined || previous?.topicSubscriptions !== undefined;

    // Security boundary: template sync never modifies auto_approved_tools_json or runtime_mode
    // on existing Bots, so re-importing a template cannot expand tool approvals or elevate mode.
    yield* write(
      Effect.gen(function* () {
        yield* sql`
          UPDATE bots SET
            model_selection_json = ${encodeModel(nextSelection)},
            model_pools_json = ${nextPools ? encodePools(nextPools) : null},
            credential_refs_json = ${encodeCredentials(nextCredentialRefs)},
            allowed_topics_json = ${encodeTopics(nextAllowedTopics)}
          WHERE id = ${bot.id} AND status <> 'deleted'
        `.pipe(Effect.orDie);
        if (subscriptionsChanged) {
          yield* setRules(bot.id, nextSubscriptions).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Skipped template topicSubscriptions sync due to invalid rule", {
                botId: bot.id,
                templateId: manifest.id,
                reason: error.message,
              }),
            ),
          );
        }
      }),
    );
    if (schedulePlan !== undefined) {
      yield* Effect.forEach(schedulePlan.saved, (schedule) =>
        saveSchedule(bot.id, bot.homeProjectId, schedule).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not save synced template schedule", {
              botId: bot.id,
              templateId: manifest.id,
              scheduleId: schedule.id,
              reason: error.message,
            }),
          ),
        ),
      );
      yield* Effect.forEach(schedulePlan.removed, (scheduleId) =>
        deleteSchedule(scheduleId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not remove obsolete template schedule", {
              botId: bot.id,
              templateId: manifest.id,
              scheduleId,
              reason: error.message,
            }),
          ),
        ),
      );
    }
    yield* syncHomeFiles({
      botId: bot.id,
      name: bot.name,
      soul: loaded.soul,
      prompt: loaded.prompt,
      templateDir: loaded.dir,
    });
  });

  const importTemplate = Effect.fn("BotRegistry.importTemplate")(function* (
    sourceDir: string,
    options?: ImportTemplateOptions,
  ) {
    const existingManifests = yield* templates
      .list()
      .pipe(Effect.orElseSucceed(() => [] as readonly TemplateManifest[]));
    const manifest = yield* templates.importDir(sourceDir);
    if (options?.syncExistingBots === false) return manifest;
    const loaded = yield* templates.load(manifest.id);
    const previous = existingManifests.find((entry) => entry.id === manifest.id);
    const matchingBots = (yield* readRows())
      .map(botFromRow)
      .filter((bot) => bot.source.kind === "template" && bot.source.templateId === manifest.id);
    yield* Effect.forEach(matchingBots, (bot) =>
      syncBotFromTemplate(bot, loaded, previous, options?.syncExistingBots === true),
    );
    return manifest;
  });

  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const streams: Array<Stream.Stream<unknown>> = [
          Stream.fromSubscription(yield* PubSub.subscribe(changes)),
          Stream.fromSubscription(yield* PubSub.subscribe(scheduleResults)),
        ];
        if (mailChanges._tag === "Some") {
          streams.push(Stream.fromSubscription(yield* PubSub.subscribe(mailChanges.value)));
        }
        if (linkChanges._tag === "Some") {
          streams.push(Stream.fromSubscription(yield* PubSub.subscribe(linkChanges.value)));
        }
        if (boardChanges._tag === "Some") {
          streams.push(Stream.fromSubscription(yield* PubSub.subscribe(boardChanges.value)));
        }
        const updates = Stream.mergeAll(streams, { concurrency: "unbounded" });
        return Stream.concat(Stream.fromEffect(list()), updates.pipe(Stream.mapEffect(list)));
      }),
    );

  return {
    list,
    get,
    create,
    update,
    setEnabled,
    setScheduleEnabled,
    addSchedule,
    removeSchedule,
    clearScheduleGate,
    remove,
    importTemplate,
    subscribe,
  };
});

function botFromRow(row: BotRow): Bot {
  const decoded = decodeRow(row);
  return {
    id: decoded.id,
    name: decoded.name,
    avatar: decoded.avatar_json,
    homeProjectId: decoded.home_project_id,
    conversationThreadId: decoded.conversation_thread_id,
    modelSelection: decoded.model_selection_json,
    ...(decoded.auto_approved_tools_json.length
      ? { autoApprovedTools: decoded.auto_approved_tools_json }
      : {}),
    ...(decoded.model_pools_json ? { modelPools: decoded.model_pools_json } : {}),
    credentialRefs: decoded.credential_refs_json,
    runtimeMode: decoded.runtime_mode ?? DEFAULT_BOT_RUNTIME_MODE,
    autonomyMode: decoded.autonomy_mode ?? DEFAULT_BOT_AUTONOMY_MODE,
    pinnedAt: decoded.pinned_at,
    allowedTopics: decoded.allowed_topics_json,
    topicSubscriptions: decodeSubscriptions(row.subscriptions),
    // Composed from the unified task store in list/get, never read from this row.
    schedules: [],
    source: decoded.source_json,
    status: decoded.status,
    createdBy: decoded.created_by_json,
  };
}

const avatarKey = ({ shape, color, eyes }: BotAvatar) => `${shape}:${color}:${eyes}`;

const subscriptionKey = (subscription: NonNullable<Bot["topicSubscriptions"]>[number]) =>
  `${subscription.topic}\0${subscription.sourceBotId ?? ""}`;

function mergeDeclarativeList<T>(
  current: readonly T[],
  previous: readonly T[] | undefined,
  next: readonly T[],
  keyOf: (item: T) => string,
  pinned: readonly T[] = [],
): T[] {
  const prevKeys = new Set((previous ?? []).map(keyOf));
  const nextKeys = new Set(next.map(keyOf));
  const seen = new Set<string>();
  const merged: T[] = [];
  const push = (item: T) => {
    const key = keyOf(item);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(item);
  };
  for (const item of pinned) push(item);
  for (const item of current) {
    const key = keyOf(item);
    if (prevKeys.has(key) && !nextKeys.has(key)) continue;
    push(item);
  }
  for (const item of next) push(item);
  return merged;
}
