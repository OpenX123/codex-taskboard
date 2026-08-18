import assert from "node:assert/strict";
import test from "node:test";

import {
  attachmentContentUrl,
  createComment,
  createTask,
  deleteAttachment,
  listAttachments,
  listProjects,
  listTasks,
  taskboardAttachmentContentPath,
  uploadAttachment,
} from "../web/src/api.ts";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const v1Task = {
  id: "task-1",
  identifier: "LOCAL-1",
  projectId: "local",
  title: "Implement v1 client",
  description: "",
  status: "todo",
  priority: "none",
  labels: [],
  sortOrder: 1000,
  participants: [],
  previewImage: null,
  activityKey: "task-1:1",
  activityUpdatedAt: "2026-08-15T00:00:00.000Z",
  creatorType: "user",
  creatorId: "local-user",
  creatorName: "Local user",
  creatorAvatarUrl: null,
  assignee: { type: "user", id: "local-user", name: "Local user", avatarUrl: null },
  workflowId: null,
  startDate: null,
  dueDate: null,
  recurrence: null,
  source: "local",
  externalUrl: null,
  archivedAt: null,
  relations: { parent: null, subIssues: [], blockedBy: [], blocks: [], related: [] },
  version: 1,
  createdAt: "2026-08-15T00:00:00.000Z",
  updatedAt: "2026-08-15T00:00:00.000Z",
};

test("web domain client uses authenticated /v1 DTOs and retries a lost create response idempotently", async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const origin = "http://127.0.0.1:49152";
  const token = "b".repeat(64);
  const calls = [];
  let taskCreateAttempts = 0;
  let attachmentUploadAttempts = 0;
  const attachment = {
    id: "attachment-1",
    taskId: "task-1",
    commentId: null,
    filename: "evidence.txt",
    contentType: "text/plain",
    size: 8,
    createdAt: v1Task.createdAt,
  };
  globalThis.window = { __CODEX_TASKBOARD_SESSION__: { origin, token } };
  globalThis.document = { baseURI: `${origin}/` };
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(url);
    calls.push({ target, init, idempotencyKey: new Headers(init.headers).get("idempotency-key") });
    if (target.pathname === "/v1/projects") {
      return json([{
        id: "local",
        name: "Local",
        source: "local",
        labels: [],
        issueCount: 1,
        createdAt: v1Task.createdAt,
        updatedAt: v1Task.updatedAt,
      }]);
    }
    if (target.pathname === "/v1/tasks" && (init.method ?? "GET") === "GET") {
      return json([v1Task]);
    }
    if (target.pathname === "/v1/tasks" && init.method === "POST") {
      taskCreateAttempts += 1;
      if (taskCreateAttempts === 1) throw new TypeError("simulated lost response");
      return json(v1Task, 201);
    }
    if (target.pathname === "/v1/tasks/task-1/comments") {
      return json({
        id: "comment-1",
        taskId: "task-1",
        body: "Done",
        authorType: "user",
        authorId: "local-user",
        authorName: "Local user",
        authorAvatarUrl: null,
        attachments: [],
        version: 1,
        createdAt: v1Task.createdAt,
        updatedAt: v1Task.updatedAt,
      }, 201);
    }
    if (target.pathname === "/v1/tasks/task-1/attachments" && init.method === "POST") {
      attachmentUploadAttempts += 1;
      if (attachmentUploadAttempts === 1) throw new TypeError("simulated lost upload response");
      return json(attachment, 201);
    }
    if (target.pathname === "/v1/tasks/task-1/attachments") {
      return json([attachment]);
    }
    if (target.pathname === "/v1/attachments/attachment-1" && init.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${target.pathname}`);
  };

  try {
    const projects = await listProjects();
    assert.equal(projects[0].workspacePath, null);
    const tasks = await listTasks("local");
    assert.equal(tasks[0].threadId, null);
    assert.deepEqual(tasks[0].conversationRefs, []);

    const created = await createTask("local", {
      title: v1Task.title,
      description: "",
      status: "todo",
      priority: "none",
      labels: [],
      developmentContext: null,
      startDate: null,
      dueDate: null,
      recurrence: null,
    });
    assert.equal(created.id, "task-1");
    const createCalls = calls.filter(({ target, init }) => (
      target.pathname === "/v1/tasks" && init.method === "POST"
    ));
    assert.equal(createCalls.length, 2);
    assert.ok(createCalls[0].idempotencyKey?.startsWith("task-create:"));
    assert.equal(createCalls[1].idempotencyKey, createCalls[0].idempotencyKey);

    const comment = await createComment("task-1", "Done");
    assert.equal(comment.threadBinding, null);
    assert.ok(calls.at(-1).idempotencyKey?.startsWith("comment-create:"));

    const uploaded = await uploadAttachment(
      "task-1",
      new File(["evidence"], "evidence.txt", { type: "text/plain" }),
    );
    assert.equal(uploaded.id, attachment.id);
    const uploadCalls = calls.filter(({ target, init }) => (
      target.pathname === "/v1/tasks/task-1/attachments" && init.method === "POST"
    ));
    assert.equal(uploadCalls.length, 2);
    assert.ok(uploadCalls[0].idempotencyKey?.startsWith("task-attachment-upload:"));
    assert.equal(uploadCalls[1].idempotencyKey, uploadCalls[0].idempotencyKey);
    assert.deepEqual(await listAttachments("task-1"), [attachment]);
    assert.equal(attachmentContentUrl(attachment), "/v1/attachments/attachment-1/content");
    assert.equal(
      taskboardAttachmentContentPath("api/attachments/attachment-1/content"),
      "/v1/attachments/attachment-1/content",
    );
    await deleteAttachment(attachment);

    for (const { target, init } of calls) {
      assert.equal(target.origin, origin);
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${token}`);
    }
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  }
});
