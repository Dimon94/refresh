import {
  BotProbeReport,
  REFRESH_BOTS_MCP_TOOL,
  StructuredMemoryKind,
  StructuredMemoryStatus,
  TaskReportStatus,
  type RefreshBotsRequest,
  type TaskReportArtifact,
} from "@t3tools/contracts/bots";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { baseDirFlag } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

type BotRequest = typeof RefreshBotsRequest.Encoded;

const runFlag = Flag.String("run").pipe(Flag.optional);
const decodePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

const callBot = (baseDir: Option.Option<string>, request: BotRequest, json = false) =>
  withThreadTools({ baseDir, json, clientLabel: "refresh bot CLI" }, (tools) =>
    tools
      .call(REFRESH_BOTS_MCP_TOOL, request, Schema.Struct({ result: Schema.Json }))
      .pipe(Effect.flatMap(({ result }) => printJson(result))),
  );

const runIdentity = (run: Option.Option<string>, env: Record<string, string | undefined>) =>
  Option.getOrUndefined(run) ?? env.REFRESH_BOT_RUN_ID?.trim();

// DD-782 List, Run receipts and trigger.
const listCommand = Command.make("list", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("List Bots."),
  Command.withHandler(({ baseDir }) =>
    callBot(baseDir, { action: "list" }).pipe(reportThreadErrors),
  ),
);

const scheduleToggleCommand = (action: "enable" | "disable") =>
  Command.make(action, {
    baseDir: baseDirFlag,
    botId: Argument.String("botId"),
    scheduleId: Argument.String("scheduleId"),
  }).pipe(
    Command.withDescription(
      action === "enable" ? "Enable a Bot Schedule." : "Disable a Bot Schedule.",
    ),
    Command.withHandler(({ baseDir, botId, scheduleId }) =>
      callBot(baseDir, {
        action: "setScheduleEnabled",
        botId,
        scheduleId,
        enabled: action === "enable",
      }).pipe(reportThreadErrors),
    ),
  );

const scheduleAddCommand = Command.make("add", {
  baseDir: baseDirFlag,
  botId: Argument.String("botId"),
  cron: Flag.String("cron").pipe(
    Flag.withDescription("Cron expression in the server's time zone, such as '0 9 * * *'."),
  ),
  prompt: Flag.String("prompt").pipe(Flag.withDescription("What the Bot does on each run.")),
  disabled: Flag.Boolean("disabled").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Add the Schedule without turning it on."),
  ),
}).pipe(
  Command.withDescription("Add a Schedule to a Bot."),
  Command.withHandler(({ baseDir, botId, cron, prompt, disabled }) =>
    callBot(baseDir, { action: "addSchedule", botId, cron, prompt, enabled: !disabled }).pipe(
      reportThreadErrors,
    ),
  ),
);

