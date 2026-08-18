# Privacy

Codex Taskboard `2.0.0-beta.1` is a local-first, single-user application. It does not include project-maintainer analytics and does not upload task content or runtime observations.

## Data stored locally

The companion stores two separate SQLite databases:

- `taskboard.sqlite` contains business data: projects, tasks, comments, attachment metadata, labels, relations, and logical workspaces.
- `runtime.sqlite` contains device-local workspace bindings and absolute paths, executions, thread links, and App Server source/snapshot state.

The owner-only runtime descriptor contains the loopback origin, process and protocol metadata, and a randomly generated owner bearer token for the CLI and MCP helper. That owner token is never injected into the WebView. The Tauri main window obtains a separate per-launch WebView token through a command restricted to the expected window label and companion origin. Neither token is stored in a URL, web storage, or ordinary diagnostic logs.

## Codex boundary

The production app does not:

- modify `app.asar` or the installed Codex application;
- use CDP, DOM selectors, CSP bypass, or renderer injection;
- launch an independent Codex browser profile;
- copy Codex cookies, login data, or private databases;
- start Codex turns or silently approve tools from the floating panel.

The in-tree App Server adapter communicates over a child process's stdio JSONL transport, but automatic observation is disabled in the first public beta because the cross-process feed did not pass its reliability gate. Agent Activity uses explicit Skill/MCP reports and marks the automatic source unavailable. Task data remains fully usable.

## Network activity

The beta service listens only on `127.0.0.1` or `::1`. The desktop updater reads the beta feed from `OpenX123/homebrew-tap`; signed release assets come from `OpenX123/codex-taskboard`. The Codex plugin marketplace is installed from the Codex Taskboard repository.

Cloud synchronization is not enabled in this beta. Absolute paths, local thread mappings, prompts, bearer tokens, and logs are not sent to a project-operated cloud service.

## Uninstall and removal

Normal uninstall keeps user data. A future purge command must first create and verify a backup and then require explicit confirmation. Removing the Codex plugin does not remove task data.

Security and privacy reports can be filed at the public repository without including task content, credentials, absolute paths, or private logs.
