import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { createTaskboardServer } from "../server/app.mjs";

const OWNER_TOKEN = "d".repeat(64);
const running = [];

afterEach(async () => {
  while (running.length > 0) {
    const { app, directory } = running.pop();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function startServer(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-formal-runtime-"));
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexStatePath: path.join(directory, "codex-state.json"),
    runtimeDescriptorPath: false,
    appServerObserverEnabled: false,
    ...options,
  });
  const address = await app.listen({ port: 0 });
  running.push({ app, directory });
  return `http://127.0.0.1:${address.port}`;
}

test("formal web runtime uses only the v1 snapshot and has no session JSONL poller", async () => {
  const [appSource, apiSource] = await Promise.all([
    readFile(new URL("../web/src/App.tsx", import.meta.url), "utf8"),
    readFile(new URL("../web/src/api.ts", import.meta.url), "utf8"),
  ]);
  assert.match(appSource, /getRuntimeSnapshot\(controller\.signal\)/);
  assert.match(appSource, /runtimeSnapshot\?\.executions/);
  assert.doesNotMatch(appSource, /getCodexThreadProgress|trackedCodexThreadIds|codexThreadProgress/);
  assert.doesNotMatch(apiSource, /getCodexThreadProgress|\/api\/local\/codex-thread-progress/);
});

test("legacy session progress route exists only inside instance-token launcher mode", async () => {
  const threadId = "00000000-0000-4000-8000-000000000001";
  const formalBaseUrl = await startServer({ ownerToken: OWNER_TOKEN });
  const formal = await fetch(
    `${formalBaseUrl}/api/local/codex-thread-progress?threadId=${threadId}`,
    { headers: { authorization: `Bearer ${OWNER_TOKEN}` } },
  );
  assert.equal(formal.status, 404);
  assert.equal((await formal.json()).error.code, "NOT_FOUND");

  const instanceToken = "7a6f8d37-78ce-46c9-87a8-08e10db88da2";
  const launcherBaseUrl = await startServer({
    instanceToken,
    instanceSecret: "2e587946-96d6-47b5-930a-1ba70214fa88",
  });
  const launcher = await fetch(
    `${launcherBaseUrl}/${instanceToken}/api/local/codex-thread-progress?threadId=${threadId}`,
    { headers: { origin: "null" } },
  );
  assert.equal(launcher.status, 200);
  assert.deepEqual(await launcher.json(), { progress: { [threadId]: null } });
});
