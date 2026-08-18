import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";

import { createTaskboardServer } from "../server/app.mjs";
import { TaskboardDatabase } from "../server/database.mjs";
import { RuntimeDatabase } from "../server/runtime-database.mjs";

const OWNER_TOKEN = "9".repeat(64);
const temporaryDirectories = [];
const runningServers = [];

afterEach(async () => {
  while (runningServers.length > 0) await runningServers.pop().close();
  while (temporaryDirectories.length > 0) {
    await rm(temporaryDirectories.pop(), { recursive: true, force: true });
  }
});

async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-legacy-runtime-"));
  temporaryDirectories.push(directory);
  return directory;
}

function createLegacyBusinessDatabase(filename) {
  const database = new DatabaseSync(filename);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;

    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      workspace_path TEXT,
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
      thread_id TEXT,
      thread_workspace_path TEXT,
      git_branch TEXT,
      worktree_path TEXT,
      worktree_branch TEXT,
      due_date TEXT,
      recurrence_interval INTEGER,
      recurrence_unit TEXT,
      archived_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE comments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      thread_id TEXT,
      thread_workspace_path TEXT,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE attachments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE task_activities (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent')),
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_avatar_url TEXT,
      changes TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE task_threads (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, thread_id)
    );

    INSERT INTO projects VALUES (
      'local', 'Legacy Local', '/Users/legacy/repo', 2,
      '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'
    );
    INSERT INTO projects VALUES (
      'alpha', 'Alpha', '/Volumes/alpha', 1,
      '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:01.000Z'
    );
    INSERT INTO tasks (
      id, identifier, project_id, title, description, status, priority, labels,
      sort_order, thread_id, thread_workspace_path, git_branch, worktree_path,
      worktree_branch, due_date, recurrence_interval, recurrence_unit, archived_at,
      version, created_at, updated_at
    ) VALUES (
      'legacy-task', 'LOCAL-1', 'local', 'Legacy task', '', 'todo', 'none', '[]',
      1000, 'legacy-task-thread', '/Users/legacy/repo/.worktrees/legacy', NULL,
      '/Users/legacy/repo/.worktrees/legacy', 'legacy-branch', NULL, NULL, NULL, NULL,
      7, '2026-08-01T00:01:00.000Z', '2026-08-01T00:02:00.000Z'
    );
    INSERT INTO comments (
      id, task_id, body, thread_id, thread_workspace_path, author_id, author_name,
      version, created_at, updated_at
    ) VALUES (
      'legacy-comment', 'legacy-task', 'Legacy comment', 'legacy-comment-thread',
      '/Users/legacy/repo/.codex/comment', 'local', 'Local user', 1,
      '2026-08-01T00:03:00.000Z', '2026-08-01T00:03:00.000Z'
    );
    INSERT INTO task_threads VALUES (
      'legacy-task', 'legacy-aggregate-thread', '2026-08-01T00:04:00.000Z'
    );
    INSERT INTO task_activities VALUES (
      'legacy-activity', 'legacy-task', 'user', 'legacy-user', 'Legacy user', NULL,
      '[{"field":"status","from":"backlog","to":"todo"}]',
      '2026-08-01T00:05:00.000Z'
    );
  `);
  database.close();
}

async function startServer(directory) {
  const app = createTaskboardServer({
    dataDirectory: directory,
    ownerToken: OWNER_TOKEN,
    runtimeDescriptorPath: false,
    deviceId: "device-m2",
    hostId: "host-m2",
    appServerObserverEnabled: false,
  });
  const address = await app.listen({ port: 0 });
  runningServers.push(app);
  return { app, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function request(baseUrl, pathname) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  return { response, body: await response.json() };
}

test("new projects create their deterministic default logical workspace atomically", async () => {
  const directory = await temporaryDirectory();
  const filename = path.join(directory, "taskboard.sqlite");
  const database = new TaskboardDatabase(filename);
  try {
    database.database.exec(`
      CREATE TRIGGER reject_atomic_default_workspace
      BEFORE INSERT ON logical_workspaces
      WHEN NEW.project_id = 'temp-atomic-default'
      BEGIN
        SELECT RAISE(ABORT, 'intentional default workspace failure');
      END;
    `);
    assert.throws(
      () => database.createProject({
        id: "temp-atomic-default",
        name: "Atomic default",
        workspacePath: null,
      }),
      /intentional default workspace failure/,
    );
    assert.equal(database.getProject("temp-atomic-default"), null);
    database.database.exec("DROP TRIGGER reject_atomic_default_workspace");

    database.createProject({
      id: "temp-atomic-default",
      name: "Atomic default",
      workspacePath: null,
    });
    const first = database.listLogicalWorkspaces({ projectId: "temp-atomic-default" });
    assert.equal(first.length, 1);
    assert.equal(first[0].kind, "folder");
    assert.equal(Object.hasOwn(first[0], "absolutePath"), false);
    const workspaceId = first[0].id;
    database.close();

    const reopened = new TaskboardDatabase(filename);
    try {
      assert.deepEqual(
        reopened.listLogicalWorkspaces({ projectId: "temp-atomic-default" }).map(({ id }) => id),
        [workspaceId],
      );
    } finally {
      reopened.close();
    }
  } catch (error) {
    try {
      database.close();
    } catch {
      // The happy path closes before reopening.
    }
    throw error;
  }
});

test("legacy paths and threads migrate once into device runtime state without changing tasks", async () => {
  const directory = await temporaryDirectory();
  createLegacyBusinessDatabase(path.join(directory, "taskboard.sqlite"));

  const firstServer = await startServer(directory);
  const businessTask = firstServer.app.database.database.prepare(`
    SELECT status, version, worktree_path, thread_workspace_path
    FROM tasks WHERE id = 'legacy-task'
  `).get();
  assert.deepEqual({ ...businessTask }, {
    status: "todo",
    version: 7,
    worktree_path: "/Users/legacy/repo/.worktrees/legacy",
    thread_workspace_path: "/Users/legacy/repo/.worktrees/legacy",
  });
  assert.equal(
    firstServer.app.database.database.prepare(`
      SELECT workspace_path FROM projects WHERE id = 'local'
    `).get().workspace_path,
    "/Users/legacy/repo",
  );
  const firstActivities = firstServer.app.database.database.prepare(`
    SELECT id, task_id, actor_type, actor_id, actor_name, changes, created_at
    FROM task_activities WHERE task_id = 'legacy-task' ORDER BY created_at, id
  `).all().map((row) => ({ ...row }));
  assert.deepEqual(firstActivities, [{
    id: "legacy-activity",
    task_id: "legacy-task",
    actor_type: "user",
    actor_id: "legacy-user",
    actor_name: "Legacy user",
    changes: '[{"field":"status","from":"backlog","to":"todo"}]',
    created_at: "2026-08-01T00:05:00.000Z",
  }]);

  const projects = await request(firstServer.baseUrl, "/v1/projects");
  const tasks = await request(firstServer.baseUrl, "/v1/tasks?archived=all");
  const taskDetail = await request(firstServer.baseUrl, "/v1/tasks/legacy-task");
  const comments = await request(firstServer.baseUrl, "/v1/tasks/legacy-task/comments");
  const workspaces = await request(firstServer.baseUrl, "/v1/workspaces?projectId=local");
  assert.equal(projects.response.status, 200);
  assert.equal(tasks.response.status, 200);
  assert.equal(taskDetail.response.status, 200);
  assert.equal(comments.response.status, 200);
  assert.equal(workspaces.response.status, 200);
  assert.equal(Object.hasOwn(projects.body.find(({ id }) => id === "local"), "workspacePath"), false);
  const task = tasks.body.find(({ id }) => id === "legacy-task");
  assert.equal(task.status, "todo");
  assert.equal(task.version, 7);
  assert.equal(Object.hasOwn(task, "developmentContext"), false);
  assert.equal(Object.hasOwn(task, "threadBinding"), false);
  const businessDtos = JSON.stringify([
    projects.body,
    tasks.body,
    taskDetail.body,
    comments.body,
    workspaces.body,
  ]);
  for (const absolutePath of [
    "/Users/legacy/repo",
    "/Volumes/alpha",
    "/Users/legacy/repo/.worktrees/legacy",
    "/Users/legacy/repo/.codex/comment",
  ]) {
    assert.equal(businessDtos.includes(absolutePath), false);
  }
  assert.ok(workspaces.body.some(({ name, kind }) => name.endsWith("· Default") && kind === "folder"));
  assert.ok(workspaces.body.some(({ name, kind, branch }) => (
    name.endsWith("· Legacy worktree") && kind === "worktree" && branch === "legacy-branch"
  )));

  const firstRuntime = (await request(firstServer.baseUrl, "/v1/runtime/snapshot")).body;
  assert.deepEqual(
    new Set(firstRuntime.bindings.map(({ absolutePath }) => absolutePath)),
    new Set([
      "/Users/legacy/repo",
      "/Volumes/alpha",
      "/Users/legacy/repo/.worktrees/legacy",
      "/Users/legacy/repo/.codex/comment",
    ]),
  );
  assert.ok(firstRuntime.bindings.every(({ deviceId, hostId }) => (
    deviceId === "device-m2" && hostId === "host-m2"
  )));
  assert.equal(firstRuntime.executions.length, 1);
  assert.equal(firstRuntime.executions[0].taskId, "legacy-task");
  assert.equal(firstRuntime.executions[0].status, "unknown");
  assert.equal(firstRuntime.executions[0].source, "manual");
  assert.equal(firstRuntime.executions[0].detail.inferredFromTaskStatus, false);
  assert.deepEqual(
    new Set(firstRuntime.threadLinks.map(({ threadId }) => threadId)),
    new Set([
      "legacy-task-thread",
      "legacy-comment-thread",
      "legacy-aggregate-thread",
    ]),
  );
  assert.ok(firstRuntime.threadLinks.every(({ executionId }) => (
    executionId === firstRuntime.executions[0].id
  )));

  const defaultWorkspace = workspaces.body.find(({ name }) => name.endsWith("· Default"));
  const binding = await request(
    firstServer.baseUrl,
    `/v1/workspaces/${defaultWorkspace.id}/binding?deviceId=device-m2&hostId=host-m2`,
  );
  assert.equal(binding.response.status, 200);
  assert.equal(binding.body.absolutePath, "/Users/legacy/repo");

  runningServers.pop();
  await firstServer.app.close();
  const secondServer = await startServer(directory);
  const secondRuntime = (await request(secondServer.baseUrl, "/v1/runtime/snapshot")).body;
  assert.deepEqual(secondRuntime.bindings, firstRuntime.bindings);
  assert.deepEqual(secondRuntime.executions, firstRuntime.executions);
  assert.deepEqual(secondRuntime.threadLinks, firstRuntime.threadLinks);
  assert.equal(secondRuntime.revision, firstRuntime.revision);
  assert.deepEqual(
    { ...secondServer.app.database.database.prepare(`
      SELECT status, version FROM tasks WHERE id = 'legacy-task'
    `).get() },
    { status: "todo", version: 7 },
  );
  assert.deepEqual(
    secondServer.app.database.database.prepare(`
      SELECT id, task_id, actor_type, actor_id, actor_name, changes, created_at
      FROM task_activities WHERE task_id = 'legacy-task' ORDER BY created_at, id
    `).all().map((row) => ({ ...row })),
    firstActivities,
  );
});

test("legacy import preserves existing device bindings, active execution, and thread link", async () => {
  const directory = await temporaryDirectory();
  const businessPath = path.join(directory, "taskboard.sqlite");
  const runtimePath = path.join(directory, "runtime.sqlite");
  createLegacyBusinessDatabase(businessPath);

  const business = new TaskboardDatabase(businessPath);
  const plan = business.prepareLegacyRuntimeMigration();
  const projectBinding = plan.bindings.find(({ absolutePath }) => (
    absolutePath === "/Users/legacy/repo"
  ));
  assert.ok(projectBinding);
  business.close();

  const runtime = new RuntimeDatabase(runtimePath);
  runtime.putBinding({
    workspaceId: projectBinding.workspaceId,
    deviceId: "device-m2",
    hostId: "host-m2",
    absolutePath: "/Users/current/rebound",
    repoFingerprint: "current-repo",
    verifiedAt: "2026-08-10T00:00:00.000Z",
  }, 0);
  runtime.createExecution({
    id: "current-execution",
    taskId: "legacy-task",
    workspaceId: projectBinding.workspaceId,
    deviceId: "device-m2",
    hostId: "host-m2",
    source: "manual",
    status: "running",
    detail: { marker: "preserve-me" },
    startedAt: "2026-08-10T00:01:00.000Z",
  });
  runtime.createThreadLink({
    id: "current-thread-link",
    taskId: "legacy-task",
    executionId: "current-execution",
    deviceId: "device-m2",
    hostId: "host-m2",
    provider: "codex",
    threadId: "legacy-task-thread",
  });
  runtime.close();

  const server = await startServer(directory);
  const snapshot = (await request(server.baseUrl, "/v1/runtime/snapshot")).body;
  const preservedBinding = snapshot.bindings.find(({ workspaceId }) => (
    workspaceId === projectBinding.workspaceId
  ));
  assert.equal(preservedBinding.absolutePath, "/Users/current/rebound");
  assert.equal(preservedBinding.repoFingerprint, "current-repo");
  assert.equal(preservedBinding.version, 1);

  assert.equal(snapshot.executions.length, 1);
  assert.equal(snapshot.executions[0].id, "current-execution");
  assert.equal(snapshot.executions[0].status, "running");
  assert.deepEqual(snapshot.executions[0].detail, { marker: "preserve-me" });

  const preservedLink = snapshot.threadLinks.find(({ threadId }) => (
    threadId === "legacy-task-thread"
  ));
  assert.equal(preservedLink.id, "current-thread-link");
  assert.equal(preservedLink.executionId, "current-execution");
});

test("failed runtime import rolls back and a retry completes exactly once", async () => {
  const directory = await temporaryDirectory();
  const businessPath = path.join(directory, "taskboard.sqlite");
  const runtimePath = path.join(directory, "runtime.sqlite");
  createLegacyBusinessDatabase(businessPath);

  const business = new TaskboardDatabase(businessPath);
  const plan = business.prepareLegacyRuntimeMigration();
  business.close();

  const runtime = new RuntimeDatabase(runtimePath);
  try {
    const initialRevision = runtime.getRevision();
    runtime.database.exec(`
      CREATE TRIGGER reject_first_legacy_runtime_import
      BEFORE INSERT ON device_workspace_bindings
      BEGIN
        SELECT RAISE(ABORT, 'intentional runtime import failure');
      END;
    `);
    assert.throws(
      () => runtime.importLegacyState(plan, {
        deviceId: "device-m2",
        hostId: "host-m2",
      }),
      /intentional runtime import failure/,
    );
    assert.equal(runtime.getRevision(), initialRevision);
    assert.deepEqual(runtime.getSnapshot().bindings, []);
    assert.deepEqual(runtime.getSnapshot().executions, []);
    assert.deepEqual(runtime.getSnapshot().threadLinks, []);

    runtime.database.exec("DROP TRIGGER reject_first_legacy_runtime_import");
    const imported = runtime.importLegacyState(plan, {
      deviceId: "device-m2",
      hostId: "host-m2",
    });
    assert.equal(imported.bindingsCreated, plan.bindings.length);
    assert.equal(imported.executionsCreated, 1);
    assert.equal(imported.threadLinksCreated, 3);

    const retry = runtime.importLegacyState(plan, {
      deviceId: "device-m2",
      hostId: "host-m2",
    });
    assert.deepEqual(retry, {
      bindingsCreated: 0,
      executionsCreated: 0,
      threadLinksCreated: 0,
      revision: imported.revision,
    });
  } finally {
    runtime.close();
  }
});
