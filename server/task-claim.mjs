import { randomUUID } from "node:crypto";

import { NON_TERMINAL_EXECUTION_STATUSES } from "../shared/runtime-domain.mjs";
import { ApiError } from "./database.mjs";

const COMPATIBLE_NON_TERMINAL_EXECUTION_STATUSES = [
  ...NON_TERMINAL_EXECUTION_STATUSES,
  "starting",
  "working",
  "waiting",
];

function now() {
  return new Date().toISOString();
}

function sqlPlaceholders(values) {
  return values.map(() => "?").join(", ");
}

export class TaskClaimCoordinator {
  constructor({ database, runtimeDatabase }) {
    this.database = database;
    this.runtimeDatabase = runtimeDatabase;
    this.connection = database.database;
    this.connection.prepare("ATTACH DATABASE ? AS runtime_claim").run(runtimeDatabase.filename);
  }

  claim({
    taskId,
    expectedVersion,
    executionId,
    execution,
    actor,
    idempotency,
  }) {
    this.connection.exec("BEGIN IMMEDIATE");
    try {
      const existingKey = this.connection.prepare(`
        SELECT request_fingerprint, resource_id
        FROM runtime_claim.runtime_idempotency_keys
        WHERE scope = ? AND key = ?
      `).get(idempotency.scope, idempotency.key);
      if (existingKey) {
        if (existingKey.request_fingerprint !== idempotency.requestFingerprint) {
          throw new ApiError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used with a different request",
          );
        }
        const existingExecution = this.runtimeDatabase.getExecution(existingKey.resource_id);
        if (!existingExecution) {
          throw new ApiError(
            409,
            "IDEMPOTENCY_RESOURCE_MISSING",
            "The execution recorded for this Idempotency-Key is unavailable",
          );
        }
        this.connection.exec("COMMIT");
        return {
          task: this.database.getTask(existingExecution.taskId),
          execution: existingExecution,
          revision: this.runtimeDatabase.getRevision(),
          replayed: true,
        };
      }

      const taskRow = this.connection.prepare(`
        SELECT * FROM tasks WHERE id = ? OR identifier = ?
      `).get(taskId, taskId);
      if (!taskRow) {
        throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
      }
      if (taskRow.version !== expectedVersion) {
        throw new ApiError(409, "VERSION_CONFLICT", "Task was changed by another client", {
          expectedVersion,
          actualVersion: taskRow.version,
        });
      }
      const active = this.connection.prepare(`
        SELECT id, status
        FROM runtime_claim.executions
        WHERE task_id = ? AND status IN (${sqlPlaceholders(COMPATIBLE_NON_TERMINAL_EXECUTION_STATUSES)})
        ORDER BY started_at DESC, id DESC
        LIMIT 1
      `).get(taskRow.id, ...COMPATIBLE_NON_TERMINAL_EXECUTION_STATUSES);
      if (active) {
        throw new ApiError(
          409,
          "EXECUTION_ACTIVE",
          `Task '${taskRow.id}' already has a non-terminal execution`,
          { executionId: active.id, status: active.status },
        );
      }
      if (taskRow.status !== "todo") {
        throw new ApiError(
          409,
          "TASK_NOT_CLAIMABLE",
          "Only a todo task can be claimed",
          { actualStatus: taskRow.status },
        );
      }

      const timestamp = now();
      const placement = this.connection.prepare(`
        SELECT MIN(sort_order) AS minimum
        FROM tasks
        WHERE project_id = ? AND status = 'in_progress' AND archived_at IS NULL AND id != ?
      `).get(taskRow.project_id, taskRow.id);
      const sortOrder = placement.minimum === null ? 1000 : placement.minimum - 1000;
      const updated = this.connection.prepare(`
        UPDATE tasks
        SET status = 'in_progress', sort_order = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ? AND status = 'todo'
      `).run(sortOrder, timestamp, taskRow.id, expectedVersion);
      if (updated.changes !== 1) {
        const latest = this.connection.prepare("SELECT version FROM tasks WHERE id = ?").get(taskRow.id);
        throw new ApiError(409, "VERSION_CONFLICT", "Task was changed by another client", {
          expectedVersion,
          actualVersion: latest?.version ?? expectedVersion,
        });
      }
      this.connection.prepare(`
        INSERT INTO task_activities (
          id, task_id, actor_type, actor_id, actor_name, actor_avatar_url, changes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        taskRow.id,
        actor.type,
        actor.id,
        actor.name,
        actor.avatarUrl,
        JSON.stringify([{ field: "status", before: "todo", after: "in_progress" }]),
        timestamp,
      );

      this.connection.prepare(`
        INSERT INTO runtime_claim.executions (
          id, task_id, workspace_id, device_id, host_id, source, source_instance_id,
          thread_id, run_id, status, detail, version, started_at, status_changed_at,
          updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, 1, ?, ?, ?, NULL)
      `).run(
        executionId,
        taskRow.id,
        execution.workspaceId ?? null,
        execution.deviceId,
        execution.hostId,
        execution.source,
        execution.sourceInstanceId ?? null,
        execution.threadId ?? null,
        execution.runId ?? null,
        JSON.stringify(execution.detail ?? {}),
        timestamp,
        timestamp,
        timestamp,
      );

      let threadLinkId = null;
      if (execution.threadId) {
        threadLinkId = randomUUID();
        this.connection.prepare(`
          INSERT INTO runtime_claim.thread_links (
            id, task_id, execution_id, device_id, host_id, provider, thread_id,
            run_id, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'codex', ?, ?, 1, ?, ?)
        `).run(
          threadLinkId,
          taskRow.id,
          executionId,
          execution.deviceId,
          execution.hostId,
          execution.threadId,
          execution.runId ?? null,
          timestamp,
          timestamp,
        );
      }

      this.connection.prepare(`
        INSERT INTO runtime_claim.runtime_idempotency_keys (
          scope, key, request_fingerprint, resource_id, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(
        idempotency.scope,
        idempotency.key,
        idempotency.requestFingerprint,
        executionId,
        timestamp,
      );
      this.connection.prepare(`
        UPDATE runtime_claim.runtime_meta
        SET revision = revision + 1, updated_at = ?
        WHERE singleton = 1
      `).run(timestamp);
      const revision = Number(this.connection.prepare(`
        SELECT revision FROM runtime_claim.runtime_meta WHERE singleton = 1
      `).get().revision);
      this.connection.exec("COMMIT");
      return {
        task: this.database.getTask(taskRow.id),
        execution: this.runtimeDatabase.getExecution(executionId),
        threadLink: threadLinkId ? this.runtimeDatabase.getThreadLink(threadLinkId) : null,
        revision,
        replayed: false,
      };
    } catch (error) {
      this.connection.exec("ROLLBACK");
      if (
        String(error.message).includes("UNIQUE constraint failed: executions.task_id")
        || String(error.message).includes("UNIQUE constraint failed: runtime_claim.executions.task_id")
      ) {
        const active = this.runtimeDatabase.getActiveExecutionForTask(taskId);
        throw new ApiError(
          409,
          "EXECUTION_ACTIVE",
          `Task '${taskId}' already has a non-terminal execution`,
          active ? { executionId: active.id, status: active.status } : undefined,
        );
      }
      if (String(error.message).includes("thread_links.device_id")) {
        throw new ApiError(409, "THREAD_LINK_EXISTS", "This Codex thread is already linked");
      }
      throw error;
    }
  }
}
