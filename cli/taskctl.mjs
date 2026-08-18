#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeCloudUrl } from "../server/cloud-config.mjs";
import {
  DEFAULT_PROJECT_ID,
  TASK_STATUSES,
  isTaskPriority,
  isTaskStatus,
} from "../shared/domain.mjs";
import {
  defaultRuntimeDescriptorPath,
  readRuntimeDescriptor,
} from "../plugins/codex-taskboard/lib/runtime-descriptor.mjs";

export const SCHEMA_VERSION = 2;
export const DEFAULT_API_URL = "http://127.0.0.1:47823";

const sourceRuntimeFile = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".data",
  "launcher-runtime.json",
);
const BOOLEAN_OPTIONS = new Set(["json", "clear-binding-thread"]);
const GLOBAL_OPTIONS = new Set(["runtime-file"]);

const COMMAND_OPTIONS = new Map([
  ["project list", new Set(["json"])],
  ["project create", new Set(["id", "name", "workspace-path", "idempotency-key", "json"])],
  ["project map", new Set(["workspace-path", "json"])],
  ["cloud login", new Set(["url", "actor-name", "json"])],
  ["cloud status", new Set(["json"])],
  ["cloud logout", new Set(["json"])],
  ["issue list", new Set(["project", "status", "archived", "json"])],
  ["issue get", new Set(["json"])],
  [
    "issue create",
    new Set([
      "project",
      "title",
      "description",
      "description-file",
      "status",
      "priority",
      "labels",
      "thread-id",
      "git-branch",
      "worktree-path",
      "worktree-branch",
      "start-date",
      "due-date",
      "recurrence-interval",
      "recurrence-unit",
      "idempotency-key",
      "json",
    ]),
  ],
  [
    "issue update",
    new Set([
      "project",
      "title",
      "description",
      "description-file",
      "status",
      "priority",
      "labels",
      "thread-id",
      "git-branch",
      "worktree-path",
      "worktree-branch",
      "start-date",
      "due-date",
      "recurrence-interval",
      "recurrence-unit",
      "if-version",
      "json",
    ]),
  ],
  ["issue move", new Set([
    "status",
    "thread-id",
    "binding-thread-id",
    "binding-codex-project-id",
    "binding-codex-project-kind",
    "binding-codex-host-id",
    "binding-workspace-path",
    "clear-binding-thread",
    "if-version",
    "json",
  ])],
  ["issue archive", new Set(["thread-id", "if-version", "json"])],
  ["issue restore", new Set(["thread-id", "if-version", "json"])],
  ["issue relation", new Set(["type", "issue", "thread-id", "if-version", "json"])],
  ["comment list", new Set(["json"])],
  ["comment add", new Set(["body", "thread-id", "idempotency-key", "json"])],
  ["comment update", new Set(["body", "thread-id", "if-version", "json"])],
  ["comment delete", new Set(["thread-id", "if-version", "json"])],
  ["attachment download", new Set(["output", "json"])],
  ["attachment upload", new Set(["file", "task", "comment", "content-type", "idempotency-key", "json"])],
  ["context current", new Set(["cwd", "json"])],
]);

export const LEGACY_COMPAT_COMMANDS = Object.freeze([
  "cloud login",
  "cloud status",
  "cloud logout",
  "project map",
  "context current",
]);

const LEGACY_COMPAT_OPTIONS = new Map([
  ["project create", ["workspace-path"]],
  ["issue create", ["thread-id", "git-branch", "worktree-path", "worktree-branch"]],
  ["issue update", ["thread-id", "git-branch", "worktree-path", "worktree-branch"]],
  ["issue move", [
    "thread-id",
    "binding-thread-id",
    "binding-codex-project-id",
    "binding-codex-project-kind",
    "binding-codex-host-id",
    "binding-workspace-path",
    "clear-binding-thread",
  ]],
  ["issue archive", ["thread-id"]],
  ["issue restore", ["thread-id"]],
  ["issue relation", ["thread-id"]],
  ["comment add", ["thread-id"]],
  ["comment update", ["thread-id"]],
  ["comment delete", ["thread-id"]],
]);

class TaskctlError extends Error {
  constructor(message, { code = "TASKCTL_ERROR", exitCode = 2, details } = {}) {
    super(message);
    this.name = "TaskctlError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export function parseArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new TypeError("argv must be an array");
  }

  const positionals = [];
  const options = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }

    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const equalsIndex = token.indexOf("=");
    const name = token.slice(2, equalsIndex === -1 ? undefined : equalsIndex);
    if (!name) {
      throw usageError("Invalid empty option");
    }

    if (Object.hasOwn(options, name)) {
      throw usageError(`Option --${name} may only be specified once`);
    }

    if (BOOLEAN_OPTIONS.has(name)) {
      if (equalsIndex !== -1) {
        throw usageError(`Option --${name} does not accept a value`);
      }
      options[name] = true;
      continue;
    }

    if (equalsIndex !== -1) {
      options[name] = token.slice(equalsIndex + 1);
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw usageError(`Option --${name} requires a value`);
    }
    options[name] = value;
    index += 1;
  }

  return {
    resource: positionals[0],
    action: positionals[1],
    operands: positionals.slice(2),
    options,
  };
}

