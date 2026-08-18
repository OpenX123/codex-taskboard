#!/usr/bin/env node

import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { fileURLToPath } from "node:url";

const DATABASE_FILENAME = "taskboard.sqlite";
const ATTACHMENTS_DIRECTORY = "attachments";
const LEGACY_DATA_DIRECTORY = "Codex Taskboard";
const PRODUCT_DATA_DIRECTORY = "com.openx123.codex-taskboard";
const STAGING_SUFFIX = ".import-dashi.staging";

const HELP = `Usage: taskboard import-dashi [options]

Copy a legacy Dashi data directory into Codex Taskboard without modifying it.

Options:
  --source <directory>  Legacy data directory. Defaults to
                        ~/Library/Application Support/Codex Taskboard on macOS.
  --target <directory>  New data directory. Defaults to CODEX_TASKBOARD_DATA_DIR
                        or ~/Library/Application Support/com.openx123.codex-taskboard.
  --dry-run             Validate the source and report what would be copied.
  --json                Print a machine-readable report.
  -h, --help            Show this help.
`;

export class DashiImportError extends Error {
  constructor(message, { cause, stagingDirectory = null } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DashiImportError";
    this.code = "IMPORT_DASHI_FAILED";
    this.stagingDirectory = stagingDirectory;
  }
}

function missing(error) {
  return error?.code === "ENOENT";
}

function resolveDirectory(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DashiImportError(`${label} directory must not be empty`);
  }
  return path.resolve(value);
}

function defaultDirectories({ env, homeDirectory, platform }) {
  if (platform !== "darwin") {
    throw new DashiImportError(
      "Default Dashi import paths are currently available only on macOS; pass both --source and --target",
    );
  }
  const applicationSupport = path.join(homeDirectory, "Library", "Application Support");
  return {
    sourceDirectory: path.join(applicationSupport, LEGACY_DATA_DIRECTORY),
    targetDirectory: env.CODEX_TASKBOARD_DATA_DIR
      ? path.resolve(env.CODEX_TASKBOARD_DATA_DIR)
      : path.join(applicationSupport, PRODUCT_DATA_DIRECTORY),
  };
}

