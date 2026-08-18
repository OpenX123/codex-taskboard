#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  TASKBOARD_PROTOCOL_VERSION,
  defaultRuntimeDescriptorPath,
  publicDescriptor,
  readRuntimeDescriptor,
} from "../lib/runtime-descriptor.mjs";

export const MCP_SERVER_VERSION = "2.0.0-beta.1";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const AGENT_TASK_STATUSES = ["backlog", "todo", "in_progress", "blocked", "in_review", "canceled"];
const TASK_PRIORITIES = ["none", "urgent", "high", "medium", "low"];
const TERMINAL_EXECUTION_STATUSES = ["succeeded", "failed", "interrupted"];

const noArgumentsSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

function taskIdProperty() {
  return { type: "string", minLength: 1, maxLength: 256, description: "Task id or identifier." };
}

function idempotencyKeyProperty() {
  return {
    type: "string",
    minLength: 1,
    maxLength: 128,
    pattern: "^[A-Za-z0-9._:-]+$",
    description: "Stable key for this logical create operation. Reuse it after an unknown or lost response.",
  };
}

export const TOOL_DEFINITIONS = [
  {
    name: "board_open",
    description: "Open or focus the Codex Taskboard window, optionally on a project or task.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", minLength: 1, maxLength: 64 },
        taskId: taskIdProperty(),
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "projects_list",
    description: "List Taskboard projects available to the current user.",
    inputSchema: noArgumentsSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "tasks_list",
    description: "List tasks, optionally restricted to one project.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string", minLength: 1, maxLength: 64 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "task_get",
    description: "Read one task and its current Taskboard details before acting on it.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskIdProperty() },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "task_create",
    description: "Create a Taskboard task. New durable requirements should normally start in backlog.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", minLength: 1, maxLength: 64 },
        title: { type: "string", minLength: 1, maxLength: 240 },
        description: { type: "string", maxLength: 100_000 },
        status: { type: "string", enum: AGENT_TASK_STATUSES },
        priority: { type: "string", enum: TASK_PRIORITIES },
        labels: { type: "array", items: { type: "string", minLength: 1, maxLength: 64 }, maxItems: 100 },
        idempotencyKey: idempotencyKeyProperty(),
      },
      required: ["projectId", "title"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "task_claim",
    description: "Atomically move an approved todo task to in_progress and create its active execution.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty(),
        expectedVersion: { type: "integer", minimum: 1 },
        deviceId: { type: "string", minLength: 1, maxLength: 256 },
        hostId: { type: "string", minLength: 1, maxLength: 256 },
        workspaceId: { type: ["string", "null"], maxLength: 256 },
        threadId: { type: ["string", "null"], maxLength: 256 },
        runId: { type: ["string", "null"], maxLength: 256 },
        detail: { type: "object" },
        idempotencyKey: idempotencyKeyProperty(),
      },
      required: ["taskId", "expectedVersion", "deviceId", "hostId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "task_update",
    description: "Update Task fields and explicitly report a claimed Execution's terminal result.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty(),
        version: { type: "integer", minimum: 1 },
        projectId: { type: "string", minLength: 1, maxLength: 64 },
        title: { type: "string", minLength: 1, maxLength: 240 },
        description: { type: "string", maxLength: 100_000 },
        status: { type: "string", enum: AGENT_TASK_STATUSES },
        priority: { type: "string", enum: TASK_PRIORITIES },
        labels: { type: "array", items: { type: "string", minLength: 1, maxLength: 64 }, maxItems: 100 },
        execution: {
          type: "object",
          properties: {
            id: { type: "string", minLength: 1, maxLength: 256 },
            version: { type: "integer", minimum: 1 },
            status: { type: "string", enum: TERMINAL_EXECUTION_STATUSES },
            detail: { type: "object" },
          },
          required: ["id", "version", "status"],
          additionalProperties: false,
        },
      },
      required: ["taskId", "version"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "comment_add",
    description: "Add a progress, verification, outcome, or risk comment to a task.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty(),
        body: { type: "string", minLength: 1, maxLength: 100_000 },
        idempotencyKey: idempotencyKeyProperty(),
      },
      required: ["taskId", "body"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "task_link_thread",
    description: "Link a task to an exact Codex thread identity without exposing App Server access.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty(),
        executionId: { type: "string", minLength: 1, maxLength: 256 },
        deviceId: { type: "string", minLength: 1, maxLength: 256 },
        hostId: { type: "string", minLength: 1, maxLength: 256 },
        provider: { type: "string", minLength: 1, maxLength: 256 },
        threadId: { type: "string", minLength: 1, maxLength: 256 },
        runId: { type: ["string", "null"], maxLength: 256 },
        idempotencyKey: idempotencyKeyProperty(),
      },
      required: ["taskId", "executionId", "deviceId", "hostId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "runtime_get",
    description: "Read the protocol-1 runtime snapshot of sources, bindings, executions, and thread links.",
    inputSchema: noArgumentsSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
];

const TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((tool) => tool.name));

function matchesSchemaType(value, type) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "integer") return Number.isSafeInteger(value);
  return typeof value === type;
}

function assertSchema(value, schema, location = "arguments") {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some((type) => matchesSchemaType(value, type))) {
    throw new Error(`${location} must be ${types.join(" or ")}`);
  }
  if (value === null) return;
  if (schema.enum && !schema.enum.includes(value)) {
    throw new Error(`${location} must be one of: ${schema.enum.join(", ")}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw new Error(`${location} is too short`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      throw new Error(`${location} is too long`);
    }
    if (schema.pattern !== undefined && !(new RegExp(schema.pattern).test(value))) {
      throw new Error(`${location} has an invalid format`);
    }
  }
  if (Number.isSafeInteger(value) && schema.minimum !== undefined && value < schema.minimum) {
    throw new Error(`${location} must be at least ${schema.minimum}`);
  }
  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw new Error(`${location} contains too many items`);
    }
    if (schema.items) value.forEach((item, index) => assertSchema(item, schema.items, `${location}[${index}]`));
    return;
  }
  if (types.includes("object")) {
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) throw new Error(`${location}.${required} is required`);
    }
    if (schema.additionalProperties === false) {
      const unexpected = Object.keys(value).filter((key) => !Object.hasOwn(schema.properties ?? {}, key));
      if (unexpected.length > 0) throw new Error(`${location} contains unsupported field: ${unexpected[0]}`);
    }
    for (const [key, propertyValue] of Object.entries(value)) {
      const propertySchema = schema.properties?.[key];
      if (propertySchema) assertSchema(propertyValue, propertySchema, `${location}.${key}`);
    }
  }
}

function assertPlainArguments(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Tool arguments must be a JSON object");
  }
  return value;
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function taskPath(taskId) {
  return `/v1/tasks/${encodeURIComponent(requiredString(taskId, "taskId"))}`;
}

function toolRequest(name, rawArguments, env = process.env) {
  const args = assertPlainArguments(rawArguments);
  if (!TOOL_NAMES.has(name)) throw new Error(`Unknown Taskboard tool: ${name}`);
  const definition = TOOL_DEFINITIONS.find((tool) => tool.name === name);
  assertSchema(args, definition.inputSchema);
  switch (name) {
    case "board_open":
      return { method: "POST", path: "/v1/board/open", body: args };
    case "projects_list":
      return { method: "GET", path: "/v1/projects" };
    case "tasks_list": {
      const query = new URLSearchParams();
      if (args.projectId !== undefined) query.set("projectId", requiredString(args.projectId, "projectId"));
      return { method: "GET", path: `/v1/tasks${query.size > 0 ? `?${query}` : ""}` };
    }
    case "task_get":
      return { method: "GET", path: taskPath(args.taskId) };
    case "task_create": {
      const { idempotencyKey: explicitIdempotencyKey, ...body } = args;
      return {
        method: "POST",
        path: "/v1/tasks",
        body,
        idempotencyKey: explicitIdempotencyKey,
      };
    }
    case "task_claim": {
      const { taskId, idempotencyKey: explicitIdempotencyKey, ...body } = args;
      if (body.threadId === undefined && env.CODEX_THREAD_ID) body.threadId = env.CODEX_THREAD_ID;
      body.source = "codex";
      return {
        method: "POST",
        path: `${taskPath(taskId)}/claim`,
        body,
        idempotencyKey: explicitIdempotencyKey,
      };
    }
    case "task_update": {
      const { taskId, execution, ...body } = args;
      const hasTaskMutation = Object.keys(body).some((key) => key !== "version");
      if (!hasTaskMutation && execution === undefined) {
        throw new Error("task_update requires a task mutation or an execution result");
      }
      if (execution !== undefined) {
        const { id, ...executionBody } = execution;
        const executionPath = `/v1/executions/${encodeURIComponent(requiredString(id, "execution.id"))}`;
        const requests = [{
          method: "GET",
          path: executionPath,
          verifyExecution: { taskId: requiredString(taskId, "taskId"), ...executionBody },
        }, {
          resultKey: "execution",
          method: "PATCH",
          path: executionPath,
          body: executionBody,
          executionReport: true,
        }];
        if (hasTaskMutation) {
          requests.push({ resultKey: "task", method: "PATCH", path: taskPath(taskId), body });
        }
        return { requests };
      }
      return { method: "PATCH", path: taskPath(taskId), body };
    }
    case "comment_add": {
      const { taskId, idempotencyKey: explicitIdempotencyKey, ...body } = args;
      return {
        method: "POST",
        path: `${taskPath(taskId)}/comments`,
        body,
        idempotencyKey: explicitIdempotencyKey,
      };
    }
    case "task_link_thread": {
      const { taskId, idempotencyKey: explicitIdempotencyKey, ...body } = args;
      if (body.threadId === undefined && env.CODEX_THREAD_ID) body.threadId = env.CODEX_THREAD_ID;
      body.threadId = requiredString(body.threadId, "threadId");
      return {
        method: "POST",
        path: `${taskPath(taskId)}/link-thread`,
        body,
        idempotencyKey: explicitIdempotencyKey,
      };
    }
    case "runtime_get":
      return { method: "GET", path: "/v1/runtime/snapshot" };
    default:
      throw new Error(`Unsupported Taskboard tool: ${name}`);
  }
}

function errorPayload(payload, status) {
  if (payload?.error && typeof payload.error === "object") {
    return {
      code: payload.error.code ?? `HTTP_${status}`,
      message: payload.error.message ?? `Taskboard returned HTTP ${status}`,
      ...(payload.error.details === undefined ? {} : { details: payload.error.details }),
    };
  }
  return { code: `HTTP_${status}`, message: `Taskboard returned HTTP ${status}` };
}

function redactSecret(value, secret) {
  if (!secret || value === undefined || value === null) return value;
  if (typeof value === "string") {
    return value.includes(secret) ? value.split(secret).join("[REDACTED]") : value;
  }
  if (Array.isArray(value)) return value.map((entry) => redactSecret(entry, secret));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactSecret(entry, secret)]),
    );
  }
  return value;
}

export async function callTaskboardTool(name, args, {
  env = process.env,
  fetchImplementation = globalThis.fetch,
  descriptorPath,
  readDescriptor = readRuntimeDescriptor,
  idempotencyKey = randomUUID,
} = {}) {
  if (typeof fetchImplementation !== "function") throw new Error("This helper requires a Node runtime with fetch");
  const descriptor = await readDescriptor(descriptorPath ?? defaultRuntimeDescriptorPath({ env }));
  const request = toolRequest(name, args, env);
  const requests = request.requests ?? [request];
  const completed = {};
  let executionAlreadyReported = false;
  for (const current of requests) {
    if (current.executionReport && executionAlreadyReported) continue;
    const headers = {
      accept: "application/json",
      authorization: `Bearer ${descriptor.token}`,
      "x-taskboard-client": "codex-plugin-mcp",
      "x-taskboard-protocol": String(TASKBOARD_PROTOCOL_VERSION),
    };
    if (current.body !== undefined) headers["content-type"] = "application/json";
    if (current.method === "POST") {
      headers["idempotency-key"] = current.idempotencyKey ?? idempotencyKey();
    }
    let response;
    try {
      response = await fetchImplementation(new URL(current.path, `${descriptor.origin}/`), {
        method: current.method,
        headers,
        redirect: "manual",
        ...(current.body === undefined ? {} : { body: JSON.stringify(current.body) }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new Error(`Cannot reach the local Taskboard service: ${redactSecret(
        error instanceof Error ? error.message : String(error),
        descriptor.token,
      )}`);
    }
    const text = await response.text();
    let payload = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error("Taskboard returned invalid JSON");
      }
    }
    if (!response.ok) {
      const failure = errorPayload(payload, response.status);
      const error = new Error(redactSecret(failure.message, descriptor.token));
      error.code = failure.code;
      error.details = redactSecret({
        ...(failure.details === undefined ? {} : failure.details),
        ...(Object.keys(completed).length === 0 ? {} : { partialSuccess: completed }),
      }, descriptor.token);
      throw error;
    }
    if (current.verifyExecution) {
      if (payload?.taskId !== current.verifyExecution.taskId) {
        const error = new Error("Execution belongs to another task");
        error.code = "EXECUTION_TASK_MISMATCH";
        throw error;
      }
      if (TERMINAL_EXECUTION_STATUSES.includes(payload?.status)) {
        if (payload.status !== current.verifyExecution.status) {
          const error = new Error(`Execution is already ${payload.status}`);
          error.code = "EXECUTION_ALREADY_FINISHED";
          error.details = { executionId: payload.id, actualStatus: payload.status };
          throw error;
        }
        completed.execution = payload;
        executionAlreadyReported = true;
        continue;
      }
      if (!["queued", "running", "unknown"].includes(payload?.status)) {
        const error = new Error(`Execution cannot be completed from status ${payload?.status ?? "unknown"}`);
        error.code = "EXECUTION_NOT_ACTIVE";
        throw error;
      }
      if (payload.version !== current.verifyExecution.version) {
        const error = new Error("Execution was changed by another client");
        error.code = "VERSION_CONFLICT";
        error.details = {
          expectedVersion: current.verifyExecution.version,
          actualVersion: payload.version,
        };
        throw error;
      }
      continue;
    }
    if (current.resultKey) completed[current.resultKey] = payload;
    else return payload;
  }
  return completed;
}

function jsonText(value) {
  return JSON.stringify(value, null, 2);
}

function toolError(error) {
  return {
    content: [{
      type: "text",
      text: jsonText({
        error: {
          code: error?.code ?? "TASKBOARD_TOOL_ERROR",
          message: error instanceof Error ? error.message : String(error),
          ...(error?.details === undefined ? {} : { details: error.details }),
        },
      }),
    }],
    isError: true,
  };
}

export async function handleMcpRequest(request, options = {}) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return { jsonrpc: "2.0", id: request?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }
  if (request.id === undefined) return null;
  try {
    if (request.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "codex-taskboard", version: MCP_SERVER_VERSION },
        },
      };
    }
    if (request.method === "ping") {
      return { jsonrpc: "2.0", id: request.id, result: {} };
    }
    if (request.method === "tools/list") {
      return { jsonrpc: "2.0", id: request.id, result: { tools: TOOL_DEFINITIONS } };
    }
    if (request.method === "tools/call") {
      const name = request.params?.name;
      const args = request.params?.arguments ?? {};
      try {
        const payload = await callTaskboardTool(name, args, options);
        return {
          jsonrpc: "2.0",
          id: request.id,
          result: { content: [{ type: "text", text: jsonText(payload) }] },
        };
      } catch (error) {
        return { jsonrpc: "2.0", id: request.id, result: toolError(error) };
      }
    }
    return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } };
  } catch (error) {
    return {
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    };
  }
}

export async function runStdio(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      continue;
    }
    const response = await handleMcpRequest(request, options);
    if (response) output.write(`${JSON.stringify(response)}\n`);
  }
}

async function selfCheck() {
  const runtimeFile = defaultRuntimeDescriptorPath();
  let descriptor = null;
  let descriptorError = null;
  try {
    descriptor = publicDescriptor(await readRuntimeDescriptor(runtimeFile));
  } catch (error) {
    descriptorError = {
      code: error?.code ?? "DESCRIPTOR_ERROR",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    ok: true,
    helper: "node-adapter",
    helperVersion: MCP_SERVER_VERSION,
    node: process.execPath,
    nodeVersion: process.versions.node,
    runtimeFile,
    descriptor,
    descriptorError,
  };
}

const entrypoint = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (entrypoint === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv.includes("--self-check")) {
    process.stdout.write(`${JSON.stringify(await selfCheck())}\n`);
  } else {
    await runStdio();
  }
}