export async function main(argv = process.argv.slice(2), overrides = {}) {
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;

  try {
    const parsed = parseArgs(argv);
    const result = await execute(parsed, overrides);
    const command = `${parsed.resource ?? ""} ${parsed.action ?? ""}`.trim();
    const legacyCompat = usesLegacyCompatibility(
      command,
      parsed.options,
      overrides.env ?? process.env,
    );
    writeJson(stdout, legacyCompat ? { ...result, schemaVersion: SCHEMA_VERSION } : result);
    return 0;
  } catch (error) {
    const normalized = normalizeError(error);
    const payload = {
      schemaVersion: SCHEMA_VERSION,
      error: {
        code: normalized.code,
        message: normalized.message,
      },
    };
    if (normalized.details !== undefined) {
      payload.error.details = normalized.details;
    }
    writeJson(stderr, payload);
    return normalized.exitCode;
  }
}

async function execute(parsed, overrides) {
  const command = `${parsed.resource ?? ""} ${parsed.action ?? ""}`.trim();
  const allowedOptions = COMMAND_OPTIONS.get(command);
  if (!allowedOptions) {
    throw usageError(
      "Expected one of: project list/create/map, cloud login/status/logout, issue list/get/create/update/move/archive/restore/relation, comment list/add/update/delete, attachment download/upload, context current",
    );
  }
  validateOptions(parsed.options, allowedOptions);
  if (command === "cloud login" || command === "cloud status" || command === "cloud logout") {
    throw new TaskctlError(
      "Cloud collaboration is not available in Codex Taskboard 2.0 beta",
      { code: "CLOUD_NOT_AVAILABLE_IN_BETA", exitCode: 2 },
    );
  }

  const env = overrides.env ?? process.env;
  const legacyCompat = usesLegacyCompatibility(command, parsed.options, env);
  if (legacyCompat && parsed.options["idempotency-key"] !== undefined) {
    throw usageError("--idempotency-key is available only for authenticated /v1 create requests");
  }
  const connection = await resolveTaskboardConnection(env, overrides, {
    legacyRuntimeFile: parsed.options["runtime-file"],
    requireDescriptor: !legacyCompat,
  });
  const usesCompanionControl = LEGACY_COMPAT_COMMANDS.includes(command);
  let baseUrl = connection.baseUrl;
  if (legacyCompat && (usesCompanionControl || env.CODEX_TASKBOARD_COMPANION_URL !== undefined)) {
    baseUrl = await resolveCompanionUrl(
      env,
      env.CODEX_TASKBOARD_URL ?? connection.baseUrl,
    );
  } else if (legacyCompat && env.CODEX_TASKBOARD_URL !== undefined) {
    baseUrl = env.CODEX_TASKBOARD_URL;
  }
  const authorization = authorizationForBase(connection, baseUrl);
  const api = createApiClient(overrides, {
    baseUrl,
    protocolVersion: legacyCompat ? null : 1,
    ...authorization,
  });
  switch (command) {
    case "project list":
      expectOperandCount(parsed, 0);
      return api.request("GET", legacyCompat ? "/api/projects" : "/v1/projects");
    case "project create":
      expectOperandCount(parsed, 0);
      return api.request("POST", legacyCompat ? "/api/projects" : "/v1/projects", {
        ...optionalField("id", parsed.options.id),
        name: requiredOption(parsed.options, "name"),
        ...(legacyCompat ? optionalField(
          "workspacePath",
          parsed.options["workspace-path"] === undefined
            ? undefined
            : resolveInputPath(parsed.options["workspace-path"], overrides),
        ) : {}),
      }, legacyCompat ? {} : {
        idempotencyKey: createIdempotencyKey(parsed.options["idempotency-key"], overrides),
      });
    case "project map":
      expectOperandCount(parsed, 1);
      return api.request(
        "PUT",
        `/api/local/project-mappings/${encodeURIComponent(parsed.operands[0])}`,
        {
          workspacePath: resolveInputPath(
            requiredOption(parsed.options, "workspace-path"),
            overrides,
          ),
        },
      );
    case "cloud login":
      expectOperandCount(parsed, 0);
      return cloudLogin(
        api,
        requiredOption(parsed.options, "url"),
        requiredOption(parsed.options, "actor-name"),
        overrides,
      );
    case "cloud status":
      expectOperandCount(parsed, 0);
      return api.request("GET", "/api/local/cloud-session");
    case "cloud logout":
      expectOperandCount(parsed, 0);
      return api.request("DELETE", "/api/local/cloud-session");
    case "issue list":
      expectOperandCount(parsed, 0);
      return listIssues(api, parsed.options, legacyCompat);
    case "issue get":
      expectOperandCount(parsed, 1);
      return api.request("GET", taskPath(parsed.operands[0], legacyCompat));
    case "issue create":
      expectOperandCount(parsed, 0);
      return createIssue(api, parsed.options, overrides, legacyCompat);
    case "issue update":
      expectOperandCount(parsed, 1);
      return updateIssue(api, parsed.operands[0], parsed.options, overrides, legacyCompat);
    case "issue move":
      expectOperandCount(parsed, 1);
      return moveIssue(api, parsed.operands[0], parsed.options, overrides, legacyCompat);
    case "issue archive":
      expectOperandCount(parsed, 1);
      return archiveIssue(api, parsed.operands[0], parsed.options, overrides, "archive", legacyCompat);
    case "issue restore":
      expectOperandCount(parsed, 1);
      return archiveIssue(api, parsed.operands[0], parsed.options, overrides, "restore", legacyCompat);
    case "issue relation":
      expectOperandCount(parsed, 2);
      return mutateIssueRelation(
        api,
        parsed.operands[0],
        parsed.operands[1],
        parsed.options,
        overrides,
        legacyCompat,
      );
    case "comment list":
      expectOperandCount(parsed, 1);
      return api.request("GET", `${taskPath(parsed.operands[0], legacyCompat)}/comments`);
    case "comment add":
      expectOperandCount(parsed, 1);
      return api.request("POST", `${taskPath(parsed.operands[0], legacyCompat)}/comments`, {
        body: requiredOption(parsed.options, "body"),
        ...(legacyCompat ? { threadId: resolveThreadId(parsed.options, overrides) } : {}),
      }, legacyCompat ? {} : {
        idempotencyKey: createIdempotencyKey(parsed.options["idempotency-key"], overrides),
      });
    case "comment update":
      expectOperandCount(parsed, 1);
      return api.request("PATCH", commentPath(parsed.operands[0], legacyCompat), {
        body: requiredOption(parsed.options, "body"),
        ...(legacyCompat ? { threadId: resolveThreadId(parsed.options, overrides) } : {}),
        version: explicitVersion(parsed.options["if-version"]),
      });
    case "comment delete":
      expectOperandCount(parsed, 1);
      return api.request("DELETE", commentPath(parsed.operands[0], legacyCompat), {
        ...(legacyCompat ? { threadId: resolveThreadId(parsed.options, overrides) } : {}),
        version: explicitVersion(parsed.options["if-version"]),
      });
    case "attachment download":
      expectOperandCount(parsed, 1);
      return downloadAttachment(api, parsed.operands[0], parsed.options, overrides, legacyCompat);
    case "attachment upload":
      expectOperandCount(parsed, 0);
      return uploadAttachment(api, parsed.options, overrides, legacyCompat);
    case "context current":
      expectOperandCount(parsed, 0);
      return currentContext(api, parsed.options, overrides);
    default:
      throw usageError(`Unsupported command: ${command}`);
  }
}

