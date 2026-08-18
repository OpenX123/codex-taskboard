import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  TOOL_DEFINITIONS,
  callTaskboardTool,
} from "../plugins/codex-taskboard/bin/codex-taskboard-mcp.mjs";
import {
  RuntimeDescriptorError,
  readRuntimeDescriptor,
} from "../plugins/codex-taskboard/lib/runtime-descriptor.mjs";
import { createTaskboardServer } from "../server/index.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePluginRoot = path.join(repoRoot, "plugins", "codex-taskboard");
const expectedTools = [
  "board_open",
  "projects_list",
  "tasks_list",
  "task_get",
  "task_create",
  "task_claim",
  "task_update",
  "comment_add",
  "task_link_thread",
  "runtime_get",
];

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address()));
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function runMcp(executable, requests, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--stdio"], {
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(`${requests.map((request) => JSON.stringify(request)).join("\n")}\n`);
  });
}

test("plugin exposes only the frozen narrow Taskboard MCP surface", () => {
  assert.deepEqual(TOOL_DEFINITIONS.map((tool) => tool.name), expectedTools);
  assert.equal(
    TOOL_DEFINITIONS.some((tool) => /(raw|http|sql|app_server|approve|shell|exec)/i.test(tool.name)),
    false,
  );
  for (const toolName of ["task_create", "task_update"]) {
    const statuses = TOOL_DEFINITIONS.find((tool) => tool.name === toolName)
      .inputSchema.properties.status.enum;
    assert.equal(statuses.includes("in_review"), true);
    assert.equal(statuses.includes("done"), false);
  }
});

test("MCP wrapper works from a path with spaces and Chinese and calls fixed authenticated /v1 routes", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "codex taskboard 插件 "));
  t.after(async () => rm(temporaryRoot, { recursive: true, force: true }));
  const copiedPluginRoot = path.join(temporaryRoot, "插件 副本");
  await cp(sourcePluginRoot, copiedPluginRoot, { recursive: true });
  const wrapper = path.join(copiedPluginRoot, "bin", "taskboard-mcp");
  await chmod(wrapper, 0o755);

  const token = "owner-only-test-token-123456789";
  const requestsSeen = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requestsSeen.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      idempotencyKey: request.headers["idempotency-key"],
      body: body ? JSON.parse(body) : null,
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/v1/runtime/snapshot"
      ? {
          protocolVersion: 1,
          instanceId: "test-instance",
          revision: 3,
          generatedAt: new Date().toISOString(),
          sources: [],
          bindings: [],
          executions: [],
          threadLinks: [],
        }
      : { ok: true, method: request.method, path: request.url }));
  });
  const address = await listen(server);
  t.after(async () => close(server));

  const descriptorPath = path.join(temporaryRoot, "运行 数据", "runtime-descriptor.json");
  await mkdir(path.dirname(descriptorPath), { recursive: true });
  await writeFile(descriptorPath, JSON.stringify({
    schemaVersion: 2,
    pid: process.pid,
    origin: `http://127.0.0.1:${address.port}`,
    token,
    serviceVersion: "2.0.0-beta.1",
    protocolMin: 1,
    protocolMax: 1,
    startedAt: new Date().toISOString(),
  }), { mode: 0o600 });
  await chmod(descriptorPath, 0o600);

  const mcpRequests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "task_create", arguments: { projectId: "项目 一", title: "真实任务" } },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "task_update", arguments: { taskId: "任务/一", version: 7, status: "in_review" } },
    },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "runtime_get", arguments: {} } },
  ];
  const result = await runMcp(wrapper, mcpRequests, {
    ...process.env,
    CODEX_TASKBOARD_NODE: process.execPath,
    CODEX_TASKBOARD_DESCRIPTOR_PATH: descriptorPath,
  });
  assert.equal(result.code, 0, result.stderr);
  const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(responses[1].result.tools.map((tool) => tool.name), expectedTools);
  assert.equal(responses[2].result.isError, undefined);
  assert.equal(responses[3].result.isError, undefined);
  assert.equal(responses[4].result.isError, undefined);

  assert.equal(requestsSeen.length, 3);
  assert.deepEqual(requestsSeen.map((request) => [request.method, request.url]), [
    ["POST", "/v1/tasks"],
    ["PATCH", "/v1/tasks/%E4%BB%BB%E5%8A%A1%2F%E4%B8%80"],
    ["GET", "/v1/runtime/snapshot"],
  ]);
  for (const request of requestsSeen) assert.equal(request.authorization, `Bearer ${token}`);
  assert.match(requestsSeen[0].idempotencyKey, /^[0-9a-f-]{36}$/i);
  assert.equal(requestsSeen[1].idempotencyKey, undefined);
  assert.deepEqual(requestsSeen[1].body, { version: 7, status: "in_review" });
  assert.equal(result.stdout.includes(token), false);
  assert.equal(result.stderr.includes(token), false);
});

