import {
  AvatarColor,
  AvatarEyes,
  AvatarShape,
  BOT_MAIL_MOUNT_ID,
  Bot,
  BotId,
  BotModelPools,
  BotAutoApprovedTools,
  BotNotFoundError,
  BotStillEnabledError,
  BotValidationError,
  TopicSubscriptions,
  isBotProviderDriver,
  DEFAULT_BOT_RUNTIME_MODE,
  DEFAULT_TEXT_GENERATION_MODEL,
  ProviderInstanceId,
  RuntimeMode,
  ScheduleId,
  ScheduleChecks,
  type BotRunId,
  type ProjectId,
  type BotAvatar,
  type BotPatch,
  type ModelSelection,
  type BotSchedule,
  type CreateBotInput,
  type LoadedTemplate,
  type TemplateError,
} from "@t3tools/contracts";
import { resolveSelectableModel, modelSelectionsEqual } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { BotDatabase, BotMailWake, BotScheduleResults } from "../BotDatabase.ts";
import { applyLegacyMailMounts, applyMailSenderAction, readMailSender } from "../mail/BotMail.ts";
import { isTopicName } from "../bus/TopicBus.ts";
import { cancelOnBotDeletion } from "../commitments/BotCommitments.ts";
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
    created_by_json: creatorCodec,
  }),
);
const avatars = AvatarEyes.literals.flatMap((eyes) =>
  AvatarShape.literals.flatMap((shape, index) =>
    AvatarColor.literals.map((_, offset) => ({
      shape,
      eyes,
      color: AvatarColor.literals[(index + offset) % AvatarColor.literals.length]!,
    })),
  ),
);

interface BotRow {
  runtime_mode: RuntimeMode | null;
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
  status: Bot["status"];
  created_by_json: string;
}

