import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_PROJECT_ID,
  TASK_PRIORITIES,
  TASK_STATUSES,
  isTaskPriority,
  isTaskStatus,
} from "../shared/domain.mjs";
import {
  EXECUTION_SOURCES,
  EXECUTION_STATUSES,
  isExecutionSource,
  isExecutionStatus,
  isWorkspaceKind,
} from "../shared/runtime-domain.mjs";
import { ApiError } from "./database.mjs";

const ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,254}[A-Za-z0-9])?$/;
const PROJECT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,126}[A-Za-z0-9])?$/;
const RELATION_TYPES = ["parent", "blocks", "blocked_by", "related"];
const ATTACHMENT_BODY_LIMIT = 25 * 1024 * 1024;

function assertPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "INVALID_BODY", "Request body must be a JSON object");
  }
}

function assertAllowedKeys(value, allowed) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new ApiError(
      400,
      "UNKNOWN_FIELD",
      `Unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`,
    );
  }
}

function assertAllowedQuery(searchParams, allowed, routeLabel) {
  for (const key of searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new ApiError(
        400,
        "UNKNOWN_QUERY_PARAMETER",
        `${routeLabel} does not accept query parameter '${key}'`,
      );
    }
    if (searchParams.getAll(key).length !== 1) {
      throw new ApiError(
        400,
        "INVALID_QUERY_PARAMETER",
        `Query parameter '${key}' cannot be repeated`,
      );
    }
  }
}

function assertNoQuery(searchParams, routeLabel) {
  assertAllowedQuery(searchParams, new Set(), routeLabel);
}

function decodeSegment(value, name) {
  let result;
  try {
    result = decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "INVALID_PATH", `${name} contains invalid encoding`);
  }
  if (!result || result.length > 256 || result.includes("\0")) {
    throw new ApiError(400, "INVALID_PATH", `${name} is invalid`);
  }
  return result;
}

function stringField(value, name, { required = false, nullable = false, maxLength = 256 } = {}) {
  if (value === undefined) {
    if (required) throw new ApiError(400, "INVALID_FIELD", `'${name}' is required`);
    return undefined;
  }
  if (value === null) {
    if (nullable) return null;
    throw new ApiError(400, "INVALID_FIELD", `'${name}' cannot be null`);
  }
  if (typeof value !== "string" || value.length > maxLength) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' must be a string of at most ${maxLength} characters`);
  }
  if (required && value.trim() === "") {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' cannot be empty`);
  }
  return value;
}

function idField(value, name, { required = true, nullable = false } = {}) {
  const result = stringField(value, name, { required, nullable, maxLength: 256 });
  if (result !== undefined && result !== null && !ID_PATTERN.test(result)) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' contains unsupported characters`);
  }
  return result;
}

function projectIdField(value, { required = true } = {}) {
  const result = stringField(value, "projectId", { required, maxLength: 64 });
  if (result !== undefined && !PROJECT_ID_PATTERN.test(result)) {
    throw new ApiError(400, "INVALID_FIELD", "'projectId' must be a lowercase slug");
  }
  return result;
}

function integerField(value, name, { minimum = 0 } = {}) {
  if (!Number.isInteger(value) || value < minimum) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' must be an integer of at least ${minimum}`);
  }
  return value;
}

function nullableIsoDate(value, name) {
  const result = stringField(value, name, { nullable: true, maxLength: 64 });
  if (result !== null && result !== undefined && Number.isNaN(Date.parse(result))) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' must be an ISO timestamp or null`);
  }
  return result;
}

function objectField(value, name, { fallback = undefined } = {}) {
  if (value === undefined) return fallback;
  assertPlainObject(value);
  return value;
}

function executionSourceField(value, fallback = "manual") {
  const source = value ?? fallback;
  if (!isExecutionSource(source)) {
    throw new ApiError(
      400,
      "INVALID_FIELD",
      `'source' must be one of: ${EXECUTION_SOURCES.join(", ")}`,
    );
  }
  return source;
}

function labelsField(value) {
  if (!Array.isArray(value) || value.length > 100) {
    throw new ApiError(400, "INVALID_FIELD", "'labels' must be an array with at most 100 entries");
  }
  const labels = value.map((label, index) => {
    const result = stringField(label, `labels[${index}]`, { required: true, maxLength: 64 }).trim();
    if (!result) throw new ApiError(400, "INVALID_FIELD", "Labels cannot be blank");
    return result;
  });
  if (new Set(labels).size !== labels.length) {
    throw new ApiError(400, "INVALID_FIELD", "Labels must be unique");
  }
  return labels;
}

function versionField(value) {
  return integerField(value, "version", { minimum: 1 });
}

function slugify(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function parseProjectCreate(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["id", "name"]));
  const name = stringField(body.name, "name", { required: true, maxLength: 120 });
  const id = projectIdField(body.id ?? slugify(name));
  return { id, name, workspacePath: null };
}

function parseProjectLabel(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["label"]));
  return stringField(body.label, "label", { required: true, maxLength: 64 }).trim();
}

function parseRecurrence(value) {
  if (value === undefined || value === null) return value;
  assertPlainObject(value);
  assertAllowedKeys(value, new Set(["interval", "unit"]));
  const interval = integerField(value.interval, "recurrence.interval", { minimum: 1 });
  if (!['day', 'week', 'month'].includes(value.unit)) {
    throw new ApiError(400, "INVALID_FIELD", "'recurrence.unit' must be day, week, or month");
  }
  return { interval, unit: value.unit };
}

function parseTaskCreate(body, actor) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "projectId",
    "title",
    "description",
    "status",
    "priority",
    "labels",
    "sortOrder",
    "workflowId",
    "startDate",
    "dueDate",
    "recurrence",
  ]));
  const status = body.status ?? "backlog";
  if (!isTaskStatus(status)) {
    throw new ApiError(400, "INVALID_FIELD", `'status' must be one of: ${TASK_STATUSES.join(", ")}`);
  }
  const priority = body.priority ?? "none";
  if (!isTaskPriority(priority)) {
    throw new ApiError(400, "INVALID_FIELD", `'priority' must be one of: ${TASK_PRIORITIES.join(", ")}`);
  }
  const sortOrder = body.sortOrder;
  if (sortOrder !== undefined && (!Number.isFinite(sortOrder) || Math.abs(sortOrder) > 1e12)) {
    throw new ApiError(400, "INVALID_FIELD", "'sortOrder' must be a finite number");
  }
  const recurrence = parseRecurrence(body.recurrence ?? null);
  const dueDate = nullableIsoDate(body.dueDate ?? null, "dueDate");
  if (recurrence && !dueDate) {
    throw new ApiError(400, "INVALID_FIELD", "A recurring task requires 'dueDate'");
  }
  return {
    projectId: projectIdField(body.projectId ?? DEFAULT_PROJECT_ID),
    title: stringField(body.title, "title", { required: true, maxLength: 240 }),
    description: stringField(body.description ?? "", "description", { maxLength: 100_000 }),
    status,
    priority,
    labels: body.labels === undefined ? [] : labelsField(body.labels),
    sortOrder,
    threadId: undefined,
    threadBinding: undefined,
    actor,
    assignee: actor,
    workflowId: stringField(body.workflowId ?? null, "workflowId", { nullable: true, maxLength: 128 }),
    developmentContext: null,
    startDate: nullableIsoDate(body.startDate ?? null, "startDate"),
    dueDate,
    recurrence,
  };
}