test("all POST tools send Idempotency-Key and task_update requires a version plus a mutation", async () => {
  const calls = [];
  const readDescriptor = async () => ({ origin: "http://127.0.0.1:47823", token: "x".repeat(32) });
  const fetchImplementation = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  for (const [name, args] of [
    ["board_open", {}],
    ["task_create", { projectId: "p", title: "t", idempotencyKey: "stable-task-create" }],
    ["task_claim", {
      taskId: "t",
      expectedVersion: 1,
      deviceId: "device",
      hostId: "host",
      idempotencyKey: "stable-task-claim",
    }],
    ["comment_add", { taskId: "t", body: "progress", idempotencyKey: "stable-comment-add" }],
    ["task_link_thread", {
      taskId: "t",
      executionId: "execution",
      deviceId: "device",
      hostId: "host",
      threadId: "thread",
      idempotencyKey: "stable-thread-link",
    }],
  ]) {
    await callTaskboardTool(name, args, {
      env: {},
      readDescriptor,
      fetchImplementation,
      idempotencyKey: () => `idempotent-${name}`,
    });
  }
  assert.deepEqual(calls.map((call) => call.init.headers["idempotency-key"]), [
    "idempotent-board_open",
    "stable-task-create",
    "stable-task-claim",
    "stable-comment-add",
    "stable-thread-link",
  ]);
  assert.equal(calls.every((call) => call.init.redirect === "manual"), true);
  for (const call of calls.slice(1)) {
    assert.equal(Object.hasOwn(JSON.parse(call.init.body), "idempotencyKey"), false);
  }
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    expectedVersion: 1,
    deviceId: "device",
    hostId: "host",
    source: "codex",
  });
  await assert.rejects(
    () => callTaskboardTool("task_claim", {
      taskId: "t",
      expectedVersion: 1,
      deviceId: "device",
      hostId: "host",
      source: "codex-app-server",
    }, { readDescriptor, fetchImplementation }),
    /unsupported field: source/,
  );
  await assert.rejects(
    () => callTaskboardTool("task_claim", {
      taskId: "t",
      expectedVersion: 1,
      deviceId: "device",
      hostId: "host",
      sourceInstanceId: "forged-observer",
    }, { readDescriptor, fetchImplementation }),
    /unsupported field: sourceInstanceId/,
  );
  await assert.rejects(
    () => callTaskboardTool("task_update", { taskId: "t", version: 1 }, { readDescriptor, fetchImplementation }),
    /task mutation or an execution result/,
  );
  const callsBeforeDoneAttempts = calls.length;
  await assert.rejects(
    () => callTaskboardTool("task_create", {
      projectId: "p",
      title: "Agent cannot pre-accept a task",
      status: "done",
    }, { readDescriptor, fetchImplementation }),
    /arguments\.status must be one of:/,
  );
  await assert.rejects(
    () => callTaskboardTool("task_update", {
      taskId: "t",
      version: 1,
      status: "done",
    }, { readDescriptor, fetchImplementation }),
    /arguments\.status must be one of:/,
  );
  assert.equal(calls.length, callsBeforeDoneAttempts);
  await assert.rejects(
    () => callTaskboardTool("board_open", { rawUrl: "http://example.invalid" }, { readDescriptor, fetchImplementation }),
    /unsupported field/,
  );
  await assert.rejects(
    () => callTaskboardTool("task_create", {
      projectId: "p",
      title: "t",
      idempotencyKey: "invalid key with spaces",
    }, { readDescriptor, fetchImplementation }),
    /idempotencyKey has an invalid format/,
  );
  await callTaskboardTool("task_link_thread", {
    taskId: "t",
    executionId: "execution",
    deviceId: "device",
    hostId: "host",
  }, {
    env: { CODEX_THREAD_ID: "exact-current-thread" },
    readDescriptor,
    fetchImplementation,
    idempotencyKey: () => "thread-env-fallback",
  });
  assert.equal(JSON.parse(calls.at(-1).init.body).threadId, "exact-current-thread");
  await assert.rejects(
    () => callTaskboardTool("task_link_thread", {
      taskId: "t",
      executionId: "execution",
      deviceId: "device",
      hostId: "host",
    }, { env: {}, readDescriptor, fetchImplementation }),
    /threadId is required/,
  );

  const secret = "mcp-secret-must-not-leak-123456";
  await assert.rejects(
    () => callTaskboardTool("projects_list", {}, {
      readDescriptor: async () => ({ origin: "http://127.0.0.1:47823", token: secret }),
      fetchImplementation: async () => { throw new Error(`network failed for ${secret}`); },
    }),
    (error) => error.message.includes("[REDACTED]") && !error.message.includes(secret),
  );
});

