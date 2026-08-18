#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { main as taskctlMain } from "./taskctl.mjs";
import {
  ensureCompanionDescriptor,
  main as doctorMain,
  PLUGIN_VERSION,
  runCommand,
} from "../scripts/taskboard-doctor.mjs";
import { main as setupMain } from "../scripts/taskboard-setup.mjs";

const HELP = `Usage: taskboard <command> [options]

Commands:
  setup [--dry-run] [--json] [--install-mcp-fallback]
      Idempotently install the OpenX marketplace and Codex Taskboard plugin.
      The MCP fallback is never registered unless explicitly requested.

  doctor [--json]
      Inspect Codex, plugin, launcher, owner-only runtime descriptor, local API,
      and signed-helper fallback readiness without changing configuration.

  open [--project <id>] [--task <id>] [--json]
      Open the installed macOS companion through its authenticated /v1 API.

  import-dashi [--source <directory>] [--target <directory>] [--dry-run] [--json]
      Copy a legacy Dashi database and attachments into the isolated Codex
      Taskboard data directory. The legacy source is never modified.

  ctl <taskctl arguments...>
      Delegate directly to the existing taskctl command implementation.
`;

export const TASKBOARD_VERSION = PLUGIN_VERSION;

function redactSecret(value, secret) {
  const text = String(value);
  return secret && text.includes(secret) ? text.split(secret).join("[REDACTED]") : text;
}

function parseOpenArgs(argv) {
  const options = { json: false, projectId: undefined, taskId: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") {
      options.json = true;
      continue;
    }
    if (argument === "--project" || argument === "--task") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value`);
      const key = argument === "--project" ? "projectId" : "taskId";
      if (options[key] !== undefined) throw new Error(`${argument} may only be specified once`);
      options[key] = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown open option: ${argument}`);
  }
  return options;
}

export async function openBoard({
  env = process.env,
  platform = process.platform,
  homeDirectory,
  runner = runCommand,
  fetchImplementation = globalThis.fetch,
  readDescriptor,
  statImplementation,
  sleep,
  attempts,
  intervalMs,
  appCandidates,
  idempotencyKey = randomUUID,
  projectId,
  taskId,
} = {}) {
  if (typeof fetchImplementation !== "function") throw new Error("fetch is unavailable");
  const ready = await ensureCompanionDescriptor({
    env,
    platform,
    homeDirectory,
    runner,
    fetchImplementation,
    ...(readDescriptor ? { readDescriptor } : {}),
    ...(statImplementation ? { statImplementation } : {}),
    ...(sleep ? { sleep } : {}),
    ...(attempts === undefined ? {} : { attempts }),
    ...(intervalMs === undefined ? {} : { intervalMs }),
    ...(appCandidates ? { appCandidates } : {}),
  });
  const target = {
    ...(projectId === undefined ? {} : { projectId }),
    ...(taskId === undefined ? {} : { taskId }),
  };
  let response;
  try {
    response = await fetchImplementation(new URL("/v1/board/open", `${ready.descriptor.origin}/`), {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${ready.descriptor.token}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey(),
        "x-taskboard-client": "taskboard-cli",
        "x-taskboard-protocol": "1",
      },
      body: JSON.stringify(target),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(`Codex Taskboard companion became unavailable: ${redactSecret(
      error instanceof Error ? error.message : String(error),
      ready.descriptor.token,
    )}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Codex Taskboard board-open endpoint returned invalid JSON");
  }
  if (!response.ok) {
    throw new Error(redactSecret(
      payload?.error?.message || `Codex Taskboard board-open endpoint returned HTTP ${response.status}`,
      ready.descriptor.token,
    ));
  }
  return {
    schemaVersion: 1,
    ok: true,
    opened: true,
    companionStarted: ready.started,
    target: payload?.target ?? target,
  };
}

async function openMain(argv, overrides) {
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;
  const jsonRequested = argv.includes("--json");
  try {
    const options = parseOpenArgs(argv);
    const report = await openBoard({
      env: overrides.env ?? process.env,
      platform: overrides.platform ?? process.platform,
      homeDirectory: overrides.homeDirectory,
      runner: overrides.runner ?? runCommand,
      fetchImplementation: overrides.fetchImplementation ?? overrides.fetch ?? globalThis.fetch,
      readDescriptor: overrides.readRuntimeDescriptor,
      statImplementation: overrides.stat,
      sleep: overrides.sleep,
      attempts: overrides.attempts,
      intervalMs: overrides.intervalMs,
      appCandidates: overrides.appCandidates,
      idempotencyKey: overrides.idempotencyKey ?? randomUUID,
      projectId: options.projectId,
      taskId: options.taskId,
    });
    stdout.write(options.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : `Codex Taskboard opened${report.companionStarted ? " after starting the installed app" : ""}.\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(jsonRequested
      ? `${JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "OPEN_FAILED", message } }, null, 2)}\n`
      : `taskboard open failed: ${message}\n`);
    return 1;
  }
}

export async function main(argv = process.argv.slice(2), overrides = {}) {
  const [command, ...args] = argv;
  if (command === "--version" && args.length === 0) {
    (overrides.stdout ?? process.stdout).write(`codex-taskboard ${TASKBOARD_VERSION}\n`);
    return 0;
  }
  if (command === "setup") return setupMain(args, overrides);
  if (command === "doctor") return doctorMain(args, overrides);
  if (command === "open") return openMain(args, overrides);
  if (command === "import-dashi") {
    const { main: importDashiMain } = await import("../scripts/taskboard-import-dashi.mjs");
    return importDashiMain(args, overrides);
  }
  if (command === "ctl") return taskctlMain(args, overrides);
  if (command === "help" || command === "--help" || command === "-h" || command === undefined) {
    (overrides.stdout ?? process.stdout).write(HELP);
    return 0;
  }
  (overrides.stderr ?? process.stderr).write(`Unknown taskboard command: ${command}\n\n${HELP}`);
  return 2;
}

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entrypoint === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