function createApiClient(overrides, {
  baseUrl: explicitBaseUrl,
  bearerToken = null,
  bearerOrigin = null,
  protocolVersion = null,
} = {}) {
  const fetchImplementation = overrides.fetch ?? globalThis.fetch;
  if (typeof fetchImplementation !== "function") {
    throw new TaskctlError("fetch is not available", {
      code: "CLIENT_UNAVAILABLE",
      exitCode: 3,
    });
  }

  const baseUrl = normalizeBaseUrl(explicitBaseUrl ?? DEFAULT_API_URL);

  function requestSecurity(url) {
    const authorized = Boolean(bearerToken && bearerOrigin && url.origin === bearerOrigin);
    return {
      headers: authorized ? { authorization: `Bearer ${bearerToken}` } : {},
      redirect: authorized ? "manual" : "follow",
    };
  }

  function redactBearer(value) {
    if (!bearerToken || value === undefined || value === null) return value;
    if (typeof value === "string") {
      return value.includes(bearerToken)
        ? value.split(bearerToken).join("[REDACTED]")
        : value;
    }
    if (Array.isArray(value)) return value.map(redactBearer);
    if (typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactBearer(entry)]));
    }
    return value;
  }

  return {
    async request(method, pathname, body, { idempotencyKey } = {}) {
      let response;
      try {
        const url = resolveApiUrl(baseUrl, pathname);
        const security = requestSecurity(url);
        response = await fetchImplementation(url, {
          method,
          headers: {
            accept: "application/json",
            "x-taskboard-client": "taskctl",
            ...(protocolVersion === null ? {} : { "x-taskboard-protocol": String(protocolVersion) }),
            ...security.headers,
            ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          redirect: security.redirect,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        throw new TaskctlError(`Cannot reach taskboard service at ${baseUrl}`, {
          code: "SERVICE_UNAVAILABLE",
          exitCode: 3,
          details: redactBearer(error instanceof Error ? error.message : String(error)),
        });
      }

      const payload = await readResponse(response);
      if (!response.ok) {
        const apiError = extractApiError(payload, response.status);
        throw new TaskctlError(redactBearer(apiError.message), {
          code: apiError.code,
          exitCode: response.status === 409 ? 5 : 4,
          details: redactBearer(apiError.details),
        });
      }
      if (!payload || typeof payload !== "object") {
        throw new TaskctlError("Taskboard service returned an invalid JSON response", {
          code: "INVALID_RESPONSE",
          exitCode: 4,
        });
      }
      return payload;
    },
    async download(pathname) {
      let response;
      try {
        const url = resolveApiUrl(baseUrl, pathname);
        const security = requestSecurity(url);
        response = await fetchImplementation(url, {
          headers: {
            accept: "*/*",
            "x-taskboard-client": "taskctl",
            ...(protocolVersion === null ? {} : { "x-taskboard-protocol": String(protocolVersion) }),
            ...security.headers,
          },
          redirect: security.redirect,
        });
      } catch (error) {
        throw new TaskctlError(`Cannot reach taskboard service at ${baseUrl}`, {
          code: "SERVICE_UNAVAILABLE",
          exitCode: 3,
          details: redactBearer(error instanceof Error ? error.message : String(error)),
        });
      }

      if (!response.ok) {
        const payload = await readResponse(response);
        const apiError = extractApiError(payload, response.status);
        throw new TaskctlError(redactBearer(apiError.message), {
          code: apiError.code,
          exitCode: response.status === 409 ? 5 : 4,
          details: redactBearer(apiError.details),
        });
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        bytes,
        contentType: response.headers.get("content-type"),
        size: Number(response.headers.get("content-length")) || bytes.byteLength,
      };
    },
    async upload(pathname, { body, contentType, filename, idempotencyKey }) {
      let response;
      try {
        const url = resolveApiUrl(baseUrl, pathname);
        const security = requestSecurity(url);
        response = await fetchImplementation(url, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": contentType,
            "x-taskboard-client": "taskctl",
            "x-taskboard-filename": encodeURIComponent(filename),
            ...(protocolVersion === null ? {} : { "x-taskboard-protocol": String(protocolVersion) }),
            ...security.headers,
            ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
          },
          redirect: security.redirect,
          body,
        });
      } catch (error) {
        throw new TaskctlError(`Cannot reach taskboard service at ${baseUrl}`, {
          code: "SERVICE_UNAVAILABLE",
          exitCode: 3,
          details: redactBearer(error instanceof Error ? error.message : String(error)),
        });
      }

      const payload = await readResponse(response);
      if (!response.ok) {
        const apiError = extractApiError(payload, response.status);
        throw new TaskctlError(redactBearer(apiError.message), {
          code: apiError.code,
          exitCode: response.status === 409 ? 5 : 4,
          details: redactBearer(apiError.details),
        });
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new TaskctlError("Taskboard service returned an invalid JSON response", {
          code: "INVALID_RESPONSE",
          exitCode: 4,
        });
      }
      return payload;
    },
  };
}