test("explicit MCP idempotency keys converge task and comment creates after lost responses", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "taskboard plugin lost response "));
  const token = "lost-response-owner-token-1234567890";
  const app = createTaskboardServer({
    dataDirectory: temporaryRoot,
    ownerToken: token,
    runtimeDescriptorPath: false,
    appServerObserverEnabled: false,
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await app.close();
    await rm(temporaryRoot, { recursive: true, force: true });
  });
  const readDescriptor = async () => ({
    origin: `http://127.0.0.1:${address.port}`,
    token,
  });
  const lostOnce = new Set();
  const loseAfterCommit = new Set(["POST /v1/tasks"]);
  const fetchImplementation = async (url, init) => {
    const operation = `${init.method} ${new URL(url).pathname}`;
    const response = await fetch(url, init);
    if (loseAfterCommit.has(operation) && !lostOnce.has(operation)) {
      lostOnce.add(operation);
      await response.arrayBuffer();
      throw new Error(`simulated lost response after ${operation} committed`);
    }
    return response;
  };
  const options = {
    env: {},
    readDescriptor,
    fetchImplementation,
    idempotencyKey: () => assert.fail("explicit keys must bypass the random fallback"),
  };

  const taskArguments = {
    projectId: "local",
    title: "Exactly once after a lost response",
    status: "backlog",
    idempotencyKey: "lost-response-task-create-1",
  };
  await assert.rejects(
    () => callTaskboardTool("task_create", taskArguments, options),
    /Cannot reach the local Taskboard service/,
  );
  const task = await callTaskboardTool("task_create", taskArguments, options);
  const tasks = await callTaskboardTool("tasks_list", { projectId: "local" }, options);
  assert.equal(
    tasks.filter((candidate) => candidate.title === taskArguments.title).length,
    1,
  );

  const commentPath = `POST /v1/tasks/${encodeURIComponent(task.id)}/comments`;
  loseAfterCommit.add(commentPath);
  const commentArguments = {
    taskId: task.id,
    body: "One durable progress comment after a lost response.",
    idempotencyKey: "lost-response-comment-add-1",
  };
  await assert.rejects(
    () => callTaskboardTool("comment_add", commentArguments, options),
    /Cannot reach the local Taskboard service/,
  );
  const comment = await callTaskboardTool("comment_add", commentArguments, options);
  const detail = await callTaskboardTool("task_get", { taskId: task.id }, options);
  assert.equal(
    detail.comments.filter((candidate) => candidate.body === commentArguments.body).length,
    1,
  );
  assert.equal(detail.comments.some((candidate) => candidate.id === comment.id), true);
  assert.deepEqual([...lostOnce].sort(), [commentPath, "POST /v1/tasks"].sort());
});

