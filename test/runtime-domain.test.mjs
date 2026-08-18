import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { afterEach, test } from "node:test";

import {
  EXECUTION_SOURCES,
  EXECUTION_STATUSES,
  NON_TERMINAL_EXECUTION_STATUSES,
  RUNTIME_SOURCE_STATUSES,
  createOwnerOnlyRuntimeDescriptor,
} from "../shared/runtime-domain.mjs";
import { AppServerObserver } from "../server/app-server-observer.mjs";
import { RuntimeDatabase } from "../server/runtime-database.mjs";
import {
  removeOwnerOnlyRuntimeDescriptorIfCurrent,
  writeOwnerOnlyRuntimeDescriptor,
} from "../server/runtime-descriptor.mjs";

const directories = [];

afterEach(async () => {
  while (directories.length > 0) {
    await rm(directories.pop(), { recursive: true, force: true });
  }
});

async function temporaryDirectory(prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function fakeAppServerChild() {
  const child = new EventEmitter();
  const messages = [];
  const stdin = new EventEmitter();
  stdin.writable = true;
  stdin.write = (line) => {
    messages.push(JSON.parse(String(line)));
    return true;
  };
  stdin.end = () => {};
  child.stdin = stdin;
  child.stdout = new PassThrough();
  child.kill = () => true;
  return { child, messages };
}

test("runtime vocabulary separates execution, source, and terminal authority", () => {
  assert.deepEqual(EXECUTION_STATUSES, [
    "queued",
    "running",
    "succeeded",
    "failed",
    "interrupted",
    "unknown",
  ]);
  assert.deepEqual(NON_TERMINAL_EXECUTION_STATUSES, [
    "queued",
    "running",
    "unknown",
  ]);
  assert.deepEqual(EXECUTION_SOURCES, ["codex", "codex-app-server", "manual"]);
  assert.ok(RUNTIME_SOURCE_STATUSES.includes("unavailable"));
});

test("owner runtime descriptors have the frozen schema and mode 0600", async () => {
  const directory = await temporaryDirectory("taskboard-descriptor-");
  const filename = path.join(directory, "runtime-descriptor.json");
  const input = {
    pid: 4242,
    origin: "http://127.0.0.1:47823/ignored/path",
    token: "a".repeat(64),
    serviceVersion: "2.0.0-beta.1",
    startedAt: "2026-08-15T00:00:00.000Z",
  };
  const descriptor = createOwnerOnlyRuntimeDescriptor(input);
  assert.deepEqual(descriptor, {
    schemaVersion: 2,
    pid: 4242,
    origin: "http://127.0.0.1:47823",
    token: "a".repeat(64),
    serviceVersion: "2.0.0-beta.1",
    protocolMin: 1,
    protocolMax: 1,
    startedAt: "2026-08-15T00:00:00.000Z",
  });

  await writeOwnerOnlyRuntimeDescriptor(filename, input);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), descriptor);

  await writeFile(filename, JSON.stringify({ ...descriptor, pid: 4243 }), { mode: 0o600 });
  assert.equal(await removeOwnerOnlyRuntimeDescriptorIfCurrent(filename, descriptor), false);
  await access(filename);
  assert.equal(await removeOwnerOnlyRuntimeDescriptorIfCurrent(filename, {
    pid: 4243,
    token: descriptor.token,
  }), true);
  await assert.rejects(access(filename), { code: "ENOENT" });
});

