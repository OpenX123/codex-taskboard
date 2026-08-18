# Codex Taskboard Plugin 2.0 beta

Codex Taskboard ships a public Codex plugin that adds one standard Taskboard Skill and a narrow local MCP server. It does not patch Codex Desktop, edit `app.asar`, call Codex App Server, expose raw HTTP or SQL, or approve work automatically.

## Supported desktop targets

- macOS 14 or newer, matching the current Tauri application minimum.
- Codex CLI `>=0.147.0`. This is the earliest version verified with the required plugin marketplace commands and App Server integration. There is no artificial upper bound; setup still probes the required JSON command surface and fails closed if a newer CLI removes or changes it.
- Windows is companion source only in this beta. There is no released Windows package, NSIS beta, or working Windows plugin bridge. A future release requires a real signed `codex-taskboard-mcp.exe`; the build intentionally fails closed until that M5 gate is complete.
- Linux is not a packaged Codex Taskboard Desktop target in this beta. The Node adapter is portable, but that is not a supported Desktop release claim.

The Taskboard service and task data stay on the device. The plugin reads an owner-only local descriptor, authenticates to a loopback `/v1` API, and never stores the bearer token in Codex configuration. Cloud collaboration is not enabled in the 2.0 beta.

## One-command installation

After installing Codex Taskboard Desktop, run:

```sh
taskboard setup
```

The command is idempotent. It inspects current Codex configuration and runs these Codex-native operations only when needed:

```sh
codex plugin marketplace add OpenX123/codex-taskboard --json
codex plugin add codex-taskboard@openx-codex-taskboard --json
```

It does not modify the Codex application bundle. Both dry-run and installation first parse `codex --version` and require Codex CLI `>=0.147.0`. It installs the marketplace snapshot and plugin through Codex's plugin commands. A non-dry run then starts only the installed `Codex Taskboard.app` when needed, waits for its owner-only descriptor, and folds a fresh `taskboard doctor` result into the same setup report. Restart Codex Desktop after setup so Codex reloads the Skill and MCP server.

Useful modes:

```sh
taskboard setup --dry-run
taskboard setup --json
taskboard doctor
taskboard doctor --json
taskboard open
taskboard open --project my-project --task TASK-1
taskboard ctl project list
taskboard --version
```

`taskboard open` calls only the authenticated `POST /v1/board/open` route described by the current schema v2 descriptor. On macOS, if the service is unavailable, it considers an app only at `/Applications` or `~/Applications`, then verifies the exact bundle identifier `com.openx123.codex-taskboard`, Developer ID Team `9Y3KFUUCJG`, hardened runtime flag, and strict deep signature before launching it. A same-name app that fails any check is never opened. The command waits for a fresh descriptor and never guesses a port. `taskboard ctl ...` delegates to the existing `taskctl` command, which also remains available directly.

## taskctl v1 and legacy compatibility

Without an explicit compatibility selector, `taskboard ctl` and `taskctl` fail closed unless they can read a valid schema v2 descriptor. Standard project, task, comment, relation, and attachment commands call `/v1`, send the bearer only to the descriptor's exact origin, set authenticated redirects to `manual`, and print the API's direct JSON DTO. Successful list commands therefore print a JSON array and successful single-resource commands print the resource object; CLI error output retains the stable `{ "schemaVersion": 2, "error": ... }` envelope. Explicit legacy commands retain their older success envelope with `schemaVersion: 2` for script compatibility.

`project create`, `issue create`, `comment add`, and `attachment upload` accept `--idempotency-key`. The CLI generates a key when it is omitted, while an automation retry should reuse the same explicit key. An explicit key combined with a legacy selector is rejected instead of pretending the older `/api` route can replay it. Task, comment, action, and relation updates send `version`; where `--if-version` is optional, the CLI first fetches the current task DTO and uses its version.

The `cloud login`, `cloud status`, and `cloud logout` command names are reserved but fail closed with `CLOUD_NOT_AVAILABLE_IN_BETA`; they never resolve an endpoint, read a shared secret, or send a request. The following remaining capabilities use explicit legacy `/api` compatibility because the beta `/v1` CLI has no equivalent contract:

- whole commands: `project map` and `context current`;
- `project create --workspace-path`;
- `issue create` or `issue update` with `--thread-id`, `--git-branch`, `--worktree-path`, or `--worktree-branch`;
- `issue move` with `--thread-id`, any `--binding-*` option, or `--clear-binding-thread`;
- `issue archive`, `issue restore`, or `issue relation` with `--thread-id`;
- `comment add`, `comment update`, or `comment delete` with `--thread-id`;
- the endpoint selectors `--runtime-file`, `CODEX_TASKBOARD_URL`, and `CODEX_TASKBOARD_COMPANION_URL`.

`--recurrence-unit year` is supported only through one of those explicit legacy endpoint selectors; `/v1` accepts day, week, or month. `CODEX_THREAD_ID` by itself does not switch a normal command to legacy and is not copied into `/v1` task or comment bodies. Use the MCP `task_link_thread` tool for the v1 task/thread relationship.

