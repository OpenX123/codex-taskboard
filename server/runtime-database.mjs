import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  EXECUTION_STATUSES,
  NON_TERMINAL_EXECUTION_STATUSES,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_SOURCE_STATUSES,
} from "../shared/runtime-domain.mjs";
import { ApiError } from "./database.mjs";

function now() {
  return new Date().toISOString();
}

function parseJson(value, fallback = {}) {
  if (typeof value !== "string") return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function sourceFromRow(row) {
  return {
    id: row.id,
    deviceId: row.device_id,
    hostId: row.host_id,
    kind: row.kind,
    status: row.status,
    instanceId: row.instance_id,
    lastSeenAt: row.last_seen_at,
    updatedAt: row.updated_at,
  };
}

function bindingFromRow(row) {
  return {
    workspaceId: row.workspace_id,
    deviceId: row.device_id,
    // hostId identifies the Taskboard runtime host and remains part of the
    // local binding key. codexHostId identifies the optional Codex project
    // host (for example, an SSH host); the two are intentionally distinct.
    hostId: row.host_id,
    codexProjectId: row.codex_project_id ?? null,
    codexHostId: row.codex_host_id ?? null,
    absolutePath: row.absolute_path,
    repoFingerprint: row.repo_fingerprint,
    version: row.version,
    verifiedAt: row.verified_at,
    updatedAt: row.updated_at,
  };
}

function executionFromRow(row) {
  const migratedStatus = row.status === "starting"
    ? "queued"
    : row.status === "working" || row.status === "waiting"
      ? "running"
      : row.status;
  return {
    id: row.id,
    taskId: row.task_id,
    workspaceId: row.workspace_id,
    deviceId: row.device_id,
    hostId: row.host_id,
    source: row.source,
    sourceInstanceId: row.source_instance_id,
    threadId: row.thread_id,
    runId: row.run_id,
    status: migratedStatus,
    detail: parseJson(row.detail),
    version: row.version,
    startedAt: row.started_at,
    statusChangedAt: row.status_changed_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

function threadLinkFromRow(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    executionId: row.execution_id,
    deviceId: row.device_id,
    hostId: row.host_id,
    provider: row.provider,
    threadId: row.thread_id,
    runId: row.run_id,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function quoteSqlList(values) {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
}

function stableRuntimeId(prefix, ...parts) {
  const hash = createHash("sha256")
    .update(parts.map((part) => String(part)).join("\0"))
    .digest("hex")
    .slice(0, 32);
  return `${prefix}-${hash}`;
}

const LEGACY_EXECUTION_STATUSES = ["starting", "working", "waiting"];
const EXECUTION_STATUS_SQL = quoteSqlList([...EXECUTION_STATUSES, ...LEGACY_EXECUTION_STATUSES]);
const ALL_NON_TERMINAL_EXECUTION_STATUSES = [
  ...NON_TERMINAL_EXECUTION_STATUSES,
  ...LEGACY_EXECUTION_STATUSES,
];
const NON_TERMINAL_EXECUTION_STATUS_SQL = quoteSqlList(ALL_NON_TERMINAL_EXECUTION_STATUSES);
const SOURCE_STATUS_SQL = quoteSqlList(RUNTIME_SOURCE_STATUSES);

export class RuntimeDatabase {
  constructor(filename, { instanceId = randomUUID() } = {}) {
    mkdirSync(path.dirname(filename), { recursive: true });
    this.filename = filename;
    this.instanceId = instanceId;
    this.database = new DatabaseSync(filename);
    this.database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.#migrate();
  }

  #migrate() {
    const timestamp = now();
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS runtime_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        instance_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS source_connections (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (${SOURCE_STATUS_SQL})),
        instance_id TEXT,
        last_seen_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_workspace_bindings (
        workspace_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        codex_project_id TEXT,
        codex_host_id TEXT,
        absolute_path TEXT NOT NULL,
        repo_fingerprint TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        verified_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, device_id, host_id)
      );

      CREATE INDEX IF NOT EXISTS workspace_bindings_device
        ON device_workspace_bindings(device_id, host_id, workspace_id);

      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        workspace_id TEXT,
        device_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_instance_id TEXT,
        thread_id TEXT,
        run_id TEXT,
        status TEXT NOT NULL CHECK (status IN (${EXECUTION_STATUS_SQL})),
        detail TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        started_at TEXT NOT NULL,
        status_changed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS executions_task_started
        ON executions(task_id, started_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS executions_workspace_started
        ON executions(workspace_id, started_at DESC, id DESC);

      CREATE UNIQUE INDEX IF NOT EXISTS executions_one_non_terminal_per_task
        ON executions(task_id)
        WHERE status IN (${NON_TERMINAL_EXECUTION_STATUS_SQL});

      CREATE UNIQUE INDEX IF NOT EXISTS executions_one_active_per_task_v2
        ON executions(task_id)
        WHERE status IN (${NON_TERMINAL_EXECUTION_STATUS_SQL});

      CREATE TABLE IF NOT EXISTS thread_links (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        execution_id TEXT REFERENCES executions(id) ON DELETE SET NULL,
        device_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (device_id, host_id, provider, thread_id)
      );

      CREATE INDEX IF NOT EXISTS thread_links_task_created
        ON thread_links(task_id, created_at, id);

      CREATE TABLE IF NOT EXISTS runtime_idempotency_keys (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      );
    `);
    const bindingColumns = new Set(this.database.prepare(
      "PRAGMA table_info(device_workspace_bindings)",
    ).all().map((column) => column.name));
    if (!bindingColumns.has("codex_project_id")) {
      this.database.exec("ALTER TABLE device_workspace_bindings ADD COLUMN codex_project_id TEXT");
    }
    if (!bindingColumns.has("codex_host_id")) {
      this.database.exec("ALTER TABLE device_workspace_bindings ADD COLUMN codex_host_id TEXT");
    }
    const sourceTableSql = this.database.prepare(`
      SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'source_connections'
    `).get()?.sql ?? "";
    if (!sourceTableSql.includes("'unavailable'")) {
      this.database.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE");
      try {
        this.database.exec(`
          CREATE TABLE source_connections_status_migration (
            id TEXT PRIMARY KEY,
            device_id TEXT NOT NULL,
            host_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN (${SOURCE_STATUS_SQL})),
            instance_id TEXT,
            last_seen_at TEXT,
            version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
            updated_at TEXT NOT NULL
          );
          INSERT INTO source_connections_status_migration
          SELECT * FROM source_connections;
          DROP TABLE source_connections;
          ALTER TABLE source_connections_status_migration RENAME TO source_connections;
        `);
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
        throw error;
      } finally {
        this.database.exec("PRAGMA foreign_keys = ON");
      }
    }
    this.database.prepare(`
      INSERT INTO runtime_meta (singleton, instance_id, revision, started_at, updated_at)
      VALUES (1, ?, 0, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET
        instance_id = excluded.instance_id,
        started_at = excluded.started_at,
        updated_at = excluded.updated_at
    `).run(this.instanceId, timestamp, timestamp);
  }

  close() {
    this.database.close();
  }

  #transaction(callback) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  #bumpRevision(timestamp = now()) {
    this.database.prepare(`
      UPDATE runtime_meta
      SET revision = revision + 1, updated_at = ?
      WHERE singleton = 1
    `).run(timestamp);
    return Number(this.database.prepare(
      "SELECT revision FROM runtime_meta WHERE singleton = 1",
    ).get().revision);
  }

  bumpRevision() {
    return this.#transaction(() => this.#bumpRevision());
  }

  getRevision() {
    return Number(this.database.prepare(
      "SELECT revision FROM runtime_meta WHERE singleton = 1",
    ).get().revision);
  }

  #versionConflict(kind, id, expectedVersion, current) {
    if (!current) {
      throw new ApiError(404, `${kind.toUpperCase()}_NOT_FOUND`, `${kind} '${id}' does not exist`);
    }
    throw new ApiError(409, "VERSION_CONFLICT", `${kind} was changed by another client`, {
      expectedVersion,
      actualVersion: current.version,
    });
  }

  getIdempotency(scope, key) {
    return this.database.prepare(`
      SELECT request_fingerprint, resource_id
      FROM runtime_idempotency_keys
      WHERE scope = ? AND key = ?
    `).get(scope, key) ?? null;
  }

  recordIdempotency(scope, key, requestFingerprint, resourceId) {
    try {
      this.database.prepare(`
        INSERT INTO runtime_idempotency_keys (
          scope, key, request_fingerprint, resource_id, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(scope, key, requestFingerprint, resourceId, now());
    } catch (error) {
      if (!String(error.message).includes("UNIQUE constraint failed")) throw error;
      const existing = this.getIdempotency(scope, key);
      if (existing?.request_fingerprint !== requestFingerprint) {
        throw new ApiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request",
        );
      }
    }
  }

  listSources() {
    return this.database.prepare(`
      SELECT * FROM source_connections ORDER BY kind, device_id, host_id, id
    `).all().map(sourceFromRow);
  }

  getSource(id) {
    const row = this.database.prepare("SELECT * FROM source_connections WHERE id = ?").get(id);
    return row ? sourceFromRow(row) : null;
  }

  upsertSource(input) {
    return this.#transaction(() => {
      const timestamp = now();
      const lastSeenAt = input.lastSeenAt === undefined
        ? (input.status === "live" ? timestamp : null)
        : input.lastSeenAt;
      this.database.prepare(`
        INSERT INTO source_connections (
          id, device_id, host_id, kind, status, instance_id, last_seen_at, version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(id) DO UPDATE SET
          device_id = excluded.device_id,
          host_id = excluded.host_id,
          kind = excluded.kind,
          status = excluded.status,
          instance_id = excluded.instance_id,
          last_seen_at = COALESCE(excluded.last_seen_at, source_connections.last_seen_at),
          version = source_connections.version + 1,
          updated_at = excluded.updated_at
      `).run(
        input.id,
        input.deviceId,
        input.hostId,
        input.kind,
        input.status,
        input.instanceId ?? null,
        lastSeenAt,
        timestamp,
      );
      return { source: this.getSource(input.id), revision: this.#bumpRevision(timestamp) };
    });
  }

  listBindings(filters = {}) {
    const where = [];
    const values = [];
    for (const [field, column] of [
      ["workspaceId", "workspace_id"],
      ["deviceId", "device_id"],
      ["hostId", "host_id"],
    ]) {
      if (filters[field] !== undefined) {
        where.push(`${column} = ?`);
        values.push(filters[field]);
      }
    }
    return this.database.prepare(`
      SELECT * FROM device_workspace_bindings
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY workspace_id, device_id, host_id
    `).all(...values).map(bindingFromRow);
  }

  getBinding(workspaceId, deviceId, hostId) {
    const row = this.database.prepare(`
      SELECT * FROM device_workspace_bindings
      WHERE workspace_id = ? AND device_id = ? AND host_id = ?
    `).get(workspaceId, deviceId, hostId);
    return row ? bindingFromRow(row) : null;
  }

  putBinding(input, expectedVersion) {
    return this.#transaction(() => {
      const current = this.getBinding(input.workspaceId, input.deviceId, input.hostId);
      if (!current) {
        if (expectedVersion !== 0) {
          this.#versionConflict("binding", input.workspaceId, expectedVersion, null);
        }
        const timestamp = now();
        this.database.prepare(`
          INSERT INTO device_workspace_bindings (
            workspace_id, device_id, host_id, codex_project_id, codex_host_id,
            absolute_path, repo_fingerprint,
            version, verified_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(
          input.workspaceId,
          input.deviceId,
          input.hostId,
          input.codexProjectId ?? null,
          input.codexHostId ?? null,
          input.absolutePath,
          input.repoFingerprint ?? null,
          input.verifiedAt ?? null,
          timestamp,
        );
        return {
          binding: this.getBinding(input.workspaceId, input.deviceId, input.hostId),
          revision: this.#bumpRevision(timestamp),
          created: true,
        };
      }
      if (current.version !== expectedVersion) {
        this.#versionConflict("binding", input.workspaceId, expectedVersion, current);
      }
      const timestamp = now();
      const result = this.database.prepare(`
        UPDATE device_workspace_bindings
        SET codex_project_id = ?, codex_host_id = ?, absolute_path = ?,
          repo_fingerprint = ?, verified_at = ?,
          version = version + 1, updated_at = ?
        WHERE workspace_id = ? AND device_id = ? AND host_id = ? AND version = ?
      `).run(
        input.codexProjectId ?? null,
        input.codexHostId ?? null,
        input.absolutePath,
        input.repoFingerprint ?? null,
        input.verifiedAt ?? null,
        timestamp,
        input.workspaceId,
        input.deviceId,
        input.hostId,
        expectedVersion,
      );
      if (result.changes !== 1) {
        this.#versionConflict(
          "binding",
          input.workspaceId,
          expectedVersion,
          this.getBinding(input.workspaceId, input.deviceId, input.hostId),
        );
      }
      return {
        binding: this.getBinding(input.workspaceId, input.deviceId, input.hostId),
        revision: this.#bumpRevision(timestamp),
        created: false,
      };
    });
  }

  importLegacyState(plan, { deviceId, hostId }) {
    return this.#transaction(() => {
      const timestamp = now();
      let bindingsCreated = 0;
      let executionsCreated = 0;
      let threadLinksCreated = 0;
      const insertBinding = this.database.prepare(`
        INSERT INTO device_workspace_bindings (
          workspace_id, device_id, host_id, absolute_path, repo_fingerprint,
          version, verified_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, 1, NULL, ?)
        ON CONFLICT(workspace_id, device_id, host_id) DO NOTHING
      `);
      for (const binding of plan.bindings ?? []) {
        const result = insertBinding.run(
          binding.workspaceId,
          deviceId,
          hostId,
          binding.absolutePath,
          binding.observedAt ?? timestamp,
        );
        bindingsCreated += Number(result.changes);
      }

      const insertExecution = this.database.prepare(`
        INSERT OR IGNORE INTO executions (
          id, task_id, workspace_id, device_id, host_id, source, source_instance_id,
          thread_id, run_id, status, detail, version, started_at, status_changed_at,
          updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, 'manual', 'legacy-migration', ?, NULL, 'unknown', ?, 1, ?, ?, ?, NULL)
      `);
      const insertThreadLink = this.database.prepare(`
        INSERT OR IGNORE INTO thread_links (
          id, task_id, execution_id, device_id, host_id, provider, thread_id,
          run_id, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'codex', ?, NULL, 1, ?, ?)
      `);
      for (const task of plan.tasks ?? []) {
        const executionId = stableRuntimeId(
          "legacy-execution",
          deviceId,
          hostId,
          task.taskId,
        );
        const primaryThread = task.threads?.[0] ?? null;
        const observedAt = task.observedAt ?? primaryThread?.observedAt ?? timestamp;
        const executionResult = insertExecution.run(
          executionId,
          task.taskId,
          task.workspaceId ?? null,
          deviceId,
          hostId,
          primaryThread?.threadId ?? null,
          JSON.stringify({
            origin: "legacy-business-v1",
            confidence: "unknown",
            inferredFromTaskStatus: false,
          }),
          observedAt,
          observedAt,
          observedAt,
        );
        executionsCreated += Number(executionResult.changes);
        const execution = this.getExecution(executionId);
        const linkedExecutionId = execution
          && execution.taskId === task.taskId
          && execution.deviceId === deviceId
          && execution.hostId === hostId
          ? execution.id
          : null;
        for (const thread of task.threads ?? []) {
          const linkId = stableRuntimeId(
            "legacy-thread-link",
            deviceId,
            hostId,
            task.taskId,
            thread.threadId,
          );
          const threadObservedAt = thread.observedAt ?? observedAt;
          const linkResult = insertThreadLink.run(
            linkId,
            task.taskId,
            linkedExecutionId,
            deviceId,
            hostId,
            thread.threadId,
            threadObservedAt,
            threadObservedAt,
          );
          threadLinksCreated += Number(linkResult.changes);
        }
      }

      const changes = bindingsCreated + executionsCreated + threadLinksCreated;
      return {
        bindingsCreated,
        executionsCreated,
        threadLinksCreated,
        revision: changes > 0 ? this.#bumpRevision(timestamp) : this.getRevision(),
      };
    });
  }

  listExecutions(filters = {}) {
    const where = [];
    const values = [];
    for (const [field, column] of [
      ["taskId", "task_id"],
      ["workspaceId", "workspace_id"],
      ["status", "status"],
    ]) {
      if (filters[field] !== undefined) {
        where.push(`${column} = ?`);
        values.push(filters[field]);
      }
    }
    return this.database.prepare(`
      SELECT * FROM executions
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY started_at DESC, id DESC
    `).all(...values).map(executionFromRow);
  }

  getExecution(id) {
    const row = this.database.prepare("SELECT * FROM executions WHERE id = ?").get(id);
    return row ? executionFromRow(row) : null;
  }

  getActiveExecutionForTask(taskId) {
    const placeholders = ALL_NON_TERMINAL_EXECUTION_STATUSES.map(() => "?").join(", ");
    const row = this.database.prepare(`
      SELECT * FROM executions
      WHERE task_id = ? AND status IN (${placeholders})
      ORDER BY started_at DESC, id DESC
      LIMIT 1
    `).get(taskId, ...ALL_NON_TERMINAL_EXECUTION_STATUSES);
    return row ? executionFromRow(row) : null;
  }

  createExecution(input) {
    return this.#transaction(() => {
      const timestamp = input.startedAt ?? now();
      const id = input.id ?? randomUUID();
      try {
        this.database.prepare(`
          INSERT INTO executions (
            id, task_id, workspace_id, device_id, host_id, source, source_instance_id,
            thread_id, run_id, status, detail, version, started_at, status_changed_at,
            updated_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        `).run(
          id,
          input.taskId,
          input.workspaceId ?? null,
          input.deviceId,
          input.hostId,
          input.source,
          input.sourceInstanceId ?? null,
          input.threadId ?? null,
          input.runId ?? null,
          input.status,
          JSON.stringify(input.detail ?? {}),
          timestamp,
          timestamp,
          timestamp,
          NON_TERMINAL_EXECUTION_STATUSES.includes(input.status)
            ? null
            : (input.finishedAt ?? timestamp),
        );
      } catch (error) {
        if (!String(error.message).includes("UNIQUE constraint failed")) throw error;
        if (this.getExecution(id)) {
          throw new ApiError(409, "EXECUTION_EXISTS", `Execution '${id}' already exists`);
        }
        const active = this.getActiveExecutionForTask(input.taskId);
        if (active) {
          throw new ApiError(
            409,
            "EXECUTION_ACTIVE",
            `Task '${input.taskId}' already has a non-terminal execution`,
            { executionId: active.id, status: active.status },
          );
        }
        throw error;
      }
      return { execution: this.getExecution(id), revision: this.#bumpRevision(timestamp) };
    });
  }

  updateExecution(id, expectedVersion, changes) {
    return this.#transaction(() => {
      const current = this.getExecution(id);
      if (!current || current.version !== expectedVersion) {
        this.#versionConflict("execution", id, expectedVersion, current);
      }
      const assignments = [];
      const values = [];
      const columns = {
        workspaceId: "workspace_id",
        sourceInstanceId: "source_instance_id",
        threadId: "thread_id",
        runId: "run_id",
      };
      for (const [field, column] of Object.entries(columns)) {
        if (Object.hasOwn(changes, field)) {
          assignments.push(`${column} = ?`);
          values.push(changes[field]);
        }
      }
      if (Object.hasOwn(changes, "detail")) {
        assignments.push("detail = ?");
        values.push(JSON.stringify(changes.detail));
      }
      const timestamp = now();
      if (Object.hasOwn(changes, "status")) {
        assignments.push("status = ?", "status_changed_at = ?", "finished_at = ?");
        values.push(
          changes.status,
          timestamp,
          NON_TERMINAL_EXECUTION_STATUSES.includes(changes.status)
            ? null
            : (changes.finishedAt ?? timestamp),
        );
      }
      assignments.push("version = version + 1", "updated_at = ?");
      values.push(timestamp, id, expectedVersion);
      try {
        const result = this.database.prepare(`
          UPDATE executions
          SET ${assignments.join(", ")}
          WHERE id = ? AND version = ?
        `).run(...values);
        if (result.changes !== 1) {
          this.#versionConflict("execution", id, expectedVersion, this.getExecution(id));
        }
      } catch (error) {
        if (!String(error.message).includes("UNIQUE constraint failed")) throw error;
        const active = this.getActiveExecutionForTask(current.taskId);
        throw new ApiError(
          409,
          "EXECUTION_ACTIVE",
          `Task '${current.taskId}' already has a non-terminal execution`,
          active ? { executionId: active.id, status: active.status } : undefined,
        );
      }
      return { execution: this.getExecution(id), revision: this.#bumpRevision(timestamp) };
    });
  }

  markSourceExecutionsUnknown(source, sourceInstanceId = undefined) {
    return this.#transaction(() => {
      const timestamp = now();
      const placeholders = NON_TERMINAL_EXECUTION_STATUSES
        .filter((status) => status !== "unknown")
        .map(() => "?")
        .join(", ");
      const activeStatuses = NON_TERMINAL_EXECUTION_STATUSES.filter((status) => status !== "unknown");
      const values = [timestamp, timestamp, source, ...activeStatuses];
      const instanceClause = sourceInstanceId === undefined ? "" : " AND source_instance_id = ?";
      if (sourceInstanceId !== undefined) values.push(sourceInstanceId);
      const result = this.database.prepare(`
        UPDATE executions
        SET status = 'unknown', status_changed_at = ?, updated_at = ?, version = version + 1
        WHERE source = ? AND status IN (${placeholders})${instanceClause}
      `).run(...values);
      if (result.changes === 0) return { executions: [], revision: this.getRevision() };
      const revision = this.#bumpRevision(timestamp);
      return {
        executions: this.listExecutions().filter((execution) => (
          execution.source === source
          && execution.status === "unknown"
          && (sourceInstanceId === undefined || execution.sourceInstanceId === sourceInstanceId)
        )),
        revision,
      };
    });
  }

  listThreadLinks(filters = {}) {
    const where = [];
    const values = [];
    for (const [field, column] of [
      ["taskId", "task_id"],
      ["executionId", "execution_id"],
      ["provider", "provider"],
      ["threadId", "thread_id"],
      ["deviceId", "device_id"],
      ["hostId", "host_id"],
    ]) {
      if (filters[field] !== undefined) {
        where.push(`${column} = ?`);
        values.push(filters[field]);
      }
    }
    return this.database.prepare(`
      SELECT * FROM thread_links
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at, id
    `).all(...values).map(threadLinkFromRow);
  }

  getThreadLink(id) {
    const row = this.database.prepare("SELECT * FROM thread_links WHERE id = ?").get(id);
    return row ? threadLinkFromRow(row) : null;
  }

  findThreadLink({ deviceId, hostId, provider, threadId }) {
    const row = this.database.prepare(`
      SELECT * FROM thread_links
      WHERE device_id = ? AND host_id = ? AND provider = ? AND thread_id = ?
    `).get(deviceId, hostId, provider, threadId);
    return row ? threadLinkFromRow(row) : null;
  }

  createThreadLink(input) {
    return this.#transaction(() => {
      if (input.executionId && !this.getExecution(input.executionId)) {
        throw new ApiError(
          404,
          "EXECUTION_NOT_FOUND",
          `Execution '${input.executionId}' does not exist`,
        );
      }
      const id = input.id ?? randomUUID();
      const timestamp = now();
      try {
        this.database.prepare(`
          INSERT INTO thread_links (
            id, task_id, execution_id, device_id, host_id, provider, thread_id,
            run_id, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(
          id,
          input.taskId,
          input.executionId ?? null,
          input.deviceId,
          input.hostId,
          input.provider,
          input.threadId,
          input.runId ?? null,
          timestamp,
          timestamp,
        );
      } catch (error) {
        if (!String(error.message).includes("UNIQUE constraint failed")) throw error;
        const existing = this.getThreadLink(id) ?? this.findThreadLink(input);
        throw new ApiError(
          409,
          "THREAD_LINK_EXISTS",
          "This Codex thread is already linked",
          existing ? { threadLinkId: existing.id, taskId: existing.taskId } : undefined,
        );
      }
      return { threadLink: this.getThreadLink(id), revision: this.#bumpRevision(timestamp) };
    });
  }

  getSnapshot() {
    this.database.exec("BEGIN");
    try {
      const meta = this.database.prepare(`
        SELECT instance_id, revision FROM runtime_meta WHERE singleton = 1
      `).get();
      const snapshot = {
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        instanceId: meta.instance_id,
        revision: Number(meta.revision),
        generatedAt: now(),
        sources: this.listSources(),
        bindings: this.listBindings(),
        executions: this.listExecutions(),
        threadLinks: this.listThreadLinks(),
      };
      this.database.exec("COMMIT");
      return snapshot;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}
