import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { auditBundledApplicationResources } from "../scripts/bundle-security-audit.mjs";

test("bundle security audit recursively rejects legacy injectors and private-profile markers", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-bundle-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "server"), { recursive: true });
  await writeFile(path.join(root, "server", "index.mjs"), "export const safe = true;\n");
  assert.deepEqual(await auditBundledApplicationResources(root), {
    fileCount: 1,
    textFileCount: 1,
    forbiddenMatchCount: 0,
  });

  await writeFile(path.join(root, "server", "bridge.mjs"), "const command = 'Page.setBypassCSP';\n");
  await assert.rejects(
    () => auditBundledApplicationResources(root),
    /Forbidden legacy\/private marker 'Page\.setBypassCSP'/,
  );
});
