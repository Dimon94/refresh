import type { BotId } from "@t3tools/contracts/bots";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

export class BotDatabase extends Context.Service<BotDatabase, SqlClient.SqlClient>()(
  "t3/bots/BotDatabase",
) {}

export class BotScheduleResults extends Context.Service<BotScheduleResults, PubSub.PubSub<void>>()(
  "t3/bots/BotDatabase/BotScheduleResults",
) {}

export class DelegatedTaskWake extends Context.Service<DelegatedTaskWake, PubSub.PubSub<BotId>>()(
  "t3/bots/BotDatabase/DelegatedTaskWake",
) {}

export class BotMailChanges extends Context.Service<BotMailChanges, PubSub.PubSub<void>>()(
  "t3/bots/BotDatabase/BotMailChanges",
) {}

export class BotUserTodoChanges extends Context.Service<
  BotUserTodoChanges,
  PubSub.PubSub<BotId> & { readonly recoveryWake: PubSub.PubSub<void> }
>()("t3/bots/BotDatabase/BotUserTodoChanges") {}

export class BotBoardChanges extends Context.Service<BotBoardChanges, PubSub.PubSub<BotId>>()(
  "t3/bots/BotDatabase/BotBoardChanges",
) {}

export class BotThreadLinkChanges extends Context.Service<
  BotThreadLinkChanges,
  PubSub.PubSub<void>
