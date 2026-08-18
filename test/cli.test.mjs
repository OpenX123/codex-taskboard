import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { main, parseArgs } from "../cli/taskctl.mjs";

const DEFAULT_DESCRIPTOR = {
  schemaVersion: 2,
  pid: 1234,
  origin: "http://127.0.0.1:55123",
  token: "taskctl-owner-token-123456789",
  serviceVersion: "2.0.0-beta.1",
  protocolMin: 1,
  protocolMax: 1,
  startedAt: "2026-08-15T00:00:00.000Z",
};

function capture() {
  let value = "";
  return {
    stream: { write(chunk) { value += chunk; } },
    json() { return JSON.parse(value); },
  };
}

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function run(argv, fetchImplementation, overrides = {}) {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await main(argv, {
    fetch: fetchImplementation,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {
      CODEX_THREAD_ID: "thread-current",
      CODEX_TASKBOARD_DESCRIPTOR_PATH: "/tmp/runtime-descriptor.json",
    },
    readRuntimeDescriptor: async () => DEFAULT_DESCRIPTOR,
    ...overrides,
  });
  return {
    exitCode,
    stdout: exitCode === 0 ? stdout.json() : null,
    stderr: exitCode === 0 ? null : stderr.json(),
  };
}

test("parseArgs supports equals syntax and boolean --json", () => {
  assert.deepEqual(parseArgs(["issue", "list", "--project=local", "--json"]), {
    resource: "issue",
    action: "list",
    operands: [],
    options: { project: "local", json: true },
  });
});

