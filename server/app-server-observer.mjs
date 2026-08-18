import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import { executableCommand } from "../shared/executable-command.mjs";

const MAX_STDIO_BUFFER = 4 * 1024 * 1024;

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.length > 0) ?? null;
}

function threadIdFromMessage(message) {
  const params = object(message?.params);
  const thread = object(params?.thread);
  return firstString(
    params?.threadId,
    params?.thread_id,
    thread?.id,
    thread?.threadId,
    thread?.thread_id,
  );
}

function turnIdFromMessage(message) {
  const params = object(message?.params);
  const turn = object(params?.turn);
  return firstString(params?.turnId, params?.turn_id, turn?.id, turn?.turnId, turn?.turn_id);
}

function rawStatusFromMessage(message) {
  const params = object(message?.params);
  const thread = object(params?.thread);
  const turn = object(params?.turn);
  const status = params?.status;
  return firstString(
    typeof status === "string" ? status : null,
    object(status)?.type,
    object(status)?.status,
    typeof turn?.status === "string" ? turn.status : null,
    object(turn?.status)?.type,
    object(turn?.status)?.status,
    typeof thread?.status === "string" ? thread.status : null,
    object(thread?.status)?.type,
    object(thread?.status)?.status,
  )?.toLowerCase() ?? null;
}

function statusToken(rawStatus) {
  return typeof rawStatus === "string"
    ? rawStatus.toLowerCase().replace(/[^a-z0-9]+/g, "")
    : "";
}

function activeFlagsFromStatus(status) {
  const value = object(status);
  const flags = Array.isArray(value?.activeFlags)
    ? value.activeFlags
    : Array.isArray(value?.active_flags)
      ? value.active_flags
      : [];
  return flags.filter((flag) => typeof flag === "string");
}

function statusNeedsUser(rawStatus, status = null) {
  if (statusToken(rawStatus) === "needsinput") return true;
  return activeFlagsFromStatus(status).some((flag) => [
    "needsinput",
    "waitingonapproval",
    "waitingonuserinput",
  ].includes(statusToken(flag)));
}

function statusFromThreadStatus(rawStatus) {
  const token = statusToken(rawStatus);
  if (!token) return null;
  if (["active", "running", "inprogress", "working", "needsinput"].includes(token)) {
    return "running";
  }
  if (["idle", "waiting", "paused"].includes(token)) {
    return "unknown";
  }
  if (["failed", "error", "systemerror"].includes(token)) {
    return "failed";
  }
  if (["interrupted", "cancelled", "canceled"].includes(token)) {
    return "interrupted";
  }
  return "unknown";
}

function changesFromThreadStatus(rawStatus, statusValue = null) {
  const executionStatus = statusFromThreadStatus(rawStatus);
  if (!executionStatus) return null;
  return {
    status: executionStatus,
    detail: { needsUser: statusNeedsUser(rawStatus, statusValue) },
  };
}

function statusFromCompletedTurn(rawStatus) {
  const token = statusToken(rawStatus);
  if (["completed", "succeeded", "success"].includes(token)) return "succeeded";
  if (["failed", "error"].includes(token)) return "failed";
  if (["interrupted", "cancelled", "canceled"].includes(token)) return "interrupted";
  // A notification named turn/completed is not enough to infer success. The
  // explicit turn outcome is authoritative; otherwise preserve uncertainty.
  return "unknown";
}

function listedThreads(message) {
  const result = object(message?.result);
  const values = Array.isArray(result?.data)
    ? result.data
    : Array.isArray(result?.threads)
      ? result.threads
      : [];
  return values
    .map((value) => object(value))
    .filter(Boolean);
}

function nextCursorFromMessage(message) {
  const result = object(message?.result);
  return firstString(result?.nextCursor, result?.next_cursor);
}

export class AppServerObserver {
  constructor({
    enabled = false,
    codexExecutable,
    processEnv = process.env,
    runtimeDatabase,
    deviceId = "local-device",
    hostId = "local",
    reconnectDelayMs = 2_000,
    staleDelayMs = 10_000,
    trustExecutionEvents = false,
    spawnProcess = spawn,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    onRuntimeChange = () => {},
  }) {
    this.enabled = enabled;
    this.codexExecutable = codexExecutable;
    this.processEnv = processEnv;
    this.runtimeDatabase = runtimeDatabase;
    this.deviceId = deviceId;
    this.hostId = hostId;
    this.reconnectDelayMs = reconnectDelayMs;
    this.staleDelayMs = staleDelayMs;
    this.trustExecutionEvents = trustExecutionEvents;
    this.spawnProcess = spawnProcess;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onRuntimeChange = onRuntimeChange;
    this.sourceId = `codex-app-server:${deviceId}:${hostId}`;
    this.child = null;
    this.closed = false;
    this.connected = false;
    this.connectionInstanceId = null;
    this.reconnectTimer = null;
    this.staleTimer = null;
    this.buffer = "";
    this.nextRequestId = 100;
    this.pendingThreadListRequestId = null;
    this.listedThreadIds = new Set();
    this.seenThreadListCursors = new Set();
    this.pendingThreadReads = new Map();
  }