test("runtime sqlite enforces one non-terminal execution and stable optimistic conflicts", async () => {
  const directory = await temporaryDirectory("taskboard-runtime-db-");
  const database = new RuntimeDatabase(path.join(directory, "runtime.sqlite"), {
    instanceId: "runtime-instance-1",
  });
  try {
    const binding = database.putBinding({
      workspaceId: "workspace-1",
      deviceId: "device-1",
      hostId: "local",
      absolutePath: path.join(directory, "repo"),
      repoFingerprint: "git:abc",
      verifiedAt: null,
    }, 0);
    assert.equal(binding.created, true);
    assert.equal(binding.binding.version, 1);
    const changedBinding = database.putBinding({
      ...binding.binding,
      absolutePath: path.join(directory, "repo-2"),
    }, 1);
    assert.equal(changedBinding.binding.version, 2);
    assert.throws(() => database.putBinding({
      ...binding.binding,
      absolutePath: path.join(directory, "repo-3"),
    }, 1), (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "VERSION_CONFLICT");
      assert.deepEqual(error.details, { expectedVersion: 1, actualVersion: 2 });
      return true;
    });

    const first = database.createExecution({
      id: "execution-1",
      taskId: "task-1",
      workspaceId: "workspace-1",
      deviceId: "device-1",
      hostId: "local",
      source: "manual",
      status: "queued",
      detail: {},
    });
    assert.equal(first.execution.finishedAt, null);
    assert.throws(() => database.createExecution({
      id: "execution-2",
      taskId: "task-1",
      deviceId: "device-1",
      hostId: "local",
      source: "manual",
      status: "unknown",
      detail: {},
    }), (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "EXECUTION_ACTIVE");
      return true;
    });

    const finished = database.updateExecution("execution-1", 1, { status: "succeeded" });
    assert.equal(finished.execution.version, 2);
    assert.ok(finished.execution.finishedAt);
    assert.throws(
      () => database.updateExecution("execution-1", 1, { status: "failed" }),
      (error) => error.status === 409 && error.code === "VERSION_CONFLICT",
    );
    const second = database.createExecution({
      id: "execution-2",
      taskId: "task-1",
      deviceId: "device-1",
      hostId: "local",
      source: "codex",
      status: "running",
      detail: { message: "running" },
    });
    const link = database.createThreadLink({
      id: "link-1",
      taskId: "task-1",
      executionId: second.execution.id,
      deviceId: "device-1",
      hostId: "local",
      provider: "codex",
      threadId: "thread-1",
      runId: null,
    });
    assert.equal(link.threadLink.executionId, "execution-2");

    const snapshot = database.getSnapshot();
    assert.equal(snapshot.protocolVersion, 1);
    assert.equal(snapshot.instanceId, "runtime-instance-1");
    assert.ok(snapshot.revision >= 6);
    assert.equal(snapshot.bindings.length, 1);
    assert.equal(snapshot.executions.length, 2);
    assert.equal(snapshot.threadLinks.length, 1);
  } finally {
    database.close();
  }
});