async function downloadAttachment(api, attachmentId, options, overrides, legacyCompat) {
  const output = resolveInputPath(requiredOption(options, "output"), overrides);
  const downloaded = await api.download(attachmentContentPath(attachmentId, legacyCompat));
  const write = overrides.writeFile ?? writeFile;
  try {
    await write(output, downloaded.bytes);
  } catch (error) {
    throw new TaskctlError(`Cannot write attachment file: ${output}`, {
      code: "FILE_WRITE_FAILED",
      exitCode: 2,
      details: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    attachmentId,
    output,
    contentType: downloaded.contentType,
    size: downloaded.size,
  };
}

async function uploadAttachment(api, options, overrides, legacyCompat) {
  const taskId = options.task;
  const commentId = options.comment;
  if (Boolean(taskId) === Boolean(commentId)) {
    throw usageError("attachment upload requires exactly one of --task or --comment");
  }

  const filePath = resolveInputPath(requiredOption(options, "file"), overrides);
  const read = overrides.readFile ?? readFile;
  let bytes;
  try {
    bytes = await read(filePath);
  } catch (error) {
    throw new TaskctlError(`Cannot read attachment file: ${filePath}`, {
      code: "FILE_READ_FAILED",
      exitCode: 2,
      details: error instanceof Error ? error.message : String(error),
    });
  }

  const filename = path.basename(filePath);
  if (!filename || filename === "." || filename === "..") {
    throw usageError("Attachment --file must include a valid filename");
  }

  const contentType = options["content-type"]
    ? String(options["content-type"]).trim().toLowerCase()
    : guessContentType(filename);
  if (!contentType) {
    throw usageError("--content-type cannot be empty");
  }

  const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const pathname = taskId
    ? `${taskPath(taskId, legacyCompat)}/attachments`
    : `${commentPath(commentId, legacyCompat)}/attachments`;
  const payload = await api.upload(pathname, {
    body,
    contentType,
    filename,
    ...(legacyCompat ? {} : {
      idempotencyKey: createIdempotencyKey(options["idempotency-key"], overrides),
    }),
  });

  if (!legacyCompat) return payload;

  return {
    attachment: payload.attachment ?? null,
    file: filePath,
    target: taskId
      ? { type: "task", id: taskId }
      : { type: "comment", id: commentId },
  };
}

function guessContentType(filename) {
  switch (path.extname(filename).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".md":
      return "text/markdown";
    case ".txt":
      return "text/plain";
    case ".json":
      return "application/json";
    case ".pdf":
      return "application/pdf";
    case ".html":
    case ".htm":
      return "text/html";
    default:
      return "application/octet-stream";
  }
}

async function cloudLogin(api, rawUrl, actorName, overrides) {
  let remoteUrl;
  try {
    remoteUrl = normalizeCloudUrl(rawUrl);
  } catch (error) {
    throw new TaskctlError(error instanceof Error ? error.message : String(error), {
      code: error?.code ?? "INVALID_CLOUD_URL",
      exitCode: 2,
    });
  }
  const sharedKey = overrides.readSecret
    ? await overrides.readSecret()
    : await readSecretFromInput(
      overrides.stdin ?? process.stdin,
      overrides.stderr ?? process.stderr,
    );
  if (typeof sharedKey !== "string" || !sharedKey) {
    throw usageError("Cloud shared key cannot be empty");
  }
  return api.request("PUT", "/api/local/cloud-session", {
    remoteUrl,
    actorName,
    sharedKey,
  });
}

async function readSecretFromInput(input, output) {
  if (!input.isTTY) {
    let value = "";
    for await (const chunk of input) value += chunk;
    return value.replace(/\r?\n$/, "");
  }

  return new Promise((resolve, reject) => {
    let value = "";
    const wasRaw = input.isRaw;
    const wasPaused = input.isPaused();
    const finish = (error) => {
      input.off("data", onData);
      input.setRawMode(wasRaw);
      if (wasPaused) input.pause();
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of String(chunk)) {
        if (character === "\r" || character === "\n") return finish();
        if (character === "\u0003") {
          return finish(new TaskctlError("Cloud login canceled", {
            code: "CANCELED",
            exitCode: 2,
          }));
        }
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
        } else {
          value += character;
        }
      }
    };
    output.write("Shared key: ");
    input.setRawMode(true);
    input.setEncoding("utf8");
    input.resume();
    input.on("data", onData);
  });
}