test("project list uses the strict descriptor, v1, and a direct DTO", async () => {
  const calls = [];
  const result = await run(["project", "list"], async (url, init) => {
    calls.push({ url: url.toString(), init });
    return response([{ id: "local", name: "Local" }]);
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.stdout, [{ id: "local", name: "Local" }]);
  assert.equal(calls[0].url, `${DEFAULT_DESCRIPTOR.origin}/v1/projects`);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["x-taskboard-client"], "taskctl");
  assert.equal(calls[0].init.headers["x-taskboard-protocol"], "1");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${DEFAULT_DESCRIPTOR.token}`);
  assert.equal(calls[0].init.redirect, "manual");
});

test("CODEX_TASKBOARD_URL is an explicit unauthenticated legacy-compat origin", async () => {
  let request;
  const result = await run(
    ["project", "list", "--json"],
    async (url, init) => {
      request = { url, init };
      return response({ projects: [] });
    },
    { env: { CODEX_TASKBOARD_URL: "https://tasks.example.test/" } },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(request.url.toString(), "https://tasks.example.test/api/projects");
  assert.equal(request.init.headers.authorization, undefined);
  assert.equal(request.init.headers["x-taskboard-protocol"], undefined);
  assert.equal(request.init.redirect, "follow");
  assert.deepEqual(result.stdout, { projects: [], schemaVersion: 2 });
});

test("a same-origin legacy override reuses descriptor auth without forwarding it elsewhere", async () => {
  let request;
  const result = await run(
    ["project", "list"],
    async (url, init) => {
      request = { url, init };
      return response({ projects: [] });
    },
    {
      env: {
        CODEX_TASKBOARD_DESCRIPTOR_PATH: "/tmp/runtime-descriptor.json",
        CODEX_TASKBOARD_URL: DEFAULT_DESCRIPTOR.origin,
      },
    },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(request.url.toString(), `${DEFAULT_DESCRIPTOR.origin}/api/projects`);
  assert.equal(request.init.headers.authorization, `Bearer ${DEFAULT_DESCRIPTOR.token}`);
  assert.equal(request.init.redirect, "manual");
});

test("--runtime-file reads the launcher endpoint without a leading environment assignment", async () => {
  let request;
  const legacySecret = "legacy-token-must-not-be-used";
  const result = await run(
    ["project", "list", "--runtime-file", "/tmp/taskboard-runtime.json"],
    async (url, init) => {
      request = { url, init };
      return response({ projects: [] });
    },
    {
      env: {},
      readFile: async (filePath) => {
        assert.equal(filePath, "/tmp/taskboard-runtime.json");
        return JSON.stringify({ version: 1, url: "http://127.0.0.1:51550/token", token: legacySecret });
      },
    },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(request.url.toString(), "http://127.0.0.1:51550/token/api/projects");
  assert.equal(request.init.headers.authorization, undefined);
  assert.equal(request.init.redirect, "follow");
  assert.equal(JSON.stringify(result).includes(legacySecret), false);
});

test("formal schema v2 descriptor authenticates request, upload, and download only at its exact origin", async () => {
  const descriptor = {
    schemaVersion: 2,
    pid: 1234,
    origin: "http://127.0.0.1:55123",
    token: "owner-token-1234567890",
    serviceVersion: "2.0.0-beta.1",
    protocolMin: 1,
    protocolMax: 1,
    startedAt: "2026-08-15T00:00:00.000Z",
  };
  const env = {
    CODEX_TASKBOARD_DESCRIPTOR_PATH: "/tmp/Codex Taskboard 数据/runtime-descriptor.json",
    CODEX_THREAD_ID: "thread-current",
  };
  const descriptorOverrides = {
    env,
    readRuntimeDescriptor: async (filePath) => {
      assert.equal(filePath, env.CODEX_TASKBOARD_DESCRIPTOR_PATH);
      return descriptor;
    },
  };

  const requestCalls = [];
  const listed = await run(["project", "list"], async (url, init) => {
    requestCalls.push({ url, init });
    return response([]);
  }, descriptorOverrides);
  assert.equal(listed.exitCode, 0);
  assert.deepEqual(listed.stdout, []);
  assert.equal(requestCalls[0].url.toString(), `${descriptor.origin}/v1/projects`);
  assert.equal(requestCalls[0].init.headers.authorization, `Bearer ${descriptor.token}`);
  assert.equal(requestCalls[0].init.headers["x-taskboard-protocol"], "1");
  assert.equal(requestCalls[0].init.redirect, "manual");

  const uploaded = await run(
    ["attachment", "upload", "--task", "TASK-1", "--file", "notes.md"],
    async (_url, init) => {
      assert.equal(init.headers.authorization, `Bearer ${descriptor.token}`);
      assert.equal(init.headers["x-taskboard-protocol"], "1");
      assert.match(init.headers["idempotency-key"], /^[A-Za-z0-9._:-]+$/);
      assert.equal(init.redirect, "manual");
      return response({ id: "ATT-1" }, 201);
    },
    { ...descriptorOverrides, readFile: async () => Buffer.from("hello") },
  );
  assert.equal(uploaded.exitCode, 0);

  let written;
  const downloaded = await run(
    ["attachment", "download", "ATT-1", "--output", "download.bin"],
    async (_url, init) => {
      assert.equal(init.headers.authorization, `Bearer ${descriptor.token}`);
      assert.equal(init.headers["x-taskboard-protocol"], "1");
      assert.equal(init.redirect, "manual");
      return new Response(Buffer.from("downloaded"), {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": "10" },
      });
    },
    { ...descriptorOverrides, writeFile: async (_filePath, bytes) => { written = Buffer.from(bytes); } },
  );
  assert.equal(downloaded.exitCode, 0);
  assert.equal(written.toString("utf8"), "downloaded");
});

test("formal descriptor token is withheld from a different companion origin and redacted from failures", async () => {
  const secret = "owner-token-redaction-123456";
  const descriptor = {
    schemaVersion: 2,
    pid: 1234,
    origin: "http://127.0.0.1:55123",
    token: secret,
    serviceVersion: "2.0.0-beta.1",
    protocolMin: 1,
    protocolMax: 1,
    startedAt: "2026-08-15T00:00:00.000Z",
  };
  const connection = {
    env: {
      CODEX_TASKBOARD_DESCRIPTOR_PATH: "/tmp/runtime-descriptor.json",
      CODEX_TASKBOARD_COMPANION_URL: "http://127.0.0.1:55999",
    },
    readRuntimeDescriptor: async () => descriptor,
  };
  const differentOrigin = await run([
    "project",
    "map",
    "project-1",
    "--workspace-path",
    "/tmp/project-1",
  ], async (url, init) => {
    assert.equal(
      url.toString(),
      "http://127.0.0.1:55999/api/local/project-mappings/project-1",
    );
    assert.equal(init.headers.authorization, undefined);
    assert.equal(init.redirect, "follow");
    return response({ ok: true });
  }, connection);
  assert.equal(differentOrigin.exitCode, 0);

  const failed = await run(["project", "list"], async () => {
    throw new Error(`network failed while handling ${secret}`);
  }, {
    env: { CODEX_TASKBOARD_DESCRIPTOR_PATH: "/tmp/runtime-descriptor.json" },
    readRuntimeDescriptor: async () => descriptor,
  });
  assert.equal(failed.exitCode, 3);
  assert.equal(JSON.stringify(failed).includes(secret), false);
  assert.match(failed.stderr.error.details, /\[REDACTED\]/);
});

test("project create sends id, name, and an absolute workspace path", async () => {
  let request;
  const result = await run(
    ["project", "create", "--id", "docs", "--name", "Docs", "--workspace-path", "./docs"],
    async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) };
      return response({ project: { id: "docs", name: "Docs" } }, 201);
    },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(request.url.pathname, "/api/projects");
  assert.equal(request.init.headers.authorization, `Bearer ${DEFAULT_DESCRIPTOR.token}`);
  assert.equal(request.init.redirect, "manual");
  assert.equal(request.body.id, "docs");
  assert.equal(request.body.name, "Docs");
  assert.equal(request.body.workspacePath, path.resolve("./docs"));
  assert.equal(result.stdout.schemaVersion, 2);
});

test("project create uses v1 and reuses an explicit idempotency key", async () => {
  let call;
  const result = await run(
    ["project", "create", "--id", "docs", "--name", "Docs", "--idempotency-key", "project-docs"],
    async (url, init) => {
      call = { url, init };
      return response({ id: "docs", name: "Docs", version: 1 }, 201);
    },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(call.url.pathname, "/v1/projects");
  assert.equal(call.init.headers["idempotency-key"], "project-docs");
  assert.deepEqual(JSON.parse(call.init.body), { id: "docs", name: "Docs" });
  assert.deepEqual(result.stdout, { id: "docs", name: "Docs", version: 1 });
});

test("legacy compatibility never pretends to honor an idempotency key", async () => {
  let fetched = false;
  const result = await run(
    [
      "project", "create", "--name", "Docs", "--workspace-path", "./docs",
      "--idempotency-key", "project-docs",
    ],
    async () => {
      fetched = true;
      return response({});
    },
  );

  assert.equal(result.exitCode, 2);
  assert.match(result.stderr.error.message, /only for authenticated \/v1 create requests/);
  assert.equal(fetched, false);
});

test("issue list serializes project and status filters", async () => {
  let requestedUrl;
  const result = await run(
    ["issue", "list", "--project", "local", "--status", "todo"],
    async (url) => {
      requestedUrl = url;
      return response([]);
    },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(requestedUrl.searchParams.get("projectId"), "local");
  assert.equal(requestedUrl.searchParams.get("status"), "todo");
});

test("issue get prints the direct v1 task detail DTO", async () => {
  let requestedPath;
  const task = { id: "TASK/1", version: 4, comments: [], executions: [], threadLinks: [] };
  const result = await run(["issue", "get", "TASK/1"], async (url) => {
    requestedPath = url.pathname;
    return response(task);
  });

  assert.equal(result.exitCode, 0);
  assert.equal(requestedPath, "/v1/tasks/TASK%2F1");
  assert.deepEqual(result.stdout, task);
});

test("issue commands accept in-review, blocked, and canceled statuses", async () => {
  for (const status of ["in_review", "blocked", "canceled"]) {
    let requestedUrl;
    const listResult = await run(["issue", "list", "--status", status], async (url) => {
      requestedUrl = url;
      return response([]);
    });
    assert.equal(listResult.exitCode, 0);
    assert.equal(requestedUrl.searchParams.get("status"), status);
  }

  let createBody;
  const createResult = await run(
    ["issue", "create", "--project", "local", "--title", "Review me", "--status", "in_review"],
    async (_url, init) => {
      createBody = JSON.parse(init.body);
      return response({ id: "TASK-1", ...createBody, version: 1 }, 201);
    },
  );
  assert.equal(createResult.exitCode, 0);
  assert.equal(createBody.status, "in_review");

  let moveBody;
  const moveResult = await run(
    ["issue", "move", "TASK-1", "--status", "blocked", "--if-version", "1"],
    async (_url, init) => {
      moveBody = JSON.parse(init.body);
      return response({ id: "TASK-1", status: "blocked", version: 2 });
    },
  );
  assert.equal(moveResult.exitCode, 0);
  assert.equal(moveBody.status, "blocked");

  let updateBody;
  const updateResult = await run(
    ["issue", "update", "TASK-1", "--status", "canceled", "--if-version", "2"],
    async (_url, init) => {
      updateBody = JSON.parse(init.body);
      return response({ id: "TASK-1", status: "canceled", version: 3 });
    },
  );
  assert.equal(updateResult.exitCode, 0);
  assert.equal(updateBody.status, "canceled");
});

test("invalid status errors list every accepted status", async () => {
  const result = await run(
    ["issue", "list", "--status", "started"],
    async () => assert.fail("fetch should not be called"),
  );

  assert.equal(result.exitCode, 2);
  assert.match(result.stderr.error.message, /in_review/);
  assert.match(result.stderr.error.message, /blocked/);
  assert.match(result.stderr.error.message, /canceled/);
});

test("issue create reads a description file and parses labels", async () => {
  let requestBody;
  const result = await run(
    [
      "issue",
      "create",
      "--project",
      "local",
      "--title",
      "Fix auth",
      "--description-file",
      "issue.md",
      "--labels",
      "bug, auth,bug",
      "--idempotency-key",
      "issue-fix-auth",
    ],
    async (_url, init) => {
      requestBody = JSON.parse(init.body);
      assert.equal(init.headers["idempotency-key"], "issue-fix-auth");
      return response({ id: "TASK-1", ...requestBody, version: 1 }, 201);
    },
    { readFile: async () => "Acceptance criteria" },
  );

  assert.equal(result.exitCode, 0);
  assert.deepEqual(requestBody, {
    projectId: "local",
    title: "Fix auth",
    description: "Acceptance criteria",
    status: "backlog",
    priority: "none",
    labels: ["bug", "auth"],
  });
});

test("issue update sends an explicit optimistic concurrency version", async () => {
  const calls = [];
  const result = await run(
    ["issue", "update", "TASK/1", "--title", "New title", "--if-version", "7"],
    async (url, init) => {
      calls.push({ url, init });
      return response({ id: "TASK/1", title: "New title", version: 8 });
    },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/v1/tasks/TASK%2F1");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    title: "New title",
    version: 7,
  });
});

test("issue update binds one worktree context", async () => {
  let requestBody;
  const repositoryPath = path.resolve("/work/repo");
  const worktreePath = path.resolve(repositoryPath, "../taskboard-worktree");
  const result = await run(
    [
      "issue", "update", "TASK-1",
      "--worktree-path", "../taskboard-worktree",
      "--worktree-branch", "worktree/taskboard",
      "--if-version", "4",
    ],
    async (_url, init) => {
      requestBody = JSON.parse(init.body);
      return response({ task: { id: "TASK-1", ...requestBody, version: 5 } });
    },
    { cwd: repositoryPath },
  );

  assert.equal(result.exitCode, 0);
  assert.deepEqual(requestBody, {
    developmentContext: {
      type: "worktree",
      path: worktreePath,
      branch: "worktree/taskboard",
    },
    threadId: "thread-current",
    version: 4,
  });
});

test("issue update rejects simultaneous branch and worktree bindings", async () => {
  let called = false;
  const result = await run(
    ["issue", "update", "TASK-1", "--git-branch", "feature/taskboard", "--worktree-path", "../taskboard-worktree"],
    async () => {
      called = true;
      return response({});
    },
    { cwd: "/work/repo" },
  );
  assert.equal(result.exitCode, 2);
  assert.equal(called, false);
  assert.match(result.stderr.error.message, /either --git-branch or --worktree-path/);
});

test("issue move fetches the current version when --if-version is omitted", async () => {
  const calls = [];
  const result = await run(["issue", "move", "TASK-1", "--status", "done"], async (url, init) => {
    calls.push({ url, init });
    if (init.method === "GET") return response({ id: "TASK-1", version: 3 });
    return response({ id: "TASK-1", status: "done", version: 4 });
  });

  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    status: "done",
    version: 3,
  });
});

test("issue move separates controller attribution from the task thread binding", async () => {
  let requestBody;
  const windowsWorkspacePath = String.raw`C:\Users\admin\Documents\dashi-taskboard`;
  const result = await run([
    "issue", "move", "TASK-1", "--status", "blocked", "--if-version", "3",
    "--binding-thread-id", "remote-thread",
    "--binding-codex-project-id", "remote-project",
    "--binding-codex-project-kind", "remote",
    "--binding-codex-host-id", "remote-host",
    "--binding-workspace-path", windowsWorkspacePath,
  ], async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return response({ task: { id: "TASK-1", version: 4 } });
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(requestBody, {
    status: "blocked",
    threadId: "thread-current",
    threadBinding: {
      threadId: "remote-thread",
      codexProjectId: "remote-project",
      codexProjectKind: "remote",
      codexHostId: "remote-host",
      workspacePath: windowsWorkspacePath,
    },
    version: 3,
  });
});

test("issue move can clear an unconfirmed task binding", async () => {
  let requestBody;
  const result = await run([
    "issue", "move", "TASK-1", "--status", "todo", "--if-version", "3",
    "--clear-binding-thread",
  ], async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return response({ task: { id: "TASK-1", version: 4 } });
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(requestBody, {
    status: "todo",
    threadId: "thread-current",
    threadBinding: null,
    version: 3,
  });
});

test("an explicit --thread-id overrides CODEX_THREAD_ID on issue writes", async () => {
  let requestBody;
  const result = await run(
    ["issue", "update", "TASK-1", "--title", "Attributed", "--thread-id", "thread-9", "--if-version", "2"],
    async (_url, init) => {
      requestBody = JSON.parse(init.body);
      return response({ task: { id: "TASK-1", threadId: "thread-9", version: 3 } });
    },
  );

  assert.equal(result.exitCode, 0);
  assert.deepEqual(requestBody, { title: "Attributed", threadId: "thread-9", version: 2 });
  assert.equal(result.stdout.task.threadId, "thread-9");
});

test("issue restore uses v1 and an optimistic version", async () => {
  let requestBody;
  const result = await run(
    ["issue", "restore", "TASK-1", "--if-version", "5"],
    async (url, init) => {
      assert.equal(url.pathname, "/v1/tasks/TASK-1/restore");
      requestBody = JSON.parse(init.body);
      return response({ id: "TASK-1", version: 6 });
    },
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(requestBody, { version: 5 });
});

test("issue relation add and remove use typed relation endpoints", async () => {
  const calls = [];
  const addResult = await run(
    [
      "issue", "relation", "add", "TASK/1",
      "--type", "blocked_by",
      "--issue", "TASK/2",
      "--if-version", "4",
    ],
    async (url, init) => {
      calls.push({ url, init });
      return response({ task: { id: "TASK/1", version: 5 }, relatedTask: { id: "TASK/2", version: 2 } });
    },
  );
  const removeResult = await run(
    [
      "issue", "relation", "remove", "TASK/1",
      "--type", "related",
      "--issue", "TASK/3",
      "--if-version", "5",
    ],
    async (url, init) => {
      calls.push({ url, init });
      return response({
        task: { id: "TASK/1", version: 6 },
        relatedTask: { id: "TASK/3", version: 1 },
      });
    },
  );

  assert.equal(addResult.exitCode, 0);
  assert.equal(removeResult.exitCode, 0);
  assert.equal(calls[0].url.pathname, "/v1/tasks/TASK%2F1/relations/blocked_by/TASK%2F2");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { version: 4 });
  assert.equal(calls[1].url.pathname, "/v1/tasks/TASK%2F1/relations/related/TASK%2F3");
  assert.equal(calls[1].init.method, "DELETE");
  assert.deepEqual(JSON.parse(calls[1].init.body), { version: 5 });
});

test("issue relation validates its action and relation type before fetching", async () => {
  for (const argv of [
    ["issue", "relation", "replace", "TASK-1", "--type", "related", "--issue", "TASK-2"],
    ["issue", "relation", "add", "TASK-1", "--type", "duplicate", "--issue", "TASK-2"],
    ["issue", "relation", "add", "TASK-1", "--type", "related"],
  ]) {
    const result = await run(argv, async () => assert.fail("fetch should not be called"));
    assert.equal(result.exitCode, 2);
    assert.equal(result.stderr.error.code, "USAGE_ERROR");
  }
});

test("comment list and add use the issue comments endpoint", async () => {
  const calls = [];
  const listResult = await run(["comment", "list", "TASK/1"], async (url, init) => {
    calls.push({ url, init });
    return response([]);
  });
  const addResult = await run(
    [
      "comment", "add", "TASK/1", "--body", "Verified locally",
      "--idempotency-key", "comment-verified",
    ],
    async (url, init) => {
      calls.push({ url, init });
      return response({ id: "comment-1", body: "Verified locally", version: 1 }, 201);
    },
  );

  assert.equal(listResult.exitCode, 0);
  assert.equal(addResult.exitCode, 0);
  assert.deepEqual(listResult.stdout, []);
  assert.equal(calls[0].url.pathname, "/v1/tasks/TASK%2F1/comments");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].url.pathname, "/v1/tasks/TASK%2F1/comments");
  assert.equal(calls[1].init.headers["idempotency-key"], "comment-verified");
  assert.deepEqual(JSON.parse(calls[1].init.body), { body: "Verified locally" });
});

test("comment update and delete require an explicit version", async () => {
  const calls = [];
  const updateResult = await run(
    ["comment", "update", "comment/1", "--body", "Updated", "--if-version", "3"],
    async (url, init) => {
      calls.push({ url, init });
      return response({ id: "comment/1", body: "Updated", version: 4 });
    },
  );
  const deleteResult = await run(
    ["comment", "delete", "comment/1", "--if-version", "4"],
    async (url, init) => {
      calls.push({ url, init });
      return response({});
    },
  );

  assert.equal(updateResult.exitCode, 0);
  assert.equal(deleteResult.exitCode, 0);
  assert.equal(calls[0].url.pathname, "/v1/comments/comment%2F1");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    body: "Updated",
    version: 3,
  });
  assert.equal(calls[1].init.method, "DELETE");
  assert.deepEqual(JSON.parse(calls[1].init.body), { version: 4 });

  const missingVersion = await run(
    ["comment", "delete", "comment-1"],
    async () => assert.fail("fetch should not be called"),
  );
  assert.equal(missingVersion.exitCode, 2);
  assert.match(missingVersion.stderr.error.message, /--if-version/);
});

test("context current selects the project with the most specific matching workspace", async () => {
  const repositoryPath = path.resolve("/work/repo");
  const appPath = path.join(repositoryPath, "packages", "app");
  const result = await run(
    ["context", "current", "--cwd", appPath],
    async () => response({ projects: [
      { id: "local", name: "Local", workspacePath: null },
      { id: "repo", workspacePath: repositoryPath },
      { id: "app", workspacePath: appPath },
    ] }),
    { cwd: path.resolve("/unused") },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.cwd, appPath);
  assert.deepEqual(result.stdout.project, { id: "app", workspacePath: appPath });
});

test("context current falls back to the local project", async () => {
  const result = await run(
    ["context", "current", "--cwd", "/unmatched"],
    async () => response({ projects: [
      { id: "other", workspacePath: "/work/other" },
      { id: "local", name: "Local", workspacePath: null },
    ] }),
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.project.id, "local");
});

test("v1 writes do not infer thread attribution from CODEX_THREAD_ID", async () => {
  const bodies = [];
  const issueResult = await run(
    ["issue", "update", "TASK-1", "--title", "No implicit attribution", "--if-version", "1"],
    async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return response({ id: "TASK-1", title: "No implicit attribution", version: 2 });
    },
  );
  const commentResult = await run(
    ["comment", "add", "TASK-1", "--body", "No implicit attribution"],
    async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return response({ id: "COMMENT-1", body: "No implicit attribution", version: 1 }, 201);
    },
  );

  assert.equal(issueResult.exitCode, 0);
  assert.equal(commentResult.exitCode, 0);
  assert.equal(bodies.some((body) => Object.hasOwn(body, "threadId")), false);
});

test("v1 commands fail closed when the formal runtime descriptor is unavailable", async () => {
  let fetched = false;
  const missing = Object.assign(new Error("missing descriptor"), { code: "DESCRIPTOR_NOT_FOUND" });
  const result = await run(
    ["project", "list"],
    async () => {
      fetched = true;
      return response([]);
    },
    {
      env: {},
      readRuntimeDescriptor: async () => { throw missing; },
    },
  );

  assert.equal(result.exitCode, 3);
  assert.equal(result.stderr.error.code, "DESCRIPTOR_NOT_FOUND");
  assert.equal(fetched, false);
});

test("manual linked-thread options and commands are no longer accepted", async () => {
  const optionResult = await run(
    ["issue", "update", "TASK-1", "--title", "Invalid", "--linked-thread-id", "thread-1"],
    async () => assert.fail("fetch should not be called"),
  );
  assert.equal(optionResult.exitCode, 2);
  assert.match(optionResult.stderr.error.message, /Unknown option --linked-thread-id/);

  const commandResult = await run(
    ["issue", "link-thread", "TASK-1", "--thread-id", "thread-1"],
    async () => assert.fail("fetch should not be called"),
  );
  assert.equal(commandResult.exitCode, 2);
  assert.match(commandResult.stderr.error.message, /Expected one of/);
});

test("API conflicts produce stable JSON on stderr and exit code 5", async () => {
  const result = await run(
    ["issue", "archive", "TASK-1", "--if-version", "1"],
    async () => response({ error: { code: "VERSION_CONFLICT", message: "Task changed" } }, 409),
  );

  assert.equal(result.exitCode, 5);
  assert.deepEqual(result.stderr, {
    schemaVersion: 2,
    error: { code: "VERSION_CONFLICT", message: "Task changed" },
  });
});

test("usage errors are stable and never call the service", async () => {
  const result = await run(
    ["issue", "create", "--project", "local"],
    async () => assert.fail("fetch should not be called"),
  );

  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr.error.code, "USAGE_ERROR");
  assert.match(result.stderr.error.message, /--title/);
});

test("attachment upload posts file bytes to a task with filename headers", async () => {
  const calls = [];
  const fileBytes = Buffer.from("hello attachment", "utf8");
  const result = await run(
    [
      "attachment", "upload", "--task", "TASK-1", "--file", "notes.md",
      "--idempotency-key", "attachment-notes", "--json",
    ],
    async (url, init) => {
      calls.push({ url: url.toString(), init });
      return response({
        id: "att-1",
        taskId: "TASK-1",
        filename: "notes.md",
        contentType: "text/markdown",
        size: fileBytes.byteLength,
      }, 201);
    },
    {
      readFile: async () => fileBytes,
    },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.id, "att-1");
  assert.equal(calls[0].url, `${DEFAULT_DESCRIPTOR.origin}/v1/tasks/TASK-1/attachments`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["content-type"], "text/markdown");
  assert.equal(calls[0].init.headers["x-taskboard-filename"], encodeURIComponent("notes.md"));
  assert.equal(calls[0].init.headers["x-taskboard-client"], "taskctl");
  assert.equal(calls[0].init.headers["x-taskboard-protocol"], "1");
  assert.equal(calls[0].init.headers["idempotency-key"], "attachment-notes");
  assert.deepEqual(Buffer.from(calls[0].init.body), fileBytes);
});

test("attachment upload requires exactly one target and can target comments", async () => {
  const missing = await run(
    ["attachment", "upload", "--file", "a.txt"],
    async () => assert.fail("fetch should not be called"),
    { readFile: async () => Buffer.from("x") },
  );
  assert.equal(missing.exitCode, 2);
  assert.match(missing.stderr.error.message, /exactly one of --task or --comment/);

  const both = await run(
    ["attachment", "upload", "--task", "T1", "--comment", "C1", "--file", "a.txt"],
    async () => assert.fail("fetch should not be called"),
    { readFile: async () => Buffer.from("x") },
  );
  assert.equal(both.exitCode, 2);
  assert.match(both.stderr.error.message, /exactly one of --task or --comment/);

  let commentUrl;
  const commentResult = await run(
    ["attachment", "upload", "--comment", "COMMENT-1", "--file", "shot.png", "--content-type", "image/png"],
    async (url, init) => {
      commentUrl = url.toString();
      assert.equal(init.headers["content-type"], "image/png");
      return response({
        id: "att-2",
        commentId: "COMMENT-1",
        filename: "shot.png",
        contentType: "image/png",
        size: 1,
      }, 201);
    },
    { readFile: async () => Buffer.from([1]) },
  );
  assert.equal(commentResult.exitCode, 0);
  assert.equal(commentUrl, `${DEFAULT_DESCRIPTOR.origin}/v1/comments/COMMENT-1/attachments`);
  assert.equal(commentResult.stdout.id, "att-2");
});
