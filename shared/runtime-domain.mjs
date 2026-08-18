export const RUNTIME_PROTOCOL_VERSION = 1;

export const EXECUTION_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "interrupted",
  "unknown",
];

export const EXECUTION_SOURCES = ["codex", "codex-app-server", "manual"];

export const NON_TERMINAL_EXECUTION_STATUSES = [
  "queued",
  "running",
  "unknown",
];

export const TERMINAL_EXECUTION_STATUSES = EXECUTION_STATUSES.filter(
  (status) => !NON_TERMINAL_EXECUTION_STATUSES.includes(status),
);

export const RUNTIME_SOURCE_STATUSES = [
  "disabled",
  "connecting",
  "live",
  "unavailable",
  "reconnecting",
  "stale",
  "error",
];

export const WORKSPACE_KINDS = ["folder", "worktree"];

export function isExecutionStatus(value) {
  return EXECUTION_STATUSES.includes(value);
}

export function isExecutionSource(value) {
  return EXECUTION_SOURCES.includes(value);
}

export function isNonTerminalExecutionStatus(value) {
  return NON_TERMINAL_EXECUTION_STATUSES.includes(value);
}

export function isRuntimeSourceStatus(value) {
  return RUNTIME_SOURCE_STATUSES.includes(value);
}

export function isWorkspaceKind(value) {
  return WORKSPACE_KINDS.includes(value);
}

function requiredString(value, name, maxLength) {
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLength) {
    throw new TypeError(`${name} must be a non-empty string with at most ${maxLength} characters`);
  }
  return value;
}

/**
 * Build the connection descriptor handed only to the process owner/launcher.
 *
 * This object contains the bearer token by design. It must only be persisted
 * with owner-only permissions and must never be returned from an HTTP route.
 */
export function createOwnerOnlyRuntimeDescriptor(input) {
  const pid = Number(input?.pid ?? process.pid);
  if (!Number.isInteger(pid) || pid < 1) throw new TypeError("pid must be a positive integer");
  const origin = requiredString(input?.origin, "origin", 2048);
  const parsedOrigin = new URL(origin);
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    throw new TypeError("origin must use http or https");
  }
  const token = requiredString(input?.token, "token", 512);
  const serviceVersion = requiredString(input?.serviceVersion, "serviceVersion", 128);
  const startedAt = requiredString(input?.startedAt ?? new Date().toISOString(), "startedAt", 64);

  return Object.freeze({
    schemaVersion: 2,
    pid,
    origin: parsedOrigin.origin,
    token,
    serviceVersion,
    protocolMin: RUNTIME_PROTOCOL_VERSION,
    protocolMax: RUNTIME_PROTOCOL_VERSION,
    startedAt,
  });
}