test("task_update reports terminal executions safely across lost responses and task conflicts", async () => {
  const readDescriptor = async () => ({
    origin: "http://127.0.0.1:47823",
    token: "execution-report-token-123456789",
  });
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

  let execution = {
    id: "execution-lost-response",
    taskId: "task-a",
    status: "running",
    version: 2,
  };
  let executionPatchCount = 0;
  const lostResponseFetch = async (url, init) => {
    if (init.method === "GET") return json(execution);
    executionPatchCount += 1;
    const body = JSON.parse(init.body);
    execution = { ...execution, status: body.status, detail: body.detail ?? {}, version: 3 };
    throw new Error("response was lost after commit");
  };
  const lostResponseArguments = {
    taskId: "task-a",
    version: 9,
    execution: {
      id: execution.id,
      version: execution.version,
      status: "failed",
      detail: { reason: "verification failed" },
    },
  };
  await assert.rejects(
    () => callTaskboardTool("task_update", lostResponseArguments, {
      readDescriptor,
      fetchImplementation: lostResponseFetch,
    }),
    /Cannot reach the local Taskboard service/,
  );
  const converged = await callTaskboardTool("task_update", lostResponseArguments, {
    readDescriptor,
    fetchImplementation: lostResponseFetch,
  });
  assert.equal(converged.execution.status, "failed");
  assert.equal(executionPatchCount, 1);

  let partialExecution = {
    id: "execution-task-conflict",
    taskId: "task-b",
    status: "queued",
    version: 1,
  };
  let taskAttempts = 0;
  let partialExecutionPatches = 0;
  const partialFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname.includes("/v1/executions/") && init.method === "GET") {
      return json(partialExecution);
    }
    if (pathname.includes("/v1/executions/") && init.method === "PATCH") {
      partialExecutionPatches += 1;
      partialExecution = { ...partialExecution, status: "succeeded", version: 2 };
      return json(partialExecution);
    }
    taskAttempts += 1;
    if (taskAttempts === 1) {
      return json({
        error: {
          code: "VERSION_CONFLICT",
          message: "Task was changed by another client",
          details: { expectedVersion: 4, actualVersion: 5 },
        },
      }, 409);
    }
    return json({ id: "task-b", status: "in_review", version: 6 });
  };
  const partialArguments = {
    taskId: "task-b",
    version: 4,
    status: "in_review",
    execution: {
      id: partialExecution.id,
      version: partialExecution.version,
      status: "succeeded",
    },
  };
  await assert.rejects(
    () => callTaskboardTool("task_update", partialArguments, {
      readDescriptor,
      fetchImplementation: partialFetch,
    }),
    (error) => (
      error.code === "VERSION_CONFLICT"
      && error.details.partialSuccess.execution.status === "succeeded"
    ),
  );
  const retried = await callTaskboardTool("task_update", {
    taskId: "task-b",
    version: 5,
    status: "in_review",
  }, {
    readDescriptor,
    fetchImplementation: partialFetch,
  });
  assert.equal(retried.status, "in_review");
  assert.equal(partialExecutionPatches, 1);

  await assert.rejects(
    () => callTaskboardTool("task_update", {
      taskId: "another-task",
      version: 1,
      execution: {
        id: partialExecution.id,
        version: partialExecution.version,
        status: "succeeded",
      },
    }, { readDescriptor, fetchImplementation: partialFetch }),
    (error) => error.code === "EXECUTION_TASK_MISMATCH",
  );
});