export const make = Effect.fn("BotRegistry.make")(function* (templates: {
  readonly load: (templateId: string) => Effect.Effect<LoadedTemplate, TemplateError>;
}) {
  const sql = yield* BotDatabase;
  const scheduleResults = yield* BotScheduleResults;
  const tasks = yield* ScheduledTaskService;
  const folders = yield* ManagedProjectFolders;
  const providers = yield* ProviderInstanceRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.sliding<void>(1);
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const mailWake = yield* Effect.serviceOption(BotMailWake);
  if (serverSettings._tag === "Some")
    yield* applyLegacyMailMounts(sql, serverSettings.value).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("BotMail legacy mount backfill failed; it retries next start", cause),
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
                settings.projectSettingsOverrides[homeProjectId]?.plugins?.[BOT_MAIL_MOUNT_ID] ===
                true,
            ),
            Effect.orElseSucceed(() => false),
          )
        : false;
    return yield* readMailSender(sql, botId, mounted);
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
  // from those rows plus the Bot run history they left behind. A busy skip has no
  // Run, so the task row's own bookkeeping reports it instead.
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
          json_extract(trigger_json, '$.dueAt') AS due_at, status, error_reason
        FROM bot_runs
        WHERE bot_id = ${bot.id} AND json_extract(trigger_json, '$.kind') = 'schedule'
          AND json_extract(trigger_json, '$.scheduleId') IN ${sql.in(ids)}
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

  const list = Effect.fn("BotRegistry.list")(function* () {
    const rows = yield* readRows();
    const allTasks = yield* listBotTasksOrEmpty();
    const byBot = new Map<string, ScheduledBotTask[]>();
    for (const botTask of allTasks) {
      const group = byBot.get(botTask.botId) ?? [];
      group.push(botTask);
      byBot.set(botTask.botId, group);
    }
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const bot = botFromRow(row);
        const schedules = yield* composeSchedules(bot, byBot.get(bot.id) ?? []);
        const mail = yield* readMail(bot.id, bot.homeProjectId);
        return { ...bot, mail, schedules };
      }),
    );
  });

  const get = Effect.fn("BotRegistry.get")(function* (id: BotId) {
    const row = (yield* readRows(id))[0];
    if (!row) return yield* new BotNotFoundError({ botId: id });
    const bot = botFromRow(row);
    const schedules = yield* composeSchedules(bot, yield* listBotTasksOrEmpty(id));
    const mail = yield* readMail(bot.id, bot.homeProjectId);
    return { ...bot, mail, schedules };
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
    if (
      patch.schedules?.some(
        (definition) =>
          Result.isFailure(parseCronExpression(definition.cron)) ||
          !definition.prompt.trim() ||
          !validChecks(definition),
      )
    ) {
      return yield* invalid("Enter a valid cron expression and prompt for every Schedule.");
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
    schedule: Pick<BotSchedule, "id" | "cron" | "prompt" | "enabled"> & ScheduleChecks,
  ) =>
    tasks
      .upsertBotTask({
        id: schedule.id as never,
        botId,
        projectId,
        cron: schedule.cron,
        prompt: schedule.prompt,
        enabled: schedule.enabled,
        checks: {
          ...(schedule.precheck === undefined ? {} : { precheck: schedule.precheck }),
          ...(schedule.gate === undefined ? {} : { gate: schedule.gate }),
        },
      })
      .pipe(
        Effect.mapError((error) => invalid(error.message)),
        Effect.andThen(PubSub.publish(changes, undefined)),
      );

  const newSchedule = (definition: Pick<BotSchedule, "cron" | "prompt"> & ScheduleChecks) =>
    random.uuidV4().pipe(
      Effect.map((id) => ({
        ...definition,
        id: ScheduleId.make(id),
        enabled: false,
      })),
      Effect.orDie,
    );

  const create = Effect.fn("BotRegistry.create")(function* (
    input: CreateBotInput,
    by: Bot["createdBy"],
  ) {
    const from = input.from;
    const template =
      from.kind === "template" ? (yield* templates.load(from.templateId)).manifest : undefined;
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
    const { projectId } = yield* folders
      .ensureBotHomeProject(id, name)
      .pipe(Effect.mapError(() => invalid("The Bot home directory could not be created.")));
    const schedules = yield* Effect.forEach(definitions, newSchedule);
    yield* write(
      Effect.gen(function* () {
        const occupied = new Set(
          (yield* readRows()).map((row) => avatarKey(decodeAvatar(row.avatar_json))),
        );
        const avatar =
          input.avatar ??
          [template?.defaultAvatar, ...avatars].find(
            (candidate) => candidate !== undefined && !occupied.has(avatarKey(candidate)),
          );
        if (!avatar) return yield* invalid("All Bot avatars are in use.");
        const source =
          from.kind === "template"
            ? ({ kind: "template", templateId: from.templateId } as const)
            : ({ kind: "manual" } as const);
        yield* sql`
        INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json, model_pools_json, runtime_mode, auto_approved_tools_json,
          credential_refs_json, allowed_topics_json, source_json, manual_prompt, status, created_by_json)
        VALUES (${id}, ${name}, ${encodeAvatar(avatar)}, ${projectId}, ${encodeModel(modelSelection)}, ${pools ? encodePools(pools) : null}, ${template?.runtimeMode ?? null}, ${encodeTools(template?.autoApprovedTools ?? [])},
          ${encodeCredentials(credentialRefs)}, ${encodeTopics(allowedTopics)}, ${encodeSource(source)},
          ${from.kind === "manual" ? from.prompt : null}, 'disabled', ${encodeCreator(by)})
      `.pipe(Effect.orDie);
        yield* setRules(id, input.topicSubscriptions ?? template?.topicSubscriptions ?? []);
      }),
    );
    yield* Effect.forEach(schedules, (schedule) => saveSchedule(id, projectId, schedule));
    return yield* get(id).pipe(Effect.catchTags({ BotNotFoundError: Effect.die }));
  });

  const update = Effect.fn("BotRegistry.update")(function* (id: BotId, patch: BotPatch) {
    yield* validate(patch);
    const created = yield* write(
      Effect.gen(function* () {
        const bot = yield* get(id);
        const pools = patch.modelPools ?? bot.modelPools;
        if (
          bot.modelPools &&
          !patch.modelPools &&
          patch.modelSelection &&
          encodeModel(patch.modelSelection) !== encodeModel(bot.modelSelection)
        )
          return yield* invalid("Edit the Bot model pools instead.");
        const selection =
          pools && (patch.modelPools || patch.schedules)
            ? yield* projectPool(pools, patch.schedules ?? bot.schedules)
            : (patch.modelSelection ?? bot.modelSelection);
        yield* sql`
        UPDATE bots SET runtime_mode = COALESCE(${patch.runtimeMode ?? null}, runtime_mode),
          name = ${patch.name?.trim() ?? bot.name},
          avatar_json = ${encodeAvatar(patch.avatar ?? bot.avatar)},
          model_selection_json = ${encodeModel(selection)},model_pools_json=${pools ? encodePools(pools) : null},
          credential_refs_json = ${encodeCredentials(patch.credentialRefs ?? bot.credentialRefs)},
          allowed_topics_json = ${encodeTopics(patch.allowedTopics ?? bot.allowedTopics)}
        WHERE id = ${id}
      `.pipe(Effect.orDie);

        if (patch.topicSubscriptions !== undefined) yield* setRules(id, patch.topicSubscriptions);
        return bot;
      }),
    );
    if (patch.mail !== undefined) {
      if (patch.mail.action === "setMounted") {
        if (serverSettings._tag !== "Some") return yield* invalid("Server settings unavailable.");
        const current = yield* serverSettings.value.getSettings.pipe(
          Effect.mapError((error) => invalid(error.message)),
        );
        const existing = current.projectSettingsOverrides[created.homeProjectId];
        yield* serverSettings.value
          .updateSettings({
            projectSettingsOverrides: {
              [created.homeProjectId]: {
                ...existing,
                plugins: {
                  ...existing?.plugins,
                  [BOT_MAIL_MOUNT_ID]: patch.mail.mounted,
                },
              },
            },
          })
          .pipe(Effect.mapError((error) => invalid(error.message)));
      } else {
        yield* applyMailSenderAction(sql, id, patch.mail);
        if (patch.mail.action === "resume" && mailWake._tag === "Some") {
          yield* PubSub.publish(mailWake.value, id);
        }
      }
      yield* PubSub.publish(changes, undefined);
    }
    if (patch.schedules !== undefined) {
      const unmatched = [...created.schedules];
      for (const definition of patch.schedules) {
        const index = unmatched.findIndex(
          (current) =>
            current.cron === definition.cron &&
            current.prompt === definition.prompt &&
            encodeChecks(current) === encodeChecks(definition),
        );
        if (index >= 0) unmatched.splice(index, 1);
        else yield* saveSchedule(id, created.homeProjectId, yield* newSchedule(definition));
      }
      for (const { id: scheduleId } of unmatched) {
        yield* tasks.delete({ id: scheduleId as never }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not delete a replaced Bot schedule", {
              scheduleId,
              cause: error,
            }),
          ),
        );
      }
    }
    return yield* get(id);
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

  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const results = yield* PubSub.subscribe(scheduleResults);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.merge(
            Stream.fromSubscription(subscription),
            Stream.fromSubscription(results),
          ).pipe(Stream.mapEffect(list)),
        );
      }),
    );

  return { list, create, update, setEnabled, setScheduleEnabled, remove, subscribe };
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
