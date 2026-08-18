import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { main as taskboardMain } from "../cli/taskboard.mjs";
import { importDashiData } from "../scripts/taskboard-import-dashi.mjs";

function capture() {
  let value = "";
  return {
    stream: { write(chunk) { value += chunk; } },
    text: () => value,
    json: () => JSON.parse(value),
  };
}

async function missing(filename) {
  try {
    await access(filename);
    return false;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
}

async function createLegacyFixture(root) {
  const source = path.join(root, "legacy Dashi 数据");
  const databasePath = path.join(source, "taskboard.sqlite");
  const attachmentsDirectory = path.join(source, "attachments");
  await mkdir(attachmentsDirectory, { recursive: true, mode: 0o700 });

  const writer = new DatabaseSync(databasePath);
  writer.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);
  `);
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  writer.prepare("INSERT INTO tasks VALUES (?, ?)").run("wal-task", "Committed only in WAL");

  const attachmentPath = path.join(attachmentsDirectory, "attachment-一");
  await writeFile(attachmentPath, "attachment bytes", { mode: 0o640 });
  const oldTimestamp = new Date("2026-07-01T10:11:12.000Z");
  await utimes(databasePath, oldTimestamp, oldTimestamp);
  await utimes(attachmentPath, oldTimestamp, oldTimestamp);

  const privateProfile = path.join(
    source,
    "codex-profile",
    "Default",
    "Partitions",
    "codex-browser-app",
  );
  await mkdir(privateProfile, { recursive: true });
  await writeFile(path.join(privateProfile, "Cookies"), "must-not-copy");
  await writeFile(path.join(privateProfile, "Login Data"), "must-not-copy");
  await writeFile(path.join(source, "launcher-runtime.json"), "{\"token\":\"must-not-copy\"}");
  await writeFile(path.join(source, "runtime.sqlite"), "must-not-copy");

  return { source, databasePath, attachmentsDirectory, attachmentPath, writer };
}

test("import-dashi copies a verified WAL snapshot and regular attachments without touching the source", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-dashi-import-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const fixture = await createLegacyFixture(root);
  t.after(() => fixture.writer.close());
  const target = path.join(root, "new product 数据");

  const sourceDatabaseBytes = await readFile(fixture.databasePath);
  const sourceWalBytes = await readFile(`${fixture.databasePath}-wal`);
  const sourceShmBytes = await readFile(`${fixture.databasePath}-shm`);
  const sourceAttachmentBytes = await readFile(fixture.attachmentPath);
  const sourceDatabaseStat = await stat(fixture.databasePath);
  const sourceWalStat = await stat(`${fixture.databasePath}-wal`);
  const sourceShmStat = await stat(`${fixture.databasePath}-shm`);
  const sourceAttachmentStat = await stat(fixture.attachmentPath);
  assert.ok(sourceWalStat.size > 0, "the committed row must still be represented in WAL");

  const report = await importDashiData({
    sourceDirectory: fixture.source,
    targetDirectory: target,
  });

  assert.equal(report.ok, true);
  assert.equal(report.database.snapshotVerified, true);
  assert.deepEqual(report.attachments, { count: 1, bytes: sourceAttachmentBytes.byteLength });
  assert.deepEqual((await readdir(target)).sort(), ["attachments", "taskboard.sqlite"]);
  assert.deepEqual(await readFile(fixture.databasePath), sourceDatabaseBytes);
  assert.deepEqual(await readFile(`${fixture.databasePath}-wal`), sourceWalBytes);
  assert.deepEqual(await readFile(`${fixture.databasePath}-shm`), sourceShmBytes);
  assert.deepEqual(await readFile(fixture.attachmentPath), sourceAttachmentBytes);
  assert.equal((await stat(fixture.databasePath)).mtimeMs, sourceDatabaseStat.mtimeMs);
  assert.equal((await stat(`${fixture.databasePath}-wal`)).mtimeMs, sourceWalStat.mtimeMs);
  assert.equal((await stat(`${fixture.databasePath}-shm`)).mtimeMs, sourceShmStat.mtimeMs);
  assert.equal((await stat(fixture.attachmentPath)).mtimeMs, sourceAttachmentStat.mtimeMs);

  const imported = new DatabaseSync(path.join(target, "taskboard.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(
      imported.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check),
      ["ok"],
    );
    assert.equal(
      imported.prepare("SELECT title FROM tasks WHERE id = ?").get("wal-task").title,
      "Committed only in WAL",
    );
  } finally {
    imported.close();
  }
  assert.equal(
    String(await readFile(path.join(target, "attachments", "attachment-一"))),
    "attachment bytes",
  );
  assert.equal(await missing(path.join(target, "codex-profile")), true);
  assert.equal(await missing(path.join(target, "launcher-runtime.json")), true);
  assert.equal(await missing(path.join(target, "runtime.sqlite")), true);
  if (process.platform !== "win32") {
    assert.equal((await stat(target)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(target, "attachments"))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(target, "taskboard.sqlite"))).mode & 0o777, 0o600);
    assert.equal(
      (await stat(path.join(target, "attachments", "attachment-一"))).mode & 0o777,
      0o600,
    );
  }
});

test("import-dashi dry-run validates custom paths without creating target or staging", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-dashi-dry-run-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const fixture = await createLegacyFixture(root);
  t.after(() => fixture.writer.close());
  const target = path.join(root, "target");
  const stdout = capture();
  const stderr = capture();

  const exitCode = await taskboardMain([
    "import-dashi",
    "--source",
    fixture.source,
    "--target",
    target,
    "--dry-run",
    "--json",
  ], {
    platform: "linux",
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.json().dryRun, true);
  assert.equal(stdout.json().database.snapshotVerified, true);
  assert.equal(await missing(target), true);
  assert.equal(
    await missing(path.join(root, ".target.import-dashi.staging")),
    true,
  );
});

test("import-dashi resolves the isolated macOS source and target defaults", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-dashi-defaults-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const homeDirectory = path.join(root, "home");
  const source = path.join(
    homeDirectory,
    "Library",
    "Application Support",
    "Codex Taskboard",
  );
  const target = path.join(
    homeDirectory,
    "Library",
    "Application Support",
    "com.openx123.codex-taskboard",
  );
  await mkdir(path.join(source, "attachments"), { recursive: true });
  const database = new DatabaseSync(path.join(source, "taskboard.sqlite"));
  database.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY)");
  database.close();
  const stdout = capture();
  const stderr = capture();

  const exitCode = await taskboardMain(["import-dashi", "--dry-run", "--json"], {
    env: {},
    homeDirectory,
    platform: "darwin",
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(exitCode, 0, stderr.text());
  assert.equal(stdout.json().source, source);
  assert.equal(stdout.json().target, target);
  assert.equal(await missing(target), true);
});

test("import-dashi fails closed when any target already exists", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-dashi-conflict-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const fixture = await createLegacyFixture(root);
  t.after(() => fixture.writer.close());
  const target = path.join(root, "already-here");
  const sentinel = path.join(target, "sentinel.txt");
  await mkdir(target);
  await writeFile(sentinel, "preserve me");

  await assert.rejects(
    () => importDashiData({
      sourceDirectory: fixture.source,
      targetDirectory: target,
    }),
    /Target already exists; refusing to overwrite/,
  );
  assert.equal(String(await readFile(sentinel)), "preserve me");
  assert.deepEqual(await readdir(target), ["sentinel.txt"]);
  assert.equal(await missing(path.join(root, ".already-here.import-dashi.staging")), true);
});

test("import-dashi rejects symlink and non-regular attachment entries", async (t) => {
  for (const invalidKind of ["symlink", "directory"]) {
    const root = await mkdtemp(path.join(os.tmpdir(), `taskboard-dashi-${invalidKind}-`));
    t.after(async () => rm(root, { recursive: true, force: true }));
    const fixture = await createLegacyFixture(root);
    t.after(() => fixture.writer.close());
    const invalidPath = path.join(fixture.attachmentsDirectory, `invalid-${invalidKind}`);
    if (invalidKind === "symlink") {
      const secret = path.join(root, "outside-secret");
      await writeFile(secret, "outside bytes");
      await symlink(secret, invalidPath);
    } else {
      await mkdir(invalidPath);
    }
    const target = path.join(root, "target");

    await assert.rejects(
      () => importDashiData({
        sourceDirectory: fixture.source,
        targetDirectory: target,
      }),
      invalidKind === "symlink" ? /must not be a symbolic link/ : /is not a regular file/,
    );
    assert.equal(await missing(target), true);
  }
});

test("import-dashi retains an existing diagnostic staging directory and never reuses it", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-dashi-staging-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const fixture = await createLegacyFixture(root);
  t.after(() => fixture.writer.close());
  const target = path.join(root, "target");
  const staging = path.join(root, ".target.import-dashi.staging");
  const sentinel = path.join(staging, "diagnostic.txt");
  await mkdir(staging);
  await writeFile(sentinel, "keep diagnostics");

  await assert.rejects(
    () => importDashiData({
      sourceDirectory: fixture.source,
      targetDirectory: target,
    }),
    (error) => {
      assert.match(error.message, /previous diagnostic staging directory already exists/);
      assert.equal(error.stagingDirectory, staging);
      return true;
    },
  );
  assert.equal(String(await readFile(sentinel)), "keep diagnostics");
  assert.equal(await missing(target), true);
});

test("import-dashi preserves diagnostic staging when snapshot verification fails", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-dashi-invalid-db-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "legacy");
  const target = path.join(root, "target");
  const staging = path.join(root, ".target.import-dashi.staging");
  const databasePath = path.join(source, "taskboard.sqlite");
  await mkdir(path.join(source, "attachments"), { recursive: true });
  await writeFile(databasePath, "not a sqlite database");
  const sourceBytes = await readFile(databasePath);

  await assert.rejects(
    () => importDashiData({ sourceDirectory: source, targetDirectory: target }),
    (error) => {
      assert.match(error.message, /SQLite snapshot|Legacy database|file is not a database/i);
      assert.equal(error.stagingDirectory, staging);
      return true;
    },
  );

  assert.deepEqual(await readFile(databasePath), sourceBytes);
  assert.equal(await missing(target), true);
  assert.equal((await stat(staging)).isDirectory(), true);
});