function parseTaskPatch(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "version",
    "projectId",
    "title",
    "description",
    "status",
    "priority",
    "labels",
    "workflowId",
    "startDate",
    "dueDate",
    "recurrence",
  ]));
  const version = versionField(body.version);
  const changes = {};
  if (body.projectId !== undefined) changes.projectId = projectIdField(body.projectId);
  if (body.title !== undefined) {
    changes.title = stringField(body.title, "title", { required: true, maxLength: 240 });
  }
  if (body.description !== undefined) {
    changes.description = stringField(body.description, "description", { maxLength: 100_000 });
  }
  if (body.status !== undefined) {
    if (!isTaskStatus(body.status)) {
      throw new ApiError(400, "INVALID_FIELD", `'status' must be one of: ${TASK_STATUSES.join(", ")}`);
    }
    changes.status = body.status;
  }
  if (body.priority !== undefined) {
    if (!isTaskPriority(body.priority)) {
      throw new ApiError(400, "INVALID_FIELD", `'priority' must be one of: ${TASK_PRIORITIES.join(", ")}`);
    }
    changes.priority = body.priority;
  }
  if (body.labels !== undefined) changes.labels = labelsField(body.labels);
  if (body.workflowId !== undefined) {
    changes.workflowId = stringField(body.workflowId, "workflowId", { nullable: true, maxLength: 128 });
  }
  if (body.startDate !== undefined) changes.startDate = nullableIsoDate(body.startDate, "startDate");
  if (body.dueDate !== undefined) changes.dueDate = nullableIsoDate(body.dueDate, "dueDate");
  if (body.recurrence !== undefined) changes.recurrence = parseRecurrence(body.recurrence);
  if (Object.keys(changes).length === 0) {
    throw new ApiError(400, "INVALID_BODY", "PATCH requires at least one task field");
  }
  return { version, changes };
}

function parseTaskAction(body, action) {
  assertPlainObject(body);
  const allowed = action === "move"
    ? new Set(["version", "status", "sortOrder"])
    : new Set(["version"]);
  assertAllowedKeys(body, allowed);
  const result = { version: versionField(body.version) };
  if (action === "move") {
    if (!isTaskStatus(body.status)) {
      throw new ApiError(400, "INVALID_FIELD", `'status' must be one of: ${TASK_STATUSES.join(", ")}`);
    }
    if (body.sortOrder !== undefined && (!Number.isFinite(body.sortOrder) || Math.abs(body.sortOrder) > 1e12)) {
      throw new ApiError(400, "INVALID_FIELD", "'sortOrder' must be a finite number");
    }
    result.status = body.status;
    result.sortOrder = body.sortOrder;
  }
  return result;
}

function parseCommentCreate(body, actor) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["body"]));
  return {
    body: stringField(body.body ?? "", "body", { maxLength: 100_000 }),
    threadId: undefined,
    threadBinding: undefined,
    actor,
  };
}

function parseCommentPatch(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["version", "body"]));
  return {
    version: versionField(body.version),
    body: stringField(body.body, "body", { required: true, maxLength: 100_000 }),
  };
}

function parseLogicalWorkspaceCreate(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["projectId", "name", "kind", "repoKey", "branch"]));
  const kind = body.kind ?? "folder";
  if (!isWorkspaceKind(kind)) {
    throw new ApiError(400, "INVALID_FIELD", "'kind' must be folder or worktree");
  }
  return {
    projectId: projectIdField(body.projectId ?? DEFAULT_PROJECT_ID),
    name: stringField(body.name, "name", { required: true, maxLength: 160 }),
    kind,
    repoKey: stringField(body.repoKey ?? null, "repoKey", { nullable: true, maxLength: 512 }),
    branch: stringField(body.branch ?? null, "branch", { nullable: true, maxLength: 512 }),
  };
}

function parseLogicalWorkspacePatch(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["version", "projectId", "name", "kind", "repoKey", "branch"]));
  const version = versionField(body.version);
  const changes = {};
  if (body.projectId !== undefined) changes.projectId = projectIdField(body.projectId);
  if (body.name !== undefined) {
    changes.name = stringField(body.name, "name", { required: true, maxLength: 160 });
  }
  if (body.kind !== undefined) {
    if (!isWorkspaceKind(body.kind)) {
      throw new ApiError(400, "INVALID_FIELD", "'kind' must be folder or worktree");
    }
    changes.kind = body.kind;
  }
  if (body.repoKey !== undefined) {
    changes.repoKey = stringField(body.repoKey, "repoKey", { nullable: true, maxLength: 512 });
  }
  if (body.branch !== undefined) {
    changes.branch = stringField(body.branch, "branch", { nullable: true, maxLength: 512 });
  }
  if (Object.keys(changes).length === 0) {
    throw new ApiError(400, "INVALID_BODY", "PATCH requires at least one workspace field");
  }
  return { version, changes };
}

function parseBindingPut(body, workspaceId) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "version",
    "deviceId",
    "hostId",
    "codexProjectId",
    "codexHostId",
    "absolutePath",
    "repoFingerprint",
    "verifiedAt",
  ]));
  const absolutePath = stringField(body.absolutePath, "absolutePath", {
    required: true,
    maxLength: 4096,
  });
  if (absolutePath.includes("\0") || !path.isAbsolute(absolutePath)) {
    throw new ApiError(400, "INVALID_FIELD", "'absolutePath' must be an absolute path");
  }
  const codexProjectId = stringField(body.codexProjectId ?? null, "codexProjectId", {
    nullable: true,
    maxLength: 512,
  });
  const codexHostId = stringField(body.codexHostId ?? null, "codexHostId", {
    nullable: true,
    maxLength: 512,
  });
  if (Boolean(codexProjectId) !== Boolean(codexHostId)) {
    throw new ApiError(
      400,
      "INVALID_FIELD",
      "'codexProjectId' and 'codexHostId' must be provided together",
    );
  }
  return {
    version: integerField(body.version, "version", { minimum: 0 }),
    binding: {
      workspaceId,
      deviceId: idField(body.deviceId, "deviceId"),
      hostId: idField(body.hostId, "hostId"),
      codexProjectId,
      codexHostId,
      absolutePath,
      repoFingerprint: stringField(body.repoFingerprint ?? null, "repoFingerprint", {
        nullable: true,
        maxLength: 512,
      }),
      verifiedAt: nullableIsoDate(body.verifiedAt ?? null, "verifiedAt"),
    },
  };
}

async function verifyCurrentDeviceBinding(binding, { deviceId, hostId }) {
  if (binding.deviceId !== deviceId || binding.hostId !== hostId) {
    throw new ApiError(
      409,
      "BINDING_IDENTITY_MISMATCH",
      "Workspace bindings can only be written for this service's device and host identity",
    );
  }

  let canonicalPath;
  try {
    canonicalPath = await realpath(binding.absolutePath);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes(error?.code)) {
      throw new ApiError(
        400,
        "BINDING_PATH_UNAVAILABLE",
        "The workspace path must be an accessible directory on this device",
      );
    }
    throw error;
  }

  let metadata;
  try {
    metadata = await lstat(canonicalPath);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes(error?.code)) {
      throw new ApiError(
        400,
        "BINDING_PATH_UNAVAILABLE",
        "The workspace path must be an accessible directory on this device",
      );
    }
    throw error;
  }
  if (!metadata.isDirectory()) {
    throw new ApiError(
      400,
      "BINDING_PATH_NOT_DIRECTORY",
      "The workspace path must identify a directory",
    );
  }

  return {
    ...binding,
    absolutePath: canonicalPath,
    verifiedAt: new Date().toISOString(),
  };
}

function parseExecutionCreate(body, taskId = undefined) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "taskId",
    "workspaceId",
    "deviceId",
    "hostId",
    "source",
    "sourceInstanceId",
    "threadId",
    "runId",
    "status",
    "detail",
    "startedAt",
    "finishedAt",
  ]));
  const status = body.status ?? "queued";
  if (!isExecutionStatus(status)) {
    throw new ApiError(
      400,
      "INVALID_FIELD",
      `'status' must be one of: ${EXECUTION_STATUSES.join(", ")}`,
    );
  }
  return {
    taskId: idField(taskId ?? body.taskId, "taskId"),
    workspaceId: idField(body.workspaceId ?? null, "workspaceId", { nullable: true }),
    deviceId: idField(body.deviceId, "deviceId"),
    hostId: idField(body.hostId, "hostId"),
    source: executionSourceField(body.source),
    sourceInstanceId: idField(body.sourceInstanceId ?? null, "sourceInstanceId", { nullable: true }),
    threadId: stringField(body.threadId ?? null, "threadId", { nullable: true, maxLength: 256 }),
    runId: stringField(body.runId ?? null, "runId", { nullable: true, maxLength: 256 }),
    status,
    detail: objectField(body.detail, "detail", { fallback: {} }),
    startedAt: nullableIsoDate(body.startedAt, "startedAt") ?? undefined,
    finishedAt: nullableIsoDate(body.finishedAt, "finishedAt") ?? undefined,
  };
}