>()("t3/bots/BotDatabase/BotThreadLinkChanges") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 500`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        avatar_json TEXT NOT NULL,
        home_project_id TEXT NOT NULL,
        conversation_thread_id TEXT,
        model_selection_json TEXT NOT NULL,
        credential_refs_json TEXT NOT NULL,
        allowed_topics_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        manual_prompt TEXT,
        status TEXT NOT NULL CHECK (status IN ('disabled', 'enabled', 'deleted')),
        created_by_json TEXT NOT NULL
      )
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_proactive_check_ins (
        slot TEXT PRIMARY KEY NOT NULL,
        checked_at INTEGER NOT NULL,
        source TEXT UNIQUE,
        thread_id TEXT
      )
    `;
      const [legacy] = yield* sql`
        SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_runs'
          AND instr(sql, 'skipped_precheck') = 0
      `;
      if (legacy) yield* sql`ALTER TABLE bot_runs RENAME TO bot_runs_legacy`;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_runs (
        id TEXT PRIMARY KEY NOT NULL,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        trigger_json TEXT NOT NULL,
        input TEXT,
        thread_id TEXT UNIQUE,
        template_version_json TEXT,
        started_at TEXT NOT NULL,
        start_received_at TEXT,
        finish_received_at TEXT,
        finish_summary TEXT,
        finish_report_json TEXT,
        yield_received_at TEXT,
        yield_summary TEXT,
        yield_report_json TEXT,
        follow_up_text TEXT,
        ended_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'silent_failure', 'errored', 'timed_out', 'skipped_precheck', 'skipped_gate')),
        error_reason TEXT,
        failure_class TEXT,
        output_count INTEGER NOT NULL DEFAULT 0 CHECK (output_count >= 0),
        start_receipt_json TEXT,
        finish_deadline_ms INTEGER,
        quiet INTEGER NOT NULL DEFAULT 0,
        notification_disposition TEXT,
        coalesced_count INTEGER NOT NULL DEFAULT 1
      )
    `;
      if (legacy) {
        const columns = yield* sql<{ name: string }>`PRAGMA table_info(bot_runs_legacy)`;
        const names = sql.csv(columns.map(({ name }) => sql`${sql(name)}`));
        yield* sql`INSERT INTO bot_runs (${names}) SELECT ${names} FROM bot_runs_legacy`;
        yield* sql`DROP TABLE bot_runs_legacy`;
      }
      yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS bot_runs_one_running
        ON bot_runs (bot_id) WHERE status = 'running'
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_runs_by_bot
        ON bot_runs (bot_id, started_at DESC, id)
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_topic_runs_by_bot_start
        ON bot_runs (bot_id, started_at DESC) WHERE json_extract(trigger_json,'$.kind')='topic'
    `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS bot_commitments (
          id TEXT PRIMARY KEY NOT NULL,
          bot_id TEXT NOT NULL REFERENCES bots(id),
          run_id TEXT NOT NULL,
          origin_thread_id TEXT NOT NULL,
          criteria TEXT NOT NULL CHECK (length(trim(criteria)) BETWEEN 1 AND 2000),
          wake_json TEXT NOT NULL,
          wake_after INTEGER,
          created_at INTEGER NOT NULL,
          due_at INTEGER NOT NULL,
          next_due_at INTEGER NOT NULL,
          nudges INTEGER NOT NULL DEFAULT 0 CHECK (nudges BETWEEN 0 AND 3),
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','fulfilled','cancelled','escalated')),
          settled_at INTEGER,
          detail TEXT,
          inbox_id TEXT,
          execution_thread_id TEXT,
          UNIQUE (run_id, criteria, wake_json),
          CHECK ((status = 'open') = (settled_at IS NULL)),
          CHECK ((status = 'escalated') = (inbox_id IS NOT NULL))
        )
      `;
      yield* sql`
        CREATE UNIQUE INDEX IF NOT EXISTS bot_commitments_open_identity
          ON bot_commitments (bot_id, criteria, wake_json) WHERE status = 'open'
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_commitments_open_due
          ON bot_commitments (next_due_at, id) WHERE status = 'open'
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_commitments_by_inbox
          ON bot_commitments (bot_id, inbox_id) WHERE inbox_id IS NOT NULL
      `;
      const commitmentColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_commitments)`;
      if (!commitmentColumns.some((column) => column.name === "execution_thread_id")) {
        yield* sql`ALTER TABLE bot_commitments ADD COLUMN execution_thread_id TEXT`;
      }
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_commitments_by_execution_thread
          ON bot_commitments (execution_thread_id) WHERE status = 'open' AND execution_thread_id IS NOT NULL
      `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS topic_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        topic TEXT NOT NULL,
        source_key TEXT NOT NULL,
        source_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (source_key, topic, dedupe_key)
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS topic_messages_by_topic ON topic_messages (topic, seq)
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS topic_messages_by_bot_run_created
        ON topic_messages (json_extract(source_json, '$.botId'), created_at)
        WHERE json_extract(source_json, '$.kind') = 'bot_run'
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS topic_messages_by_topic_dedupe
        ON topic_messages (topic, dedupe_key, seq)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_topic_rules (
        bot_id TEXT NOT NULL REFERENCES bots(id),
        topic TEXT NOT NULL,
        source TEXT NOT NULL,
        active_after INTEGER NOT NULL,
        cursor INTEGER NOT NULL,
        PRIMARY KEY (bot_id, topic, source)
      )
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_topic_pending (
        bot_id TEXT NOT NULL REFERENCES bots(id),
        seq INTEGER NOT NULL REFERENCES topic_messages(seq),
        due INTEGER NOT NULL,
        PRIMARY KEY (bot_id, seq)
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_topic_pending_by_bot_due
        ON bot_topic_pending (bot_id, due)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS desk_decisions (
        message_id TEXT PRIMARY KEY NOT NULL REFERENCES topic_messages(id),
        kind TEXT NOT NULL CHECK (kind IN ('undone', 'adopted', 'rejected', 'dismissed')),
        at TEXT NOT NULL,
        reason TEXT,
        CHECK (
          (kind = 'rejected' AND reason IS NOT NULL AND length(trim(reason)) > 0)
          OR (kind <> 'rejected' AND reason IS NULL)
        )
      )
    `;
      const decisionColumns = yield* sql<{ name: string }>`PRAGMA table_info(desk_decisions)`;
      const legacyHadReasonCode = decisionColumns.some(({ name }) => name === "reason_code");
      if (!legacyHadReasonCode) {
        yield* sql`ALTER TABLE desk_decisions ADD COLUMN reason_code TEXT`;
      }
      const [decisionSchema] = yield* sql<{ sql: string }>`
        SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'desk_decisions'
      `;
      if (decisionSchema !== undefined && !decisionSchema.sql.includes("'dismissed'")) {
        yield* sql`ALTER TABLE desk_decisions RENAME TO desk_decisions_legacy`;
        yield* sql`
          CREATE TABLE desk_decisions (
            message_id TEXT PRIMARY KEY NOT NULL REFERENCES topic_messages(id),
            kind TEXT NOT NULL CHECK (kind IN ('undone', 'adopted', 'rejected', 'dismissed')),
            at TEXT NOT NULL,
            reason TEXT,
            reason_code TEXT,
            CHECK (
              (kind = 'rejected' AND reason IS NOT NULL AND length(trim(reason)) > 0)
              OR (kind <> 'rejected' AND reason IS NULL)
            )
          )
        `;
        if (legacyHadReasonCode) {
          yield* sql`
            INSERT INTO desk_decisions (message_id, kind, at, reason, reason_code)
            SELECT message_id, kind, at, reason, reason_code FROM desk_decisions_legacy
          `;
        } else {
          yield* sql`
            INSERT INTO desk_decisions (message_id, kind, at, reason)
            SELECT message_id, kind, at, reason FROM desk_decisions_legacy
          `;
        }
        yield* sql`DROP TABLE desk_decisions_legacy`;
      }
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_thread_links (
        bot_id TEXT NOT NULL REFERENCES bots(id),
        thread_id TEXT NOT NULL,
        relation TEXT NOT NULL CHECK (relation IN ('conversation', 'run', 'launched', 'handed_to')),
        at TEXT NOT NULL,
        PRIMARY KEY (bot_id, thread_id)
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_thread_links_by_thread ON bot_thread_links (thread_id)
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_thread_links_recent_work
      ON bot_thread_links (bot_id, at DESC, thread_id DESC)
      WHERE relation IN ('launched', 'handed_to')
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_groups (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1),
        context_floor_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
      const botColumnsForControl = yield* sql<{ name: string }>`PRAGMA table_info(bots)`;
      if (!botColumnsForControl.some(({ name }) => name === "auto_approved_tools_json"))
        yield* sql`ALTER TABLE bots ADD COLUMN auto_approved_tools_json TEXT NOT NULL DEFAULT '[]'`;
      if (!botColumnsForControl.some(({ name }) => name === "model_pools_json"))
        yield* sql`ALTER TABLE bots ADD COLUMN model_pools_json TEXT`;
      const runColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_runs)`;
      if (!runColumns.some(({ name }) => name === "model_attempts_json"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN model_attempts_json TEXT`;
      if (!runColumns.some(({ name }) => name === "quiet"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0`;
      if (!runColumns.some(({ name }) => name === "notification_disposition"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN notification_disposition TEXT`;
      if (!runColumns.some(({ name }) => name === "coalesced_count"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN coalesced_count INTEGER NOT NULL DEFAULT 1`;
      if (!runColumns.some(({ name }) => name === "finish_report_json"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN finish_report_json TEXT`;
      if (!runColumns.some(({ name }) => name === "yield_received_at"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN yield_received_at TEXT`;
      if (!runColumns.some(({ name }) => name === "yield_summary"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN yield_summary TEXT`;
      if (!runColumns.some(({ name }) => name === "yield_report_json"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN yield_report_json TEXT`;
      if (!runColumns.some(({ name }) => name === "failure_class"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN failure_class TEXT`;
      if (!runColumns.some(({ name }) => name === "follow_up_text"))
        yield* sql`ALTER TABLE bot_runs ADD COLUMN follow_up_text TEXT`;
      if (!botColumnsForControl.some(({ name }) => name === "can_manage_bots")) {
        yield* sql`ALTER TABLE bots ADD COLUMN can_manage_bots INTEGER NOT NULL DEFAULT 0`;
      }
      if (!botColumnsForControl.some(({ name }) => name === "runtime_mode")) {
        yield* sql`ALTER TABLE bots ADD COLUMN runtime_mode TEXT CHECK (runtime_mode IS NULL OR runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access'))`;
      }
      if (!botColumnsForControl.some(({ name }) => name === "autonomy_mode")) {
        yield* sql`ALTER TABLE bots ADD COLUMN autonomy_mode TEXT CHECK (autonomy_mode IS NULL OR autonomy_mode IN ('manual', 'supervised', 'auto'))`;
      }
      if (!botColumnsForControl.some(({ name }) => name === "pinned_at")) {
        yield* sql`ALTER TABLE bots ADD COLUMN pinned_at TEXT`;
      }
      yield* sql`CREATE TABLE IF NOT EXISTS bot_group_relay (
       group_id TEXT PRIMARY KEY REFERENCES bot_groups(id) ON DELETE CASCADE,
       coordinator TEXT, max_rounds INTEGER NOT NULL DEFAULT 0 CHECK(max_rounds BETWEEN 0 AND 20),
       used INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
       tripped INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0
      )`;
      // DD-951: revoking a legacy coordinator is an explicit host action recorded on the
      // row itself, so accepted work and receipts keep their identity and stay readable.
      const relayColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_group_relay)`;
      if (!relayColumns.some(({ name }) => name === "revoked"))
        yield* sql`ALTER TABLE bot_group_relay ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_group_dispatch (
       group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
       generation INTEGER NOT NULL, dispatch_id TEXT NOT NULL, run_id TEXT UNIQUE NOT NULL,
       coordinator TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','pending','queued','closed')),
       PRIMARY KEY(group_id,dispatch_id)
      )`;
      yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS bot_group_single_dispatch ON bot_group_dispatch(group_id) WHERE state IN ('running','pending','queued')`;
      for (const [legacyTable, table] of [
        ["bot_mail", "delegated_tasks"],
        ["bot_mail_senders", "delegated_task_senders"],
        ["bot_mail_follow_up_work", "delegated_task_follow_up_work"],
        ["bot_mail_follow_up_slots", "delegated_task_follow_up_slots"],
        ["bot_mail_mount_backfill", "delegated_task_mount_backfill"],
      ] as const) {
        const existing = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${legacyTable}, ${table})
        `;
        const names = new Set(existing.map(({ name }) => name));
        if (names.has(legacyTable) && !names.has(table)) {
          yield* sql`ALTER TABLE ${sql(legacyTable)} RENAME TO ${sql(table)}`;
        }
      }
      yield* sql`
        CREATE TABLE IF NOT EXISTS delegated_task_senders (
          bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id),
          paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
          tripped INTEGER NOT NULL DEFAULT 0 CHECK (tripped IN (0, 1)),
          generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0)
        )
      `;
      const senderColumns = yield* sql<{ name: string }>`PRAGMA table_info(delegated_task_senders)`;
      if (
        senderColumns.some(({ name }) => name === "max_rounds") ||
        senderColumns.some(({ name }) => name === "used_rounds")
      ) {
        const dropped = yield* Effect.gen(function* () {
          if (senderColumns.some(({ name }) => name === "max_rounds"))
            yield* sql`ALTER TABLE delegated_task_senders DROP COLUMN max_rounds`;
          if (senderColumns.some(({ name }) => name === "used_rounds"))
            yield* sql`ALTER TABLE delegated_task_senders DROP COLUMN used_rounds`;
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        if (!dropped) {
          yield* sql`ALTER TABLE delegated_task_senders RENAME TO delegated_task_senders_legacy`;
          yield* sql`
            CREATE TABLE delegated_task_senders (
              bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id),
              paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
              tripped INTEGER NOT NULL DEFAULT 0 CHECK (tripped IN (0, 1)),
              generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0)
            )
          `;
          yield* sql`
            INSERT INTO delegated_task_senders (bot_id, paused, tripped, generation)
            SELECT bot_id, paused, tripped, generation FROM delegated_task_senders_legacy
          `;
          yield* sql`DROP TABLE delegated_task_senders_legacy`;
        }
      }
      // One-time migration from legacy group relay state: pause and trip take the most
      // restrictive value. Generation starts past every relay generation so a late relay
      // receipt can never match the migrated sender.
      yield* sql`
        INSERT OR IGNORE INTO delegated_task_senders (bot_id, paused, tripped, generation)
        SELECT coordinator, MAX(paused), MAX(tripped), MAX(generation) + 1
        FROM bot_group_relay
        WHERE coordinator IS NOT NULL AND max_rounds > 0 AND coordinator IN (SELECT id FROM bots)
        GROUP BY coordinator
      `;
      // Legacy managing bots get delegated tasks mounted once; the marker table makes the
      // backfill one-shot so a later user unmount sticks.
      const [mountBackfill] =
        yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegated_task_mount_backfill'`;
      yield* sql`CREATE TABLE IF NOT EXISTS delegated_task_mount_backfill (bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id), applied INTEGER NOT NULL DEFAULT 0 CHECK (applied IN (0, 1)))`;
      if (!mountBackfill)
        yield* sql`INSERT OR IGNORE INTO delegated_task_mount_backfill (bot_id) SELECT id FROM bots WHERE can_manage_bots = 1`;
      yield* sql`
        CREATE TABLE IF NOT EXISTS delegated_tasks (
          id TEXT PRIMARY KEY NOT NULL,
          root_task_id TEXT,
          parent_task_id TEXT,
          metadata TEXT,
          report_json TEXT,
          from_bot_id TEXT NOT NULL REFERENCES bots(id),
          to_bot_id TEXT NOT NULL REFERENCES bots(id),
          generation INTEGER NOT NULL,
          dispatch_key TEXT,
          run_id TEXT NOT NULL,
          reply_to_json TEXT NOT NULL,
          text TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('running', 'pending', 'delivered', 'failed', 'closed')),
          receipt_status TEXT,
          receipt_summary TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT,
          failure_reason TEXT,
          failure_class TEXT,
          attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
          lease_owner TEXT,
          lease_expires_at TEXT,
          next_attempt_at TEXT,
          delivery_batch_key TEXT
        )
      `;
      // DD-951: the state CHECK cannot be altered in place, so databases written before
      // the lease columns (or before 'failed' existed) are rebuilt. Pre-migration rows
      // keep their recorded outcome: a 'delivered' outcome can no longer be distinguished
      // from an attempt, and retries start at zero attempts.
      const [mailSchema] = yield* sql<{ sql: string }>`
        SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegated_tasks'
      `;
      if (
        mailSchema !== undefined &&
        (!mailSchema.sql.includes("'failed'") ||
          !mailSchema.sql.includes("lease_owner") ||
          // DD-991: mails coalesced into one wake share its run id.
          /run_id\s+TEXT\s+UNIQUE/.test(mailSchema.sql))
      ) {
        yield* sql`ALTER TABLE delegated_tasks RENAME TO delegated_tasks_legacy`;
        yield* sql`
          CREATE TABLE delegated_tasks (
            id TEXT PRIMARY KEY NOT NULL,
            root_task_id TEXT,
            parent_task_id TEXT,
            metadata TEXT,
            report_json TEXT,
            from_bot_id TEXT NOT NULL REFERENCES bots(id),
            to_bot_id TEXT NOT NULL REFERENCES bots(id),
            generation INTEGER NOT NULL,
            dispatch_key TEXT,
            run_id TEXT NOT NULL,
            reply_to_json TEXT NOT NULL,
            text TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('running', 'pending', 'delivered', 'failed', 'closed')),
            receipt_status TEXT,
            receipt_summary TEXT,
            created_at TEXT NOT NULL,
            completed_at TEXT,
            failure_reason TEXT,
            attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            lease_owner TEXT,
            lease_expires_at TEXT,
            next_attempt_at TEXT,
            delivery_batch_key TEXT
          )
        `;
        const legacyMailColumns = yield* sql<{
          name: string;
        }>`PRAGMA table_info(delegated_tasks_legacy)`;
        const mailNames = sql.csv(legacyMailColumns.map(({ name }) => sql`${sql(name)}`));
        yield* sql`INSERT INTO delegated_tasks (${mailNames}) SELECT ${mailNames} FROM delegated_tasks_legacy`;
        yield* sql`DROP TABLE delegated_tasks_legacy`;
      }
      const delegatedTaskColumns = yield* sql<{ name: string }>`PRAGMA table_info(delegated_tasks)`;
      if (!delegatedTaskColumns.some(({ name }) => name === "root_task_id"))
        yield* sql`ALTER TABLE delegated_tasks ADD COLUMN root_task_id TEXT`;
      if (!delegatedTaskColumns.some(({ name }) => name === "parent_task_id"))
        yield* sql`ALTER TABLE delegated_tasks ADD COLUMN parent_task_id TEXT`;
      if (!delegatedTaskColumns.some(({ name }) => name === "metadata"))
        yield* sql`ALTER TABLE delegated_tasks ADD COLUMN metadata TEXT`;
      if (!delegatedTaskColumns.some(({ name }) => name === "report_json"))
        yield* sql`ALTER TABLE delegated_tasks ADD COLUMN report_json TEXT`;
      if (!delegatedTaskColumns.some(({ name }) => name === "failure_class"))
        yield* sql`ALTER TABLE delegated_tasks ADD COLUMN failure_class TEXT`;
      if (!delegatedTaskColumns.some(({ name }) => name === "delivery_batch_key"))
        yield* sql`ALTER TABLE delegated_tasks ADD COLUMN delivery_batch_key TEXT`;
      yield* sql`UPDATE delegated_tasks SET root_task_id = id WHERE root_task_id IS NULL`;
      yield* sql`
        CREATE UNIQUE INDEX IF NOT EXISTS delegated_tasks_dedupe
          ON delegated_tasks (from_bot_id, to_bot_id, dispatch_key) WHERE dispatch_key IS NOT NULL
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS delegated_tasks_by_from ON delegated_tasks (from_bot_id, created_at DESC)
      `;
      yield* sql`CREATE INDEX IF NOT EXISTS delegated_tasks_by_run ON delegated_tasks (run_id)`;
      yield* sql`
        CREATE INDEX IF NOT EXISTS delegated_tasks_by_root
          ON delegated_tasks (root_task_id, created_at ASC)
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS delegated_tasks_by_parent
          ON delegated_tasks (parent_task_id)
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS delegated_tasks_by_to
          ON delegated_tasks (to_bot_id, created_at DESC)
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS delegated_tasks_by_batch_key
          ON delegated_tasks (delivery_batch_key) WHERE delivery_batch_key IS NOT NULL
      `;
      yield* sql`DROP INDEX IF EXISTS bot_mail_dedupe`;
      yield* sql`DROP INDEX IF EXISTS bot_mail_by_from`;
      yield* sql`DROP INDEX IF EXISTS bot_mail_by_run`;
      // DD-991: queued rows sharing a batch_run_id become one Bot Run. Dispatched rows stay
      // for a while so a replayed delivery resolves to the Run that already carried it.
      yield* sql`
        CREATE TABLE IF NOT EXISTS bot_wake_queue (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id TEXT NOT NULL REFERENCES bots(id),
          batch_run_id TEXT NOT NULL,
          dedupe_key TEXT NOT NULL,
          trigger_json TEXT NOT NULL,
          input TEXT,
          model_attempts_json TEXT,
          probe_checkpoint_json TEXT,
          ready_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'dispatched')),
          UNIQUE (bot_id, dedupe_key)
        )
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_wake_queue_ready
          ON bot_wake_queue (ready_at, seq) WHERE state = 'queued'
      `;
      const wakeColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_wake_queue)`;
      if (!wakeColumns.some(({ name }) => name === "probe_checkpoint_json"))
        yield* sql`ALTER TABLE bot_wake_queue ADD COLUMN probe_checkpoint_json TEXT`;
      // Starts at the newest decision so upgrading never wakes Bots for old ones.
      yield* sql`
        CREATE TABLE IF NOT EXISTS inbox_decision_wake_cursor (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          seq INTEGER NOT NULL
        )
      `;
      yield* sql`
        INSERT OR IGNORE INTO inbox_decision_wake_cursor (id, seq)
        SELECT 1, COALESCE(MAX(seq), 0) FROM topic_messages WHERE topic = 'refresh.inbox.decided'
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS bot_wake_breakers (
          bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id),
          max_runs_per_hour INTEGER NOT NULL DEFAULT 20 CHECK (max_runs_per_hour BETWEEN 1 AND 200),
          tripped_at INTEGER,
          tripped_reason TEXT,
          reset_at INTEGER
        )
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS bot_commitment_coordinator_work (
          group_id TEXT NOT NULL REFERENCES bot_groups(id),
          subject_id TEXT NOT NULL,
          opened_at TEXT NOT NULL,
          target TEXT NOT NULL,
          adopted_by TEXT NOT NULL,
          inbox_id TEXT,
          PRIMARY KEY (group_id, subject_id, opened_at)
        )
      `;
      // DD-955: groupless follow-up work is keyed by its sender, not a group. Each slot row is
      // claimed before the delegated task places it, and its task id is fixed at claim time so a
      // restart can find a run that was triggered before its delegated_tasks receipt was written.
      yield* sql`
        CREATE TABLE IF NOT EXISTS delegated_task_follow_up_work (
          sender_bot_id TEXT NOT NULL REFERENCES bots(id),
          subject_id TEXT NOT NULL,
          opened_at TEXT NOT NULL,
          target TEXT NOT NULL REFERENCES bots(id),
          inbox_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (sender_bot_id, subject_id, opened_at)
        )
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS delegated_task_follow_up_slots (
          sender_bot_id TEXT NOT NULL,
          subject_id TEXT NOT NULL,
          opened_at TEXT NOT NULL,
          slot INTEGER NOT NULL CHECK (slot >= 0),
          mail_id TEXT UNIQUE NOT NULL,
          claimed_at TEXT NOT NULL,
          PRIMARY KEY (sender_bot_id, subject_id, opened_at, slot),
          FOREIGN KEY (sender_bot_id, subject_id, opened_at)
            REFERENCES delegated_task_follow_up_work (sender_bot_id, subject_id, opened_at)
        )
      `;
      const groupColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_groups)`;
      if (!groupColumns.some(({ name }) => name === "context_floor_seq")) {
        yield* sql`ALTER TABLE bot_groups ADD COLUMN context_floor_seq INTEGER NOT NULL DEFAULT 0`;
      }
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_group_members (
        group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        thread_id TEXT,
        last_seen_seq INTEGER NOT NULL DEFAULT 0,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (group_id, bot_id)
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_group_members_by_thread ON bot_group_members (thread_id)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_group_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
        sender_kind TEXT NOT NULL CHECK (sender_kind IN ('user', 'bot')),
        sender_bot_id TEXT,
        sender_thread_id TEXT,
        text TEXT NOT NULL,
        mentions_json TEXT NOT NULL,
        turn_id TEXT,
        created_at TEXT NOT NULL
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_group_messages_by_group ON bot_group_messages (group_id, seq)
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_group_messages_by_bot_created
        ON bot_group_messages (sender_bot_id, created_at)
        WHERE sender_kind = 'bot'
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_group_turns (
        id TEXT PRIMARY KEY NOT NULL,
        group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        source_message_id TEXT NOT NULL,
        thread_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
        position INTEGER NOT NULL CHECK (position >= 0),
        error_reason TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_group_turns_by_group ON bot_group_turns (group_id, status, position, created_at)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_user_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        content TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_structured_memories (
        memory_id TEXT PRIMARY KEY NOT NULL,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('preference', 'decision', 'fact', 'episode')),
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('confirmed', 'superseded', 'revoked')),
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_structured_memories_scope_key
        ON bot_structured_memories (scope, key, updated_at DESC)
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_structured_memories_scope_status
        ON bot_structured_memories (scope, status, updated_at DESC)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_mentions (
        id TEXT PRIMARY KEY NOT NULL,
        origin_thread_id TEXT NOT NULL,
        after_message_id TEXT,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        bot_name TEXT NOT NULL,
        bot_avatar_json TEXT NOT NULL,
        instruction TEXT NOT NULL,
        prompt TEXT NOT NULL,
        context_message_count INTEGER NOT NULL,
        context_truncated INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
        attempt INTEGER NOT NULL CHECK (attempt >= 1),
        dm_thread_id TEXT,
        dm_message_id TEXT NOT NULL UNIQUE,
        dm_run_id TEXT,
        reply_text TEXT,
        error_code TEXT,
        error_reason TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_mentions_by_origin ON bot_mentions (origin_thread_id, created_at)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_user_todos (
        id TEXT PRIMARY KEY NOT NULL,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
        status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'waiting', 'completed', 'cancelled')),
        result_summary TEXT,
        dedupe_key TEXT,
        origin_thread_id TEXT,
        origin_message_id TEXT,
        linked_run_id TEXT,
        linked_task_id TEXT,
        completed_by TEXT CHECK (completed_by IS NULL OR completed_by IN ('bot', 'user')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        CHECK ((status = 'completed') = (completed_at IS NOT NULL))
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_user_todos_by_bot_status
        ON bot_user_todos (bot_id, status, updated_at DESC)
    `;
      yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS bot_user_todos_active_scope_dedupe
        ON bot_user_todos (bot_id, COALESCE(origin_thread_id, ''), dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'in_progress', 'waiting')
    `;
      yield* sql`DROP INDEX IF EXISTS bot_user_todos_active_dedupe`;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_user_todos_completed_by_bot
        ON bot_user_todos (bot_id, completed_at DESC)
        WHERE status = 'completed'
    `;
      const todoColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_user_todos)`;
      if (!todoColumns.some(({ name }) => name === "scope_revision")) {
        yield* sql`ALTER TABLE bot_user_todos ADD COLUMN scope_revision INTEGER NOT NULL DEFAULT 1`;
        yield* sql`ALTER TABLE bot_user_todos ADD COLUMN scope_ready INTEGER NOT NULL DEFAULT 0`;
        yield* sql`ALTER TABLE bot_user_todos ADD COLUMN acceptance TEXT`;
      }
      if (!todoColumns.some(({ name }) => name === "recovery_reason")) {
        yield* sql`ALTER TABLE bot_user_todos ADD COLUMN recovery_reason TEXT`;
      }
      yield* sql`
        CREATE TABLE IF NOT EXISTS bot_todo_scopes (
          todo_id TEXT NOT NULL REFERENCES bot_user_todos(id),
          revision INTEGER NOT NULL,
          criteria_json TEXT NOT NULL,
          finish_run_id TEXT,
          finish_message_id TEXT,
          finish_summary TEXT,
          self_check_excerpt TEXT,
          delivered_message_id TEXT,
          recovery_at TEXT,
          recovery_lease_until TEXT,
          recovery_checks INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (todo_id, revision)
        )
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_scopes_recovery
          ON bot_todo_scopes (recovery_at, todo_id, revision) WHERE recovery_at IS NOT NULL
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_scopes_run
          ON bot_todo_scopes (finish_run_id) WHERE finish_run_id IS NOT NULL
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS bot_todo_links (
          todo_id TEXT NOT NULL REFERENCES bot_user_todos(id),
          revision INTEGER NOT NULL,
          criterion_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          dispatch_key TEXT NOT NULL,
          dispatch_target TEXT,
          linked_task_id TEXT,
          source_run_id TEXT,
          source_message_id TEXT,
          source_sequence INTEGER,
          outcome TEXT,
          receipt_summary TEXT,
          receipt_at TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          attached INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (todo_id, revision, criterion_id, dispatch_key)
        )
      `;
      const todoLinkColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_todo_links)`;
      if (!todoLinkColumns.some(({ name }) => name === "source_message_id")) {
        yield* sql`ALTER TABLE bot_todo_links ADD COLUMN source_message_id TEXT`;
      }
      if (!todoLinkColumns.some(({ name }) => name === "attached")) {
        yield* sql`ALTER TABLE bot_todo_links ADD COLUMN attached INTEGER NOT NULL DEFAULT 1`;
      }
      if (!todoLinkColumns.some(({ name }) => name === "receipt_at")) {
        yield* sql`ALTER TABLE bot_todo_links ADD COLUMN receipt_at TEXT`;
        yield* sql`ALTER TABLE bot_todo_links ADD COLUMN receipt_summary TEXT`;
      }
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_links_by_dispatch
          ON bot_todo_links (bot_id, dispatch_key)
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_links_by_source
          ON bot_todo_links (bot_id, linked_task_id) WHERE active = 1
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_links_by_thread_run
          ON bot_todo_links (linked_task_id, source_run_id, source_message_id)
          WHERE active = 1 AND linked_task_id GLOB 'thread:*'
      `;
      yield* sql`DROP INDEX IF EXISTS bot_todo_links_by_launched_run`;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_links_blocked
          ON bot_todo_links (todo_id, revision, criterion_id)
          WHERE active = 1 AND outcome IN ('failed', 'needs_input', 'cancelled', 'conflict')
      `;
      yield* sql`DROP TRIGGER IF EXISTS bot_todo_apply_receipt`;
      yield* sql`
        CREATE TRIGGER bot_todo_apply_receipt
        AFTER UPDATE OF outcome ON bot_todo_links
        WHEN NEW.receipt_at IS NOT NULL
        BEGIN
          UPDATE bot_user_todos SET
            status = CASE WHEN EXISTS (
              SELECT 1 FROM bot_todo_links l
              JOIN bot_todo_scopes s ON s.todo_id = l.todo_id AND s.revision = l.revision
              WHERE l.todo_id = NEW.todo_id AND l.revision = NEW.revision AND l.active = 1
                AND l.outcome IN ('failed', 'needs_input', 'cancelled', 'conflict')
                AND (s.criteria_json = '[]' OR EXISTS (
                  SELECT 1 FROM json_each(s.criteria_json) c
                  WHERE json_extract(c.value, '$.id') = l.criterion_id
                    AND json_extract(c.value, '$.required') = 1
                ))
            ) THEN 'waiting'
            WHEN status = 'waiting' AND recovery_reason IS NULL THEN 'waiting'
            ELSE 'in_progress' END,
            result_summary = COALESCE(NEW.receipt_summary, result_summary),
            recovery_reason = CASE WHEN EXISTS (
              SELECT 1 FROM bot_todo_links l
              JOIN bot_todo_scopes s ON s.todo_id = l.todo_id AND s.revision = l.revision
              WHERE l.todo_id = NEW.todo_id AND l.revision = NEW.revision AND l.active = 1
                AND l.outcome IN ('failed', 'needs_input', 'cancelled', 'conflict')
                AND (s.criteria_json = '[]' OR EXISTS (
                  SELECT 1 FROM json_each(s.criteria_json) c
                  WHERE json_extract(c.value, '$.id') = l.criterion_id
                    AND json_extract(c.value, '$.required') = 1
                ))
            ) THEN 'result_blocked' ELSE NULL END,
            updated_at = NEW.receipt_at
          WHERE id = NEW.todo_id AND scope_revision = NEW.revision
            AND status IN ('pending', 'in_progress', 'waiting');
        END
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_user_todos_legacy_link
          ON bot_user_todos (bot_id, linked_task_id) WHERE linked_task_id IS NOT NULL
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS bot_todo_evidence (
          todo_id TEXT NOT NULL REFERENCES bot_user_todos(id),
          revision INTEGER NOT NULL,
          criterion_id TEXT NOT NULL,
          dispatch_key TEXT NOT NULL,
          evidence_id TEXT NOT NULL,
          source_version TEXT NOT NULL,
          method TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          expires_at TEXT,
          verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'unknown')),
          revoked_reason TEXT,
          PRIMARY KEY (todo_id, revision, criterion_id, evidence_id)
        )
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_evidence_expiry
          ON bot_todo_evidence (expires_at) WHERE expires_at IS NOT NULL AND revoked_reason IS NULL
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS bot_todo_evidence_by_source
          ON bot_todo_evidence (evidence_id)
      `;
      yield* sql`
        INSERT INTO bot_todo_links (
          todo_id, revision, criterion_id, bot_id, dispatch_key, linked_task_id
        )
        SELECT id, scope_revision, linked_task_id, bot_id, linked_task_id, linked_task_id
        FROM bot_user_todos t
        WHERE t.origin_thread_id IS NOT NULL AND t.linked_task_id IS NOT NULL
          AND t.status IN ('pending', 'in_progress', 'waiting')
          AND NOT EXISTS (SELECT 1 FROM bot_todo_scopes s
            WHERE s.todo_id = t.id AND s.revision = t.scope_revision)
        ON CONFLICT DO NOTHING
      `;
      yield* sql`
        INSERT INTO bot_todo_scopes (todo_id, revision, criteria_json, recovery_at)
        SELECT id, scope_revision, '[]', created_at FROM bot_user_todos
        WHERE origin_thread_id IS NOT NULL AND linked_task_id IS NOT NULL
          AND status IN ('pending', 'in_progress', 'waiting')
        ON CONFLICT (todo_id, revision) DO NOTHING
      `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_board_items (
        id TEXT PRIMARY KEY NOT NULL,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        parent_item_id TEXT REFERENCES bot_board_items(id),
        kind TEXT NOT NULL DEFAULT 'dispatch' CHECK (kind IN ('outcome', 'dispatch')),
        title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 500),
        project_id TEXT,
        branch TEXT,
        lane TEXT NOT NULL DEFAULT 'backlog' CHECK (lane IN ('backlog', 'needs_action', 'in_progress', 'done', 'archived')),
        priority INTEGER NOT NULL DEFAULT 1 CHECK (priority IN (0, 1, 2)),
        blocker_kind TEXT CHECK (blocker_kind IS NULL OR blocker_kind IN ('approval', 'decision', 'error', 'stalled', 'dependency', 'review_rejected')),
        blocker_summary TEXT,
        outcome_summary TEXT,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        steps_json TEXT NOT NULL DEFAULT '[]',
        linked_thread_id TEXT,
        linked_delegated_task_id TEXT,
        linked_run_id TEXT,
        linked_commitment_id TEXT,
        linked_inbox_id TEXT,
        linked_todo_id TEXT,
        dedupe_key TEXT,
        created_by TEXT NOT NULL DEFAULT 'bot' CHECK (created_by IN ('user', 'bot', 'system')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        archived_at TEXT
      )
    `;
      const [boardSchema] = yield* sql<{ sql: string }>`
        SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_board_items'
      `;
      if (boardSchema !== undefined && !boardSchema.sql.includes("'review_rejected'")) {
        yield* sql`ALTER TABLE bot_board_items RENAME TO bot_board_items_legacy`;
        yield* sql`
          CREATE TABLE bot_board_items (
            id TEXT PRIMARY KEY NOT NULL,
            bot_id TEXT NOT NULL REFERENCES bots(id),
            parent_item_id TEXT REFERENCES bot_board_items(id),
            kind TEXT NOT NULL DEFAULT 'dispatch' CHECK (kind IN ('outcome', 'dispatch')),
            title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 500),
            project_id TEXT,
            branch TEXT,
            lane TEXT NOT NULL DEFAULT 'backlog' CHECK (lane IN ('backlog', 'needs_action', 'in_progress', 'done', 'archived')),
            priority INTEGER NOT NULL DEFAULT 1 CHECK (priority IN (0, 1, 2)),
            blocker_kind TEXT CHECK (blocker_kind IS NULL OR blocker_kind IN ('approval', 'decision', 'error', 'stalled', 'dependency', 'review_rejected')),
            blocker_summary TEXT,
            outcome_summary TEXT,
            artifacts_json TEXT NOT NULL DEFAULT '[]',
            steps_json TEXT NOT NULL DEFAULT '[]',
            linked_thread_id TEXT,
            linked_delegated_task_id TEXT,
            linked_run_id TEXT,
            linked_commitment_id TEXT,
            linked_inbox_id TEXT,
            linked_todo_id TEXT,
            dedupe_key TEXT,
            created_by TEXT NOT NULL DEFAULT 'bot' CHECK (created_by IN ('user', 'bot', 'system')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            completed_at TEXT,
            archived_at TEXT
          )
        `;
        const legacyBoardColumns = yield* sql<{ name: string }>`
          PRAGMA table_info(bot_board_items_legacy)
        `;
        const boardNames = sql.csv(legacyBoardColumns.map(({ name }) => sql`${sql(name)}`));
        yield* sql`INSERT INTO bot_board_items (${boardNames}) SELECT ${boardNames} FROM bot_board_items_legacy`;
        yield* sql`DROP TABLE bot_board_items_legacy`;
      }
      yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS bot_board_items_dedupe
        ON bot_board_items (bot_id, dedupe_key) WHERE dedupe_key IS NOT NULL
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_board_items_by_bot_lane
        ON bot_board_items (bot_id, lane, priority ASC, updated_at DESC)
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_board_check_in_candidates
        ON bot_board_items (updated_at DESC, id)
        WHERE lane IN ('needs_action', 'done') AND linked_inbox_id IS NULL
          AND linked_run_id IS NULL AND linked_delegated_task_id IS NULL
          AND linked_commitment_id IS NULL
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_board_items_by_linked_thread
        ON bot_board_items (bot_id, linked_thread_id) WHERE linked_thread_id IS NOT NULL
    `;
    }),
  );
  return sql;
});

const layerFromHome = (baseDir: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(baseDir, { recursive: true });
      return Layer.mergeAll(
        Layer.effect(BotDatabase, make).pipe(
          Layer.provide(NodeSqliteClient.layer({ filename: path.join(baseDir, "bots.sqlite") })),
        ),
        Layer.effect(BotScheduleResults, PubSub.sliding<void>(1)),
        Layer.effect(DelegatedTaskWake, PubSub.sliding<BotId>(16)),
        Layer.effect(BotMailChanges, PubSub.sliding<void>(1)),
        Layer.effect(
          BotUserTodoChanges,
          Effect.gen(function* () {
            const changes = yield* PubSub.sliding<BotId>(32);
            const recoveryWake = yield* PubSub.sliding<void>(1);
            return Object.assign(changes, { recoveryWake });
          }),
        ),
        Layer.effect(BotBoardChanges, PubSub.sliding<BotId>(16)),
        Layer.effect(BotThreadLinkChanges, PubSub.sliding<void>(1)),
      );
    }),
  );

export const layer = Layer.unwrap(
  Effect.map(ServerConfig.ServerConfig, ({ baseDir }) => layerFromHome(baseDir)),
);
