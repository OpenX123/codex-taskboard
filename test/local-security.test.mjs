import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";

import { createTaskboardServer, resolveHost } from "../server/index.mjs";

const OWNER_TOKEN = "b".repeat(64);
const WEB_TOKEN = "w".repeat(64);
const running = [];

afterEach(async () => {
  while (running.length > 0) {
    const entry = running.pop();
    if (!entry.closed) await entry.app.close();
    await rm(entry.directory, { recursive: true, force: true });
  }
});

async function fixture(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-security-"));
  const staticDirectory = path.join(directory, "static");
  await mkdir(staticDirectory);
  await writeFile(path.join(staticDirectory, "index.html"), "<!doctype html><title>Taskboard</title>");
  await writeFile(path.join(staticDirectory, "app.js"), "export {};\n");
  const app = createTaskboardServer({
    dataDirectory: directory,
    staticDirectory,
    ownerToken: OWNER_TOKEN,
    webToken: WEB_TOKEN,
    ...options,
  });
  const address = await app.listen({ port: 0 });
  const entry = { app, directory, closed: false };
  running.push(entry);
  return {
    ...entry,
    entry,
    baseUrl: `http://127.0.0.1:${address.port}`,
    descriptorPath: path.join(directory, "runtime-descriptor.json"),
  };
}