  #publish(scope, result) {
    if (result?.revision !== undefined) this.onRuntimeChange(scope, result.revision);
    return result;
  }

  #setSource(status, lastSeenAt = undefined) {
    return this.#publish("runtime", this.runtimeDatabase.upsertSource({
      id: this.sourceId,
      deviceId: this.deviceId,
      hostId: this.hostId,
      kind: "codex-app-server",
      status,
      instanceId: this.connectionInstanceId,
      lastSeenAt,
    }));
  }

  start() {
    if (!this.enabled || this.closed || this.child) return;
    this.#connect();
  }

  #connect() {
    if (this.closed || this.child) return;
    this.connectionInstanceId = randomUUID();
    this.#setSource("connecting");
    const command = executableCommand(this.codexExecutable, ["app-server", "--stdio"]);
    let child;
    try {
      child = this.spawnProcess(command.executable, command.args, {
        env: this.processEnv,
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      this.#handleDisconnect();
      return;
    }
    this.child = child;
    let disconnected = false;
    const disconnect = () => {
      if (disconnected) return;
      disconnected = true;
      this.#handleDisconnect(child);
    };
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (chunk) => this.#readChunk(String(chunk), disconnect));
    child.stdin?.on?.("error", disconnect);
    child.once?.("error", disconnect);
    child.once?.("exit", disconnect);
    child.once?.("spawn", () => {
      this.#send({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "codex-taskboard-observer", version: "1" },
          capabilities: { experimentalApi: true },
        },
      });
    });
  }

  #readChunk(chunk, disconnect) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_STDIO_BUFFER) {
      this.buffer = "";
      this.child?.kill?.("SIGTERM");
      disconnect();
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        try {
          this.ingestMessage(JSON.parse(line));
        } catch {
          // The observer is fail-soft: malformed or experimental messages do
          // not affect Taskboard CRUD or terminate the service.
        }
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  #send(message) {
    if (!this.child?.stdin?.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  #handleDisconnect(child = this.child) {
    if (child && this.child !== child) return;
    this.child = null;
    this.connected = false;
    this.buffer = "";
    this.pendingThreadListRequestId = null;
    this.listedThreadIds.clear();
    this.seenThreadListCursors.clear();
    this.pendingThreadReads.clear();
    if (this.closed) return;
    this.#setSource("reconnecting");
    if (!this.staleTimer) {
      this.staleTimer = this.setTimer(() => {
        this.staleTimer = null;
        if (this.closed || this.connected) return;
        this.#setSource("stale");
        if (this.trustExecutionEvents) {
          this.#publish(
            "executions",
            this.runtimeDatabase.markSourceExecutionsUnknown(
              "codex-app-server",
              this.connectionInstanceId,
            ),
          );
        }
      }, this.staleDelayMs);
      this.staleTimer?.unref?.();
    }
    if (!this.reconnectTimer) {
      this.reconnectTimer = this.setTimer(() => {
        this.reconnectTimer = null;
        this.#connect();
      }, this.reconnectDelayMs);
      this.reconnectTimer?.unref?.();
    }
  }

  #requestLinkedThreads(listedIds) {
    const linkedIds = new Set(
      this.runtimeDatabase.listThreadLinks({
        provider: "codex",
        deviceId: this.deviceId,
        hostId: this.hostId,
      }).map((link) => link.threadId),
    );
    const targets = listedIds.size === 0
      ? linkedIds
      : new Set([...linkedIds].filter((threadId) => listedIds.has(threadId)));
    for (const threadId of targets) {
      const id = this.nextRequestId++;
      this.pendingThreadReads.set(id, threadId);
      this.#send({ id, method: "thread/read", params: { threadId, includeTurns: false } });
    }
  }

  #handleThreadListPage(message) {
    this.pendingThreadListRequestId = null;
    if (message.error) {
      this.listedThreadIds.clear();
      this.seenThreadListCursors.clear();
      return;
    }
    for (const thread of listedThreads(message)) {
      const threadId = firstString(thread.id, thread.threadId, thread.thread_id);
      if (threadId) this.listedThreadIds.add(threadId);
    }

    const nextCursor = nextCursorFromMessage(message);
    if (nextCursor) {
      if (this.seenThreadListCursors.has(nextCursor)) {
        this.listedThreadIds.clear();
        this.seenThreadListCursors.clear();
        return;
      }
      this.seenThreadListCursors.add(nextCursor);
      const id = this.nextRequestId++;
      this.pendingThreadListRequestId = id;
      if (this.#send({ id, method: "thread/list", params: { cursor: nextCursor } })) return;
      this.pendingThreadListRequestId = null;
      this.listedThreadIds.clear();
      this.seenThreadListCursors.clear();
      return;
    }

    const listedIds = new Set(this.listedThreadIds);
    this.listedThreadIds.clear();
    this.seenThreadListCursors.clear();
    this.#requestLinkedThreads(listedIds);
  }

  #updateLinkedExecution(threadId, changes) {
    if (!this.trustExecutionEvents || !threadId) return null;
    const link = this.runtimeDatabase.findThreadLink({
      deviceId: this.deviceId,
      hostId: this.hostId,
      provider: "codex",
      threadId,
    });
    if (!link?.executionId) return null;
    const execution = this.runtimeDatabase.getExecution(link.executionId);
    if (!execution) return null;
    const mergedChanges = Object.hasOwn(changes, "detail")
      ? {
          ...changes,
          detail: {
            ...execution.detail,
            ...(object(changes.detail) ?? {}),
          },
        }
      : changes;
    try {
      return this.#publish(
        "executions",
        this.runtimeDatabase.updateExecution(execution.id, execution.version, mergedChanges),
      );
    } catch {
      // Observer events race with explicit user/runtime updates. A later
      // snapshot or notification reconciles state; never retry by guessing.
      return null;
    }
  }

  ingestMessage(message) {
    if (!object(message)) return;
    if (message.id === 1) {
      if (message.error) {
        this.child?.kill?.("SIGTERM");
        return;
      }
      this.connected = true;
      if (this.staleTimer) this.clearTimer(this.staleTimer);
      this.staleTimer = null;
      this.#setSource(
        this.trustExecutionEvents ? "live" : "unavailable",
        new Date().toISOString(),
      );
      this.#send({ method: "initialized" });
      this.listedThreadIds.clear();
      this.seenThreadListCursors.clear();
      this.pendingThreadListRequestId = 2;
      this.#send({ id: 2, method: "thread/list", params: {} });
      return;
    }
    if (
      this.pendingThreadListRequestId !== null
      && message.id === this.pendingThreadListRequestId
    ) {
      this.#handleThreadListPage(message);
      return;
    }
    if (this.pendingThreadReads.has(message.id)) {
      const threadId = this.pendingThreadReads.get(message.id);
      this.pendingThreadReads.delete(message.id);
      const thread = object(message.result?.thread) ?? object(message.result);
      const rawStatus = firstString(thread?.status, object(thread?.status)?.type)?.toLowerCase() ?? null;
      if (!message.error && rawStatus === "notloaded") {
        this.#setSource("unavailable");
      } else if (!message.error && rawStatus) {
        const changes = changesFromThreadStatus(rawStatus, thread?.status);
        if (changes) this.#updateLinkedExecution(threadId, changes);
      }
      return;
    }

    const threadId = threadIdFromMessage(message);
    if (message.method === "thread/status/changed") {
      const rawStatus = rawStatusFromMessage(message);
      if (rawStatus === "notloaded") {
        this.#setSource("unavailable");
        return;
      }
      const params = object(message.params);
      const changes = changesFromThreadStatus(
        rawStatus,
        params?.status ?? object(params?.thread)?.status,
      );
      if (changes) this.#updateLinkedExecution(threadId, changes);
      return;
    }
    if (message.method === "turn/started") {
      this.#updateLinkedExecution(threadId, {
        status: "running",
        runId: turnIdFromMessage(message),
        detail: { needsUser: false },
      });
      return;
    }
    if (message.method === "turn/completed") {
      this.#updateLinkedExecution(threadId, {
        status: statusFromCompletedTurn(rawStatusFromMessage(message)),
        runId: turnIdFromMessage(message),
        detail: { needsUser: false },
      });
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer) this.clearTimer(this.reconnectTimer);
    if (this.staleTimer) this.clearTimer(this.staleTimer);
    this.reconnectTimer = null;
    this.staleTimer = null;
    const child = this.child;
    this.child = null;
    child?.stdin?.end?.();
    child?.kill?.("SIGTERM");
    if (this.enabled) this.#setSource("disabled");
  }
}
