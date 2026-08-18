# Importing legacy Dashi data

Codex Taskboard uses an independent data directory. On macOS, the new default is:

```text
~/Library/Application Support/com.openx123.codex-taskboard
```

The old Dashi directory is never migrated in place. Close the old Dashi app, then
inspect the planned copy:

```bash
taskboard import-dashi --dry-run
```

Run the import only when the new Codex Taskboard data directory does not exist:

```bash
taskboard import-dashi
```

Custom locations and machine-readable output are also supported:

```bash
taskboard import-dashi \
  --source "/path/to/legacy/Codex Taskboard" \
  --target "/path/to/com.openx123.codex-taskboard" \
  --json
```

The command copies exactly two data classes:

- `taskboard.sqlite`, including committed WAL data in one consistent snapshot;
- regular files directly inside `attachments/`.

The importer never opens SQLite against the legacy directory because doing so
can write volatile lock bytes to its `-shm` sidecar. It copies a stable database
and WAL file pair into owner-only staging, rechecks that neither source file
changed during the copy, and runs SQLite's online backup API against that private
copy. The resulting self-contained snapshot is opened read-only and must pass
`PRAGMA integrity_check` before publication.

The target is assembled in a sibling staging directory and then renamed into
place. Existing targets are never replaced. If work has begun and a later step
fails, staging is intentionally retained for diagnosis; the error prints its
exact location.

Symbolic links, directories, sockets, and other non-regular attachment entries
are rejected. The importer does not copy `codex-profile`, Cookies, Login Data,
`launcher-runtime.json`, `runtime-descriptor.json`, `runtime.sqlite`, SQLite WAL
sidecars, or any other legacy launcher state. On POSIX systems, imported
directories use mode `0700` and imported files use mode `0600`.

The database and attachment copy are not a cross-file transaction. Closing the
old Dashi app first prevents an attachment from changing while the snapshot is
being assembled.