async function jsonRequest(baseUrl, pathname, options = {}) {
  const headers = new Headers(options.headers);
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

function rawRequest(baseUrl, pathname, headers) {
  const target = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(target, { headers }, (response) => {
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

test("owner-token mode protects v1 and compatibility APIs while static root stays bundled-public", async () => {
  const { baseUrl } = await fixture();
  const root = await fetch(`${baseUrl}/`);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /Taskboard/);
  const csp = root.headers.get("content-security-policy");
  assert.match(csp, /(?:^|; )default-src 'none'(?:;|$)/);
  assert.match(csp, /(?:^|; )script-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|; )connect-src 'self'(?:;|$)/);
  assert.doesNotMatch(csp, /script-src[^;]*https?:/);
  assert.doesNotMatch(csp, /(?:^|; )(?:script|style|img|connect)-src[^;]*https?:/);
  const asset = await fetch(`${baseUrl}/app.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-security-policy"), csp);

  const missing = await jsonRequest(baseUrl, "/v1/projects");
  assert.equal(missing.response.status, 401);
  assert.equal(missing.body.error.code, "UNAUTHORIZED");
  const wrong = await jsonRequest(baseUrl, "/v1/projects", {
    headers: { authorization: `Bearer ${"c".repeat(64)}` },
  });
  assert.equal(wrong.response.status, 401);
  const allowed = await jsonRequest(baseUrl, "/v1/projects", {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(allowed.response.status, 200);
  const webviewAllowed = await jsonRequest(baseUrl, "/v1/projects", {
    headers: { authorization: `Bearer ${WEB_TOKEN}` },
  });
  assert.equal(webviewAllowed.response.status, 200);

  const legacyMissing = await jsonRequest(baseUrl, "/api/projects");
  assert.equal(legacyMissing.response.status, 401);
  const legacyAllowed = await jsonRequest(baseUrl, "/api/projects", {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(legacyAllowed.response.status, 200);

  const badOrigin = await jsonRequest(baseUrl, "/v1/projects", {
    headers: {
      authorization: `Bearer ${OWNER_TOKEN}`,
      origin: "http://192.168.1.10:3000",
    },
  });
  assert.equal(badOrigin.response.status, 403);
  assert.equal(badOrigin.body.error.code, "INVALID_ORIGIN");
  const goodOrigin = await jsonRequest(baseUrl, "/v1/projects", {
    headers: {
      authorization: `Bearer ${OWNER_TOKEN}`,
      origin: "http://127.0.0.1:3000",
    },
  });
  assert.equal(goodOrigin.response.status, 200);

  const badHost = await rawRequest(baseUrl, "/v1/projects", {
    authorization: `Bearer ${OWNER_TOKEN}`,
    host: "192.168.1.5:47823",
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.body.error.code, "INVALID_HOST");

  const preflight = await fetch(`${baseUrl}/v1/tasks`, {
    method: "OPTIONS",
    headers: {
      origin: "app://-",
      "access-control-request-headers": "authorization,x-taskboard-filename,x-not-allowed",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "app://-");
  assert.match(preflight.headers.get("access-control-allow-headers"), /authorization/);
  assert.match(preflight.headers.get("access-control-allow-headers"), /x-taskboard-filename/);
  assert.doesNotMatch(preflight.headers.get("access-control-allow-headers"), /x-not-allowed/);
  assert.match(preflight.headers.get("access-control-allow-methods"), /HEAD/);
});

test("companion mode fails closed on wildcard listeners and board window controls carry an exact target", async () => {
  assert.equal(resolveHost(), "127.0.0.1");
  assert.throws(() => resolveHost("0.0.0.0"), /must be 127\.0\.0\.1/);
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-listen-boundary-"));
  const app = createTaskboardServer({
    dataDirectory: directory,
    ownerToken: OWNER_TOKEN,
    runtimeDescriptorPath: false,
  });
  const entry = { app, directory, closed: false };
  running.push(entry);
  await assert.rejects(
    app.listen({ host: "0.0.0.0", port: 0 }),
    /must bind to 127\.0\.0\.1/,
  );

  const controls = [];
  const active = await fixture({
    emitWindowControl: (message) => controls.push(message),
  });
  const created = await jsonRequest(active.baseUrl, "/v1/tasks", {
    method: "POST",
    headers: {
      authorization: `Bearer ${OWNER_TOKEN}`,
      "idempotency-key": "security-board-target",
    },
    body: { projectId: "local", title: "Open this exact task", status: "todo" },
  });
  assert.equal(created.response.status, 201);
  const response = await fetch(`${active.baseUrl}/v1/board/open`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${OWNER_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ projectId: "local", taskId: created.body.id }),
  });
  assert.equal(response.status, 202);
  assert.deepEqual(controls, [{
    type: "taskboard.window.show",
    target: {
      projectId: "local",
      taskId: created.body.id,
      taskIdentifier: created.body.identifier,
    },
  }]);
  const unauthenticatedHide = await fetch(`${active.baseUrl}/v1/board/hide`, { method: "POST" });
  assert.equal(unauthenticatedHide.status, 401);
  const hide = await fetch(`${active.baseUrl}/v1/board/hide`, {
    method: "POST",
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(hide.status, 202);
  assert.deepEqual(controls.at(-1), { type: "taskboard.window.hide" });
});

test("device paths stay in runtime.sqlite and snapshots never expose the owner token", async () => {
  const { app, directory, baseUrl } = await fixture({
    deviceId: "device-security",
    hostId: "local",
  });
  const authorization = { authorization: `Bearer ${OWNER_TOKEN}` };
  const workspace = await jsonRequest(baseUrl, "/v1/workspaces", {
    method: "POST",
    headers: { ...authorization, "idempotency-key": "security-workspace" },
    body: { projectId: "local", name: "Security workspace", kind: "worktree" },
  });
  assert.equal(workspace.response.status, 201);
  const absolutePath = path.join(directory, "private-device-path");
  await mkdir(absolutePath);
  const canonicalAbsolutePath = await realpath(absolutePath);
  const binding = await jsonRequest(baseUrl, `/v1/workspaces/${workspace.body.id}/binding`, {
    method: "PUT",
    headers: authorization,
    body: {
      version: 0,
      deviceId: "device-security",
      hostId: "local",
      absolutePath,
      repoFingerprint: "git:security",
    },
  });
  assert.equal(binding.response.status, 201);

  const business = new DatabaseSync(path.join(directory, "taskboard.sqlite"), { readOnly: true });
  const runtime = new DatabaseSync(path.join(directory, "runtime.sqlite"), { readOnly: true });
  try {
    assert.equal(business.prepare(`
      SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'device_workspace_bindings'
    `).get(), undefined);
    assert.equal(runtime.prepare(`
      SELECT absolute_path FROM device_workspace_bindings WHERE workspace_id = ?
    `).get(workspace.body.id).absolute_path, canonicalAbsolutePath);
    const businessStrings = business.prepare(`
      SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL
    `).all().map((row) => `${row.name}\n${row.sql}`).join("\n");
    assert.equal(businessStrings.includes(canonicalAbsolutePath), false);
  } finally {
    business.close();
    runtime.close();
  }

  const snapshot = await jsonRequest(baseUrl, "/v1/runtime/snapshot", { headers: authorization });
  assert.equal(snapshot.response.status, 200);
  assert.equal(JSON.stringify(snapshot.body).includes(OWNER_TOKEN), false);
  assert.equal(JSON.stringify(snapshot.body).includes(WEB_TOKEN), false);
  assert.equal(snapshot.body.deviceId, "device-security");
  assert.equal(snapshot.body.hostId, "local");
  assert.equal(snapshot.body.bindings[0].absolutePath, canonicalAbsolutePath);
  assert.notEqual(app.options.databasePath, app.options.runtimeDatabasePath);
});

test("descriptor cleanup removes only the current pid/token and preserves a replacement", async () => {
  const normal = await fixture();
  assert.equal((await stat(normal.descriptorPath)).mode & 0o777, 0o600);
  const descriptor = JSON.parse(await readFile(normal.descriptorPath, "utf8"));
  assert.equal(descriptor.token, OWNER_TOKEN);
  await normal.app.close();
  normal.entry.closed = true;
  await assert.rejects(access(normal.descriptorPath), { code: "ENOENT" });

  const replaced = await fixture();
  const replacement = {
    schemaVersion: 2,
    pid: process.pid + 10_000,
    origin: replaced.baseUrl,
    token: "d".repeat(64),
    serviceVersion: "future",
    protocolMin: 1,
    protocolMax: 1,
    startedAt: new Date().toISOString(),
  };
  await writeFile(replaced.descriptorPath, JSON.stringify(replacement), { mode: 0o600 });
  await replaced.app.close();
  replaced.entry.closed = true;
  assert.deepEqual(JSON.parse(await readFile(replaced.descriptorPath, "utf8")), replacement);
});
