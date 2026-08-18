import { taskboardStorage } from "./storage";
import type { CodexProjectIdentity } from "./types";

export const DEVICE_WORKSPACE_PATHS_KEY = "taskboard.deviceWorkspacePaths.v1";
export const PROJECT_CODEX_IDENTITIES_KEY = "taskboard.projectCodexIdentities.v1";

type CompanionWindow = Pick<Window,
  "__CODEX_TASKBOARD_BOOTSTRAP__" | "__CODEX_TASKBOARD_SESSION__"
>;
type LocalStateStorage = Pick<Storage, "getItem" | "setItem">;

export function isFormalCompanionRuntime(target: CompanionWindow = window): boolean {
  return Boolean(
    target.__CODEX_TASKBOARD_BOOTSTRAP__
    || target.__CODEX_TASKBOARD_SESSION__,
  );
}

export function readLegacyDeviceWorkspacePaths(
  storage: LocalStateStorage = taskboardStorage,
  target: CompanionWindow = window,
): Record<string, string> {
  if (isFormalCompanionRuntime(target)) return {};
  try {
    const value = JSON.parse(storage.getItem(DEVICE_WORKSPACE_PATHS_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => (
      typeof entry[1] === "string" && entry[1].trim().length > 0
    )));
  } catch {
    return {};
  }
}

export function writeLegacyDeviceWorkspacePaths(
  value: Record<string, string>,
  storage: LocalStateStorage = taskboardStorage,
  target: CompanionWindow = window,
): boolean {
  if (isFormalCompanionRuntime(target)) return false;
  storage.setItem(DEVICE_WORKSPACE_PATHS_KEY, JSON.stringify(value));
  return true;
}

export function readLegacyProjectCodexIdentities(
  storage: LocalStateStorage = taskboardStorage,
  target: CompanionWindow = window,
): Record<string, CodexProjectIdentity> {
  if (isFormalCompanionRuntime(target)) return {};
  try {
    const value = JSON.parse(storage.getItem(PROJECT_CODEX_IDENTITIES_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, CodexProjectIdentity] => {
      const identity = entry[1] as Partial<CodexProjectIdentity> | null;
      return Boolean(
        identity
        && typeof identity.codexProjectId === "string"
        && (identity.codexProjectKind === "local" || identity.codexProjectKind === "remote")
        && typeof identity.codexHostId === "string"
        && typeof identity.workspacePath === "string",
      );
    }));
  } catch {
    return {};
  }
}

export function writeLegacyProjectCodexIdentities(
  value: Record<string, CodexProjectIdentity>,
  storage: LocalStateStorage = taskboardStorage,
  target: CompanionWindow = window,
): boolean {
  if (isFormalCompanionRuntime(target)) return false;
  storage.setItem(PROJECT_CODEX_IDENTITIES_KEY, JSON.stringify(value));
  return true;
}