async function listIssues(api, options, legacyCompat) {
  if (options.status !== undefined) {
    assertStatus(options.status);
  }
  if (options.archived !== undefined && !["true", "false", "all"].includes(options.archived)) {
    throw usageError("--archived must be true, false, or all");
  }
  const search = new URLSearchParams();
  if (options.project !== undefined) search.set("projectId", options.project);
  if (options.status !== undefined) search.set("status", options.status);
  if (options.archived !== undefined) search.set("archived", options.archived);
  const query = search.size > 0 ? `?${search}` : "";
  return api.request("GET", `${legacyCompat ? "/api" : "/v1"}/tasks${query}`);
}

async function createIssue(api, options, overrides, legacyCompat) {
  const status = options.status ?? "backlog";
  const priority = options.priority ?? "none";
  assertStatus(status);
  assertPriority(priority);

  const recurrence = recurrenceFromOptions(options, legacyCompat);
  const developmentContext = legacyCompat ? developmentContextFromOptions(options, overrides) : undefined;
  return api.request("POST", legacyCompat ? "/api/tasks" : "/v1/tasks", {
    projectId: requiredOption(options, "project"),
    title: requiredOption(options, "title"),
    description: await resolveDescription(options, overrides),
    status,
    priority,
    labels: parseLabels(options.labels),
    ...(legacyCompat ? { threadId: resolveThreadId(options, overrides) } : {}),
    ...optionalField("developmentContext", developmentContext),
    ...optionalField("startDate", options["start-date"]),
    ...optionalField("dueDate", options["due-date"]),
    ...optionalField("recurrence", recurrence),
  }, legacyCompat ? {} : {
    idempotencyKey: createIdempotencyKey(options["idempotency-key"], overrides),
  });
}

async function updateIssue(api, taskId, options, overrides, legacyCompat) {
  if (options.status !== undefined) assertStatus(options.status);
  if (options.priority !== undefined) assertPriority(options.priority);

  const developmentContext = legacyCompat ? developmentContextFromOptions(options, overrides) : undefined;
  const recurrence = recurrenceFromOptions(options, legacyCompat);
  const patch = {
    ...optionalField("projectId", options.project),
    ...optionalField("title", options.title),
    ...optionalField("status", options.status),
    ...optionalField("priority", options.priority),
    ...optionalField("labels", options.labels === undefined ? undefined : parseLabels(options.labels)),
    ...optionalField("developmentContext", developmentContext),
    ...optionalField("startDate", options["start-date"]),
    ...optionalField("dueDate", options["due-date"]),
    ...optionalField("recurrence", recurrence),
  };
  if (options.description !== undefined || options["description-file"] !== undefined) {
    patch.description = await resolveDescription(options, overrides);
  }

  if (Object.keys(patch).length === 0) {
    throw usageError("issue update requires at least one field to update");
  }
  if (legacyCompat) patch.threadId = resolveThreadId(options, overrides);
  patch.version = await resolveVersion(api, taskId, options["if-version"], legacyCompat);
  return api.request("PATCH", taskPath(taskId, legacyCompat), patch);
}

async function moveIssue(api, taskId, options, overrides, legacyCompat) {
  const status = requiredOption(options, "status");
  assertStatus(status);
  const threadBinding = legacyCompat ? threadBindingFromOptions(options) : undefined;
  return api.request("POST", `${taskPath(taskId, legacyCompat)}/move`, {
    status,
    ...(legacyCompat ? { threadId: resolveThreadId(options, overrides) } : {}),
    ...optionalField("threadBinding", threadBinding),
    version: await resolveVersion(api, taskId, options["if-version"], legacyCompat),
  });
}

