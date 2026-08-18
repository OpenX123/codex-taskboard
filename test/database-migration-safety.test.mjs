import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { TaskboardDatabase } from "../server/database.mjs";

function createLegacyDatabase(filename) {
  const database = new DatabaseSync(filename);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;

    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      next_task_number INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      identifier TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'done')),
      priority TEXT NOT NULL,
      labels TEXT NOT NULL DEFAULT '[]',
      sort_order REAL NOT NULL,
      linked_thread_id TEXT,
      creator_type TEXT NOT NULL,
      creator_id TEXT NOT NULL,
      creator_name TEXT NOT NULL,
      creator_avatar_url TEXT,
      assignee_type TEXT NOT NULL,
      assignee_id TEXT NOT NULL,
      assignee_name TEXT NOT NULL,
      assignee_avatar_url TEXT,
      workflow_id TEXT,
      git_branch TEXT,
      worktree_path TEXT,
      worktree_branch TEXT,
      due_date TEXT,
      recurrence_interval INTEGER,
      recurrence_unit TEXT,
      external_source TEXT,
      external_origin TEXT,
      external_id TEXT,
      external_key TEXT,
      external_url TEXT,
      archived_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    INSERT INTO projects VALUES (
      'local', 'Local', 2, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'
    );
    INSERT INTO tasks (
      id, identifier, project_id, title, description, status, priority, labels, sort_order,
      linked_thread_id,
      creator_type, creator_id, creator_name, creator_avatar_url,
      assignee_type, assignee_id, assignee_name, assignee_avatar_url, workflow_id,
      git_branch, worktree_path, worktree_branch, due_date, recurrence_interval, recurrence_unit,
      external_source, external_origin, external_id, external_key, external_url,
      archived_at, version, created_at, updated_at
    ) VALUES (
      'legacy-task', 'LOCAL-1', 'local', 'Legacy task', '', 'todo', 'none', '[]', 1000,
      'legacy-thread',
      'agent', 'legacy-agent', 'Legacy Agent', NULL,
      'user', 'legacy-user', 'Legacy User', NULL, 'legacy-workflow',
      NULL, NULL, NULL, NULL, NULL, NULL,
      'jira', 'legacy-origin', 'legacy-external-id', 'LEGACY-1', 'https://example.invalid/LEGACY-1',
      NULL, 1,
      '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'
    );
  `);
  return database;
}

test("existing WAL databases are backed up and verified before the v2 migration", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "taskboard-migration-backup-"));
  const filename = path.join(directory, "taskboard.sqlite");
  const writer = createLegacyDatabase(filename);
  let database;
  try {
    database = new TaskboardDatabase(filename);

    assert.equal(database.database.prepare("PRAGMA user_version").get().user_version, 2);
    assert.ok(database.migrationBackupPath);
    assert.equal(path.dirname(database.migrationBackupPath), `${filename}.backups`);
    if (process.platform !== "win32") {
      assert.equal(statSync(database.migrationBackupPath).mode & 0o777, 0o600);
      assert.equal(statSync(`${filename}.backups`).mode & 0o777, 0o700);
    }

    const backup = new DatabaseSync(database.migrationBackupPath, { readOnly: true });
    try {
      assert.deepEqual(
        backup.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check),
        ["ok"],
      );
      assert.equal(backup.prepare("PRAGMA user_version").get().user_version, 0);
      assert.equal(
        backup.prepare("SELECT linked_thread_id FROM tasks WHERE id = 'legacy-task'").get()
          .linked_thread_id,
        "legacy-thread",
      );
      assert.equal(
        backup.prepare("PRAGMA table_info(tasks)").all()
          .some((column) => column.name === "thread_id"),
        false,
      );
    } finally {
      backup.close();
    }

    const migratedTask = database.database.prepare(`
      SELECT
        thread_id, linked_thread_id, creator_id, assignee_id, workflow_id,
        external_origin, external_id
      FROM tasks
      WHERE id = 'legacy-task'
    `).get();
    assert.equal(migratedTask.thread_id, "legacy-thread");
    assert.equal(migratedTask.linked_thread_id, "legacy-thread");
    assert.equal(migratedTask.creator_id, "legacy-agent");
    assert.equal(migratedTask.assignee_id, "legacy-user");
    assert.equal(migratedTask.workflow_id, "legacy-workflow");
    assert.equal(migratedTask.external_origin, "legacy-origin");
    assert.equal(migratedTask.external_id, "legacy-external-id");
    assert.equal(
      database.database.prepare(`
        SELECT linked_thread_id FROM tasks_legacy_pre_v2 WHERE id = 'legacy-task'
      `).get().linked_thread_id,
      "legacy-thread",
    );
    assert.throws(
      () => database.database.exec("UPDATE tasks_legacy_pre_v2 SET title = 'changed'"),
      /read-only migration snapshot/,
    );

    database.close();
    database = null;
    writer.close();

    const backupsBeforeReopen = readdirSync(`${filename}.backups`);
    const reopened = new TaskboardDatabase(filename);
    try {
      assert.equal(reopened.migrationBackupPath, null);
      assert.deepEqual(readdirSync(`${filename}.backups`), backupsBeforeReopen);
    } finally {
      reopened.close();
    }
  } finally {
    database?.close();
    try {
      writer.close();
    } catch {
      // The success path already closed this connection.
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("migration aborts before changing the source when a verified backup cannot be created", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "taskboard-migration-failure-"));
  const filename = path.join(directory, "taskboard.sqlite");
  const legacy = createLegacyDatabase(filename);
  legacy.close();
  writeFileSync(`${filename}.backups`, "not a directory", { mode: 0o600 });
  try {
    assert.throws(
      () => new TaskboardDatabase(filename),
      /Could not create and verify the required pre-migration backup.*database was not migrated/,
    );

    const unchanged = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(unchanged.prepare("PRAGMA user_version").get().user_version, 0);
      assert.equal(
        unchanged.prepare("PRAGMA table_info(tasks)").all()
          .some((column) => column.name === "thread_id"),
        false,
      );
      assert.equal(
        unchanged.prepare(`
          SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'logical_workspaces'
        `).get(),
        undefined,
      );
    } finally {
      unchanged.close();
    }
  } finally {
    chmodSync(`${filename}.backups`, 0o600);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a verified backup remains recoverable when the later schema migration fails", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "taskboard-migration-recovery-"));
  const filename = path.join(directory, "taskboard.sqlite");
  const malformed = createLegacyDatabase(filename);
  malformed.exec("CREATE TABLE comments (id TEXT PRIMARY KEY)");
  malformed.close();
  try {
    assert.throws(
      () => new TaskboardDatabase(filename),
      /Taskboard database migration failed.*verified pre-migration backup is preserved/,
    );

    const backupNames = readdirSync(`${filename}.backups`);
    assert.equal(backupNames.length, 1);
    const backupPath = path.join(`${filename}.backups`, backupNames[0]);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      assert.deepEqual(
        backup.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check),
        ["ok"],
      );
      assert.equal(backup.prepare("SELECT count(*) AS count FROM tasks").get().count, 1);
      assert.deepEqual(
        backup.prepare("PRAGMA table_info(comments)").all().map((column) => column.name),
        ["id"],
      );
    } finally {
      backup.close();
    }

    const source = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(source.prepare("PRAGMA user_version").get().user_version, 0);
    } finally {
      source.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
