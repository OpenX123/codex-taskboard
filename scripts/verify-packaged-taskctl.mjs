#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";

const appPath = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!appPath) throw new Error("Usage: verify-packaged-taskctl.mjs <App.app>");

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((_, reject) => setTimeout(
      () => reject(new Error("Packaged Taskboard server did not exit")),
      timeoutMs,
    )),
  ]);
}

function packagedTaskctlEnvironment(dataDirectory, descriptorPath) {
  return {
    ...process.env,
    PATH: "/usr/bin:/bin",
    CODEX_TASKBOARD_DATA_DIR: dataDirectory,
    CODEX_TASKBOARD_DESCRIPTOR_PATH: descriptorPath,
  };
}

function runTaskctl(wrapperPath, dataDirectory, descriptorPath, args) {
  const result = spawnSync(wrapperPath, args, {
    encoding: "utf8",
    env: packagedTaskctlEnvironment(dataDirectory, descriptorPath),
  });
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || "Packaged taskctl failed");
  }
  return JSON.parse(result.stdout);
}

const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "codex-taskboard-taskctl."));
const dataDirectory = path.join(temporaryRoot, "data");
const descriptorPath = path.join(dataDirectory, "runtime-descriptor.json");
const nodePath = path.join(appPath, "Contents", "MacOS", "node");
const appRoot = path.join(appPath, "Contents", "Resources", "app");
const wrapperPath = path.join(appPath, "Contents", "Resources", "bin", "taskctl");
const reservation = createServer();
await new Promise((resolve, reject) => {
  reservation.once("error", reject);
  reservation.listen(0, "127.0.0.1", resolve);
});
const address = reservation.address();
const inheritedFd = reservation._handle?.fd;
if (!address || typeof address === "string" || !Number.isInteger(inheritedFd)) {
  throw new Error("Could not reserve the packaged Taskboard listener");
}

const ownerToken = randomBytes(32).toString("hex");
const server = spawn(nodePath, [path.join(appRoot, "server", "index.mjs")], {
  cwd: appRoot,
  env: {
    ...process.env,
    CODEX_TASKBOARD_DATA_DIR: dataDirectory,
    CODEX_TASKBOARD_DESCRIPTOR_PATH: descriptorPath,
    CODEX_TASKBOARD_HOST: "127.0.0.1",
    CODEX_TASKBOARD_PORT: String(address.port),
    CODEX_TASKBOARD_LISTEN_FD: "5",
    CODEX_TASKBOARD_TOKEN: ownerToken,
    CODEX_TASKBOARD_VERSION: "2.0.0-beta.1-preflight",
  },
  stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", inheritedFd],
});
reservation._handle.readStop();

let stderr = "";
server.stderr.setEncoding("utf8");
server.stderr.on("data", (chunk) => { stderr += chunk; });
try {
  await new Promise((resolve, reject) => {
    let stdout = "";
    const timeout = setTimeout(() => reject(new Error(stderr || "Packaged server did not start")), 15_000);
    server.stdout.setEncoding("utf8");
    server.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("Codex Taskboard listening")) {
        clearTimeout(timeout);
        resolve();
      }
    });
    server.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error(stderr || "Packaged server exited during startup"));
    });
  });

  const descriptorMode = (await stat(descriptorPath)).mode & 0o777;
  if (descriptorMode !== 0o600) {
    throw new Error("Packaged Taskboard runtime descriptor must use mode 0600");
  }
  const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  if (
    descriptor.schemaVersion !== 2
    || descriptor.pid !== server.pid
    || descriptor.origin !== `http://127.0.0.1:${address.port}`
    || descriptor.token !== ownerToken
    || descriptor.protocolMin !== 1
    || descriptor.protocolMax !== 1
  ) {
    throw new Error("Packaged server did not write the strict schemaVersion 2 descriptor");
  }

  const projects = runTaskctl(wrapperPath, dataDirectory, descriptorPath, [
    "project", "list", "--json",
  ]);
  const projectId = projects[0]?.id;
  if (!projectId) throw new Error("Packaged taskctl did not list the local project");
  const cloudStatus = spawnSync(wrapperPath, [
    "cloud", "status", "--json",
  ], {
    encoding: "utf8",
    env: packagedTaskctlEnvironment(dataDirectory, descriptorPath),
  });
  if (cloudStatus.status === 0) throw new Error("Packaged cloud status must fail closed in beta");
  const cloudError = JSON.parse(cloudStatus.stderr);
  if (cloudError?.error?.code !== "CLOUD_NOT_AVAILABLE_IN_BETA") {
    throw new Error("Packaged cloud status did not return the beta fail-closed error");
  }
  const mapping = spawnSync(wrapperPath, [
    "project", "map", projectId,
    "--workspace-path", appRoot,
    "--json",
  ], {
    encoding: "utf8",
    env: packagedTaskctlEnvironment(dataDirectory, descriptorPath),
  });
  if (mapping.status === 0) {
    throw new Error("Packaged formal companion must reject legacy project mappings in beta");
  }
  const mappingError = JSON.parse(mapping.stderr);
  if (mappingError?.error?.code !== "CLOUD_NOT_AVAILABLE_IN_BETA") {
    throw new Error("Packaged project map did not return the beta fail-closed error");
  }
  const created = runTaskctl(wrapperPath, dataDirectory, descriptorPath, [
    "issue", "create",
    "--project", projectId,
    "--title", "Packaged taskctl preflight",
    "--status", "todo",
    "--idempotency-key", "packaged-preflight-task",
    "--json",
  ]);
  const fetched = runTaskctl(wrapperPath, dataDirectory, descriptorPath, [
    "issue", "get", created.id, "--json",
  ]);
  if (fetched.title !== "Packaged taskctl preflight") throw new Error("Packaged issue get failed");
  const updated = runTaskctl(wrapperPath, dataDirectory, descriptorPath, [
    "issue", "update", created.id,
    "--title", "Packaged taskctl verified",
    "--if-version", String(fetched.version),
    "--json",
  ]);
  if (updated.title !== "Packaged taskctl verified") throw new Error("Packaged issue update failed");
  const comment = runTaskctl(wrapperPath, dataDirectory, descriptorPath, [
    "comment", "add", created.id,
    "--body", "packaged endpoint verified",
    "--idempotency-key", "packaged-preflight-comment",
    "--json",
  ]);
  if (comment.body !== "packaged endpoint verified") throw new Error("Packaged comment add failed");

  server.kill("SIGTERM");
  await waitForExit(server, 10_000);
  const takeover = createServer();
  const takeoverError = await new Promise((resolve) => {
    takeover.once("error", resolve);
    takeover.listen(address.port, "127.0.0.1", () => resolve(null));
  });
  if (!takeoverError || takeoverError.code !== "EADDRINUSE") {
    takeover.close();
    throw new Error("The launcher-owned listener was replaceable after server exit");
  }
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL");
    await waitForExit(server, 2_000).catch(() => {});
  }
  await new Promise((resolve) => reservation.close(resolve));
  await rm(temporaryRoot, { recursive: true, force: true });
}

console.log("Verified packaged taskctl schema v2 discovery, Bearer auth, and inherited listener");