function parseTaskClaim(body, taskId) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "expectedVersion",
    "workspaceId",
    "deviceId",
    "hostId",
    "source",
    "sourceInstanceId",
    "threadId",
    "runId",
    "detail",
  ]));
  return {
    expectedVersion: integerField(body.expectedVersion, "expectedVersion", { minimum: 1 }),
    execution: {
      taskId,
      workspaceId: idField(body.workspaceId ?? null, "workspaceId", { nullable: true }),
      deviceId: idField(body.deviceId, "deviceId"),
      hostId: idField(body.hostId, "hostId"),
      source: executionSourceField(body.source, "codex"),
      sourceInstanceId: idField(body.sourceInstanceId ?? null, "sourceInstanceId", {
        nullable: true,
      }),
      threadId: stringField(body.threadId ?? null, "threadId", {
        nullable: true,
        maxLength: 256,
      }),
      runId: stringField(body.runId ?? null, "runId", { nullable: true, maxLength: 256 }),
      detail: objectField(body.detail, "detail", { fallback: {} }),
    },
  };
}

function parseExecutionPatch(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "version",
    "workspaceId",
    "sourceInstanceId",
    "threadId",
    "runId",
    "status",
    "detail",
    "finishedAt",
  ]));
  const version = versionField(body.version);
  const changes = {};
  if (body.workspaceId !== undefined) {
    changes.workspaceId = idField(body.workspaceId, "workspaceId", { nullable: true });
  }
  if (body.sourceInstanceId !== undefined) {
    changes.sourceInstanceId = idField(body.sourceInstanceId, "sourceInstanceId", { nullable: true });
  }
  if (body.threadId !== undefined) {
    changes.threadId = stringField(body.threadId, "threadId", { nullable: true, maxLength: 256 });
  }
  if (body.runId !== undefined) {
    changes.runId = stringField(body.runId, "runId", { nullable: true, maxLength: 256 });
  }
  if (body.status !== undefined) {
    if (!isExecutionStatus(body.status)) {
      throw new ApiError(
        400,
        "INVALID_FIELD",
        `'status' must be one of: ${EXECUTION_STATUSES.join(", ")}`,
      );
    }
    changes.status = body.status;
  }
  if (body.detail !== undefined) changes.detail = objectField(body.detail, "detail");
  if (body.finishedAt !== undefined) {
    changes.finishedAt = nullableIsoDate(body.finishedAt, "finishedAt");
  }
  if (Object.keys(changes).length === 0) {
    throw new ApiError(400, "INVALID_BODY", "PATCH requires at least one execution field");
  }
  return { version, changes };
}

function parseThreadLinkCreate(body, taskId) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "executionId",
    "deviceId",
    "hostId",
    "provider",
    "threadId",
    "runId",
  ]));
  return {
    taskId,
    executionId: idField(body.executionId, "executionId"),
    deviceId: idField(body.deviceId, "deviceId"),
    hostId: idField(body.hostId, "hostId"),
    provider: idField(body.provider ?? "codex", "provider"),
    threadId: stringField(body.threadId, "threadId", { required: true, maxLength: 256 }),
    runId: stringField(body.runId ?? null, "runId", { nullable: true, maxLength: 256 }),
  };
}

function projectForV1(project) {
  if (!project) return null;
  const { workspacePath: _legacyDevicePath, ...result } = project;
  return result;
}

function taskForV1(task) {
  if (!task) return null;
  const {
    threadId: _legacyThreadId,
    threadBinding: _legacyThreadBinding,
    legacyLocalThreadId: _legacyLocalThreadId,
    developmentContext: _legacyDevelopmentContext,
    conversationRefs: _legacyConversationRefs,
    ...result
  } = task;
  return result;
}

function commentForV1(comment) {
  const {
    threadId: _legacyThreadId,
    threadBinding: _legacyThreadBinding,
    legacyLocalThreadId: _legacyLocalThreadId,
    ...result
  } = comment;
  return result;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
}

function fingerprint(body) {
  return createHash("sha256").update(JSON.stringify(stableValue(body))).digest("hex");
}

