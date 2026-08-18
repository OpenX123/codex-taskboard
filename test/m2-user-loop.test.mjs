import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const appSource = await readFile(new URL("../web/src/App.tsx", import.meta.url), "utf8");
const detailSource = await readFile(
  new URL("../web/src/components/TaskDetail.tsx", import.meta.url),
  "utf8",
);
const historySource = await readFile(
  new URL("../web/src/components/TaskExecutionHistory.tsx", import.meta.url),
  "utf8",
);
const mappingSource = await readFile(
  new URL("../web/src/components/TaskWorkspaceMapping.tsx", import.meta.url),
  "utf8",
);
const routerSource = await readFile(new URL("../server/v1-router.mjs", import.meta.url), "utf8");

test("task detail receives complete execution history rather than the latest card projection", () => {
  assert.match(appSource, /executions=\{\(runtimeSnapshot\?\.executions \?\? \[\]\)\.filter\(/);
  assert.match(appSource, /execution\.taskId === detailTask\.id/);
  assert.doesNotMatch(appSource, /execution=\{runtimeByTaskId\[detailTask\.id\]\}/);
  assert.match(detailSource, /<TaskExecutionHistory executions=\{executions\} workspaces=\{workspaces\} \/>/);
  assert.match(historySource, /ordered\.map\(\(execution\) =>/);
  assert.match(historySource, /execution\.detail\.needsUser/);
  assert.match(historySource, /execution\.detail\.message/);
  assert.match(historySource, /execution\.detail\.error/);
  assert.match(historySource, /execution\.startedAt/);
  assert.match(historySource, /execution\.finishedAt/);
  assert.match(historySource, /workspaceById\.get\(execution\.workspaceId\)/);
});

test("workspace mapping uses formal runtime identity and explicit validated paths", () => {
  assert.match(appSource, /deviceId, hostId \} = runtimeSnapshot/);
  assert.match(appSource, /putWorkspaceBinding\(workspace\.id/);
  assert.match(mappingSource, /Unmapped on this device/);
  assert.match(mappingSource, /Absolute directory path on this device/);
  assert.match(mappingSource, /Validate and save/);
  assert.doesNotMatch(mappingSource, /workspacePath|process\.cwd|document\.location/);
  assert.match(routerSource, /BINDING_IDENTITY_MISMATCH/);
  assert.match(routerSource, /canonicalPath = await realpath\(binding\.absolutePath\)/);
  assert.match(routerSource, /metadata\.isDirectory\(\)/);
  assert.match(routerSource, /verifiedAt: new Date\(\)\.toISOString\(\)/);
});