const scheduleRemoveCommand = Command.make("remove", {
  baseDir: baseDirFlag,
  botId: Argument.String("botId"),
  scheduleId: Argument.String("scheduleId").pipe(Argument.optional),
  scheduleIdFlag: Flag.String("schedule-id").pipe(
    Flag.withDescription("The Schedule to remove, instead of the scheduleId argument."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Remove a Schedule from a Bot."),
  Command.withHandler(({ baseDir, botId, scheduleId, scheduleIdFlag }) =>
    Effect.gen(function* () {
      if (Option.isSome(scheduleId) === Option.isSome(scheduleIdFlag)) {
        return yield* new ThreadUsageError({
          detail: "Pass the Schedule ID once, as an argument or with --schedule-id.",
        });
      }
      const id = Option.getOrElse(scheduleId, () => Option.getOrThrow(scheduleIdFlag));
      yield* callBot(baseDir, { action: "removeSchedule", botId, scheduleId: id });
    }).pipe(reportThreadErrors),
  ),
);

const scheduleClearGateCommand = Command.make("clear-gate", {
  baseDir: baseDirFlag,
  botId: Argument.String("botId"),
  scheduleId: Argument.String("scheduleId"),
}).pipe(
  Command.withDescription("Clear the small-model wake gate from a Bot Schedule."),
  Command.withHandler(({ baseDir, botId, scheduleId }) =>
    callBot(baseDir, { action: "clearScheduleGate", botId, scheduleId }).pipe(reportThreadErrors),
  ),
);

const scheduleCommand = Command.make("schedule").pipe(
  Command.withDescription("Manage Bot Schedules."),
  Command.withSubcommands([
    scheduleAddCommand,
    scheduleRemoveCommand,
    scheduleClearGateCommand,
    scheduleToggleCommand("enable"),
    scheduleToggleCommand("disable"),
  ]),
);

const runStartCommand = Command.make("start", {
  baseDir: baseDirFlag,
  run: runFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Get a Bot Run's start receipt."),
  Command.withHandler(({ baseDir, run, json }) =>
    Effect.gen(function* () {
      const runId = runIdentity(run, yield* HostProcess.Environment);
      yield* callBot(baseDir, { action: "runStart", ...(runId ? { runId } : {}) }, json);
    }).pipe(reportThreadErrors),
  ),
);

const parseArtifactFlag = (raw: string): TaskReportArtifact => {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "url" in parsed &&
        typeof parsed.url === "string" &&
        parsed.url.trim().length > 0
      ) {
        const title =
          "title" in parsed && typeof parsed.title === "string" && parsed.title.trim().length > 0
            ? parsed.title.trim()
            : undefined;
        return title === undefined ? { url: parsed.url.trim() } : { url: parsed.url.trim(), title };
      }
    } catch {
      // Fall through to plain URL / title=url parsing.
    }
  }
  const titled = /^([^=]+)=(https?:\/\/.+|t3:\/\/.+|\/.+)$/.exec(trimmed);
  if (titled !== null) {
    const title = titled[1]!.trim();
    const url = titled[2]!.trim();
    return title.length > 0 ? { url, title } : { url };
  }
  return { url: trimmed };
};

const runFinishCommand = Command.make("finish", {
  baseDir: baseDirFlag,
  run: runFlag,
  summary: Flag.String("summary"),
  status: Flag.Literals("status", TaskReportStatus.literals).pipe(
    Flag.optional,
    Flag.withDescription("Task report status: completed, failed, or needs_input."),
  ),
  artifact: Flag.String("artifact").pipe(
    Flag.atLeast(0),
    Flag.withDescription("Artifact URL, 'title=url', or JSON object (repeatable)."),
  ),
  question: Flag.String("question").pipe(
    Flag.atLeast(0),
    Flag.withDescription("Open question for the requester (repeatable)."),
  ),
  quiet: Flag.Boolean("quiet").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Suppress the finish notification when nothing needs attention."),
  ),
}).pipe(
  Command.withDescription("Submit a Bot Run's finish receipt."),
  Command.withHandler(({ baseDir, run, summary, status, artifact, question, quiet }) =>
    Effect.gen(function* () {
      const runId = runIdentity(run, yield* HostProcess.Environment);
      const artifacts = artifact
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
        .map(parseArtifactFlag);
      const questions = question.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      const resolvedStatus = Option.isSome(status)
        ? status.value
        : questions.length > 0
          ? ("needs_input" as const)
          : artifacts.length > 0
            ? ("completed" as const)
            : undefined;
      yield* callBot(baseDir, {
        action: "runFinish",
        summary,
        ...(runId ? { runId } : {}),
        ...(quiet ? { quiet: true } : {}),
        ...(resolvedStatus === undefined ? {} : { status: resolvedStatus }),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(questions.length > 0 ? { questions } : {}),
      });
    }).pipe(reportThreadErrors),
  ),
);

const runCommand = Command.make("run").pipe(
  Command.withDescription("Submit Bot Run receipts."),
  Command.withSubcommands([runStartCommand, runFinishCommand]),
);