function threadBindingFromOptions(options) {
  const fields = [
    options["binding-thread-id"],
    options["binding-codex-project-id"],
    options["binding-codex-project-kind"],
    options["binding-codex-host-id"],
    options["binding-workspace-path"],
  ];
  if (options["clear-binding-thread"]) {
    if (fields.some((field) => field !== undefined)) {
      throw usageError("--clear-binding-thread cannot be combined with binding identity options");
    }
    return null;
  }
  if (fields.every((field) => field === undefined)) return undefined;
  const threadId = requiredOption(options, "binding-thread-id").trim();
  if (!threadId || threadId.length > 256) {
    throw usageError("--binding-thread-id must contain 1 to 256 characters");
  }
  const identityFields = fields.slice(1);
  if (identityFields.every((field) => field === undefined)) return { threadId };
  if (identityFields.some((field) => field === undefined)) {
    throw usageError("Binding identity requires project id, kind, host id, and workspace path");
  }
  const codexProjectId = options["binding-codex-project-id"].trim();
  const codexProjectKind = options["binding-codex-project-kind"];
  const codexHostId = options["binding-codex-host-id"].trim();
  const workspacePath = options["binding-workspace-path"];
  if (!codexProjectId || codexProjectId.length > 256) {
    throw usageError("--binding-codex-project-id must contain 1 to 256 characters");
  }
  if (codexProjectKind !== "local" && codexProjectKind !== "remote") {
    throw usageError("--binding-codex-project-kind must be local or remote");
  }
  if (
    !codexHostId
    || codexHostId.length > 256
    || (codexProjectKind === "local" && codexHostId !== "local")
    || (codexProjectKind === "remote" && codexHostId === "local")
  ) {
    throw usageError("--binding-codex-host-id does not match the project kind");
  }
  if (!path.posix.isAbsolute(workspacePath) && !path.win32.isAbsolute(workspacePath)) {
    throw usageError("--binding-workspace-path must be absolute");
  }
  return { threadId, codexProjectId, codexProjectKind, codexHostId, workspacePath };
}

async function archiveIssue(api, taskId, options, overrides, action, legacyCompat) {
  return api.request("POST", `${taskPath(taskId, legacyCompat)}/${action}`, {
    ...(legacyCompat ? { threadId: resolveThreadId(options, overrides) } : {}),
    version: await resolveVersion(api, taskId, options["if-version"], legacyCompat),
  });
}

async function mutateIssueRelation(api, action, taskId, options, overrides, legacyCompat) {
  if (action !== "add" && action !== "remove") {
    throw usageError("issue relation action must be add or remove");
  }
  const type = requiredOption(options, "type");
  if (!["parent", "blocks", "blocked_by", "related"].includes(type)) {
    throw usageError("--type must be parent, blocks, blocked_by, or related");
  }
  const relatedTaskId = requiredOption(options, "issue");
  const version = await resolveVersion(api, taskId, options["if-version"], legacyCompat);
  return api.request(
    action === "add" ? "POST" : "DELETE",
    `${taskPath(taskId, legacyCompat)}/relations/${type}/${encodeURIComponent(relatedTaskId)}`,
    { ...(legacyCompat ? { threadId: resolveThreadId(options, overrides) } : {}), version },
  );
}

async function currentContext(api, options, overrides) {
  const cwd = path.resolve(options.cwd ?? overrides.cwd ?? process.cwd());
  const response = await api.request("GET", "/api/projects");
  const projects = Array.isArray(response.projects) ? response.projects : [];
  const matchingProjects = projects
    .filter((candidate) => workspaceContains(candidate?.workspacePath, cwd))
    .sort((left, right) => right.workspacePath.length - left.workspacePath.length);
  const project = matchingProjects[0]
    ?? projects.find((candidate) => candidate?.id === DEFAULT_PROJECT_ID)
    ?? projects[0]
    ?? null;
  return { cwd, project };
}

function workspaceContains(workspacePath, cwd) {
  if (typeof workspacePath !== "string" || workspacePath.length === 0) return false;
  const relative = path.relative(path.resolve(workspacePath), cwd);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function resolveInputPath(value, overrides) {
  return path.resolve(overrides.cwd ?? process.cwd(), value);
}

async function resolveVersion(api, taskId, rawVersion, legacyCompat) {
  if (rawVersion !== undefined) {
    const version = Number(rawVersion);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw usageError("--if-version must be a positive integer");
    }
    return version;
  }

  const response = await api.request("GET", taskPath(taskId, legacyCompat));
  const version = legacyCompat ? response.task?.version : response.version;
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TaskctlError("Taskboard service returned a task without a valid version", {
      code: "INVALID_RESPONSE",
      exitCode: 4,
    });
  }
  return version;
}

async function resolveDescription(options, overrides) {
  if (options.description !== undefined && options["description-file"] !== undefined) {
    throw usageError("Use either --description or --description-file, not both");
  }
  if (options["description-file"] === undefined) {
    return options.description ?? "";
  }

  const read = overrides.readFile ?? readFile;
  try {
    return await read(options["description-file"], "utf8");
  } catch (error) {
    throw new TaskctlError(`Cannot read description file: ${options["description-file"]}`, {
      code: "FILE_READ_FAILED",
      exitCode: 2,
      details: error instanceof Error ? error.message : String(error),
    });
  }
}

function parseLabels(rawLabels) {
  if (rawLabels === undefined || rawLabels === "") return [];
  return [...new Set(rawLabels.split(",").map((label) => label.trim()).filter(Boolean))];
}

function developmentContextFromOptions(options, overrides) {
  const branch = options["git-branch"];
  const worktreePath = options["worktree-path"];
  const worktreeBranch = options["worktree-branch"];
  if (branch !== undefined && (worktreePath !== undefined || worktreeBranch !== undefined)) {
    throw usageError("Use either --git-branch or --worktree-path/--worktree-branch, not both");
  }
  if (worktreeBranch !== undefined && worktreePath === undefined) {
    throw usageError("--worktree-branch requires --worktree-path");
  }
  if (branch !== undefined) return { type: "branch", branch };
  if (worktreePath !== undefined) {
    return {
      type: "worktree",
      path: resolveInputPath(worktreePath, overrides),
      branch: worktreeBranch ?? null,
    };
  }
  return undefined;
}

