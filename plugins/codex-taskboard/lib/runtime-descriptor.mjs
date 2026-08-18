import { constants } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const TASKBOARD_PROTOCOL_VERSION = 1;
export const RUNTIME_DESCRIPTOR_SCHEMA_VERSION = 2;

export class RuntimeDescriptorError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "RuntimeDescriptorError";
    this.code = code;
    this.details = details;
  }
}

export function defaultRuntimeDescriptorPath({
  env = process.env,
  platform = process.platform,
  homeDirectory = os.homedir(),
} = {}) {
  if (env.CODEX_TASKBOARD_DESCRIPTOR_PATH) {
    return path.resolve(env.CODEX_TASKBOARD_DESCRIPTOR_PATH);
  }
  if (platform === "darwin") {
    return path.join(homeDirectory, "Library/Application Support/com.openx123.codex-taskboard/runtime-descriptor.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA;
    if (!appData) {
      throw new RuntimeDescriptorError(
        "RUNTIME_PATH_UNAVAILABLE",
        "APPDATA is unavailable; set CODEX_TASKBOARD_DESCRIPTOR_PATH to the owner-only runtime descriptor",
      );
    }
    return path.join(appData, "com.openx123.codex-taskboard", "runtime-descriptor.json");
  }
  const dataHome = env.XDG_DATA_HOME || path.join(homeDirectory, ".local", "share");
  return path.join(dataHome, "com.openx123.codex-taskboard", "runtime-descriptor.json");
}

function assertDescriptorShape(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeDescriptorError(
      "DESCRIPTOR_INVALID",
      "Taskboard runtime descriptor must contain a JSON object",
    );
  }
  if (value.schemaVersion !== RUNTIME_DESCRIPTOR_SCHEMA_VERSION) {
    const legacy = value.version === 1 && typeof value.url === "string";
    throw new RuntimeDescriptorError(
      "DESCRIPTOR_SCHEMA_INCOMPATIBLE",
      legacy
        ? "Taskboard runtime descriptor v1 is incompatible with Plugin 2.0; update and restart Codex Taskboard"
        : `Taskboard runtime descriptor schema ${String(value.schemaVersion)} is unsupported`,
      { expected: RUNTIME_DESCRIPTOR_SCHEMA_VERSION, observed: value.schemaVersion ?? value.version ?? null },
    );
  }
  const expectedKeys = [
    "schemaVersion",
    "pid",
    "origin",
    "token",
    "serviceVersion",
    "protocolMin",
    "protocolMax",
    "startedAt",
  ];
  const unexpectedKeys = Object.keys(value).filter((key) => !expectedKeys.includes(key));
  const missingKeys = expectedKeys.filter((key) => !Object.hasOwn(value, key));
  if (unexpectedKeys.length > 0 || missingKeys.length > 0) {
    throw new RuntimeDescriptorError(
      "DESCRIPTOR_INVALID",
      "Taskboard runtime descriptor does not match the schemaVersion 2 field set",
      { missingKeys, unexpectedKeys },
    );
  }
  if (!Number.isSafeInteger(value.pid) || value.pid < 1) {
    throw new RuntimeDescriptorError("DESCRIPTOR_INVALID", "Taskboard runtime descriptor pid is invalid");
  }
  let origin;
  try {
    origin = new URL(value.origin);
  } catch {
    throw new RuntimeDescriptorError("DESCRIPTOR_INVALID", "Taskboard runtime descriptor origin is invalid");
  }
  const loopback = origin.hostname === "127.0.0.1"
    || origin.hostname === "localhost"
    || origin.hostname === "[::1]";
  if (
    !loopback
    || (origin.protocol !== "http:" && origin.protocol !== "https:")
    || origin.username
    || origin.password
    || origin.pathname !== "/"
    || origin.search
    || origin.hash
  ) {
    throw new RuntimeDescriptorError(
      "DESCRIPTOR_INVALID",
      "Taskboard runtime descriptor origin must be a loopback HTTP or HTTPS origin",
    );
  }
  if (
    typeof value.token !== "string"
    || value.token.length < 16
    || value.token.length > 512
    || /[\u0000-\u0020\u007f]/.test(value.token)
  ) {
    throw new RuntimeDescriptorError("DESCRIPTOR_INVALID", "Taskboard runtime descriptor token is invalid");
  }
  if (typeof value.serviceVersion !== "string" || !value.serviceVersion.trim()) {
    throw new RuntimeDescriptorError(
      "DESCRIPTOR_INVALID",
      "Taskboard runtime descriptor serviceVersion is invalid",
    );
  }
  if (
    !Number.isSafeInteger(value.protocolMin)
    || !Number.isSafeInteger(value.protocolMax)
    || value.protocolMin > TASKBOARD_PROTOCOL_VERSION
    || value.protocolMax < TASKBOARD_PROTOCOL_VERSION
    || value.protocolMin > value.protocolMax
  ) {
    throw new RuntimeDescriptorError(
      "PROTOCOL_INCOMPATIBLE",
      `Taskboard service does not support protocol ${TASKBOARD_PROTOCOL_VERSION}`,
      { protocolMin: value.protocolMin ?? null, protocolMax: value.protocolMax ?? null },
    );
  }
  if (typeof value.startedAt !== "string" || !Number.isFinite(Date.parse(value.startedAt))) {
    throw new RuntimeDescriptorError(
      "DESCRIPTOR_INVALID",
      "Taskboard runtime descriptor startedAt is invalid",
    );
  }
  return {
    schemaVersion: value.schemaVersion,
    pid: value.pid,
    origin: origin.origin,
    token: value.token,
    serviceVersion: value.serviceVersion,
    protocolMin: value.protocolMin,
    protocolMax: value.protocolMax,
    startedAt: value.startedAt,
  };
}

