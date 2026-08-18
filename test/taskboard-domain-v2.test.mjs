import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { TASK_STATUSES } from "../shared/domain.mjs";
import { ApiError } from "../server/database.mjs";
import { createTaskboardServer } from "../server/index.mjs";

const OWNER_TOKEN = "7".repeat(64);
const running = [];

afterEach(async () => {
  while (running.length > 0) {
    const { app, directory } = running.pop();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function startServer(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-v2-api-"));
  const app = createTaskboardServer({
    dataDirectory: directory,
    ownerToken: OWNER_TOKEN,
    runtimeDescriptorPath: false,
    ...options,
  });
  const address = await app.listen({ port: 0 });
  running.push({ app, directory });
  return { app, directory, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function request(baseUrl, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (options.authorized !== false) headers.set("authorization", `Bearer ${OWNER_TOKEN}`);
  if (options.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers,
    body: options.body === undefined || typeof options.body === "string"
      ? options.body
      : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : undefined };
}

async function createTask(baseUrl, body, key) {
  return request(baseUrl, "/v1/tasks", {
    method: "POST",
    headers: { "idempotency-key": key },
    body,
  });
}

async function upload(baseUrl, pathname, {
  key,
  filename = "evidence.txt",
  contentType = "text/plain",
  body = "attachment evidence",
  authorized = true,
} = {}) {
  const headers = new Headers({
    "content-type": contentType,
    "x-taskboard-filename": encodeURIComponent(filename),
  });
  if (authorized) headers.set("authorization", `Bearer ${OWNER_TOKEN}`);
  if (key) headers.set("idempotency-key", key);
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers,
    body,
  });
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : undefined };
}

function oversizedUpload(baseUrl, pathname) {
  const target = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(target, {
      method: "POST",
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        "content-length": (25 * 1024 * 1024) + 1,
        "content-type": "application/octet-stream",
        "idempotency-key": "oversized-attachment",
        "x-taskboard-filename": encodeURIComponent("oversized.bin"),
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      }));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

function deterministicAttachmentId(scope, key) {
  const hex = createHash("sha256").update(`${scope}\0${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function attachmentTombstoneName(attachmentId) {
  return `.taskboard-delete.${Buffer.from(attachmentId).toString("base64url")}.${randomUUID()}`;
}

test("v1 exposes seven task states, logical workspaces, comments, and relations", async () => {
  const { baseUrl } = await startServer();
  const projects = await request(baseUrl, "/v1/projects");
  assert.equal(projects.response.status, 200);
  assert.ok(Array.isArray(projects.body));
  assert.equal(projects.body[0].id, "local");
  assert.equal(Object.hasOwn(projects.body[0], "workspacePath"), false);

  const workspace = await request(baseUrl, "/v1/workspaces", {
    method: "POST",
    headers: { "idempotency-key": "workspace-one" },
    body: {
      projectId: "local",
      name: "Primary checkout",
      kind: "folder",
      repoKey: "github:openx/codex-taskboard",
      branch: "product/v2-beta",
    },
  });
  assert.equal(workspace.response.status, 201);
  assert.equal(workspace.body.version, 1);
  assert.equal(Object.hasOwn(workspace.body, "absolutePath"), false);

  const updatedWorkspace = await request(baseUrl, `/v1/workspaces/${workspace.body.id}`, {
    method: "PATCH",
    body: { version: 1, name: "Main checkout" },
  });
  assert.equal(updatedWorkspace.response.status, 200);
  assert.equal(updatedWorkspace.body.version, 2);
  const staleWorkspace = await request(baseUrl, `/v1/workspaces/${workspace.body.id}`, {
    method: "PATCH",
    body: { version: 1, name: "Stale name" },
  });
  assert.equal(staleWorkspace.response.status, 409);
  assert.equal(staleWorkspace.body.error.code, "VERSION_CONFLICT");

  const createdTasks = [];
  for (const [index, status] of TASK_STATUSES.entries()) {
    const created = await createTask(baseUrl, {
      projectId: "local",
      title: `${status} task`,
      status,
      sortOrder: index,
    }, `task-${status}`);
    assert.equal(created.response.status, 201);
    assert.equal(created.body.status, status);
    createdTasks.push(created.body);
  }
  const replay = await createTask(baseUrl, {
    projectId: "local",
    title: "todo task",
    status: "todo",
    sortOrder: 1,
  }, "task-todo");
  assert.equal(replay.response.status, 200);
  assert.equal(replay.response.headers.get("idempotency-replayed"), "true");
  assert.equal(replay.body.id, createdTasks[1].id);
  const changedReplay = await createTask(baseUrl, {
    projectId: "local",
    title: "different request",
    status: "todo",
  }, "task-todo");
  assert.equal(changedReplay.response.status, 409);
  assert.equal(changedReplay.body.error.code, "IDEMPOTENCY_CONFLICT");

  const listed = await request(baseUrl, "/v1/tasks?archived=false");
  assert.deepEqual(listed.body.map((task) => task.status), TASK_STATUSES);

  const todo = createdTasks[1];
  const comment = await request(baseUrl, `/v1/tasks/${todo.id}/comments`, {
    method: "POST",
    headers: { "idempotency-key": "comment-one" },
    body: { body: "Verification note" },
  });
  assert.equal(comment.response.status, 201);
  const commentReplay = await request(baseUrl, `/v1/tasks/${todo.id}/comments`, {
    method: "POST",
    headers: { "idempotency-key": "comment-one" },
    body: { body: "Verification note" },
  });
  assert.equal(commentReplay.response.status, 200);
  assert.equal(commentReplay.body.id, comment.body.id);

  const relation = await request(
    baseUrl,
    `/v1/tasks/${todo.id}/relations/blocks/${createdTasks[2].id}`,
    { method: "POST", body: { version: todo.version } },
  );
  assert.equal(relation.response.status, 200);
  assert.equal(relation.body.task.version, todo.version + 1);
  assert.equal(relation.body.task.relations.blocks[0].id, createdTasks[2].id);

  const detail = await request(baseUrl, `/v1/tasks/${todo.id}`);
  assert.equal(detail.response.status, 200);
  assert.equal(detail.body.comments.length, 1);
  assert.deepEqual(detail.body.executions, []);
  assert.deepEqual(detail.body.threadLinks, []);

  const updatedComment = await request(baseUrl, `/v1/comments/${comment.body.id}`, {
    method: "PATCH",
    body: { version: comment.body.version, body: "Updated verification note" },
  });
  assert.equal(updatedComment.response.status, 200);
  assert.equal(updatedComment.body.version, comment.body.version + 1);

  const activities = await request(baseUrl, `/v1/tasks/${todo.id}/activities`);
  assert.equal(activities.response.status, 200);
  assert.ok(activities.body.some((activity) => (
    activity.changes.some((change) => change.field === "relation")
  )));

  const moved = await request(baseUrl, `/v1/tasks/${todo.id}/move`, {
    method: "POST",
    body: { version: detail.body.version, status: "in_progress" },
  });
  assert.equal(moved.response.status, 200);
  assert.equal(moved.body.status, "in_progress");

  const archived = await request(baseUrl, `/v1/tasks/${todo.id}/archive`, {
    method: "POST",
    body: { version: moved.body.version },
  });
  assert.equal(archived.response.status, 200);
  assert.ok(archived.body.archivedAt);
  const archivedList = await request(baseUrl, "/v1/tasks?projectId=local&archived=true");
  assert.equal(archivedList.body.some((task) => task.id === todo.id), true);

  const restored = await request(baseUrl, `/v1/tasks/${todo.id}/restore`, {
    method: "POST",
    body: { version: archived.body.version },
  });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.archivedAt, null);

  const deletedComment = await request(baseUrl, `/v1/comments/${comment.body.id}`, {
    method: "DELETE",
    body: { version: updatedComment.body.version },
  });
  assert.equal(deletedComment.response.status, 200);
  assert.equal((await request(baseUrl, `/v1/tasks/${todo.id}/comments`)).body.length, 0);

  const labeledProject = await request(baseUrl, "/v1/projects/local/labels", {
    method: "POST",
    body: { label: "beta" },
  });
  assert.equal(labeledProject.response.status, 200);
  assert.equal(labeledProject.body.labels.includes("beta"), true);
  const unlabeledProject = await request(baseUrl, "/v1/projects/local/labels", {
    method: "DELETE",
    body: { label: "beta" },
  });
  assert.equal(unlabeledProject.body.labels.includes("beta"), false);

  const temporaryProject = await request(baseUrl, "/v1/projects", {
    method: "POST",
    headers: { "idempotency-key": "temporary-project" },
    body: { id: "temp-v1-api", name: "Temporary project" },
  });
  assert.equal(temporaryProject.response.status, 201);
  const deletedProject = await request(baseUrl, "/v1/projects/temp-v1-api", { method: "DELETE" });
  assert.equal(deletedProject.response.status, 204);
});

test("agent clients cannot create, patch, or move tasks to done through v1 or legacy routes", async () => {
  const { app, baseUrl } = await startServer();
  const pluginHeaders = { "x-taskboard-client": "codex-plugin-mcp" };
  const taskctlHeaders = { "x-taskboard-client": "taskctl" };

  const deniedV1Create = await request(baseUrl, "/v1/tasks", {
    method: "POST",
    headers: { ...pluginHeaders, "idempotency-key": "agent-create-done" },
    body: { projectId: "local", title: "Agent-created done task", status: "done" },
  });
  assert.equal(deniedV1Create.response.status, 403);
  assert.equal(deniedV1Create.body.error.code, "USER_ACCEPTANCE_REQUIRED");

  const deniedLegacyCreate = await request(baseUrl, "/api/tasks", {
    method: "POST",
    headers: taskctlHeaders,
    body: { projectId: "local", title: "Taskctl-created done task", status: "done" },
  });
  assert.equal(deniedLegacyCreate.response.status, 403);
  assert.equal(deniedLegacyCreate.body.error.code, "USER_ACCEPTANCE_REQUIRED");
  assert.equal(app.database.listTasks({ projectId: "local" }).length, 0);

  const task = (await createTask(baseUrl, {
    projectId: "local",
    title: "User-owned acceptance",
    status: "todo",
  }, "user-owned-acceptance")).body;
  const before = app.database.getTask(task.id);
  const beforeActivities = app.database.listTaskActivities(task.id);

  const deniedV1Patch = await request(baseUrl, `/v1/tasks/${task.id}`, {
    method: "PATCH",
    headers: pluginHeaders,
    body: { version: task.version, status: "done" },
  });
  assert.equal(deniedV1Patch.response.status, 403);
  assert.equal(deniedV1Patch.body.error.code, "USER_ACCEPTANCE_REQUIRED");

  const deniedLegacyMove = await request(baseUrl, `/api/tasks/${task.id}/move`, {
    method: "POST",
    headers: taskctlHeaders,
    body: { version: task.version, status: "done" },
  });
  assert.equal(deniedLegacyMove.response.status, 403);
  assert.equal(deniedLegacyMove.body.error.code, "USER_ACCEPTANCE_REQUIRED");
  assert.deepEqual(app.database.getTask(task.id), before);
  assert.deepEqual(app.database.listTaskActivities(task.id), beforeActivities);

  const accepted = await request(baseUrl, `/v1/tasks/${task.id}/move`, {
    method: "POST",
    body: { version: task.version, status: "done" },
  });
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.body.status, "done");
});

test("clean runtime exposes formal identity and validates current-device workspace mappings", async () => {
  const { directory, baseUrl } = await startServer({
    deviceId: "device-m2-test",
    hostId: "host-m2-test",
    appServerObserverEnabled: false,
  });

  const cleanSnapshot = await request(baseUrl, "/v1/runtime/snapshot");
  assert.equal(cleanSnapshot.response.status, 200);
  assert.equal(cleanSnapshot.body.deviceId, "device-m2-test");
  assert.equal(cleanSnapshot.body.hostId, "host-m2-test");
  assert.deepEqual(cleanSnapshot.body.bindings, []);
  assert.deepEqual(cleanSnapshot.body.executions, []);

  const workspaces = await request(baseUrl, "/v1/workspaces?projectId=local");
  assert.equal(workspaces.response.status, 200);
  assert.equal(workspaces.body.length, 1);
  const workspace = workspaces.body[0];
  const workspaceDirectory = path.join(directory, "checked-out-project");
  const nonDirectory = path.join(directory, "not-a-directory");
  await mkdir(workspaceDirectory);
  await writeFile(nonDirectory, "not a workspace");
  const canonicalWorkspaceDirectory = await realpath(workspaceDirectory);

  const missing = await request(baseUrl, `/v1/workspaces/${workspace.id}/binding`, {
    method: "PUT",
    body: {
      version: 0,
      deviceId: "device-m2-test",
      hostId: "host-m2-test",
      absolutePath: path.join(directory, "missing-project"),
    },
  });
  assert.equal(missing.response.status, 400);
  assert.equal(missing.body.error.code, "BINDING_PATH_UNAVAILABLE");
  assert.deepEqual((await request(baseUrl, "/v1/runtime/snapshot")).body.bindings, []);

  const wrongType = await request(baseUrl, `/v1/workspaces/${workspace.id}/binding`, {
    method: "PUT",
    body: {
      version: 0,
      deviceId: "device-m2-test",
      hostId: "host-m2-test",
      absolutePath: nonDirectory,
    },
  });
  assert.equal(wrongType.response.status, 400);
  assert.equal(wrongType.body.error.code, "BINDING_PATH_NOT_DIRECTORY");

  const wrongIdentity = await request(baseUrl, `/v1/workspaces/${workspace.id}/binding`, {
    method: "PUT",
    body: {
      version: 0,
      deviceId: "guessed-device",
      hostId: "host-m2-test",
      absolutePath: workspaceDirectory,
    },
  });
  assert.equal(wrongIdentity.response.status, 409);
  assert.equal(wrongIdentity.body.error.code, "BINDING_IDENTITY_MISMATCH");
  assert.deepEqual((await request(baseUrl, "/v1/runtime/snapshot")).body.bindings, []);

  const mapped = await request(baseUrl, `/v1/workspaces/${workspace.id}/binding`, {
    method: "PUT",
    body: {
      version: 0,
      deviceId: "device-m2-test",
      hostId: "host-m2-test",
      codexProjectId: "codex-project-m2",
      codexHostId: "codex-local",
      absolutePath: path.join(workspaceDirectory, "..", path.basename(workspaceDirectory)),
      verifiedAt: "2000-01-01T00:00:00.000Z",
    },
  });
  assert.equal(mapped.response.status, 201);
  assert.equal(mapped.body.absolutePath, canonicalWorkspaceDirectory);
  assert.equal(mapped.body.codexProjectId, "codex-project-m2");
  assert.equal(mapped.body.codexHostId, "codex-local");
  assert.notEqual(mapped.body.verifiedAt, "2000-01-01T00:00:00.000Z");
  assert.equal(Number.isNaN(Date.parse(mapped.body.verifiedAt)), false);

  const failedReplacement = await request(baseUrl, `/v1/workspaces/${workspace.id}/binding`, {
    method: "PUT",
    body: {
      version: mapped.body.version,
      deviceId: "device-m2-test",
      hostId: "host-m2-test",
      absolutePath: path.join(directory, "still-missing"),
    },
  });
  assert.equal(failedReplacement.response.status, 400);
  const retained = await request(
    baseUrl,
    `/v1/workspaces/${workspace.id}/binding?deviceId=device-m2-test&hostId=host-m2-test`,
  );
  assert.equal(retained.response.status, 200);
  assert.equal(retained.body.absolutePath, canonicalWorkspaceDirectory);
  assert.equal(retained.body.version, mapped.body.version);
});

test("v1 attachment uploads are authenticated, idempotent, direct-shaped, and safely streamed", async () => {
  const { directory, baseUrl } = await startServer();
  const task = (await createTask(baseUrl, {
    projectId: "local",
    title: "Attachment surface",
    status: "todo",
  }, "attachment-surface-task")).body;
  const pathname = `/v1/tasks/${task.id}/attachments`;

  const unauthenticated = await upload(baseUrl, pathname, {
    key: "attachment-without-auth",
    authorized: false,
  });
  assert.equal(unauthenticated.response.status, 401);
  const missingKey = await upload(baseUrl, pathname);
  assert.equal(missingKey.response.status, 400);
  assert.equal(missingKey.body.error.code, "IDEMPOTENCY_KEY_REQUIRED");

  const created = await upload(baseUrl, pathname, {
    key: "attachment-upload-one",
    filename: "verification notes.txt",
    body: "verified attachment body",
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.response.headers.get("idempotency-replayed"), "false");
  assert.equal(created.body.filename, "verification notes.txt");
  assert.equal(created.body.taskId, task.id);
  assert.equal(created.body.commentId, null);
  const attachment = created.body;
  await access(path.join(directory, "attachments", attachment.id));

  const replay = await upload(baseUrl, pathname, {
    key: "attachment-upload-one",
    filename: "verification notes.txt",
    body: "verified attachment body",
  });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.response.headers.get("idempotency-replayed"), "true");
  assert.equal(replay.body.id, attachment.id);
  const changedReplay = await upload(baseUrl, pathname, {
    key: "attachment-upload-one",
    filename: "verification notes.txt",
    body: "different body",
  });
  assert.equal(changedReplay.response.status, 409);
  assert.equal(changedReplay.body.error.code, "IDEMPOTENCY_CONFLICT");

  const listed = await request(baseUrl, pathname);
  assert.equal(listed.response.status, 200);
  assert.ok(Array.isArray(listed.body));
  assert.deepEqual(listed.body.map((entry) => entry.id), [attachment.id]);

  const contentPath = `/v1/attachments/${attachment.id}/content`;
  const missingAuth = await fetch(`${baseUrl}${contentPath}`);
  assert.equal(missingAuth.status, 401);
  const head = await fetch(`${baseUrl}${contentPath}`, {
    method: "HEAD",
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "text/plain");
  assert.equal(head.headers.get("cache-control"), "private, no-store");
  assert.equal(head.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.equal(head.headers.get("x-content-type-options"), "nosniff");
  assert.match(head.headers.get("content-disposition"), /^inline;/);
  assert.equal(Number(head.headers.get("content-length")), Buffer.byteLength("verified attachment body"));
  assert.equal(await head.text(), "");

  const content = await fetch(`${baseUrl}${contentPath}`, {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(content.status, 200);
  assert.equal(await content.text(), "verified attachment body");
  const download = await fetch(`${baseUrl}/v1/attachments/${attachment.id}/download`, {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.match(download.headers.get("content-disposition"), /^attachment;/);
  assert.equal(await download.text(), "verified attachment body");

  const removed = await request(baseUrl, `/v1/attachments/${attachment.id}`, { method: "DELETE" });
  assert.equal(removed.response.status, 204);
  const repeatedDelete = await request(
    baseUrl,
    `/v1/attachments/${attachment.id}`,
    { method: "DELETE" },
  );
  assert.equal(repeatedDelete.response.status, 204);
  await assert.rejects(access(path.join(directory, "attachments", attachment.id)), { code: "ENOENT" });
  const missingContent = await request(baseUrl, contentPath);
  assert.equal(missingContent.response.status, 404);
});

test("v1 comment and permanent task deletion clean all associated attachment files", async () => {
  const { directory, baseUrl } = await startServer();
  const task = (await createTask(baseUrl, {
    projectId: "local",
    title: "Attachment deletion cleanup",
    status: "todo",
  }, "attachment-delete-task")).body;
  const taskAttachment = (await upload(baseUrl, `/v1/tasks/${task.id}/attachments`, {
    key: "delete-task-attachment",
    filename: "task.txt",
  })).body;

  const disposableComment = (await request(baseUrl, `/v1/tasks/${task.id}/comments`, {
    method: "POST",
    headers: { "idempotency-key": "disposable-comment" },
    body: { body: "Delete this comment" },
  })).body;
  const disposableAttachment = (await upload(
    baseUrl,
    `/v1/comments/${disposableComment.id}/attachments`,
    { key: "delete-comment-attachment", filename: "comment.txt" },
  )).body;
  const commentList = await request(
    baseUrl,
    `/v1/comments/${disposableComment.id}/attachments`,
  );
  assert.ok(Array.isArray(commentList.body));
  assert.deepEqual(commentList.body.map((entry) => entry.id), [disposableAttachment.id]);
  const deletedComment = await request(baseUrl, `/v1/comments/${disposableComment.id}`, {
    method: "DELETE",
    body: { version: disposableComment.version },
  });
  assert.equal(deletedComment.response.status, 200);
  await assert.rejects(
    access(path.join(directory, "attachments", disposableAttachment.id)),
    { code: "ENOENT" },
  );

  const cascadingComment = (await request(baseUrl, `/v1/tasks/${task.id}/comments`, {
    method: "POST",
    headers: { "idempotency-key": "cascading-comment" },
    body: { body: "Deleted with task" },
  })).body;
  const cascadingAttachment = (await upload(
    baseUrl,
    `/v1/comments/${cascadingComment.id}/attachments`,
    { key: "cascade-comment-attachment", filename: "cascade.txt" },
  )).body;
  const archived = await request(baseUrl, `/v1/tasks/${task.id}/archive`, {
    method: "POST",
    body: { version: task.version },
  });
  const deletedTask = await request(baseUrl, `/v1/tasks/${task.id}`, {
    method: "DELETE",
    body: { version: archived.body.version },
  });
  assert.equal(deletedTask.response.status, 200);
  assert.deepEqual(
    new Set(deletedTask.body.attachmentIds),
    new Set([taskAttachment.id, cascadingAttachment.id]),
  );
  for (const attachment of [taskAttachment, cascadingAttachment]) {
    await assert.rejects(
      access(path.join(directory, "attachments", attachment.id)),
      { code: "ENOENT" },
    );
  }
});

test("v1 attachment validation blocks traversal, symlinks, oversized bodies, and cleans DB failures", async () => {
  const { app, directory, baseUrl } = await startServer();
  const task = (await createTask(baseUrl, {
    projectId: "local",
    title: "Attachment security",
    status: "todo",
  }, "attachment-security-task")).body;
  const pathname = `/v1/tasks/${task.id}/attachments`;

  const traversal = await upload(baseUrl, pathname, {
    key: "attachment-traversal",
    filename: "../outside.txt",
  });
  assert.equal(traversal.response.status, 400);
  assert.equal(traversal.body.error.code, "INVALID_FILENAME");
  const oversized = await oversizedUpload(baseUrl, pathname);
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error.code, "BODY_TOO_LARGE");

  const createAttachmentIdempotently = app.database.createAttachmentIdempotently.bind(app.database);
  app.database.createAttachmentIdempotently = () => {
    throw new ApiError(409, "SIMULATED_DATABASE_FAILURE", "Simulated database failure");
  };
  const failed = await upload(baseUrl, pathname, {
    key: "attachment-database-failure",
    filename: "must-be-cleaned.txt",
  });
  app.database.createAttachmentIdempotently = createAttachmentIdempotently;
  assert.equal(failed.response.status, 409);
  assert.equal(failed.body.error.code, "SIMULATED_DATABASE_FAILURE");
  const attachmentsDirectory = path.join(directory, "attachments");
  assert.deepEqual(await readdir(attachmentsDirectory), []);

  await mkdir(attachmentsDirectory, { recursive: true });
  const secretPath = path.join(directory, "outside-secret.txt");
  await writeFile(secretPath, "must not be served");
  const symlinkId = "symlink-attachment";
  app.database.createAttachment(task.id, {
    id: symlinkId,
    filename: "link.txt",
    contentType: "text/plain",
    size: 18,
  });
  await symlink(secretPath, path.join(attachmentsDirectory, symlinkId));
  const symlinkResponse = await request(baseUrl, `/v1/attachments/${symlinkId}/content`);
  assert.equal(symlinkResponse.response.status, 409);
  assert.equal(symlinkResponse.body.error.code, "INVALID_ATTACHMENT_STORAGE");

  const encodedTraversal = await request(baseUrl, "/v1/attachments/bad%2Fid/content");
  assert.equal(encodedTraversal.response.status, 400);
  assert.equal(encodedTraversal.body.error.code, "INVALID_PATH");
});

test("v1 attachment upload repairs matching orphan files and rejects corrupt stored content", async () => {
  const { app, directory, baseUrl } = await startServer();
  const task = (await createTask(baseUrl, {
    projectId: "local",
    title: "Attachment recovery",
    status: "todo",
  }, "attachment-recovery-task")).body;
  const pathname = `/v1/tasks/${task.id}/attachments`;
  const attachmentsDirectory = path.join(directory, "attachments");
  await mkdir(attachmentsDirectory, { recursive: true });

  const repairKey = "repair-file-before-database";
  const repairScope = `attachment:create:task:${task.id}`;
  const repairId = deterministicAttachmentId(repairScope, repairKey);
  await writeFile(path.join(attachmentsDirectory, repairId), "recoverable bytes");
  const repaired = await upload(baseUrl, pathname, {
    key: repairKey,
    filename: "recovered.txt",
    body: "recoverable bytes",
  });
  assert.equal(repaired.response.status, 201);
  assert.equal(repaired.body.id, repairId);
  assert.equal(app.database.getIdempotency(repairScope, repairKey).resource_id, repairId);

  const conflictKey = "conflicting-orphan-file";
  const conflictId = deterministicAttachmentId(repairScope, conflictKey);
  await writeFile(path.join(attachmentsDirectory, conflictId), "wrong bytes");
  const conflict = await upload(baseUrl, pathname, {
    key: conflictKey,
    filename: "conflict.txt",
    body: "right bytes",
  });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(app.database.getIdempotency(repairScope, conflictKey), null);

  const truncated = (await upload(baseUrl, pathname, {
    key: "truncated-content",
    filename: "truncated.txt",
    body: "complete content",
  })).body;
  await writeFile(path.join(attachmentsDirectory, truncated.id), "short");
  const truncatedContent = await request(
    baseUrl,
    `/v1/attachments/${truncated.id}/content`,
  );
  assert.equal(truncatedContent.response.status, 409);
  assert.equal(truncatedContent.body.error.code, "ATTACHMENT_CONTENT_INVALID");
});

test("v1 attachment deletion restores pre-commit files and reconciles crash tombstones", async () => {
  const { app, directory, baseUrl } = await startServer();
  const task = (await createTask(baseUrl, {
    projectId: "local",
    title: "Attachment delete recovery",
    status: "todo",
  }, "attachment-delete-recovery-task")).body;
  const pathname = `/v1/tasks/${task.id}/attachments`;
  const attachmentsDirectory = path.join(directory, "attachments");

  const rollbackAttachment = (await upload(baseUrl, pathname, {
    key: "delete-database-rollback",
    body: "restore after DB failure",
  })).body;
  const deleteAttachment = app.database.deleteAttachment.bind(app.database);
  app.database.deleteAttachment = () => {
    throw new ApiError(409, "SIMULATED_DELETE_FAILURE", "Simulated delete failure");
  };
  const failedDelete = await request(
    baseUrl,
    `/v1/attachments/${rollbackAttachment.id}`,
    { method: "DELETE" },
  );
  app.database.deleteAttachment = deleteAttachment;
  assert.equal(failedDelete.response.status, 409);
  assert.equal(failedDelete.body.error.code, "SIMULATED_DELETE_FAILURE");
  assert.equal(
    await access(path.join(attachmentsDirectory, rollbackAttachment.id)).then(() => true),
    true,
  );

  const preCommitCrash = (await upload(baseUrl, pathname, {
    key: "delete-pre-commit-crash",
    body: "pre-commit bytes",
  })).body;
  const preCommitPath = path.join(attachmentsDirectory, preCommitCrash.id);
  const preCommitTombstone = path.join(
    attachmentsDirectory,
    attachmentTombstoneName(preCommitCrash.id),
  );
  await rename(preCommitPath, preCommitTombstone);
  const recoveredContent = await fetch(
    `${baseUrl}/v1/attachments/${preCommitCrash.id}/content`,
    { headers: { authorization: `Bearer ${OWNER_TOKEN}` } },
  );
  assert.equal(recoveredContent.status, 200);
  assert.equal(await recoveredContent.text(), "pre-commit bytes");
  assert.equal(await access(preCommitPath).then(() => true), true);
  await assert.rejects(access(preCommitTombstone), { code: "ENOENT" });

  const postCommitCrash = (await upload(baseUrl, pathname, {
    key: "delete-post-commit-crash",
    body: "post-commit bytes",
  })).body;
  const postCommitPath = path.join(attachmentsDirectory, postCommitCrash.id);
  const postCommitTombstone = path.join(
    attachmentsDirectory,
    attachmentTombstoneName(postCommitCrash.id),
  );
  await rename(postCommitPath, postCommitTombstone);
  app.database.deleteAttachment(postCommitCrash.id);
  const deletedContent = await request(
    baseUrl,
    `/v1/attachments/${postCommitCrash.id}/content`,
  );
  assert.equal(deletedContent.response.status, 404);
  await assert.rejects(access(postCommitTombstone), { code: "ENOENT" });
});

test("runtime mutations reject foreign identity and cross-domain references before writing", async () => {
  const { app, baseUrl } = await startServer({ appServerObserverEnabled: false });
  const task = (await createTask(baseUrl, {
    projectId: "local",
    title: "Runtime boundary task",
    status: "todo",
  }, "runtime-boundary-task")).body;
  const otherTask = (await createTask(baseUrl, {
    projectId: "local",
    title: "Other runtime task",
    status: "todo",
  }, "runtime-boundary-other-task")).body;
  const foreignProject = await request(baseUrl, "/v1/projects", {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-project" },
    body: { id: "foreign-runtime-project", name: "Foreign runtime project" },
  });
  assert.equal(foreignProject.response.status, 201);
  const localWorkspace = (await request(baseUrl, "/v1/workspaces?projectId=local")).body[0];
  const foreignWorkspace = (
    await request(baseUrl, "/v1/workspaces?projectId=foreign-runtime-project")
  ).body[0];

  const foreignClaim = await request(baseUrl, `/v1/tasks/${task.id}/claim`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-foreign-claim" },
    body: {
      expectedVersion: task.version,
      deviceId: "forged-device",
      hostId: "local",
    },
  });
  assert.equal(foreignClaim.response.status, 409);
  assert.equal(foreignClaim.body.error.code, "RUNTIME_IDENTITY_MISMATCH");

  const crossProjectClaim = await request(baseUrl, `/v1/tasks/${task.id}/claim`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-cross-claim" },
    body: {
      expectedVersion: task.version,
      workspaceId: foreignWorkspace.id,
      deviceId: "local-device",
      hostId: "local",
    },
  });
  assert.equal(crossProjectClaim.response.status, 409);
  assert.equal(crossProjectClaim.body.error.code, "WORKSPACE_TASK_PROJECT_MISMATCH");
  assert.equal((await request(baseUrl, `/v1/tasks/${task.id}`)).body.status, "todo");

  const foreignExecution = await request(baseUrl, "/v1/executions", {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-foreign-execution" },
    body: {
      taskId: task.id,
      deviceId: "forged-device",
      hostId: "local",
      source: "manual",
      status: "succeeded",
    },
  });
  assert.equal(foreignExecution.response.status, 409);
  assert.equal(foreignExecution.body.error.code, "RUNTIME_IDENTITY_MISMATCH");

  const crossProjectExecution = await request(baseUrl, "/v1/executions", {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-cross-execution" },
    body: {
      taskId: task.id,
      workspaceId: foreignWorkspace.id,
      deviceId: "local-device",
      hostId: "local",
      source: "manual",
      status: "succeeded",
    },
  });
  assert.equal(crossProjectExecution.response.status, 409);
  assert.equal(crossProjectExecution.body.error.code, "WORKSPACE_TASK_PROJECT_MISMATCH");

  const validExecution = await request(baseUrl, "/v1/executions", {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-valid-execution" },
    body: {
      taskId: task.id,
      workspaceId: localWorkspace.id,
      deviceId: "local-device",
      hostId: "local",
      source: "manual",
      status: "succeeded",
    },
  });
  assert.equal(validExecution.response.status, 201);

  const foreignLink = await request(baseUrl, `/v1/tasks/${task.id}/link-thread`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-foreign-link" },
    body: {
      executionId: validExecution.body.id,
      deviceId: "forged-device",
      hostId: "local",
      threadId: "thread-foreign-identity",
    },
  });
  assert.equal(foreignLink.response.status, 409);
  assert.equal(foreignLink.body.error.code, "RUNTIME_IDENTITY_MISMATCH");

  const missingExecutionIdLink = await request(baseUrl, `/v1/tasks/${task.id}/link-thread`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-missing-execution-id-link" },
    body: {
      deviceId: "local-device",
      hostId: "local",
      threadId: "thread-without-execution-id",
    },
  });
  assert.equal(missingExecutionIdLink.response.status, 400);
  assert.equal(missingExecutionIdLink.body.error.code, "INVALID_FIELD");

  const missingExecutionLink = await request(baseUrl, `/v1/tasks/${task.id}/link-thread`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-missing-link" },
    body: {
      executionId: "execution-does-not-exist",
      deviceId: "local-device",
      hostId: "local",
      threadId: "thread-missing-execution",
    },
  });
  assert.equal(missingExecutionLink.response.status, 404);
  assert.equal(missingExecutionLink.body.error.code, "EXECUTION_NOT_FOUND");

  const otherExecution = app.runtimeDatabase.createExecution({
    id: "execution-other-task",
    taskId: otherTask.id,
    deviceId: "local-device",
    hostId: "local",
    source: "manual",
    status: "succeeded",
  }).execution;
  const crossTaskLink = await request(baseUrl, `/v1/tasks/${task.id}/link-thread`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-cross-task-link" },
    body: {
      executionId: otherExecution.id,
      deviceId: "local-device",
      hostId: "local",
      threadId: "thread-cross-task",
    },
  });
  assert.equal(crossTaskLink.response.status, 409);
  assert.equal(crossTaskLink.body.error.code, "EXECUTION_TASK_MISMATCH");

  const legacyForeignExecution = app.runtimeDatabase.createExecution({
    id: "execution-foreign-identity",
    taskId: task.id,
    deviceId: "legacy-device",
    hostId: "local",
    source: "manual",
    status: "succeeded",
  }).execution;
  const executionIdentityLink = await request(baseUrl, `/v1/tasks/${task.id}/link-thread`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-execution-identity-link" },
    body: {
      executionId: legacyForeignExecution.id,
      deviceId: "local-device",
      hostId: "local",
      threadId: "thread-execution-identity",
    },
  });
  assert.equal(executionIdentityLink.response.status, 409);
  assert.equal(executionIdentityLink.body.error.code, "EXECUTION_IDENTITY_MISMATCH");

  const validLink = await request(baseUrl, `/v1/tasks/${task.id}/link-thread`, {
    method: "POST",
    headers: { "idempotency-key": "runtime-boundary-valid-link" },
    body: {
      executionId: validExecution.body.id,
      deviceId: "local-device",
      hostId: "local",
      threadId: "thread-valid-runtime-link",
    },
  });
  assert.equal(validLink.response.status, 201);
  assert.equal(validLink.body.executionId, validExecution.body.id);
});

test("claim atomically checks Task version, advances todo, and creates one active Execution", async () => {
  const { app, baseUrl } = await startServer();
  const created = await createTask(baseUrl, {
    projectId: "local",
    title: "Atomic claim",
    status: "todo",
  }, "claim-task");
  const task = created.body;

  const stale = await request(baseUrl, `/v1/tasks/${task.id}/claim`, {
    method: "POST",
    headers: {
      "idempotency-key": "claim-stale",
      "x-taskboard-client": "codex-plugin-mcp",
    },
    body: {
      expectedVersion: task.version + 1,
      deviceId: "local-device",
      hostId: "local",
      source: "codex",
    },
  });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.body.error.code, "VERSION_CONFLICT");
  assert.equal((await request(baseUrl, `/v1/tasks/${task.id}`)).body.status, "todo");
  assert.equal((await request(baseUrl, "/v1/runtime/snapshot")).body.executions.length, 0);

  const claimBody = {
    expectedVersion: task.version,
    deviceId: "local-device",
    hostId: "local",
    source: "codex",
    threadId: "thread-a",
    runId: "turn-a",
    detail: { message: "Claimed by the Codex Skill" },
  };
  const claimed = await request(baseUrl, `/v1/tasks/${task.id}/claim`, {
    method: "POST",
    headers: {
      "idempotency-key": "claim-success",
      "x-taskboard-client": "codex-plugin-mcp",
    },
    body: claimBody,
  });
  assert.equal(claimed.response.status, 201);
  assert.equal(claimed.body.task.status, "in_progress");
  assert.equal(claimed.body.task.version, task.version + 1);
  assert.equal(claimed.body.execution.status, "queued");
  assert.equal(claimed.body.execution.source, "codex");
  assert.equal(claimed.body.execution.taskId, task.id);
  assert.equal(
    app.database.listTaskActivities(task.id).at(-1).actorType,
    "agent",
  );

  const replay = await request(baseUrl, `/v1/tasks/${task.id}/claim`, {
    method: "POST",
    headers: { "idempotency-key": "claim-success" },
    body: claimBody,
  });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.response.headers.get("idempotency-replayed"), "true");
  assert.equal(replay.body.execution.id, claimed.body.execution.id);

  const duplicate = await request(baseUrl, `/v1/tasks/${task.id}/claim`, {
    method: "POST",
    headers: { "idempotency-key": "claim-again" },
    body: { ...claimBody, expectedVersion: claimed.body.task.version },
  });
  assert.equal(duplicate.response.status, 409);
  assert.equal(duplicate.body.error.code, "EXECUTION_ACTIVE");

  const finished = await request(baseUrl, `/v1/executions/${claimed.body.execution.id}`, {
    method: "PATCH",
    body: { version: claimed.body.execution.version, status: "succeeded" },
  });
  assert.equal(finished.response.status, 200);
  assert.equal(finished.body.status, "succeeded");
  const taskAfterRuntimeUpdate = await request(baseUrl, `/v1/tasks/${task.id}`);
  assert.equal(taskAfterRuntimeUpdate.body.status, "in_progress");
  assert.equal(taskAfterRuntimeUpdate.body.version, claimed.body.task.version);
  assert.equal(taskAfterRuntimeUpdate.body.threadLinks[0].threadId, "thread-a");

  const secondTask = (await createTask(baseUrl, {
    projectId: "local",
    title: "Blocked atomic claim",
    status: "todo",
  }, "claim-task-two")).body;
  await request(baseUrl, "/v1/executions", {
    method: "POST",
    headers: { "idempotency-key": "execution-two" },
    body: {
      taskId: secondTask.id,
      deviceId: "local-device",
      hostId: "local",
      source: "manual",
      status: "running",
    },
  });
  const activeConflict = await request(baseUrl, `/v1/tasks/${secondTask.id}/claim`, {
    method: "POST",
    headers: { "idempotency-key": "claim-two" },
    body: {
      expectedVersion: secondTask.version,
      deviceId: "local-device",
      hostId: "local",
    },
  });
  assert.equal(activeConflict.response.status, 409);
  assert.equal(activeConflict.body.error.code, "EXECUTION_ACTIVE");
  assert.equal((await request(baseUrl, `/v1/tasks/${secondTask.id}`)).body.status, "todo");
});

function invalidationReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async () => {
    for (;;) {
      const separator = buffer.indexOf("\n\n");
      if (separator >= 0) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const data = block.split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) return JSON.parse(data);
        continue;
      }
      const result = await reader.read();
      if (result.done) throw new Error("SSE stream closed before an invalidation");
      buffer += decoder.decode(result.value, { stream: true }).replaceAll("\r\n", "\n");
    }
  };
  return { next, cancel: () => reader.cancel() };
}

test("v1 SSE contains only revision and scope and reconnect begins with snapshot invalidation", async () => {
  const { baseUrl } = await startServer();
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/v1/events`, {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const invalidations = invalidationReader(response);
  const connected = await invalidations.next();
  assert.deepEqual(Object.keys(connected).sort(), ["revision", "scope"]);
  assert.equal(connected.scope, "runtime");

  const created = await createTask(baseUrl, {
    projectId: "local",
    title: "SSE task",
    status: "backlog",
  }, "sse-task");
  assert.equal(created.response.status, 201);
  const mutation = await invalidations.next();
  assert.deepEqual(Object.keys(mutation).sort(), ["revision", "scope"]);
  assert.equal(mutation.scope, "tasks");
  assert.ok(mutation.revision > connected.revision);
  controller.abort();
  await invalidations.cancel().catch(() => {});
});