const triggerCommand = Command.make("trigger", {
  baseDir: baseDirFlag,
  botId: Argument.String("botId"),
  input: Flag.String("input").pipe(Flag.optional),
  wait: Flag.Boolean("wait").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Trigger a Bot Run."),
  Command.withHandler(({ baseDir, botId, input, wait }) =>
    callBot(baseDir, {
      action: "trigger",
      botId,
      wait,
      ...(Option.isSome(input) ? { input: input.value } : {}),
    }).pipe(reportThreadErrors),
  ),
);

// DD-781 Emit from the current Run or conversation.
const emitCommand = Command.make("emit", {
  baseDir: baseDirFlag,
  topic: Argument.String("topic"),
  payload: Argument.String("json"),
  dedupe: Flag.String("dedupe").pipe(Flag.optional),
  supersede: Flag.String("supersede").pipe(Flag.optional),
  run: runFlag,
}).pipe(
  Command.withDescription("Emit a topic message."),
  Command.withHandler(({ baseDir, topic, payload, dedupe, supersede, run }) =>
    Effect.gen(function* () {
      const value = yield* decodePayload(payload).pipe(
        Effect.mapError(
          (cause) => new ThreadUsageError({ detail: "The topic payload must be JSON.", cause }),
        ),
      );
      const env = yield* HostProcess.Environment;
      const runId = runIdentity(run, env);
      const threadId = env.T3CODE_THREAD_ID?.trim();
      yield* callBot(baseDir, {
        action: "emit",
        topic,
        payload: value,
        ...(runId ? { runId } : threadId ? { threadId } : {}),
        ...(Option.isSome(dedupe) ? { dedupeKey: dedupe.value } : {}),
        ...(Option.isSome(supersede)
          ? {
              supersede: supersede.value
                .split(",")
                .map((key) => key.trim())
                .filter((key) => key.length > 0),
            }
          : {}),
      });
    }).pipe(reportThreadErrors),
  ),
);

// DD-786 Run the probe.
export const printProbeReport = Effect.fn("cli.bot.printProbeReport")(function* (
  report: BotProbeReport,
) {
  for (const check of report.checks) {
    yield* Console.log(
      `${check.passed ? "PASS" : "FAIL"} ${check.name}${check.detail ? ` (${check.detail})` : ""}`,
    );
  }
  const failures = report.checks.filter((check) => !check.passed);
  if (failures.length > 0) {
    return yield* new ThreadUsageError({
      detail: `Probe failed: ${failures.map(({ name }) => name).join(", ")}.`,
    });
  }
});

const probeCommand = Command.make("probe", {
  baseDir: baseDirFlag,
  timeout: Flag.Int("timeout").pipe(Flag.optional, Flag.withDescription("Timeout in minutes.")),
}).pipe(
  Command.withDescription("Check the Bot lifecycle on a running Refresh server."),
  Command.withHandler(({ baseDir, timeout }) =>
    withThreadTools({ baseDir, json: true, clientLabel: "refresh bot probe" }, (tools) =>
      tools
        .call(
          REFRESH_BOTS_MCP_TOOL,
          { action: "probe", ...(Option.isSome(timeout) ? { timeoutMinutes: timeout.value } : {}) },
          Schema.Struct({ result: BotProbeReport }),
        )
        .pipe(Effect.flatMap(({ result }) => printProbeReport(result))),
    ).pipe(reportThreadErrors),
  ),
);

const memoryConfirmCommand = Command.make("confirm", {
  baseDir: baseDirFlag,
  scope: Flag.String("scope").pipe(
    Flag.withDefault("global"),
    Flag.withDescription('Memory scope: "global" or "bot:<id>".'),
  ),
  kind: Flag.Literals("kind", StructuredMemoryKind.literals).pipe(
    Flag.withDescription("Memory kind: preference, decision, fact, or episode."),
  ),
  key: Flag.String("key").pipe(Flag.withDescription("Stable memory key within the scope.")),
  content: Flag.String("content").pipe(Flag.withDescription("Confirmed memory content.")),
  source: Flag.String("source").pipe(
    Flag.optional,
    Flag.withDescription("Optional provenance source label."),
  ),
}).pipe(
  Command.withDescription("Confirm a structured hot memory entry."),
  Command.withHandler(({ baseDir, scope, kind, key, content, source }) =>
    callBot(baseDir, {
      action: "memory_confirm",
      scope,
      kind,
      key,
      content,
      ...(Option.isSome(source) ? { source: source.value } : {}),
    }).pipe(reportThreadErrors),
  ),
);

const memorySupersedeCommand = Command.make("supersede", {
  baseDir: baseDirFlag,
  scope: Flag.String("scope").pipe(
    Flag.withDefault("global"),
    Flag.withDescription('Memory scope: "global" or "bot:<id>".'),
  ),
  key: Flag.String("key").pipe(Flag.withDescription("Existing confirmed memory key to replace.")),
  content: Flag.String("content").pipe(Flag.withDescription("Replacement confirmed content.")),
  kind: Flag.Literals("kind", StructuredMemoryKind.literals).pipe(
    Flag.optional,
    Flag.withDescription("Optional new kind (defaults to existing kind)."),
  ),
  source: Flag.String("source").pipe(
    Flag.optional,
    Flag.withDescription("Optional provenance source label."),
  ),
}).pipe(
  Command.withDescription("Supersede an existing confirmed memory entry."),
  Command.withHandler(({ baseDir, scope, key, content, kind, source }) =>
    callBot(baseDir, {
      action: "memory_supersede",
      scope,
      key,
      content,
      ...(Option.isSome(kind) ? { kind: kind.value } : {}),
      ...(Option.isSome(source) ? { source: source.value } : {}),
    }).pipe(reportThreadErrors),
  ),
);

const memoryRevokeCommand = Command.make("revoke", {
  baseDir: baseDirFlag,
  scope: Flag.String("scope").pipe(
    Flag.withDefault("global"),
    Flag.withDescription('Memory scope: "global" or "bot:<id>".'),
  ),
  key: Flag.String("key").pipe(Flag.withDescription("Memory key to revoke.")),
  source: Flag.String("source").pipe(
    Flag.optional,
    Flag.withDescription("Optional provenance source label."),
  ),
}).pipe(
  Command.withDescription("Revoke a structured memory entry and record it in retracted_keys."),
  Command.withHandler(({ baseDir, scope, key, source }) =>
    callBot(baseDir, {
      action: "memory_revoke",
      scope,
      key,
      ...(Option.isSome(source) ? { source: source.value } : {}),
    }).pipe(reportThreadErrors),
  ),
);

const memoryListCommand = Command.make("list", {
  baseDir: baseDirFlag,
  scope: Flag.String("scope").pipe(
    Flag.optional,
    Flag.withDescription('Filter by exact scope ("global" or "bot:<id>").'),
  ),
  bot: Flag.String("bot").pipe(
    Flag.optional,
    Flag.withDescription("Filter by Bot ID (includes global unless --no-global)."),
  ),
  kind: Flag.Literals("kind", StructuredMemoryKind.literals).pipe(Flag.optional),
  status: Flag.Literals("status", StructuredMemoryStatus.literals).pipe(Flag.optional),
  limit: Flag.Int("limit").pipe(Flag.optional),
}).pipe(
  Command.withDescription("List structured hot memories."),
  Command.withHandler(({ baseDir, scope, bot, kind, status, limit }) =>
    callBot(baseDir, {
      action: "memory_list",
      ...(Option.isSome(scope) ? { scope: scope.value } : {}),
      ...(Option.isSome(bot) ? { botId: bot.value } : {}),
      ...(Option.isSome(kind) ? { kind: kind.value } : {}),
      ...(Option.isSome(status) ? { status: status.value } : {}),
      ...(Option.isSome(limit) ? { limit: limit.value } : {}),
    }).pipe(reportThreadErrors),
  ),
);

const memorySearchCommand = Command.make("search", {
  baseDir: baseDirFlag,
  query: Argument.String("query"),
  scope: Flag.String("scope").pipe(Flag.optional),
  bot: Flag.String("bot").pipe(Flag.optional),
  kind: Flag.Literals("kind", StructuredMemoryKind.literals).pipe(Flag.optional),
  status: Flag.Literals("status", StructuredMemoryStatus.literals).pipe(Flag.optional),
  limit: Flag.Int("limit").pipe(Flag.optional),
}).pipe(
  Command.withDescription("Search structured hot memories by keyword."),
  Command.withHandler(({ baseDir, query, scope, bot, kind, status, limit }) =>
    callBot(baseDir, {
      action: "memory_search",
      query,
      ...(Option.isSome(scope) ? { scope: scope.value } : {}),
      ...(Option.isSome(bot) ? { botId: bot.value } : {}),
      ...(Option.isSome(kind) ? { kind: kind.value } : {}),
      ...(Option.isSome(status) ? { status: status.value } : {}),
      ...(Option.isSome(limit) ? { limit: limit.value } : {}),
    }).pipe(reportThreadErrors),
  ),
);

const memoryCommand = Command.make("memory").pipe(
  Command.withDescription("Manage global and per-Bot structured hot memories."),
  Command.withSubcommands([
    memoryConfirmCommand,
    memorySupersedeCommand,
    memoryRevokeCommand,
    memoryListCommand,
    memorySearchCommand,
  ]),
);

export const botCommand = Command.make("bot").pipe(
  Command.withDescription("Manage Refresh Bots."),
  Command.withSubcommands([
    listCommand,
    runCommand,
    emitCommand,
    triggerCommand,
    probeCommand,
    scheduleCommand,
    memoryCommand,
  ]),
);