function pathsOverlap(left, right) {
  const relative = path.relative(left, right);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function statOrNull(filename) {
  try {
    return await lstat(filename);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function canonicalProspectivePath(filename) {
  const missingSegments = [];
  let cursor = filename;
  while (await statOrNull(cursor) === null) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new DashiImportError(`Could not resolve path: ${filename}`);
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(await realpath(cursor), ...missingSegments);
}

async function assertDirectory(filename, label, { allowMissing = false } = {}) {
  const stats = await statOrNull(filename);
  if (stats === null && allowMissing) return null;
  if (stats === null) throw new DashiImportError(`${label} does not exist: ${filename}`);
  if (stats.isSymbolicLink()) {
    throw new DashiImportError(`${label} must not be a symbolic link: ${filename}`);
  }
  if (!stats.isDirectory()) {
    throw new DashiImportError(`${label} is not a directory: ${filename}`);
  }
  return stats;
}

async function assertRegularFile(filename, label) {
  const stats = await statOrNull(filename);
  if (stats === null) throw new DashiImportError(`${label} does not exist: ${filename}`);
  if (stats.isSymbolicLink()) {
    throw new DashiImportError(`${label} must not be a symbolic link: ${filename}`);
  }
  if (!stats.isFile()) {
    throw new DashiImportError(`${label} is not a regular file: ${filename}`);
  }
  return stats;
}

function checkIntegrity(database, label) {
  const rows = database.prepare("PRAGMA integrity_check").all();
  if (
    rows.length !== 1
    || String(rows[0]?.integrity_check ?? "").toLowerCase() !== "ok"
  ) {
    const details = rows.map((row) => row.integrity_check).filter(Boolean).join("; ");
    throw new DashiImportError(
      `${label} failed PRAGMA integrity_check${details ? `: ${details}` : ""}`,
    );
  }
}

async function inspectAttachments(sourceAttachmentsDirectory) {
  const directory = await assertDirectory(
    sourceAttachmentsDirectory,
    "Legacy attachments directory",
    { allowMissing: true },
  );
  if (directory === null) return [];

  const entries = await readdir(sourceAttachmentsDirectory, { withFileTypes: true });
  const attachments = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const sourcePath = path.join(sourceAttachmentsDirectory, entry.name);
    const stats = await assertRegularFile(sourcePath, `Legacy attachment '${entry.name}'`);
    attachments.push({ name: entry.name, sourcePath, size: stats.size });
  }
  return attachments;
}

async function copyOpenedRegularFile(sourcePath, destinationPath, label) {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let source;
  let destination;
  try {
    source = await open(sourcePath, fsConstants.O_RDONLY | noFollow);
    const before = await source.stat({ bigint: true });
    if (!before.isFile()) throw new DashiImportError(`${label} is not a regular file: ${sourcePath}`);

    destination = await open(destinationPath, "wx", 0o600);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      const { bytesRead } = await source.read(buffer, 0, buffer.byteLength, position);
      if (bytesRead === 0) break;
      let written = 0;
      while (written < bytesRead) {
        const result = await destination.write(
          buffer,
          written,
          bytesRead - written,
          position + written,
        );
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await destination.sync();
    await chmod(destinationPath, 0o600);

    const after = await source.stat({ bigint: true });
    if (
      before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs
    ) {
      throw new DashiImportError(`${label} changed while it was being copied: ${sourcePath}`);
    }
    return after;
  } catch (error) {
    if (error instanceof DashiImportError) throw error;
    if (error?.code === "ELOOP") {
      throw new DashiImportError(`${label} must not be a symbolic link: ${sourcePath}`, {
        cause: error,
      });
    }
    throw new DashiImportError(`Could not copy ${label}: ${sourcePath}`, { cause: error });
  } finally {
    await destination?.close().catch(() => {});
    await source?.close().catch(() => {});
  }
}

function sameFileVersion(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

async function assertFileVersion(filename, expected, label) {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let file;
  try {
    file = await open(filename, fsConstants.O_RDONLY | noFollow);
    const current = await file.stat({ bigint: true });
    if (!current.isFile() || !sameFileVersion(expected, current)) {
      throw new DashiImportError(`${label} changed while the SQLite source pair was copied`);
    }
  } catch (error) {
    if (error instanceof DashiImportError) throw error;
    throw new DashiImportError(`${label} changed while the SQLite source pair was copied`, {
      cause: error,
    });
  } finally {
    await file?.close().catch(() => {});
  }
}

async function createStableSourceClone(sourceDatabasePath, cloneDirectory) {
  await mkdir(cloneDirectory, { mode: 0o700 });
  await chmod(cloneDirectory, 0o700);
  const cloneDatabasePath = path.join(cloneDirectory, DATABASE_FILENAME);
  const databaseVersion = await copyOpenedRegularFile(
    sourceDatabasePath,
    cloneDatabasePath,
    "legacy taskboard database",
  );

  const sourceWalPath = `${sourceDatabasePath}-wal`;
  const sourceWalStats = await statOrNull(sourceWalPath);
  let walVersion = null;
  if (sourceWalStats !== null) {
    if (sourceWalStats.isSymbolicLink()) {
      throw new DashiImportError(`Legacy SQLite WAL must not be a symbolic link: ${sourceWalPath}`);
    }
    if (!sourceWalStats.isFile()) {
      throw new DashiImportError(`Legacy SQLite WAL is not a regular file: ${sourceWalPath}`);
    }
    walVersion = await copyOpenedRegularFile(
      sourceWalPath,
      `${cloneDatabasePath}-wal`,
      "legacy SQLite WAL",
    );
  }

  if (await statOrNull(`${sourceDatabasePath}-journal`)) {
    throw new DashiImportError(
      "Legacy database has a rollback journal; close Dashi cleanly before importing",
    );
  }
  await assertFileVersion(sourceDatabasePath, databaseVersion, "Legacy taskboard database");
  const currentWal = await statOrNull(sourceWalPath);
  if (walVersion === null) {
    if (currentWal !== null) {
      throw new DashiImportError("Legacy SQLite WAL appeared while the source pair was copied");
    }
  } else {
    await assertFileVersion(sourceWalPath, walVersion, "Legacy SQLite WAL");
  }
  return cloneDatabasePath;
}

async function createVerifiedSnapshot(cloneDatabasePath, targetDatabasePath) {
  let source;
  let snapshot;
  try {
    source = new DatabaseSync(cloneDatabasePath);
    source.exec("PRAGMA busy_timeout = 5000");
    checkIntegrity(source, "Private legacy database copy");

    // SQLite's online backup API creates a transaction-consistent snapshot and
    // includes committed pages that are still present only in the copied WAL.
    await backup(source, targetDatabasePath);
    await chmod(targetDatabasePath, 0o600);

    snapshot = new DatabaseSync(targetDatabasePath);
    checkIntegrity(snapshot, "Imported database snapshot");
    const journalMode = snapshot.prepare("PRAGMA journal_mode = DELETE").get();
    if (String(journalMode?.journal_mode ?? "").toLowerCase() !== "delete") {
      throw new DashiImportError("Imported database snapshot could not be made self-contained");
    }
    checkIntegrity(snapshot, "Self-contained imported database snapshot");
    snapshot.close();
    snapshot = null;
    snapshot = new DatabaseSync(targetDatabasePath, { readOnly: true });
    checkIntegrity(snapshot, "Read-only imported database snapshot");
  } catch (error) {
    if (error instanceof DashiImportError) throw error;
    throw new DashiImportError("Could not create and verify the SQLite snapshot", { cause: error });
  } finally {
    snapshot?.close();
    source?.close();
  }
}

function parseArguments(argv) {
  const options = {
    sourceDirectory: undefined,
    targetDirectory: undefined,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run") {
      if (options.dryRun) throw new DashiImportError("--dry-run may only be specified once");
      options.dryRun = true;
      continue;
    }
    if (argument === "--json") {
      if (options.json) throw new DashiImportError("--json may only be specified once");
      options.json = true;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "--source" || argument === "--target") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new DashiImportError(`${argument} requires a directory`);
      }
      const key = argument === "--source" ? "sourceDirectory" : "targetDirectory";
      if (options[key] !== undefined) {
        throw new DashiImportError(`${argument} may only be specified once`);
      }
      options[key] = value;
      index += 1;
      continue;
    }
    throw new DashiImportError(`Unknown import-dashi option: ${argument}`);
  }
  return options;
}

export async function importDashiData({
  sourceDirectory,
  targetDirectory,
  dryRun = false,
} = {}) {
  const source = resolveDirectory(sourceDirectory, "Source");
  const target = resolveDirectory(targetDirectory, "Target");
  const filesystemRoot = path.parse(target).root;
  if (target === filesystemRoot) {
    throw new DashiImportError("Target directory must not be a filesystem root");
  }

  await assertDirectory(source, "Legacy Dashi data directory");
  const canonicalSource = await realpath(source);
  const canonicalTarget = await canonicalProspectivePath(target);
  if (
    pathsOverlap(canonicalSource, canonicalTarget)
    || pathsOverlap(canonicalTarget, canonicalSource)
  ) {
    throw new DashiImportError("Source and target directories must not overlap");
  }
  const sourceDatabasePath = path.join(source, DATABASE_FILENAME);
  const sourceDatabaseStats = await assertRegularFile(
    sourceDatabasePath,
    "Legacy taskboard database",
  );
  const attachments = await inspectAttachments(path.join(source, ATTACHMENTS_DIRECTORY));

  if (await statOrNull(target)) {
    throw new DashiImportError(`Target already exists; refusing to overwrite it: ${target}`);
  }

  const stagingDirectory = path.join(
    path.dirname(target),
    `.${path.basename(target)}${STAGING_SUFFIX}`,
  );
  if (await statOrNull(stagingDirectory)) {
    throw new DashiImportError(
      `A previous diagnostic staging directory already exists; inspect it before retrying: ${stagingDirectory}`,
      { stagingDirectory },
    );
  }

  const report = {
    schemaVersion: 1,
    ok: true,
    dryRun,
    source,
    target,
    database: {
      filename: DATABASE_FILENAME,
      sourceBytes: sourceDatabaseStats.size,
      snapshotVerified: true,
    },
    attachments: {
      count: attachments.length,
      bytes: attachments.reduce((sum, attachment) => sum + attachment.size, 0),
    },
    copiedEntries: [DATABASE_FILENAME, ATTACHMENTS_DIRECTORY],
    excludedEntries: [
      "codex-profile",
      "launcher-runtime.json",
      "runtime-descriptor.json",
      "runtime.sqlite",
      "Cookies",
      "Login Data",
    ],
  };
  if (dryRun) {
    const dryRunDirectory = await mkdtemp(
      path.join(os.tmpdir(), "codex-taskboard-dashi-dry-run-"),
    );
    await chmod(dryRunDirectory, 0o700);
    try {
      const cloneDatabasePath = await createStableSourceClone(
        sourceDatabasePath,
        path.join(dryRunDirectory, "source"),
      );
      await createVerifiedSnapshot(
        cloneDatabasePath,
        path.join(dryRunDirectory, "verified.sqlite"),
      );
    } finally {
      await rm(dryRunDirectory, { recursive: true, force: true });
    }
    return report;
  }

  try {
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await mkdir(stagingDirectory, { mode: 0o700 });
    await chmod(stagingDirectory, 0o700);
    const sourceCloneDirectory = path.join(stagingDirectory, ".legacy-source-snapshot");
    const cloneDatabasePath = await createStableSourceClone(
      sourceDatabasePath,
      sourceCloneDirectory,
    );
    await createVerifiedSnapshot(
      cloneDatabasePath,
      path.join(stagingDirectory, DATABASE_FILENAME),
    );

    const stagingAttachments = path.join(stagingDirectory, ATTACHMENTS_DIRECTORY);
    await mkdir(stagingAttachments, { mode: 0o700 });
    await chmod(stagingAttachments, 0o700);
    for (const attachment of attachments) {
      await copyOpenedRegularFile(
        attachment.sourcePath,
        path.join(stagingAttachments, attachment.name),
        `legacy attachment '${attachment.name}'`,
      );
    }
    await rm(sourceCloneDirectory, { recursive: true, force: false });

    if (await statOrNull(target)) {
      throw new DashiImportError(`Target appeared during import; refusing to overwrite it: ${target}`, {
        stagingDirectory,
      });
    }
    await rename(stagingDirectory, target);
    return report;
  } catch (error) {
    const preservedStaging = await statOrNull(stagingDirectory) === null
      ? null
      : stagingDirectory;
    if (error instanceof DashiImportError) {
      if (!error.stagingDirectory) error.stagingDirectory = preservedStaging;
      throw error;
    }
    throw new DashiImportError(
      preservedStaging
        ? `Dashi import failed; the source was not modified and staging was preserved at ${stagingDirectory}`
        : "Dashi import failed before a diagnostic staging directory could be created; the source was not modified",
      { cause: error, stagingDirectory: preservedStaging },
    );
  }
}

export async function main(argv = process.argv.slice(2), overrides = {}) {
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;
  const jsonRequested = argv.includes("--json");
  try {
    const options = parseArguments(argv);
    if (options.help) {
      stdout.write(HELP);
      return 0;
    }
    const env = overrides.env ?? process.env;
    const homeDirectory = overrides.homeDirectory ?? os.homedir();
    const platform = overrides.platform ?? process.platform;
    const defaults = options.sourceDirectory === undefined || options.targetDirectory === undefined
      ? defaultDirectories({ env, homeDirectory, platform })
      : {};
    const report = await importDashiData({
      sourceDirectory: options.sourceDirectory ?? defaults.sourceDirectory,
      targetDirectory: options.targetDirectory ?? defaults.targetDirectory,
      dryRun: options.dryRun,
    });
    stdout.write(options.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : options.dryRun
        ? `Dashi import check passed: ${report.database.sourceBytes} database bytes and ${report.attachments.count} attachment(s) would be copied.\n`
        : `Dashi data was copied to ${report.target}. The legacy source was left unchanged.\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stagingDirectory = error instanceof DashiImportError
      ? error.stagingDirectory
      : null;
    stderr.write(jsonRequested
      ? `${JSON.stringify({
          schemaVersion: 1,
          ok: false,
          error: { code: "IMPORT_DASHI_FAILED", message },
          stagingDirectory,
        }, null, 2)}\n`
      : `taskboard import-dashi failed: ${message}${stagingDirectory
          ? `\nStaging preserved at: ${stagingDirectory}`
          : ""}\n`);
    return 1;
  }
}

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entrypoint === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
