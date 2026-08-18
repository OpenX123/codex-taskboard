import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, test } from "node:test";

import { RUNTIME_SOURCE_STATUSES } from "../shared/runtime-domain.mjs";
import { TASK_STATUSES } from "../shared/domain.mjs";
import { TaskboardDatabase } from "../server/database.mjs";
import { RuntimeDatabase } from "../server/runtime-database.mjs";

const directories = [];
const ACTOR = Object.freeze({
  type: "user",
  id: "runtime-contract-user",
  name: "Runtime contract user",
  avatarUrl: null,
});
const AGENT = Object.freeze({
  type: "agent",
  id: "codex-agent",
  name: "Codex Agent",
  avatarUrl: null,
});

afterEach(async () => {
  while (directories.length > 0) {
    await rm(directories.pop(), { recursive: true, force: true });
  }
});

async function createDatabases(prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return {
    business: new TaskboardDatabase(path.join(directory, "taskboard.sqlite")),
    runtime: new RuntimeDatabase(path.join(directory, "runtime.sqlite"), {
      instanceId: `${prefix}instance`,
    }),
  };
}

function createTask(database, {
  id,
  projectId,
  status,
  title = id,
}) {
  return database.createTask({
    id,
    projectId,
    title,
    description: "",
    status,
    priority: "none",
    labels: [],
    sortOrder: undefined,
    threadId: undefined,
    threadBinding: undefined,
    actor: ACTOR,
    assignee: ACTOR,
    workflowId: null,
    developmentContext: null,
    startDate: null,
    dueDate: null,
    recurrence: null,
  });
}

test("all task states remain unchanged across every observed runtime source state", async () => {
  const { business, runtime } = await createDatabases("taskboard-authority-matrix-");
  try {
    business.createProject({ id: "matrix", name: "Authority matrix", workspacePath: null });
    const before = new Map();
    for (const status of TASK_STATUSES) {
      const task = createTask(business, {
        id: `task-${status}`,
        projectId: "matrix",
        status,
      });
      before.set(task.id, {
        status: task.status,
        version: task.version,
        updatedAt: task.updatedAt,
        activityKey: task.activityKey,
      });
    }

    let observations = 0;
    for (const runtimeStatus of RUNTIME_SOURCE_STATUSES) {
      runtime.upsertSource({
        id: "codex-app-server:device-1:local",
        deviceId: "device-1",
        hostId: "local",
        kind: "codex-app-server",
        status: runtimeStatus,
        instanceId: runtimeStatus === "live" ? "codex-instance-1" : null,
      });
      for (const taskStatus of TASK_STATUSES) {
        const task = business.getTask(`task-${taskStatus}`);
        assert.deepEqual(
          {
            status: task.status,
            version: task.version,
            updatedAt: task.updatedAt,
            activityKey: task.activityKey,
          },
          before.get(task.id),
          `${taskStatus} changed while observing runtime source state ${runtimeStatus}`,
        );
        observations += 1;
      }
    }

    assert.equal(observations, TASK_STATUSES.length * RUNTIME_SOURCE_STATUSES.length);
    assert.equal(runtime.getSnapshot().sources[0].status, RUNTIME_SOURCE_STATUSES.at(-1));
  } finally {
    runtime.close();
    business.close();
  }
});

test("agents can report succeeded and submit in_review but only a user can accept done", async () => {
  const { business, runtime } = await createDatabases("taskboard-done-authority-");
  try {
    business.createProject({ id: "authority", name: "Done authority", workspacePath: null });
    const task = createTask(business, {
      id: "authority-task",
      projectId: "authority",
      status: "todo",
    });
    const beforeTask = business.getTask(task.id);
    const beforeProject = business.getProject("authority");
    const beforeActivities = business.listTaskActivities(task.id);

    const expectsUserAcceptance = (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.code, "USER_ACCEPTANCE_REQUIRED");
      return true;
    };
    assert.throws(() => business.createTask({
      id: "agent-created-done",
      projectId: "authority",
      title: "Agent-created done task",
      description: "",
      status: "done",
      priority: "none",
      labels: [],
      sortOrder: undefined,
      threadId: undefined,
      threadBinding: undefined,
      actor: AGENT,
      assignee: AGENT,
      workflowId: null,
      developmentContext: null,
      startDate: null,
      dueDate: null,
      recurrence: null,
    }), expectsUserAcceptance);
    assert.throws(
      () => business.updateTask(task.id, task.version, { status: "done" }, undefined, undefined, AGENT),
      expectsUserAcceptance,
    );
    assert.throws(
      () => business.moveTask(task.id, task.version, "done", undefined, undefined, undefined, AGENT),
      expectsUserAcceptance,
    );

    assert.deepEqual(business.getTask(task.id), beforeTask);
    assert.deepEqual(business.getProject("authority"), beforeProject);
    assert.deepEqual(business.listTaskActivities(task.id), beforeActivities);
    assert.equal(business.getTask("agent-created-done"), null);

    const createdExecution = runtime.createExecution({
      id: "authority-execution",
      taskId: task.id,
      deviceId: "device-1",
      hostId: "local",
      source: "codex",
      status: "running",
      detail: { message: "Working" },
    });
    const succeeded = runtime.updateExecution(
      createdExecution.execution.id,
      createdExecution.execution.version,
      { status: "succeeded", detail: { message: "Checks passed" } },
    );
    assert.equal(succeeded.execution.status, "succeeded");

    const submitted = business.updateTask(
      task.id,
      task.version,
      { status: "in_review" },
      undefined,
      undefined,
      AGENT,
    );
    assert.equal(submitted.status, "in_review");
    const accepted = business.moveTask(
      task.id,
      submitted.version,
      "done",
      undefined,
      undefined,
      undefined,
      ACTOR,
    );
    assert.equal(accepted.status, "done");
  } finally {
    runtime.close();
    business.close();
  }
});

test("a 1000-task board and 100-execution runtime snapshot stay within the beta p95 budget", async () => {
  const { business, runtime } = await createDatabases("taskboard-snapshot-performance-");
  try {
    business.createProject({ id: "performance", name: "Performance", workspacePath: null });
    const taskIds = [];
    for (let index = 0; index < 1_000; index += 1) {
      const id = `perf-task-${index.toString().padStart(4, "0")}`;
      taskIds.push(id);
      createTask(business, {
        id,
        projectId: "performance",
        status: TASK_STATUSES[index % TASK_STATUSES.length],
        title: `Performance task ${index}`,
      });
    }
    for (let index = 0; index < 100; index += 1) {
      runtime.createExecution({
        id: `perf-execution-${index.toString().padStart(3, "0")}`,
        taskId: taskIds[index],
        deviceId: "device-1",
        hostId: "local",
        source: "manual",
        status: "succeeded",
        detail: {},
      });
    }

    const readSnapshot = () => {
      const tasks = business.listTasks({ projectId: "performance", archived: "false" });
      const runtimeSnapshot = runtime.getSnapshot();
      assert.equal(tasks.length, 1_000);
      assert.equal(runtimeSnapshot.executions.length, 100);
    };
    for (let index = 0; index < 3; index += 1) readSnapshot();

    const samples = [];
    for (let index = 0; index < 20; index += 1) {
      const startedAt = performance.now();
      readSnapshot();
      samples.push(performance.now() - startedAt);
    }
    samples.sort((left, right) => left - right);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
    assert.ok(
      p95 <= 250,
      `snapshot p95 ${p95.toFixed(1)}ms exceeded the 250ms beta budget`,
    );
  } finally {
    runtime.close();
    business.close();
  }
});
