---
name: manage-taskboard
description: Manage Codex Taskboard projects and durable tasks through the codex-taskboard MCP tools. Use when a request mentions Taskboard, task or issue identifiers, project task lists, claiming approved work, syncing progress or review state, adding task comments, linking the current Codex thread, or opening the board.
---

# Manage Taskboard

Use the `codex-taskboard` MCP tools first. Do not call raw HTTP, SQL, Codex App Server, or hidden approval mechanisms.

If and only if the MCP server is unavailable or its transport cannot start, use the installed, signed-package `taskboard` executable as a limited domain fallback. First run `taskboard --version` and `taskboard doctor --json`; the doctor report must identify the expected OpenX123 desktop signature, bundle, Team ID, hardened runtime, and owner-only descriptor. The plugin-launcher check itself may be the reported failure. Then use only the documented `taskboard open` and `taskboard ctl` project/task/comment/relation/attachment commands. Preserve `--if-version` and a stable `--idempotency-key` exactly as with MCP. Never fall back to raw URLs, curl, SQL, a different executable, or a legacy Cloud endpoint.

The CLI fallback cannot claim an Execution, link a Codex thread, read the runtime snapshot, or terminally report an Execution. For `task_claim`, `task_link_thread`, `runtime_get`, or `task_update.execution`, fail closed and ask the user to repair the MCP launcher or run `taskboard setup --install-mcp-fallback`; do not emulate those operations with an ordinary task status update.

## Workflow

1. Use `runtime_get` when the request depends on live agent, workspace, execution, or thread-binding state.
2. Use `projects_list`, `tasks_list`, and `task_get` to read current state before writing. Treat returned task `version` as the optimistic concurrency version.
3. Treat `backlog` as not approved. Do not claim or execute it unless the user explicitly authorizes that task.
4. Before doing task work, call `runtime_get`, then claim an approved `todo` with `task_claim`, its latest task `version` as `expectedVersion`, and exactly the top-level `deviceId` and `hostId` returned by `runtime_get`. Never infer identity from a source, binding, workspace, recent window, or hard-coded default. A successful claim atomically moves the task to `in_progress` and creates its Execution. Keep the returned Execution `id` and `version`. Stop on `VERSION_CONFLICT` or `EXECUTION_ACTIVE`; never take over work already claimed elsewhere.
5. Link the exact current Codex conversation with `task_link_thread` when a durable task should be associated with this thread. Pass the Execution `id` returned by the successful claim as `executionId`, plus the same `deviceId` and `hostId`; never use an Execution from another Task or device. Pass the exact `threadId` when known. The only allowed fallback is omitting it so the adapter uses Codex's exact `CODEX_THREAD_ID`; if neither is available the tool fails closed. Never infer a recent or visible window.
6. Use `comment_add` for material progress, verification results, outcomes, and remaining risks. Every claimed Execution must be reported through `task_update.execution`: use `succeeded` after verified work, `failed` after a failed attempt, or `interrupted` when the attempt stopped without a result. Pass the exact Execution `id` and `version`; never invent or reuse an Execution from another task. Reporting a terminal Execution never changes Task status by itself.
7. After implementation and verification, call `task_update` with the latest Task `version`, `status: in_review`, and the terminal `execution` result. Use `blocked` with `failed` or `interrupted` evidence when work cannot continue. If the response reports `partialSuccess.execution`, the Execution is already terminal: run `task_get`, then retry only the Task mutation and do not blindly replay the Execution update. The helper also treats a lost response followed by the same terminal report as a safe replay. An Agent cannot move a Task to `done`, even after the user says it is accepted. Keep it in `in_review`, call `board_open`, and ask the user to perform the explicit `done` acceptance in the Taskboard UI; never bypass this with the CLI fallback.
8. Use `board_open` when the user asks to see the board or when the visual task detail is the clearest handoff.

For a new durable requirement, search the project first and update a matching task instead of creating a duplicate. Create new unapproved work in `backlog` by default.

## Stable create retries

Before each logical `task_create`, `comment_add`, `task_claim`, or `task_link_thread` operation, choose one stable `idempotencyKey` and pass it on the first call. If the response is lost, times out, or otherwise leaves the outcome unknown, retry the identical logical operation with the same key. Never generate a new key for an unknown-outcome retry, and never reuse a key for a different payload, task, comment, claim, or thread link.
