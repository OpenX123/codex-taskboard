# Windows Beta release gate

The M4 beta is macOS-only. The Windows companion source remains portable, but
`prepare-tauri-app.mjs --target x86_64-pc-windows-msvc` fails closed and no
Windows package may be published from this milestone.

M5 may remove the gate only after all of the following are true:

- a real signed `codex-taskboard-mcp.exe` launches the bundled MCP adapter;
- that executable never falls back to a system Node installation;
- the installed plugin points to the executable rather than an extensionless
  POSIX launcher or `.cmd` shim;
- release verification exercises stdio initialize and at least one read-only
  MCP tool from the installed artifact.

Copying `node.exe` or renaming a `.cmd` file does not satisfy this gate.
