# Uninstall Codex Taskboard on Windows

1. Quit Codex Taskboard from its system-tray menu.
2. Open **Settings > Apps > Installed apps**.
3. Find **Codex Taskboard**, open its menu, and select **Uninstall**.
4. Complete the NSIS uninstaller.

The uninstaller removes the application files. It keeps Taskboard tasks,
attachments, settings, and logs so that a later installation can reuse them.
Codex Taskboard does not create an independent Codex profile.

The Windows beta does not yet provide a supported purge workflow. A future
`taskboard uninstall --purge-data` command will first create and verify a backup,
then require explicit confirmation before removing retained data. Until that
workflow ships, do not manually remove the data directory unless you have made
and verified your own backup.

Removing the application or plugin does not remove the official Codex
application, the user's Codex profile, or Codex projects.