test("runtime sqlite additively migrates Codex project identity onto existing bindings", async () => {
  const directory = await temporaryDirectory("taskboard-runtime-binding-migration-");
  const filename = path.join(directory, "runtime.sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec(`
    CREATE TABLE device_workspace_bindings (
      workspace_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      absolute_path TEXT NOT NULL,
      repo_fingerprint TEXT,
      version INTEGER NOT NULL,
      verified_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, device_id, host_id)
    );
    INSERT INTO device_workspace_bindings VALUES (
      'workspace-legacy', 'device-legacy', 'runtime-host', '/legacy/repo',
      NULL, 1, NULL, '2026-08-15T00:00:00.000Z'
    );
  `);
  legacy.close();

  const runtime = new RuntimeDatabase(filename, { instanceId: "migrated-instance" });
  try {
    const migrated = runtime.getBinding("workspace-legacy", "device-legacy", "runtime-host");
    assert.equal(migrated.absolutePath, "/legacy/repo");
    assert.equal(migrated.codexProjectId, null);
    assert.equal(migrated.codexHostId, null);

    const updated = runtime.putBinding({
      ...migrated,
      codexProjectId: "codex-project",
      codexHostId: "codex-ssh-host",
    }, migrated.version);
    assert.equal(updated.binding.hostId, "runtime-host");
    assert.equal(updated.binding.codexProjectId, "codex-project");
    assert.equal(updated.binding.codexHostId, "codex-ssh-host");
  } finally {
    runtime.close();
  }
});

test("the default-untrusted App Server observer stays unavailable without guessing execution state", async () => {
  const directory = await temporaryDirectory("taskboard-observer-");
  const database = new RuntimeDatabase(path.join(directory, "runtime.sqlite"));
  try {
    database.createExecution({
      id: "execution-1",
      taskId: "task-1",
      deviceId: "device-1",
      hostId: "local",
      source: "codex-app-server",
      status: "queued",
      detail: { marker: "explicit-state" },
    });
    database.createThreadLink({
      id: "link-1",
      taskId: "task-1",
      executionId: "execution-1",
      deviceId: "device-1",
      hostId: "local",
      provider: "codex",
      threadId: "thread-1",
    });

    const observer = new AppServerObserver({
      enabled: false,
      codexExecutable: "codex",
      runtimeDatabase: database,
      deviceId: "device-1",
      hostId: "local",
    });
    observer.ingestMessage({ id: 1, result: { serverInfo: { version: "0.147.0" } } });
    assert.equal(database.getSource(observer.sourceId).status, "unavailable");
    observer.ingestMessage({
      method: "thread/status/changed",
      params: { threadId: "thread-1", status: { type: "notLoaded" } },
    });
    observer.ingestMessage({
      method: "thread/status/changed",
      params: { threadId: "thread-1", status: { type: "needsInput" } },
    });
    observer.ingestMessage({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    observer.ingestMessage({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
    });
    const explicitExecution = database.getExecution("execution-1");
    assert.equal(explicitExecution.status, "queued");
    assert.deepEqual(explicitExecution.detail, { marker: "explicit-state" });
    assert.equal(explicitExecution.version, 1);
  } finally {
    database.close();
  }
});

test("observer collects every thread/list page before reading linked threads", async () => {
  const directory = await temporaryDirectory("taskboard-observer-pages-");
  const database = new RuntimeDatabase(path.join(directory, "runtime.sqlite"));
  const { child, messages } = fakeAppServerChild();
  const observer = new AppServerObserver({
    enabled: true,
    codexExecutable: "codex",
    runtimeDatabase: database,
    deviceId: "device-pages",
    hostId: "local",
    trustExecutionEvents: true,
    spawnProcess: () => child,
  });
  try {
    for (const [taskId, executionId, threadId] of [
      ["task-page-1", "execution-page-1", "thread-page-1"],
      ["task-page-2", "execution-page-2", "thread-page-2"],
      ["task-unlisted", "execution-unlisted", "thread-unlisted"],
    ]) {
      database.createExecution({
        id: executionId,
        taskId,
        deviceId: "device-pages",
        hostId: "local",
        source: "codex-app-server",
        status: "queued",
        detail: {},
      });
      database.createThreadLink({
        id: `link-${threadId}`,
        taskId,
        executionId,
        deviceId: "device-pages",
        hostId: "local",
        provider: "codex",
        threadId,
      });
    }

    observer.start();
    child.emit("spawn");
    assert.deepEqual(messages.at(-1), {
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "codex-taskboard-observer", version: "1" },
        capabilities: { experimentalApi: true },
      },
    });
    observer.ingestMessage({ id: 1, result: { serverInfo: { version: "0.147.0" } } });
    assert.deepEqual(messages.at(-1), { id: 2, method: "thread/list", params: {} });

    observer.ingestMessage({
      id: 2,
      result: { data: [{ id: "thread-page-1" }], nextCursor: "page-2" },
    });
    assert.equal(messages.filter(({ method }) => method === "thread/read").length, 0);
    const secondList = messages.at(-1);
    assert.equal(secondList.method, "thread/list");
    assert.deepEqual(secondList.params, { cursor: "page-2" });

    observer.ingestMessage({
      id: secondList.id,
      result: { data: [{ id: "thread-page-2" }], nextCursor: null },
    });
    assert.deepEqual(
      new Set(messages
        .filter(({ method }) => method === "thread/read")
        .map(({ params }) => params.threadId)),
      new Set(["thread-page-1", "thread-page-2"]),
    );
  } finally {
    observer.close();
    database.close();
  }
});

test("trusted observer maps needsInput, avoids idle running state, and preserves detail", async () => {
  const directory = await temporaryDirectory("taskboard-observer-status-");
  const database = new RuntimeDatabase(path.join(directory, "runtime.sqlite"));
  try {
    database.createExecution({
      id: "execution-status",
      taskId: "task-status",
      deviceId: "device-status",
      hostId: "local",
      source: "codex-app-server",
      status: "queued",
      detail: { message: "preserve this evidence", attempt: 2 },
    });
    database.createThreadLink({
      id: "link-status",
      taskId: "task-status",
      executionId: "execution-status",
      deviceId: "device-status",
      hostId: "local",
      provider: "codex",
      threadId: "thread-status",
    });
    const observer = new AppServerObserver({
      enabled: false,
      codexExecutable: "codex",
      runtimeDatabase: database,
      deviceId: "device-status",
      hostId: "local",
      trustExecutionEvents: true,
    });

    observer.ingestMessage({
      method: "thread/status/changed",
      params: { threadId: "thread-status", status: { type: "needsInput" } },
    });
    let execution = database.getExecution("execution-status");
    assert.equal(execution.status, "running");
    assert.deepEqual(execution.detail, {
      message: "preserve this evidence",
      attempt: 2,
      needsUser: true,
    });

    for (const status of ["idle", "paused"]) {
      observer.ingestMessage({
        method: "thread/status/changed",
        params: { threadId: "thread-status", status: { type: status } },
      });
      execution = database.getExecution("execution-status");
      assert.equal(execution.status, "unknown");
      assert.equal(execution.detail.needsUser, false);
      assert.equal(execution.detail.message, "preserve this evidence");
    }

    observer.ingestMessage({
      method: "thread/status/changed",
      params: {
        threadId: "thread-status",
        status: { type: "active", activeFlags: ["needsInput"] },
      },
    });
    execution = database.getExecution("execution-status");
    assert.equal(execution.status, "running");
    assert.equal(execution.detail.needsUser, true);
    observer.ingestMessage({
      method: "turn/started",
      params: { threadId: "thread-status", turn: { id: "turn-status" } },
    });
    execution = database.getExecution("execution-status");
    assert.equal(execution.status, "running");
    assert.equal(execution.detail.needsUser, false);
    assert.equal(execution.runId, "turn-status");

    observer.ingestMessage({
      method: "thread/status/changed",
      params: { threadId: "thread-status", status: { type: "needsInput" } },
    });
    observer.ingestMessage({
      method: "turn/completed",
      params: {
        threadId: "thread-status",
        turn: { id: "turn-status", status: "completed" },
      },
    });
    execution = database.getExecution("execution-status");
    assert.equal(execution.status, "succeeded");
    assert.equal(execution.detail.needsUser, false);
    assert.equal(execution.detail.attempt, 2);
  } finally {
    database.close();
  }
});

test("observer disconnect policy is reconnecting at 2 seconds and stale at 10 seconds", async () => {
  const directory = await temporaryDirectory("taskboard-observer-timers-");
  const database = new RuntimeDatabase(path.join(directory, "runtime.sqlite"));
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => true;
  const timers = [];
  const observer = new AppServerObserver({
    enabled: true,
    codexExecutable: "codex",
    runtimeDatabase: database,
    deviceId: "device-1",
    hostId: "local",
    spawnProcess: () => child,
    setTimer: (callback, delay) => {
      const timer = { callback, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      timer.cleared = true;
    },
  });
  try {
    observer.start();
    assert.equal(database.getSource(observer.sourceId).status, "connecting");
    child.emit("exit", 1, null);
    assert.equal(database.getSource(observer.sourceId).status, "reconnecting");
    assert.deepEqual(timers.map((timer) => timer.delay).sort((a, b) => a - b), [2_000, 10_000]);
    timers.find((timer) => timer.delay === 10_000).callback();
    assert.equal(database.getSource(observer.sourceId).status, "stale");
  } finally {
    observer.close();
    database.close();
  }
});
