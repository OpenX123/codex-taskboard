[English](README.md) | [简体中文](README.zh-CN.md)

# Codex Taskboard

Codex Taskboard is an unofficial, local-first task board for Codex. It combines a signed Tauri companion, a loopback-only Node service, SQLite, a public Codex plugin, and a small MCP adapter.

The companion does not patch Codex, inject renderer code, open a second Codex profile, or copy Codex cookies and private databases. Codex task observation is an optional adapter; task CRUD remains available when that adapter is unavailable.

> Codex Taskboard is an unofficial companion for Codex and is not affiliated with or endorsed by OpenAI.

## Beta scope

Version `2.0.0-beta.1` targets macOS and a single local user:

- a resizable `720 × 760` floating panel, menu bar entry, `⌥⌘B`, and the plugin's `board_open` tool;
- multiple projects and seven manual workflow states: Backlog, Todo, In progress, Blocked, In review, Done, and Canceled;
- task details, comments, attachments, labels, relations, execution history, and Agent Activity;
- explicit separation between manual task state and observed Codex runtime state;
- loopback-only HTTP, a per-launch 256-bit bearer token, and owner-only runtime metadata;
- a bundled plugin with domain-level MCP tools and no hooks.

Execution success never marks a task Done. Only an explicit user action can move a task to Done.

Cloud sync, Jira, the workflow canvas, panel-hosted AI chat, and Windows/Linux packages are not part of this beta.

## Install

After the first signed beta release and Homebrew tap are available:

```bash
brew install --cask openx123/tap/codex-taskboard && taskboard setup
```

`taskboard setup` installs the Git marketplace/plugin integration, starts the companion, runs `taskboard doctor`, and tells you when Codex Desktop must be restarted. It is safe to run more than once.

If you already use Dashi, import its data before setup because Codex Taskboard keeps an isolated data directory and never overwrites an existing target:

```bash
taskboard import-dashi --dry-run
taskboard import-dashi
taskboard setup
```

The import uses a verified SQLite snapshot, copies only regular attachment files, and leaves the Dashi source unchanged. See [Importing legacy Dashi data](docs/dashi-import.md).

For a source checkout:

```bash
npm ci
npm run build
npm run app:dev
```

Requirements are Node.js 22.5+, Rust 1.88+, Xcode Command Line Tools, and both Apple Rust targets for a universal build.

## Architecture

```text
Codex Desktop / CLI
        │ Plugin skill + MCP stdio
        ▼
taskboard-mcp ── Bearer + loopback /v1 ── TaskboardCore
                                                ├── taskboard.sqlite
Tauri panel ─── Bearer + loopback /v1 ─────────┤
                                                ├── runtime.sqlite
                                                └── optional codex app-server stdio
```

The public `/v1` API is shared by the UI, CLI, and MCP adapter. Server-sent events contain only `{ revision, scope }` invalidation hints; clients fetch a fresh snapshot after first connection and every reconnect.

The first public beta keeps automatic App Server observation disabled and reports that source as `unavailable`: the cross-process status feed did not meet the hard reliability gate. Agent Activity therefore uses explicit, task-bound claim/progress/terminal reports from the Skill and MCP adapter. This affects only runtime badges, never task CRUD or manual workflow state. The in-tree observer remains fail-closed test coverage for a later compatible release.

The current public Codex plugin format packages skills, MCP servers, resources, and lifecycle hooks, but does not expose a native Desktop sidebar/window contribution. The beta therefore uses a normal companion window and does not simulate a Codex sidebar button.

## Local data and security

The signed app stores business data and device-local runtime state under the macOS Application Support directory for Codex Taskboard. The service binds only to loopback. CLI/MCP use the owner-only descriptor token; the WebView obtains a separate per-launch token through origin- and window-restricted Tauri IPC. Bearer credentials are never placed in URLs, browser storage, or normal logs.

The beta does not upload task data, prompts, absolute paths, thread mappings, tokens, or diagnostics. See [PRIVACY.md](PRIVACY.md).

## CLI

```bash
taskboard setup
taskboard doctor
taskboard open
taskboard ctl project list
taskboard ctl project create --id my-project --name "My project" --idempotency-key project-my-project
taskboard ctl issue list --project my-project
taskboard ctl issue create --project my-project --title "Implement the next slice" --idempotency-key task-next-slice
taskboard ctl comment add TASK-1 --body "Verified locally" --idempotency-key comment-task-1-verified
taskboard ctl issue relation add TASK-1 --type blocks --issue TASK-2 --if-version 3
taskboard ctl attachment upload --task TASK-1 --file ./notes.md --idempotency-key attachment-task-1-notes
```

The lower-level `taskctl` command remains available for scripts. Standard project, task, comment, relation, and attachment commands require the owner-only schema v2 runtime descriptor, call authenticated `/v1` routes, and print the API's direct JSON DTO. The CLI generates an idempotency key for create-style requests when one is omitted; scripts should pass a stable `--idempotency-key` when retrying the same logical operation. Updates send an explicit or freshly fetched optimistic `version`.

Cloud commands fail closed with `CLOUD_NOT_AVAILABLE_IN_BETA`; the retained upstream Cloudflare source is not reachable from the beta companion. Device path mapping, thread/development-context options, and explicit legacy endpoint overrides do not yet have equivalent `/v1` CLI contracts. See [Plugin installation and CLI compatibility](docs/plugin-installation.md#taskctl-v1-and-legacy-compatibility).

## Development and verification

```bash
npm run typecheck
npm run build
npm test
npm run plugin:validate
cargo check --manifest-path src-tauri/Cargo.toml
```

Build a universal unsigned local app with:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run app:build
```

Public releases are built by GitHub Actions, signed with Developer ID, notarized, stapled, and checked against the fork's own updater metadata. A release is not considered published until those checks and the Homebrew lifecycle tests pass.

## Upstream and license

Codex Taskboard is based on [Dashi Taskboard](https://github.com/chuspeeism/dashi-taskboard). Upstream attribution and Apache-2.0 terms are retained in [LICENSE](LICENSE) and [NOTICE](NOTICE). Product changes are maintained in this fork and upstream tags are integrated deliberately.

OpenAI, Codex, and ChatGPT are trademarks of their respective owners. This project uses its own name, iconography, bundle identifier, data directory, and update channel.