export async function readRuntimeDescriptor(filePath = defaultRuntimeDescriptorPath(), {
  platform = process.platform,
  getuid = process.getuid,
} = {}) {
  let handle;
  try {
    const noFollow = platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
    handle = await open(filePath, constants.O_RDONLY | noFollow);
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new RuntimeDescriptorError(
        "DESCRIPTOR_NOT_FILE",
        "Taskboard runtime descriptor is not a regular file",
      );
    }
    if (metadata.size < 2 || metadata.size > 65_536) {
      throw new RuntimeDescriptorError(
        "DESCRIPTOR_INVALID",
        "Taskboard runtime descriptor has an invalid size",
      );
    }
    if (platform !== "win32") {
      if (typeof getuid === "function" && metadata.uid !== getuid()) {
        throw new RuntimeDescriptorError(
          "DESCRIPTOR_NOT_OWNER_ONLY",
          "Taskboard runtime descriptor is not owned by the current user",
        );
      }
      if ((metadata.mode & 0o077) !== 0) {
        throw new RuntimeDescriptorError(
          "DESCRIPTOR_NOT_OWNER_ONLY",
          "Taskboard runtime descriptor permissions must be owner-only (0600)",
        );
      }
    }
    let parsed;
    try {
      parsed = JSON.parse(await handle.readFile("utf8"));
    } catch (error) {
      throw new RuntimeDescriptorError(
        "DESCRIPTOR_INVALID",
        "Taskboard runtime descriptor is not valid JSON",
        error instanceof Error ? error.message : String(error),
      );
    }
    return assertDescriptorShape(parsed);
  } catch (error) {
    if (error instanceof RuntimeDescriptorError) throw error;
    const code = error?.code === "ENOENT" ? "DESCRIPTOR_NOT_FOUND" : "DESCRIPTOR_UNREADABLE";
    throw new RuntimeDescriptorError(
      code,
      code === "DESCRIPTOR_NOT_FOUND"
        ? "Taskboard runtime descriptor was not found; start Codex Taskboard first"
        : "Taskboard runtime descriptor could not be read",
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await handle?.close();
  }
}

export function publicDescriptor(descriptor) {
  return {
    schemaVersion: descriptor.schemaVersion,
    pid: descriptor.pid,
    origin: descriptor.origin,
    serviceVersion: descriptor.serviceVersion,
    protocolMin: descriptor.protocolMin,
    protocolMax: descriptor.protocolMax,
    startedAt: descriptor.startedAt,
  };
}