Legacy selection is never an automatic fallback after a descriptor or `/v1` failure. An explicit legacy runtime file is endpoint-only and unauthenticated. An explicit different companion origin never receives the formal descriptor token.

## Default MCP launch path

On macOS, the plugin's `.mcp.json` starts the relative launcher `./bin/taskboard-mcp`. This keeps paths containing spaces or Chinese characters as a single process argument. The launcher resolves the plugin directory without shell interpolation and uses, in order:

1. `CODEX_TASKBOARD_NODE`, when explicitly set to Node 22.5 or newer;
2. the Node runtime bundled with Codex Taskboard Desktop;
3. a compatible system Node as a last compatibility path.

The adapter source is `plugins/codex-taskboard/bin/codex-taskboard-mcp.mjs`. Packaged macOS builds also place `codex-taskboard-mcp` under `Codex Taskboard.app/Contents/MacOS`. In beta that file is a POSIX wrapper using the signed bundled Node; it is not described as a native signed helper.

The repository also includes `taskboard-mcp.cmd` for Windows launcher diagnostics, but the cross-platform `.mcp.json` does not invoke it. A signed packaged `.exe` and explicit fallback registration are required before claiming the Windows plugin bridge is release-ready.

## Runtime descriptor and local authentication

The formal descriptor path is:

- macOS: `~/Library/Application Support/com.openx123.codex-taskboard/runtime-descriptor.json`
- Windows: `%APPDATA%\com.openx123.codex-taskboard\runtime-descriptor.json`
- override for diagnostics or development: `CODEX_TASKBOARD_DESCRIPTOR_PATH`

On POSIX systems the descriptor must be owned by the current user and have mode `0600`. The exact schema is:

```json
{
  "schemaVersion": 2,
  "pid": 12345,
  "origin": "http://127.0.0.1:47823",
  "token": "owner-only-random-token",
  "serviceVersion": "2.0.0-beta.1",
  "protocolMin": 1,
  "protocolMax": 1,
  "startedAt": "2026-08-15T00:00:00.000Z"
}
```

Only a loopback origin is accepted. The helper reads the token for each tool call, sends `Authorization: Bearer ...` to fixed `/v1` routes, and never returns the token. `taskctl` gives this formal descriptor priority and sends its bearer only to the descriptor's exact origin, with redirects disabled for authenticated requests, downloads, and uploads. `launcher-runtime.json` and v1 `{version,url}` descriptors are never accepted as authentication sources; `taskctl --runtime-file <path>` retains an explicit unauthenticated endpoint-only compatibility mode for older scripts.

The plugin exposes exactly these tools:

`board_open`, `projects_list`, `tasks_list`, `task_get`, `task_create`, `task_claim`, `task_update`, `comment_add`, `task_link_thread`, and `runtime_get`.

All POST requests carry `Idempotency-Key`; task updates carry the current `version` for optimistic concurrency.

For `task_claim` and `task_link_thread`, an omitted `threadId` may use only the exact `CODEX_THREAD_ID` supplied by the current Codex process and explicitly forwarded by `.mcp.json`. If neither an argument nor that environment value exists, thread linking fails closed; the adapter never guesses the most recent or visible task window.

## Explicit signed-helper fallback

The default setup never registers a second global MCP entry. If `taskboard doctor` reports that the relative plugin launcher is incompatible, it looks for an absolute App-bundled helper. Doctor distinguishes:

- `native signed helper`: a platform binary whose signature verifies;
- `wrapper using the signed Desktop bundled Node`: the current macOS beta design, accepted only when both the Node binary and enclosing App bundle verify; it is not a native helper;
- unverified or unsigned helpers, which are not eligible for automatic fallback registration.

Review the exact path printed by doctor, then opt in:

```sh
taskboard setup --install-mcp-fallback
```

That mode runs the equivalent of:

```sh
codex mcp add codex-taskboard -- "/absolute/path/to/codex-taskboard-mcp" --stdio
```

If an MCP entry named `codex-taskboard` already exists with different settings, setup refuses to overwrite it. Restart Codex after registering or changing the fallback.

## Troubleshooting

Run `taskboard doctor` first. It checks Codex CLI availability, marketplace and plugin state, the relative launcher, descriptor schema and permissions, authenticated `/v1/runtime/snapshot`, App helper classification, and any explicit MCP fallback. It redacts the descriptor token.

Common outcomes:

- `DESCRIPTOR_NOT_FOUND`: start or restart Codex Taskboard Desktop.
- `DESCRIPTOR_SCHEMA_INCOMPATIBLE`: update the Desktop app; a v1 descriptor is not accepted by Plugin 2.0.
- `DESCRIPTOR_NOT_OWNER_ONLY`: restrict the POSIX descriptor to the current user with mode `0600`.
- `PROTOCOL_INCOMPATIBLE`: update the Desktop app and plugin together.
- `relative plugin launcher is incompatible`: install a compatible Desktop build, or use the explicitly reviewed signed-helper fallback.
