# Database migration safety

The local business database uses SQLite `PRAGMA user_version`. Codex Taskboard
`2.0.0-beta.1` writes schema version `2`. Any future schema change must increase
that constant before adding migration logic.

For an existing database whose version is older than the application schema:

1. The server opens the source database in WAL mode but does not change its
   schema.
2. SQLite `VACUUM INTO` writes a transaction-consistent snapshot, including all
   committed records currently in the WAL, under
   `<taskboard.sqlite>.backups/`.
3. The snapshot is reopened read-only and must return exactly `ok` from
   `PRAGMA integrity_check`. On macOS/Linux the directory is mode `0700` and the
   snapshot is mode `0600`.
4. Backup creation or validation failure aborts before migration starts.
5. After migration, the source must pass `PRAGMA integrity_check` and
   `PRAGMA foreign_key_check` before its `user_version` is advanced.

The v2 migration retains legacy data instead of deleting it:

- `linked_thread_id` is copied to `thread_id` but the old column is retained
  when it existed.
- `task_threads` is used to populate the current task thread and remains in the
  database as a compatibility table. Product code no longer writes it.
- A task status constraint rebuild retains a read-only
  `tasks_legacy_pre_v2` snapshot before replacing the active table.
- `projects.workspace_path`, `tasks.worktree_path`, and
  `tasks.thread_workspace_path` remain as a one-version, read-only compatibility
  projection. Migration never clears these columns.

## Business and runtime data split

Every project receives a deterministic default logical workspace. Existing
projects are repaired at startup, while a newly created project and its default
workspace are committed in the same `taskboard.sqlite` transaction. Legacy
worktree and distinct thread paths also receive deterministic logical workspace
identities, but the logical workspace rows contain no absolute path.

On companion startup, the legacy compatibility projection is copied into
`runtime.sqlite` for the resolved `deviceId` and `hostId`:

- absolute project, worktree, and thread paths become device-local Workspace
  Bindings;
- each legacy task with a thread receives one deterministic `unknown`
  Execution with `confidence: unknown` and explicit evidence that no result was
  inferred from the task status;
- each distinct legacy Codex thread receives a deterministic ThreadLink.

This import is insert-only. Existing Bindings, Executions, and ThreadLinks are
not overwritten, and restarting against the same two databases creates no
duplicates or new runtime revision. The migration does not update a task's
human status or optimistic-lock version. `/v1` project, task, comment, and
logical Workspace DTOs omit all compatibility paths; absolute paths are exposed
only by authenticated, device-local runtime snapshot and Binding endpoints.

## Recovery and limitations

Backups are intentionally never pruned automatically. If migration fails, stop
the companion and preserve both the source and the backup before choosing which
file to restore; the application does not overwrite either file automatically.

`VACUUM INTO` gives a consistent completed SQLite snapshot, but the backup and
the later source migration are not one cross-file atomic transaction. Some
schema steps also cannot share one outer transaction because the status-table
rebuild changes foreign-key mode. A process crash can therefore leave the source
partially migrated; the verified snapshot is the recovery boundary.

The business-to-runtime copy is likewise not a cross-database transaction.
Deterministic identifiers and insert-only writes make a later startup the
recovery path if the process exits between updating `taskboard.sqlite` and
finishing `runtime.sqlite`.

This gate covers `taskboard.sqlite` only. Attachment payload files,
`runtime.sqlite`, and device-local bindings are separate and require their own
backup/recovery policy. As with any local file, sudden storage or power failure
can still defeat durability guarantees below SQLite and the filesystem; a copy
on separate storage is required for disaster recovery.