function recurrenceFromOptions(options, legacyCompat) {
  const rawInterval = options["recurrence-interval"];
  const unit = options["recurrence-unit"];
  if (rawInterval === undefined && unit === undefined) return undefined;
  if (rawInterval === undefined || unit === undefined) {
    throw usageError("Use --recurrence-interval and --recurrence-unit together");
  }
  const interval = Number(rawInterval);
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 365) {
    throw usageError("--recurrence-interval must be an integer from 1 to 365");
  }
  const supportedUnits = legacyCompat ? ["day", "week", "month", "year"] : ["day", "week", "month"];
  if (!supportedUnits.includes(unit)) {
    throw usageError(
      `--recurrence-unit must be ${legacyCompat ? "day, week, month, or year" : "day, week, or month"}`,
    );
  }
  return { interval, unit };
}

function resolveThreadId(options, overrides) {
  const env = overrides.env ?? process.env;
  const value = options["thread-id"] ?? env.CODEX_THREAD_ID;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw usageError("Codex conversation attribution requires --thread-id or CODEX_THREAD_ID");
  }
  const threadId = value.trim();
  if (threadId.length > 256) {
    throw usageError("--thread-id and CODEX_THREAD_ID cannot exceed 256 characters");
  }
  return threadId;
}

function requiredOption(options, name) {
  const value = options[name];
  if (value === undefined || value === "") {
    throw usageError(`Missing required option --${name}`);
  }
  return value;
}

function optionalField(name, value) {
  return value === undefined ? {} : { [name]: value };
}

function validateOptions(options, allowedOptions) {
  for (const name of Object.keys(options)) {
    if (!allowedOptions.has(name) && !GLOBAL_OPTIONS.has(name)) {
      throw usageError(`Unknown option --${name}`);
    }
  }
}

function usesLegacyCompatibility(command, options, env) {
  if (options["runtime-file"] !== undefined) return true;
  if (env.CODEX_TASKBOARD_URL !== undefined || env.CODEX_TASKBOARD_COMPANION_URL !== undefined) {
    return true;
  }
  if (LEGACY_COMPAT_COMMANDS.includes(command)) return true;
  return (LEGACY_COMPAT_OPTIONS.get(command) ?? []).some(
    (name) => options[name] !== undefined,
  );
}

function createIdempotencyKey(explicitKey, overrides) {
  const generated = typeof overrides.idempotencyKey === "function"
    ? overrides.idempotencyKey()
    : overrides.idempotencyKey;
  const key = explicitKey ?? generated ?? randomUUID();
  if (
    typeof key !== "string"
    || !/^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,126}[A-Za-z0-9])?$/.test(key)
  ) {
    throw usageError(
      "--idempotency-key must contain 1 to 128 letters, numbers, dots, colons, underscores, or hyphens",
    );
  }
  return key;
}

function expectOperandCount(parsed, expected) {
  if (parsed.operands.length !== expected) {
    throw usageError(
      expected === 0
        ? `${parsed.resource} ${parsed.action} does not accept positional arguments`
        : `${parsed.resource} ${parsed.action} requires exactly ${expected} positional ${
            expected === 1 ? "argument" : "arguments"
          }`,
    );
  }
}

function assertStatus(status) {
  if (!isTaskStatus(status)) {
    throw usageError(`Invalid status: ${status}. Expected one of: ${TASK_STATUSES.join(", ")}`);
  }
}

function assertPriority(priority) {
  if (!isTaskPriority(priority)) {
    throw usageError(`Invalid priority: ${priority}`);
  }
}

function taskPath(taskId, legacyCompat = false) {
  if (!taskId) throw usageError("Missing issue id");
  return `${legacyCompat ? "/api" : "/v1"}/tasks/${encodeURIComponent(taskId)}`;
}

function commentPath(commentId, legacyCompat = false) {
  if (!commentId) throw usageError("Missing comment id");
  return `${legacyCompat ? "/api" : "/v1"}/comments/${encodeURIComponent(commentId)}`;
}

function attachmentContentPath(attachmentId, legacyCompat = false) {
  if (!attachmentId) throw usageError("Missing attachment id");
  return `${legacyCompat ? "/api" : "/v1"}/attachments/${encodeURIComponent(attachmentId)}/content`;
}

function explicitVersion(rawVersion) {
  if (rawVersion === undefined) throw usageError("Missing required option --if-version");
  const version = Number(rawVersion);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw usageError("--if-version must be a positive integer");
  }
  return version;
}

function normalizeBaseUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw usageError("CODEX_TASKBOARD_URL must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw usageError("CODEX_TASKBOARD_URL must use http or https");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function resolveApiUrl(baseUrl, pathname) {
  return new URL(pathname.replace(/^\//, ""), `${baseUrl}/`);
}

async function readLegacyRuntimeFile(descriptorPath, overrides, {
  optional = false,
  useOverride = true,
} = {}) {
  let descriptor;
  try {
    const read = useOverride ? (overrides.readFile ?? readFile) : readFile;
    descriptor = JSON.parse(await read(descriptorPath, "utf8"));
  } catch (error) {
    if (optional && error?.code === "ENOENT") return null;
    throw new TaskctlError("Cannot read the active Taskboard launcher endpoint", {
      code: "SERVICE_UNAVAILABLE",
      exitCode: 3,
      details: error instanceof Error ? error.message : String(error),
    });
  }
  if (descriptor?.version !== 1 || typeof descriptor.url !== "string") {
    throw new TaskctlError("The active Taskboard launcher endpoint is invalid", {
      code: "INVALID_RESPONSE",
      exitCode: 4,
    });
  }
  return { baseUrl: descriptor.url, bearerToken: null, bearerOrigin: null, source: "legacy-runtime-file" };
}

export async function resolveTaskboardConnection(env, overrides = {}, {
  legacyRuntimeFile,
  requireDescriptor = false,
} = {}) {
  if (legacyRuntimeFile !== undefined) {
    return readLegacyRuntimeFile(path.resolve(legacyRuntimeFile), overrides);
  }

  const platform = overrides.platform ?? process.platform;
  const homeDirectory = overrides.homeDirectory;
  const descriptorPath = defaultRuntimeDescriptorPath({ env, platform, homeDirectory });
  const readDescriptor = overrides.readRuntimeDescriptor ?? readRuntimeDescriptor;
  try {
    const descriptor = await readDescriptor(descriptorPath, { platform });
    return {
      baseUrl: descriptor.origin,
      bearerToken: descriptor.token,
      bearerOrigin: descriptor.origin,
      source: "runtime-descriptor-v2",
    };
  } catch (error) {
    const explicitDescriptor = env.CODEX_TASKBOARD_DESCRIPTOR_PATH !== undefined;
    if (requireDescriptor || explicitDescriptor || error?.code !== "DESCRIPTOR_NOT_FOUND") {
      throw new TaskctlError("Cannot read the owner-only Taskboard runtime descriptor", {
        code: error?.code ?? "SERVICE_UNAVAILABLE",
        exitCode: 3,
        details: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!requireDescriptor && env.CODEX_TASKBOARD_URL !== undefined) {
    return {
      baseUrl: env.CODEX_TASKBOARD_URL,
      bearerToken: null,
      bearerOrigin: null,
      source: "explicit-legacy-url",
    };
  }

  const legacy = await readLegacyRuntimeFile(sourceRuntimeFile, overrides, {
    optional: true,
    useOverride: false,
  });
  return legacy ?? { baseUrl: DEFAULT_API_URL, bearerToken: null, bearerOrigin: null, source: "default-url" };
}

function authorizationForBase(connection, baseUrl) {
  if (!connection.bearerToken || !connection.bearerOrigin) return {};
  let target;
  try {
    target = new URL(normalizeBaseUrl(baseUrl));
  } catch {
    return {};
  }
  if (target.origin !== connection.bearerOrigin) return {};
  return { bearerToken: connection.bearerToken, bearerOrigin: connection.bearerOrigin };
}

async function resolveCompanionUrl(env, fallbackBaseUrl) {
  const rawUrl = env.CODEX_TASKBOARD_COMPANION_URL !== undefined
    ? env.CODEX_TASKBOARD_COMPANION_URL
    : fallbackBaseUrl;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw usageError("Local companion URL must be a valid URL");
  }
  const isLoopback = url.hostname === "localhost"
    || url.hostname === "127.0.0.1"
    || url.hostname === "[::1]";
  const instanceToken = url.pathname.replace(/^\//, "").replace(/\/$/, "");
  const hasValidPathname = url.pathname === "/"
    || (/^[a-z0-9-]{16,128}$/i.test(instanceToken) && !instanceToken.includes("/"));
  if (
    !isLoopback
    || (url.protocol !== "http:" && url.protocol !== "https:")
    || url.username
    || url.password
    || !hasValidPathname
    || url.search
    || url.hash
  ) {
    throw usageError("Local companion URL must be a loopback HTTP or HTTPS endpoint");
  }
  return url.toString().replace(/\/$/, "");
}

async function readResponse(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new TaskctlError("Taskboard service returned invalid JSON", {
      code: "INVALID_RESPONSE",
      exitCode: 4,
    });
  }
}

function extractApiError(payload, status) {
  if (payload?.error && typeof payload.error === "object") {
    return {
      code: payload.error.code ?? `HTTP_${status}`,
      message: payload.error.message ?? `Taskboard service returned HTTP ${status}`,
      details: payload.error.details,
    };
  }
  return {
    code: payload?.code ?? `HTTP_${status}`,
    message:
      payload?.message ??
      (typeof payload?.error === "string" ? payload.error : `Taskboard service returned HTTP ${status}`),
    details: payload?.details,
  };
}

function normalizeError(error) {
  if (error instanceof TaskctlError) return error;
  return new TaskctlError(error instanceof Error ? error.message : String(error), {
    code: "INTERNAL_ERROR",
    exitCode: 1,
  });
}

function usageError(message) {
  return new TaskctlError(message, { code: "USAGE_ERROR", exitCode: 2 });
}

function writeJson(stream, payload) {
  stream.write(`${JSON.stringify(payload)}\n`);
}

const entrypoint = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (entrypoint === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