test("MCP tools complete a real create, claim, comment, link, update, runtime, and board-open chain", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "taskboard plugin e2e "));
  const token = "e2e-owner-token-1234567890abcdef";
  const opened = [];
  const app = createTaskboardServer({
    dataDirectory: temporaryRoot,
    ownerToken: token,
    runtimeDescriptorPath: false,
    appServerObserverEnabled: false,
    onBoardOpen: async (target) => opened.push(target),
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await app.close();
    await rm(temporaryRoot, { recursive: true, force: true });
  });
  const readDescriptor = async () => ({
    origin: `http://127.0.0.1:${address.port}`,
    token,
  });
  const options = { env: {}, readDescriptor };

  const projects = await callTaskboardTool("projects_list", {}, options);
  assert.equal(projects.some((project) => project.id === "local"), true);
  const created = await callTaskboardTool("task_create", {
    projectId: "local",
    title: "Plugin real path",
    status: "todo",
  }, options);
  assert.equal(created.status, "todo");

  await assert.rejects(
    () => callTaskboardTool("task_claim", {
      taskId: created.id,
      expectedVersion: created.version,
      deviceId: "forged-device",
      hostId: "local",
    }, options),
    (error) => error.code === "RUNTIME_IDENTITY_MISMATCH",
  );

  const directHeaders = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const foreignProjectResponse = await fetch(
    `http://127.0.0.1:${address.port}/v1/projects`,
    {
      method: "POST",
      headers: { ...directHeaders, "idempotency-key": "plugin-foreign-project" },
      body: JSON.stringify({ id: "plugin-foreign-project", name: "Plugin foreign project" }),
    },
  );
  assert.equal(foreignProjectResponse.status, 201);
  const foreignWorkspaces = await fetch(
    `http://127.0.0.1:${address.port}/v1/workspaces?projectId=plugin-foreign-project`,
    { headers: { authorization: `Bearer ${token}` } },
  ).then((response) => response.json());
  await assert.rejects(
    () => callTaskboardTool("task_claim", {
      taskId: created.id,
      expectedVersion: created.version,
      workspaceId: foreignWorkspaces[0].id,
      deviceId: "local-device",
      hostId: "local",
    }, options),
    (error) => error.code === "WORKSPACE_TASK_PROJECT_MISMATCH",
  );

  const claimed = await callTaskboardTool("task_claim", {
    taskId: created.id,
    expectedVersion: created.version,
    deviceId: "local-device",
    hostId: "local",
  }, options);
  assert.equal(claimed.task.status, "in_progress");
  assert.equal(claimed.execution.taskId, created.id);
  assert.equal(claimed.execution.status, "queued");

  const comment = await callTaskboardTool("comment_add", {
    taskId: created.id,
    body: "Implementation started through the plugin.",
  }, options);
  assert.equal(comment.body, "Implementation started through the plugin.");

  await assert.rejects(
    () => callTaskboardTool("task_link_thread", {
      taskId: created.id,
      executionId: "execution-does-not-exist",
      deviceId: "local-device",
      hostId: "local",
      provider: "codex",
      threadId: "thread-missing-execution",
    }, options),
    (error) => error.code === "EXECUTION_NOT_FOUND",
  );
  await assert.rejects(
    () => callTaskboardTool("task_link_thread", {
      taskId: created.id,
      executionId: claimed.execution.id,
      deviceId: "forged-device",
      hostId: "local",
      provider: "codex",
      threadId: "thread-forged-identity",
    }, options),
    (error) => error.code === "RUNTIME_IDENTITY_MISMATCH",
  );

  const link = await callTaskboardTool("task_link_thread", {
    taskId: created.id,
    executionId: claimed.execution.id,
    deviceId: "local-device",
    hostId: "local",
    provider: "codex",
    threadId: "thread-plugin-e2e",
  }, options);
  assert.equal(link.taskId, created.id);
  assert.equal(link.threadId, "thread-plugin-e2e");

  const updated = await callTaskboardTool("task_update", {
    taskId: created.id,
    version: claimed.task.version,
    status: "in_review",
    execution: {
      id: claimed.execution.id,
      version: claimed.execution.version,
      status: "succeeded",
      detail: { verification: "plugin e2e passed" },
    },
  }, options);
  assert.equal(updated.task.status, "in_review");
  assert.equal(updated.execution.status, "succeeded");
  const detail = await callTaskboardTool("task_get", { taskId: created.id }, options);
  assert.equal(detail.comments.some((entry) => entry.id === comment.id), true);
  assert.equal(detail.threadLinks.some((entry) => entry.id === link.id), true);

  const runtime = await callTaskboardTool("runtime_get", {}, options);
  assert.equal(runtime.protocolVersion, 1);
  assert.equal(runtime.deviceId, "local-device");
  assert.equal(runtime.hostId, "local");
  assert.equal(
    runtime.executions.some((execution) => (
      execution.id === claimed.execution.id && execution.status === "succeeded"
    )),
    true,
  );

  const returnedToTodo = await callTaskboardTool("task_update", {
    taskId: created.id,
    version: updated.task.version,
    status: "todo",
  }, options);
  const claimedAgain = await callTaskboardTool("task_claim", {
    taskId: created.id,
    expectedVersion: returnedToTodo.version,
    deviceId: "local-device",
    hostId: "local",
  }, options);
  const interrupted = await callTaskboardTool("task_update", {
    taskId: created.id,
    version: claimedAgain.task.version,
    execution: {
      id: claimedAgain.execution.id,
      version: claimedAgain.execution.version,
      status: "interrupted",
    },
  }, options);
  assert.equal(interrupted.execution.status, "interrupted");
  await callTaskboardTool("board_open", { projectId: "local", taskId: created.id }, options);
  assert.deepEqual(opened, [{ projectId: "local", taskId: created.id }]);
});