function deterministicId(scope, key) {
  const hex = createHash("sha256").update(`${scope}\0${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function attachmentRequestFingerprint(metadata, body) {
  return createHash("sha256")
    .update(metadata.filename)
    .update("\0")
    .update(metadata.contentType)
    .update("\0")
    .update(String(body.length))
    .update("\0")
    .update(body)
    .digest("hex");
}

function attachmentStorageChildPath(attachmentsDirectory, childName) {
  const root = path.resolve(attachmentsDirectory);
  const filename = path.resolve(root, childName);
  if (path.dirname(filename) !== root) {
    throw new ApiError(500, "INVALID_ATTACHMENT_STORAGE", "Attachment storage path is invalid");
  }
  return filename;
}

function attachmentStoragePath(attachmentsDirectory, attachmentId) {
  if (!ID_PATTERN.test(attachmentId)) {
    throw new ApiError(500, "INVALID_ATTACHMENT_STORAGE", "Attachment storage id is invalid");
  }
  return attachmentStorageChildPath(attachmentsDirectory, attachmentId);
}

async function ensureAttachmentStorageDirectory(attachmentsDirectory) {
  const root = path.resolve(attachmentsDirectory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootStats = await lstat(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new ApiError(
      409,
      "INVALID_ATTACHMENT_STORAGE",
      "Attachment storage must be a local directory, not a symbolic link",
    );
  }
  await chmod(root, 0o700);
  return root;
}

async function openStoredAttachment(attachmentsDirectory, attachmentId, expectedSize) {
  await ensureAttachmentStorageDirectory(attachmentsDirectory);
  const filename = attachmentStoragePath(attachmentsDirectory, attachmentId);
  let handle;
  try {
    const preOpenStats = await lstat(filename);
    if (preOpenStats.isSymbolicLink()) {
      throw new ApiError(409, "INVALID_ATTACHMENT_STORAGE", "Attachment content cannot be a symbolic link");
    }
    if (!preOpenStats.isFile()) {
      throw new ApiError(409, "INVALID_ATTACHMENT_STORAGE", "Attachment content is not a regular file");
    }
    handle = await open(
      filename,
      fsConstants.O_RDONLY
        | (fsConstants.O_NONBLOCK ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const fileStats = await handle.stat();
    if (!fileStats.isFile()) {
      throw new ApiError(409, "INVALID_ATTACHMENT_STORAGE", "Attachment content is not a regular file");
    }
    if (expectedSize !== undefined && fileStats.size !== expectedSize) {
      throw new ApiError(
        409,
        "ATTACHMENT_CONTENT_INVALID",
        "Attachment content size does not match its stored metadata",
      );
    }
    return { filename, handle, fileStats };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error?.code === "ENOENT") {
      throw new ApiError(404, "ATTACHMENT_CONTENT_NOT_FOUND", "Attachment content does not exist");
    }
    if (error?.code === "ELOOP") {
      throw new ApiError(409, "INVALID_ATTACHMENT_STORAGE", "Attachment content cannot be a symbolic link");
    }
    throw error;
  }
}

async function writeOrVerifyStoredAttachment(attachmentsDirectory, attachmentId, body) {
  await ensureAttachmentStorageDirectory(attachmentsDirectory);
  const filename = attachmentStoragePath(attachmentsDirectory, attachmentId);
  let handle;
  try {
    handle = await open(
      filename,
      fsConstants.O_WRONLY
        | fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await handle.writeFile(body);
    await handle.sync();
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") {
      const createdFile = handle !== undefined;
      await handle?.close().catch(() => {});
      handle = undefined;
      if (createdFile) await unlink(filename).catch(() => {});
      throw error;
    }
    const stored = await openStoredAttachment(attachmentsDirectory, attachmentId, body.length);
    try {
      const existingBody = await stored.handle.readFile();
      if (!existingBody.equals(body)) {
        throw new ApiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with different attachment content",
        );
      }
      return false;
    } finally {
      await stored.handle.close();
    }
  } finally {
    await handle?.close().catch(() => {});
  }
}

function attachmentTombstoneName(attachmentId) {
  const encodedId = Buffer.from(attachmentId, "utf8").toString("base64url");
  return `.taskboard-delete.${encodedId}.${randomUUID()}`;
}

function attachmentIdFromTombstone(name) {
  const match = name.match(/^\.taskboard-delete\.([A-Za-z0-9_-]+)\.[a-f0-9-]{36}$/i);
  if (!match) return null;
  try {
    const attachmentId = Buffer.from(match[1], "base64url").toString("utf8");
    return ID_PATTERN.test(attachmentId) ? attachmentId : null;
  } catch {
    return null;
  }
}

async function pathExists(filename) {
  try {
    await lstat(filename);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function reconcileAttachmentTombstones(attachmentsDirectory, database) {
  const root = await ensureAttachmentStorageDirectory(attachmentsDirectory);
  const entries = await readdir(root);
  for (const name of entries) {
    const attachmentId = attachmentIdFromTombstone(name);
    if (!attachmentId) continue;
    const tombstonePath = attachmentStorageChildPath(root, name);
    const storagePath = attachmentStoragePath(root, attachmentId);
    if (database.getAttachment(attachmentId)) {
      if (!await pathExists(storagePath)) {
        try {
          await rename(tombstonePath, storagePath);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
      continue;
    }
    try {
      await unlink(tombstonePath);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "EISDIR") throw error;
    }
  }
}

async function stageStoredAttachments(attachmentsDirectory, attachmentIds) {
  await ensureAttachmentStorageDirectory(attachmentsDirectory);
  const staged = [];
  try {
    for (const attachmentId of [...new Set(attachmentIds)]) {
      const storagePath = attachmentStoragePath(attachmentsDirectory, attachmentId);
      let storageStats;
      try {
        storageStats = await lstat(storagePath);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      if (storageStats.isDirectory()) {
        throw new ApiError(
          409,
          "INVALID_ATTACHMENT_STORAGE",
          "Attachment content cannot be a directory",
        );
      }
      const tombstonePath = attachmentStorageChildPath(
        attachmentsDirectory,
        attachmentTombstoneName(attachmentId),
      );
      await rename(storagePath, tombstonePath);
      staged.push({ attachmentId, storagePath, tombstonePath });
    }
    return staged;
  } catch (error) {
    for (const entry of staged.reverse()) {
      await rename(entry.tombstonePath, entry.storagePath).catch(() => {});
    }
    throw error;
  }
}

async function restoreStagedAttachments(staged) {
  for (const entry of [...staged].reverse()) {
    try {
      if (!await pathExists(entry.storagePath)) {
        await rename(entry.tombstonePath, entry.storagePath);
      }
    } catch {
      // The tombstone is intentionally retained for deterministic recovery.
    }
  }
}

async function finalizeStagedAttachments(staged) {
  for (const entry of staged) {
    try {
      await unlink(entry.tombstonePath);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        // A same-directory tombstone is retried by the next attachment operation.
      }
    }
  }
}

function attachmentIdFromRoute(value) {
  const attachmentId = decodeSegment(value, "Attachment id");
  if (!ID_PATTERN.test(attachmentId)) {
    throw new ApiError(400, "INVALID_PATH", "Attachment id is invalid");
  }
  return attachmentId;
}

function idempotencyKey(request) {
  const value = request.headers["idempotency-key"];
  if (value === undefined) return null;
  if (Array.isArray(value) || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new ApiError(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key must contain 1 to 128 letters, numbers, dots, colons, underscores, or hyphens",
    );
  }
  return value;
}

function idempotentCreate({
  request,
  response,
  store,
  scope,
  body,
  lookup,
  create,
  resourceIdFromValue,
}) {
  const key = idempotencyKey(request);
  if (!key) return { value: create(undefined), replayed: false };
  const requestFingerprint = fingerprint(body);
  const existing = store.getIdempotency(scope, key);
  if (existing) {
    if (existing.request_fingerprint !== requestFingerprint) {
      throw new ApiError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key was already used with a different request",
      );
    }
    const value = lookup(existing.resource_id);
    if (!value) {
      throw new ApiError(
        409,
        "IDEMPOTENCY_RESOURCE_MISSING",
        "The resource recorded for this Idempotency-Key is unavailable",
      );
    }
    response.setHeader("idempotency-replayed", "true");
    return { value, replayed: true };
  }
  const resourceId = deterministicId(scope, key);
  const value = create(resourceId);
  store.recordIdempotency(
    scope,
    key,
    requestFingerprint,
    resourceIdFromValue?.(value) ?? resourceId,
  );
  response.setHeader("idempotency-replayed", "false");
  return { value, replayed: false };
}

function requireProject(database, id) {
  const project = database.getProject(id);
  if (!project) throw new ApiError(404, "PROJECT_NOT_FOUND", `Project '${id}' does not exist`);
  return project;
}

function requireTask(database, id) {
  const task = database.getTask(id);
  if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
  return task;
}

function requireWorkspace(database, id) {
  const workspace = database.getLogicalWorkspace(id);
  if (!workspace) {
    throw new ApiError(404, "WORKSPACE_NOT_FOUND", `Workspace '${id}' does not exist`);
  }
  return workspace;
}

function assertServiceRuntimeIdentity(input, { deviceId, hostId }) {
  if (input.deviceId !== deviceId || input.hostId !== hostId) {
    throw new ApiError(
      409,
      "RUNTIME_IDENTITY_MISMATCH",
      "The runtime identity must match this Taskboard service",
    );
  }
}

function requireTaskWorkspace(database, task, workspaceId) {
  if (!workspaceId) return null;
  const workspace = requireWorkspace(database, workspaceId);
  if (workspace.projectId !== task.projectId) {
    throw new ApiError(
      409,
      "WORKSPACE_TASK_PROJECT_MISMATCH",
      "Workspace and task must belong to the same project",
    );
  }
  return workspace;
}

function requireTaskExecution(runtimeDatabase, task, input) {
  const execution = runtimeDatabase.getExecution(input.executionId);
  if (!execution) {
    throw new ApiError(
      404,
      "EXECUTION_NOT_FOUND",
      `Execution '${input.executionId}' does not exist`,
    );
  }
  if (execution.taskId !== task.id) {
    throw new ApiError(409, "EXECUTION_TASK_MISMATCH", "Execution belongs to another task");
  }
  if (execution.deviceId !== input.deviceId || execution.hostId !== input.hostId) {
    throw new ApiError(
      409,
      "EXECUTION_IDENTITY_MISMATCH",
      "Execution and thread link must use the same runtime identity",
    );
  }
  return execution;
}

export function createV1Router({
  database,
  runtimeDatabase,
  deviceId: serviceDeviceId,
  hostId: serviceHostId,
  taskClaimCoordinator,
  events,
  attachmentsDirectory,
  inlineAttachmentTypes,
  parseAttachmentHeaders,
  readBody,
  readJson,
  sendJson,
  sendEmpty,
  methodNotAllowed,
  actorFromRequest,
  onBoardOpen,
  onBoardHide,
}) {
  let attachmentMutationTail = Promise.resolve();

  async function withAttachmentMutationLock(operation) {
    const previous = attachmentMutationTail;
    let release;
    attachmentMutationTail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  function publish(scope, revision = undefined) {
    const nextRevision = revision ?? runtimeDatabase.bumpRevision();
    events.emit(scope, nextRevision);
    return nextRevision;
  }

  function taskDetail(id) {
    const task = requireTask(database, id);
    return {
      ...taskForV1(task),
      comments: database.listComments(task.id).map(commentForV1),
      executions: runtimeDatabase.listExecutions({ taskId: task.id }),
      threadLinks: runtimeDatabase.listThreadLinks({ taskId: task.id }),
    };
  }

  async function uploadStoredAttachment({ request, response, scope, target }) {
    const key = idempotencyKey(request);
    if (!key) {
      throw new ApiError(
        400,
        "IDEMPOTENCY_KEY_REQUIRED",
        "Idempotency-Key is required when uploading an attachment",
      );
    }
    const metadata = parseAttachmentHeaders(request);
    const body = await readBody(
      request,
      ATTACHMENT_BODY_LIMIT,
      "Attachment cannot exceed 25 MiB",
    );
    const requestFingerprint = attachmentRequestFingerprint(metadata, body);
    return withAttachmentMutationLock(async () => {
      await reconcileAttachmentTombstones(attachmentsDirectory, database);
      const existing = database.getIdempotency(scope, key);
      if (existing) {
        if (existing.request_fingerprint !== requestFingerprint) {
          throw new ApiError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used with a different attachment",
          );
        }
        const attachment = database.getAttachment(existing.resource_id);
        const belongsToTarget = attachment
          && attachment.taskId === target.taskId
          && attachment.commentId === target.commentId;
        if (!belongsToTarget) {
          throw new ApiError(
            409,
            "IDEMPOTENCY_RESOURCE_MISSING",
            "The attachment recorded for this Idempotency-Key is unavailable",
          );
        }
        let stored;
        try {
          stored = await openStoredAttachment(
            attachmentsDirectory,
            attachment.id,
            attachment.size,
          );
          const storedBody = await stored.handle.readFile();
          if (!storedBody.equals(body)) {
            throw new ApiError(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Stored attachment content no longer matches this Idempotency-Key",
            );
          }
        } catch (error) {
          if (error instanceof ApiError && error.code === "ATTACHMENT_CONTENT_NOT_FOUND") {
            throw new ApiError(
              409,
              "IDEMPOTENCY_RESOURCE_MISSING",
              "The attachment content recorded for this Idempotency-Key is unavailable",
            );
          }
          throw error;
        } finally {
          await stored?.handle.close().catch(() => {});
        }
        response.setHeader("idempotency-replayed", "true");
        return { attachment, replayed: true };
      }

      const attachmentId = deterministicId(scope, key);
      const createdFile = await writeOrVerifyStoredAttachment(
        attachmentsDirectory,
        attachmentId,
        body,
      );
      let result;
      try {
        result = database.createAttachmentIdempotently({
          scope,
          key,
          requestFingerprint,
          id: attachmentId,
          ...target,
          ...metadata,
          size: body.length,
        });
      } catch (error) {
        if (createdFile && !database.getAttachment(attachmentId)) {
          const storagePath = attachmentStoragePath(attachmentsDirectory, attachmentId);
          await unlink(storagePath).catch(() => {});
        }
        throw error;
      }
      response.setHeader("idempotency-replayed", String(result.replayed));
      return result;
    });
  }

  async function deleteWithStagedAttachments(resolveAttachmentIds, deleteFromDatabase) {
    return withAttachmentMutationLock(async () => {
      await reconcileAttachmentTombstones(attachmentsDirectory, database);
      const attachmentIds = resolveAttachmentIds();
      const staged = await stageStoredAttachments(attachmentsDirectory, attachmentIds);
      let result;
      try {
        result = deleteFromDatabase();
      } catch (error) {
        await restoreStagedAttachments(staged);
        throw error;
      }
      await finalizeStagedAttachments(staged);
      return result;
    });
  }

  return async function routeV1(request, response, url) {
    const { pathname, searchParams } = url;
    if (!pathname.startsWith("/v1/")) return false;

    if (pathname === "/v1/board/open") {
      if (request.method !== "POST") return methodNotAllowed(response, ["POST"]), true;
      assertNoQuery(searchParams, "POST /v1/board/open");
      const body = request.headers["content-type"] === undefined
        && Number(request.headers["content-length"] ?? 0) === 0
        ? {}
        : await readJson(request);
      assertPlainObject(body);
      assertAllowedKeys(body, new Set(["projectId", "taskId"]));
      const projectId = body.projectId === undefined ? null : projectIdField(body.projectId);
      const taskId = body.taskId === undefined ? null : idField(body.taskId, "taskId");
      if (projectId) requireProject(database, projectId);
      if (taskId) {
        const task = requireTask(database, taskId);
        if (projectId && task.projectId !== projectId) {
          throw new ApiError(409, "TASK_PROJECT_MISMATCH", "Task does not belong to project");
        }
      }
      const target = { projectId, taskId };
      await onBoardOpen?.(target);
      sendJson(response, 202, { accepted: true, target });
      return true;
    }

    if (pathname === "/v1/board/hide") {
      if (request.method !== "POST") return methodNotAllowed(response, ["POST"]), true;
      assertNoQuery(searchParams, "POST /v1/board/hide");
      const body = request.headers["content-type"] === undefined
        && Number(request.headers["content-length"] ?? 0) === 0
        ? {}
        : await readJson(request);
      assertPlainObject(body);
      assertAllowedKeys(body, new Set());
      await onBoardHide?.();
      sendJson(response, 202, { accepted: true });
      return true;
    }

    if (pathname === "/v1/projects") {
      assertNoQuery(searchParams, "/v1/projects");
      if (request.method === "GET") {
        sendJson(response, 200, database.listProjects().map(projectForV1));
        return true;
      }
      if (request.method === "POST") {
        const body = await readJson(request);
        const input = parseProjectCreate(body);
        const created = idempotentCreate({
          request,
          response,
          store: database,
          scope: "project:create",
          body,
          lookup: (id) => database.getProject(id),
          create: () => database.createProject(input),
          resourceIdFromValue: (project) => project.id,
        });
        if (!created.replayed) publish("projects");
        sendJson(response, created.replayed ? 200 : 201, projectForV1(created.value));
        return true;
      }
      methodNotAllowed(response, ["GET", "POST"]);
      return true;
    }

    const projectRoute = pathname.match(/^\/v1\/projects\/([^/]+)$/);
    if (projectRoute) {
      assertNoQuery(searchParams, "/v1/projects/:id");
      const projectId = decodeSegment(projectRoute[1], "Project id");
      if (request.method === "GET") {
        sendJson(response, 200, projectForV1(requireProject(database, projectId)));
        return true;
      }
      if (request.method === "DELETE") {
        database.deleteProject(projectId);
        publish("projects");
        sendEmpty(response, 204);
        return true;
      }
      methodNotAllowed(response, ["GET", "DELETE"]);
      return true;
    }

    const projectLabelsRoute = pathname.match(/^\/v1\/projects\/([^/]+)\/labels$/);
    if (projectLabelsRoute) {
      assertNoQuery(searchParams, "/v1/projects/:id/labels");
      if (request.method !== "POST" && request.method !== "DELETE") {
        return methodNotAllowed(response, ["POST", "DELETE"]), true;
      }
      const projectId = decodeSegment(projectLabelsRoute[1], "Project id");
      requireProject(database, projectId);
      const label = parseProjectLabel(await readJson(request));
      const project = request.method === "POST"
        ? database.addProjectLabel(projectId, label)
        : database.deleteProjectLabel(projectId, label);
      publish("projects");
      sendJson(response, 200, projectForV1(project));
      return true;
    }

    if (pathname === "/v1/tasks") {
      if (request.method === "GET") {
        assertAllowedQuery(searchParams, new Set(["projectId", "status", "archived"]), "GET /v1/tasks");
        const projectId = searchParams.get("projectId") ?? undefined;
        const status = searchParams.get("status") ?? undefined;
        const archived = searchParams.get("archived") ?? "false";
        if (projectId !== undefined) projectIdField(projectId);
        if (status !== undefined && !isTaskStatus(status)) {
          throw new ApiError(400, "INVALID_QUERY_PARAMETER", "Invalid task status");
        }
        if (!["true", "false", "all"].includes(archived)) {
          throw new ApiError(400, "INVALID_QUERY_PARAMETER", "'archived' must be true, false, or all");
        }
        sendJson(response, 200, database.listTasks({ projectId, status, archived }).map(taskForV1));
        return true;
      }
      if (request.method === "POST") {
        assertNoQuery(searchParams, "POST /v1/tasks");
        const body = await readJson(request);
        const input = parseTaskCreate(body, actorFromRequest(request));
        const created = idempotentCreate({
          request,
          response,
          store: database,
          scope: "task:create",
          body,
          lookup: (id) => database.getTask(id),
          create: (id) => database.createTask({ ...input, ...(id ? { id } : {}) }),
        });
        if (!created.replayed) publish("tasks");
        sendJson(response, created.replayed ? 200 : 201, taskForV1(created.value));
        return true;
      }
      methodNotAllowed(response, ["GET", "POST"]);
      return true;
    }

    const taskCommentsRoute = pathname.match(/^\/v1\/tasks\/([^/]+)\/comments$/);
    if (taskCommentsRoute) {
      assertNoQuery(searchParams, "/v1/tasks/:id/comments");
      const taskId = decodeSegment(taskCommentsRoute[1], "Task id");
      if (request.method === "GET") {
        sendJson(response, 200, database.listComments(taskId).map(commentForV1));
        return true;
      }
      if (request.method === "POST") {
        const body = await readJson(request);
        const input = parseCommentCreate(body, actorFromRequest(request));
        const created = idempotentCreate({
          request,
          response,
          store: database,
          scope: `comment:create:${taskId}`,
          body,
          lookup: (id) => database.getComment(id),
          create: (id) => database.createComment(taskId, { ...input, ...(id ? { id } : {}) }),
        });
        if (!created.replayed) publish("comments");
        sendJson(response, created.replayed ? 200 : 201, commentForV1(created.value));
        return true;
      }
      methodNotAllowed(response, ["GET", "POST"]);
      return true;
    }

    const taskAttachmentsRoute = pathname.match(/^\/v1\/tasks\/([^/]+)\/attachments$/);
    if (taskAttachmentsRoute) {
      assertNoQuery(searchParams, "/v1/tasks/:id/attachments");
      const task = requireTask(database, decodeSegment(taskAttachmentsRoute[1], "Task id"));
      if (request.method === "GET") {
        sendJson(response, 200, database.listAttachments(task.id));
        return true;
      }
      if (request.method === "POST") {
        const result = await uploadStoredAttachment({
          request,
          response,
          scope: `attachment:create:task:${task.id}`,
          target: { taskId: task.id, commentId: null },
        });
        if (!result.replayed) publish("tasks");
        sendJson(response, result.replayed ? 200 : 201, result.attachment);
        return true;
      }
      methodNotAllowed(response, ["GET", "POST"]);
      return true;
    }

    const taskActivitiesRoute = pathname.match(/^\/v1\/tasks\/([^/]+)\/activities$/);
    if (taskActivitiesRoute) {
      assertNoQuery(searchParams, "GET /v1/tasks/:id/activities");
      if (request.method !== "GET") return methodNotAllowed(response, ["GET"]), true;
      const taskId = decodeSegment(taskActivitiesRoute[1], "Task id");
      sendJson(response, 200, database.listTaskActivities(taskId));
      return true;
    }

    const taskClaimRoute = pathname.match(/^\/v1\/tasks\/([^/]+)\/claim$/);
    if (taskClaimRoute) {
      if (request.method !== "POST") return methodNotAllowed(response, ["POST"]), true;
      assertNoQuery(searchParams, "POST /v1/tasks/:id/claim");
      const task = requireTask(database, decodeSegment(taskClaimRoute[1], "Task id"));
      const body = await readJson(request);
      const { expectedVersion, execution } = parseTaskClaim(body, task.id);
      assertServiceRuntimeIdentity(execution, {
        deviceId: serviceDeviceId,
        hostId: serviceHostId,
      });
      requireTaskWorkspace(database, task, execution.workspaceId);
      const key = idempotencyKey(request);
      if (!key) {
        throw new ApiError(
          400,
          "IDEMPOTENCY_KEY_REQUIRED",
          "Idempotency-Key is required when claiming a task",
        );
      }
      const scope = `execution:claim:${task.id}`;
      const result = taskClaimCoordinator.claim({
        taskId: task.id,
        expectedVersion,
        executionId: deterministicId(scope, key),
        execution,
        actor: actorFromRequest(request),
        idempotency: {
          scope,
          key,
          requestFingerprint: fingerprint(body),
        },
      });
      response.setHeader("idempotency-replayed", String(result.replayed));
      if (!result.replayed) {
        events.emit("tasks", result.revision);
        events.emit("executions", result.revision);
        if (result.threadLink) events.emit("threadLinks", result.revision);
      }
      sendJson(response, result.replayed ? 200 : 201, {
        task: taskForV1(result.task),
        execution: result.execution,
      });
      return true;
    }

    const taskLinkThreadRoute = pathname.match(/^\/v1\/tasks\/([^/]+)\/link-thread$/);
    if (taskLinkThreadRoute) {
      if (request.method !== "POST") return methodNotAllowed(response, ["POST"]), true;
      assertNoQuery(searchParams, "POST /v1/tasks/:id/link-thread");
      const task = requireTask(database, decodeSegment(taskLinkThreadRoute[1], "Task id"));
      const body = await readJson(request);
      const input = parseThreadLinkCreate(body, task.id);
      assertServiceRuntimeIdentity(input, {
        deviceId: serviceDeviceId,
        hostId: serviceHostId,
      });
      requireTaskExecution(runtimeDatabase, task, input);
      const created = idempotentCreate({
        request,
        response,
        store: runtimeDatabase,
        scope: `thread-link:create:${task.id}`,
        body,
        lookup: (id) => {
          const threadLink = runtimeDatabase.getThreadLink(id);
          return threadLink ? { threadLink, revision: runtimeDatabase.getRevision() } : null;
        },
        create: (id) => runtimeDatabase.createThreadLink({ ...input, ...(id ? { id } : {}) }),
      });
      if (!created.replayed) publish("threadLinks", created.value.revision);
      sendJson(response, created.replayed ? 200 : 201, created.value.threadLink);
      return true;
    }

    const taskRelationRoute = pathname.match(
      /^\/v1\/tasks\/([^/]+)\/relations\/([^/]+)\/([^/]+)$/,
    );
    if (taskRelationRoute) {
      assertNoQuery(searchParams, "/v1/tasks/:id/relations/:type/:relatedId");
      const taskId = decodeSegment(taskRelationRoute[1], "Task id");
      const type = decodeSegment(taskRelationRoute[2], "Relation type");
      const relatedId = decodeSegment(taskRelationRoute[3], "Related task id");
      if (!RELATION_TYPES.includes(type)) {
        throw new ApiError(400, "INVALID_FIELD", `'type' must be one of: ${RELATION_TYPES.join(", ")}`);
      }
      if (request.method !== "POST" && request.method !== "DELETE") {
        return methodNotAllowed(response, ["POST", "DELETE"]), true;
      }
      const body = await readJson(request);
      assertPlainObject(body);
      assertAllowedKeys(body, new Set(["version"]));
      const version = versionField(body.version);
      const actor = actorFromRequest(request);
      const result = request.method === "POST"
        ? database.addTaskRelation(taskId, version, type, relatedId, undefined, undefined, actor)
        : database.removeTaskRelation(taskId, version, type, relatedId, undefined, undefined, actor);
      publish("relations");
      sendJson(response, 200, {
        task: taskForV1(result.task),
        relatedTask: taskForV1(result.relatedTask),
      });
      return true;
    }

    const taskActionRoute = pathname.match(/^\/v1\/tasks\/([^/]+)\/(archive|restore|move)$/);
    if (taskActionRoute) {
      assertNoQuery(searchParams, "POST /v1/tasks/:id/:action");
      if (request.method !== "POST") return methodNotAllowed(response, ["POST"]), true;
      const taskId = decodeSegment(taskActionRoute[1], "Task id");
      const action = taskActionRoute[2];
      const input = parseTaskAction(await readJson(request), action);
      const actor = actorFromRequest(request);
      const task = action === "archive"
        ? database.archiveTask(taskId, input.version, undefined, undefined, actor)
        : action === "restore"
          ? database.restoreTask(taskId, input.version, undefined, undefined, actor)
          : database.moveTask(
              taskId,
              input.version,
              input.status,
              input.sortOrder,
              undefined,
              undefined,
              actor,
            );
      publish("tasks");
      sendJson(response, 200, taskForV1(task));
      return true;
    }

    const taskRoute = pathname.match(/^\/v1\/tasks\/([^/]+)$/);
    if (taskRoute) {
      assertNoQuery(searchParams, "/v1/tasks/:id");
      const taskId = decodeSegment(taskRoute[1], "Task id");
      if (request.method === "GET") {
        sendJson(response, 200, taskDetail(taskId));
        return true;
      }
      if (request.method === "PATCH") {
        const { version, changes } = parseTaskPatch(await readJson(request));
        const task = database.updateTask(
          taskId,
          version,
          changes,
          undefined,
          undefined,
          actorFromRequest(request),
        );
        publish("tasks");
        sendJson(response, 200, taskForV1(task));
        return true;
      }
      if (request.method === "DELETE") {
        const { version } = parseTaskAction(await readJson(request), "delete");
        const deleted = await deleteWithStagedAttachments(
          () => {
            const task = requireTask(database, taskId);
            if (task.version !== version) {
              throw new ApiError(409, "VERSION_CONFLICT", "Task was changed by another client", {
                expectedVersion: version,
                actualVersion: task.version,
              });
            }
            if (task.archivedAt === null) {
              throw new ApiError(409, "TASK_NOT_ARCHIVED", "Only archived tasks can be deleted");
            }
            return [
              ...database.listAttachments(taskId),
              ...database.listComments(taskId).flatMap((comment) => comment.attachments),
            ].map((attachment) => attachment.id);
          },
          () => database.deleteArchivedTask(taskId, version),
        );
        publish("tasks");
        sendJson(response, 200, {
          task: taskForV1(deleted.task),
          attachmentIds: deleted.attachmentIds,
        });
        return true;
      }
      methodNotAllowed(response, ["GET", "PATCH", "DELETE"]);
      return true;
    }

    const commentAttachmentsRoute = pathname.match(/^\/v1\/comments\/([^/]+)\/attachments$/);
    if (commentAttachmentsRoute) {
      assertNoQuery(searchParams, "/v1/comments/:id/attachments");
      const commentId = decodeSegment(commentAttachmentsRoute[1], "Comment id");
      const comment = database.getComment(commentId);
      if (!comment) {
        throw new ApiError(404, "COMMENT_NOT_FOUND", `Comment '${commentId}' does not exist`);
      }
      if (request.method === "GET") {
        sendJson(response, 200, database.listCommentAttachments(comment.id));
        return true;
      }
      if (request.method === "POST") {
        const result = await uploadStoredAttachment({
          request,
          response,
          scope: `attachment:create:comment:${comment.id}`,
          target: { taskId: comment.taskId, commentId: comment.id },
        });
        if (!result.replayed) publish("comments");
        sendJson(response, result.replayed ? 200 : 201, result.attachment);
        return true;
      }
      methodNotAllowed(response, ["GET", "POST"]);
      return true;
    }

    const commentRoute = pathname.match(/^\/v1\/comments\/([^/]+)$/);
    if (commentRoute) {
      assertNoQuery(searchParams, "/v1/comments/:id");
      const commentId = decodeSegment(commentRoute[1], "Comment id");
      if (request.method === "PATCH") {
        const { version, body } = parseCommentPatch(await readJson(request));
        const comment = database.updateComment(commentId, version, body, undefined, undefined);
        publish("comments");
        sendJson(response, 200, commentForV1(comment));
        return true;
      }
      if (request.method === "DELETE") {
        const { version } = parseTaskAction(await readJson(request), "delete");
        const comment = await deleteWithStagedAttachments(
          () => {
            const current = database.getComment(commentId);
            if (!current) {
              throw new ApiError(404, "COMMENT_NOT_FOUND", `Comment '${commentId}' does not exist`);
            }
            if (current.version !== version) {
              throw new ApiError(409, "VERSION_CONFLICT", "Comment was changed by another client", {
                expectedVersion: version,
                actualVersion: current.version,
              });
            }
            return current.attachments.map((attachment) => attachment.id);
          },
          () => database.deleteComment(commentId, version),
        );
        publish("comments");
        sendJson(response, 200, commentForV1(comment));
        return true;
      }
      methodNotAllowed(response, ["PATCH", "DELETE"]);
      return true;
    }

    const attachmentContentRoute = pathname.match(
      /^\/v1\/attachments\/([^/]+)\/(content|download)$/,
    );
    if (attachmentContentRoute) {
      assertNoQuery(searchParams, "/v1/attachments/:id/:disposition");
      if (request.method !== "GET" && request.method !== "HEAD") {
        return methodNotAllowed(response, ["GET", "HEAD"]), true;
      }
      const attachmentId = attachmentIdFromRoute(attachmentContentRoute[1]);
      const { attachment, stored } = await withAttachmentMutationLock(async () => {
        await reconcileAttachmentTombstones(attachmentsDirectory, database);
        const current = database.getAttachment(attachmentId);
        if (!current) {
          throw new ApiError(
            404,
            "ATTACHMENT_NOT_FOUND",
            `Attachment '${attachmentId}' does not exist`,
          );
        }
        return {
          attachment: current,
          stored: await openStoredAttachment(
            attachmentsDirectory,
            current.id,
            current.size,
          ),
        };
      });
      try {
        const encodedFilename = encodeURIComponent(attachment.filename).replace(
          /['()*]/g,
          (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
        );
        const canOpenInline = attachmentContentRoute[2] === "content"
          && inlineAttachmentTypes.has(attachment.contentType);
        response.writeHead(200, {
          "cache-control": "private, no-store",
          "content-disposition": `${canOpenInline ? "inline" : "attachment"}; filename*=UTF-8''${encodedFilename}`,
          "content-length": stored.fileStats.size,
          "content-security-policy": "sandbox; default-src 'none'",
          "content-type": canOpenInline ? attachment.contentType : "application/octet-stream",
          "x-content-type-options": "nosniff",
        });
        response.end(request.method === "HEAD" ? undefined : await stored.handle.readFile());
      } finally {
        await stored.handle.close();
      }
      return true;
    }

    const attachmentRoute = pathname.match(/^\/v1\/attachments\/([^/]+)$/);
    if (attachmentRoute) {
      assertNoQuery(searchParams, "/v1/attachments/:id");
      if (request.method !== "DELETE") return methodNotAllowed(response, ["DELETE"]), true;
      const attachmentId = attachmentIdFromRoute(attachmentRoute[1]);
      const deleted = await deleteWithStagedAttachments(
        () => database.getAttachment(attachmentId) ? [attachmentId] : [],
        () => {
          const attachment = database.getAttachment(attachmentId);
          return attachment ? database.deleteAttachment(attachment.id) : null;
        },
      );
      if (deleted) publish(deleted.commentId ? "comments" : "tasks");
      sendEmpty(response, 204);
      return true;
    }

    if (pathname === "/v1/workspaces") {
      if (request.method === "GET") {
        assertAllowedQuery(searchParams, new Set(["projectId"]), "GET /v1/workspaces");
        const projectId = searchParams.get("projectId") ?? undefined;
        if (projectId !== undefined) projectIdField(projectId);
        sendJson(response, 200, database.listLogicalWorkspaces({ projectId }));
        return true;
      }
      if (request.method === "POST") {
        assertNoQuery(searchParams, "POST /v1/workspaces");
        const body = await readJson(request);
        const input = parseLogicalWorkspaceCreate(body);
        const created = idempotentCreate({
          request,
          response,
          store: database,
          scope: "workspace:create",
          body,
          lookup: (id) => database.getLogicalWorkspace(id),
          create: (id) => database.createLogicalWorkspace({ ...input, ...(id ? { id } : {}) }),
        });
        if (!created.replayed) publish("workspaces");
        sendJson(response, created.replayed ? 200 : 201, created.value);
        return true;
      }
      methodNotAllowed(response, ["GET", "POST"]);
      return true;
    }

    const workspaceBindingRoute = pathname.match(/^\/v1\/workspaces\/([^/]+)\/binding$/);
    if (workspaceBindingRoute) {
      const workspaceId = decodeSegment(workspaceBindingRoute[1], "Workspace id");
      requireWorkspace(database, workspaceId);
      if (request.method === "GET") {
        assertAllowedQuery(searchParams, new Set(["deviceId", "hostId"]), "GET /v1/workspaces/:id/binding");
        const deviceId = idField(searchParams.get("deviceId"), "deviceId");
        const hostId = idField(searchParams.get("hostId"), "hostId");
        const binding = runtimeDatabase.getBinding(workspaceId, deviceId, hostId);
        if (!binding) {
          throw new ApiError(404, "BINDING_NOT_FOUND", "Workspace binding does not exist");
        }
        sendJson(response, 200, binding);
        return true;
      }
      if (request.method === "PUT") {
        assertNoQuery(searchParams, "PUT /v1/workspaces/:id/binding");
        const { version, binding } = parseBindingPut(await readJson(request), workspaceId);
        const verifiedBinding = await verifyCurrentDeviceBinding(binding, {
          deviceId: serviceDeviceId,
          hostId: serviceHostId,
        });
        const result = runtimeDatabase.putBinding(verifiedBinding, version);
        publish("bindings", result.revision);
        sendJson(response, result.created ? 201 : 200, result.binding);
        return true;
      }
      methodNotAllowed(response, ["GET", "PUT"]);
      return true;
    }

    const workspaceRoute = pathname.match(/^\/v1\/workspaces\/([^/]+)$/);
    if (workspaceRoute) {
      assertNoQuery(searchParams, "/v1/workspaces/:id");
      const workspaceId = decodeSegment(workspaceRoute[1], "Workspace id");
      if (request.method === "GET") {
        const workspace = requireWorkspace(database, workspaceId);
        sendJson(response, 200, {
          ...workspace,
          bindings: runtimeDatabase.listBindings({ workspaceId }),
        });
        return true;
      }
      if (request.method === "PATCH") {
        const { version, changes } = parseLogicalWorkspacePatch(await readJson(request));
        const workspace = database.updateLogicalWorkspace(workspaceId, version, changes);
        publish("workspaces");
        sendJson(response, 200, workspace);
        return true;
      }
      methodNotAllowed(response, ["GET", "PATCH"]);
      return true;
    }

    if (pathname === "/v1/thread-links") {
      if (request.method !== "GET") return methodNotAllowed(response, ["GET"]), true;
      assertAllowedQuery(
        searchParams,
        new Set(["taskId", "executionId", "provider", "threadId", "deviceId", "hostId"]),
        "GET /v1/thread-links",
      );
      const filters = {};
      for (const field of [
        "taskId",
        "executionId",
        "provider",
        "threadId",
        "deviceId",
        "hostId",
      ]) {
        const value = searchParams.get(field);
        if (value !== null) filters[field] = stringField(value, field, { required: true });
      }
      sendJson(response, 200, runtimeDatabase.listThreadLinks(filters));
      return true;
    }

    if (pathname === "/v1/executions") {
      if (request.method === "GET") {
        assertAllowedQuery(searchParams, new Set(["taskId", "workspaceId", "status"]), "GET /v1/executions");
        const taskId = searchParams.get("taskId") ?? undefined;
        const workspaceId = searchParams.get("workspaceId") ?? undefined;
        const status = searchParams.get("status") ?? undefined;
        if (taskId !== undefined) idField(taskId, "taskId");
        if (workspaceId !== undefined) idField(workspaceId, "workspaceId");
        if (status !== undefined && !isExecutionStatus(status)) {
          throw new ApiError(400, "INVALID_QUERY_PARAMETER", "Invalid execution status");
        }
        sendJson(response, 200, runtimeDatabase.listExecutions({ taskId, workspaceId, status }));
        return true;
      }
      if (request.method === "POST") {
        assertNoQuery(searchParams, "POST /v1/executions");
        const body = await readJson(request);
        const input = parseExecutionCreate(body);
        const task = requireTask(database, input.taskId);
        assertServiceRuntimeIdentity(input, {
          deviceId: serviceDeviceId,
          hostId: serviceHostId,
        });
        requireTaskWorkspace(database, task, input.workspaceId);
        const created = idempotentCreate({
          request,
          response,
          store: runtimeDatabase,
          scope: "execution:create",
          body,
          lookup: (id) => {
            const execution = runtimeDatabase.getExecution(id);
            return execution ? { execution, revision: runtimeDatabase.getRevision() } : null;
          },
          create: (id) => runtimeDatabase.createExecution({ ...input, ...(id ? { id } : {}) }),
        });
        if (!created.replayed) publish("executions", created.value.revision);
        sendJson(response, created.replayed ? 200 : 201, created.value.execution);
        return true;
      }
      methodNotAllowed(response, ["GET", "POST"]);
      return true;
    }

    const executionRoute = pathname.match(/^\/v1\/executions\/([^/]+)$/);
    if (executionRoute) {
      assertNoQuery(searchParams, "/v1/executions/:id");
      const executionId = decodeSegment(executionRoute[1], "Execution id");
      if (request.method === "GET") {
        const execution = runtimeDatabase.getExecution(executionId);
        if (!execution) {
          throw new ApiError(404, "EXECUTION_NOT_FOUND", `Execution '${executionId}' does not exist`);
        }
        sendJson(response, 200, execution);
        return true;
      }
      if (request.method === "PATCH") {
        const { version, changes } = parseExecutionPatch(await readJson(request));
        if (changes.workspaceId) requireWorkspace(database, changes.workspaceId);
        const result = runtimeDatabase.updateExecution(executionId, version, changes);
        publish("executions", result.revision);
        sendJson(response, 200, result.execution);
        return true;
      }
      methodNotAllowed(response, ["GET", "PATCH"]);
      return true;
    }

    if (pathname === "/v1/runtime/snapshot") {
      if (request.method !== "GET") return methodNotAllowed(response, ["GET"]), true;
      assertNoQuery(searchParams, "GET /v1/runtime/snapshot");
      sendJson(response, 200, {
        ...runtimeDatabase.getSnapshot(),
        deviceId: serviceDeviceId,
        hostId: serviceHostId,
      });
      return true;
    }

    if (pathname === "/v1/events") {
      if (request.method !== "GET") return methodNotAllowed(response, ["GET"]), true;
      assertNoQuery(searchParams, "GET /v1/events");
      events.connect(request, response);
      return true;
    }

    throw new ApiError(404, "NOT_FOUND", "v1 route not found");
  };
}