test("runtime descriptor requires exact schemaVersion 2 fields and owner-only mode", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "taskboard descriptor "));
  t.after(async () => rm(temporaryRoot, { recursive: true, force: true }));
  const descriptorPath = path.join(temporaryRoot, "runtime-descriptor.json");
  const valid = {
    schemaVersion: 2,
    pid: process.pid,
    origin: "http://127.0.0.1:47823",
    token: "descriptor-token-123456789",
    serviceVersion: "2.0.0-beta.1",
    protocolMin: 1,
    protocolMax: 1,
    startedAt: new Date().toISOString(),
  };
  await writeFile(descriptorPath, JSON.stringify(valid), { mode: 0o600 });
  await chmod(descriptorPath, 0o600);
  assert.deepEqual(await readRuntimeDescriptor(descriptorPath), valid);

  const forwardCompatible = { ...valid, serviceVersion: "2.1.0", protocolMax: 2 };
  await writeFile(descriptorPath, JSON.stringify(forwardCompatible), { mode: 0o600 });
  assert.deepEqual(await readRuntimeDescriptor(descriptorPath), forwardCompatible);

  await writeFile(descriptorPath, JSON.stringify({ ...valid, protocolMin: 2, protocolMax: 3 }), { mode: 0o600 });
  await assert.rejects(
    () => readRuntimeDescriptor(descriptorPath),
    (error) => error instanceof RuntimeDescriptorError && error.code === "PROTOCOL_INCOMPATIBLE",
  );

  await writeFile(descriptorPath, JSON.stringify({ ...valid, url: valid.origin }), { mode: 0o600 });
  await assert.rejects(
    () => readRuntimeDescriptor(descriptorPath),
    (error) => error instanceof RuntimeDescriptorError && error.code === "DESCRIPTOR_INVALID",
  );

  await writeFile(descriptorPath, JSON.stringify({ version: 1, url: valid.origin }), { mode: 0o600 });
  await assert.rejects(
    () => readRuntimeDescriptor(descriptorPath),
    (error) => error instanceof RuntimeDescriptorError && error.code === "DESCRIPTOR_SCHEMA_INCOMPATIBLE",
  );

  if (process.platform !== "win32") {
    await writeFile(descriptorPath, JSON.stringify(valid), { mode: 0o600 });
    await chmod(descriptorPath, 0o644);
    await assert.rejects(
      () => readRuntimeDescriptor(descriptorPath),
      (error) => error instanceof RuntimeDescriptorError && error.code === "DESCRIPTOR_NOT_OWNER_ONLY",
    );
  }
});
