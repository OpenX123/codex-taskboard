import { describe, expect, it, vi } from "vitest";

import {
  readLegacyDeviceWorkspacePaths,
  readLegacyProjectCodexIdentities,
  writeLegacyDeviceWorkspacePaths,
  writeLegacyProjectCodexIdentities,
} from "../legacyLocalState";

describe("formal companion local state boundary", () => {
  it("never reads or writes absolute paths and Codex identity through browser storage", () => {
    const storage = {
      getItem: vi.fn(() => JSON.stringify({
        project: "/Users/openx/legacy-project",
      })),
      setItem: vi.fn(),
    };
    const formalWindow = {
      __CODEX_TASKBOARD_BOOTSTRAP__: { origin: "http://127.0.0.1:49152" },
      __CODEX_TASKBOARD_SESSION__: undefined,
    };

    expect(readLegacyDeviceWorkspacePaths(storage, formalWindow)).toEqual({});
    expect(readLegacyProjectCodexIdentities(storage, formalWindow)).toEqual({});
    expect(writeLegacyDeviceWorkspacePaths({ project: "/Users/openx/project" }, storage, formalWindow))
      .toBe(false);
    expect(writeLegacyProjectCodexIdentities({
      project: {
        codexProjectId: "project",
        codexProjectKind: "local",
        codexHostId: "local",
        workspacePath: "/Users/openx/project",
      },
    }, storage, formalWindow)).toBe(false);
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("keeps the two legacy keys available only when no formal bootstrap or session exists", () => {
    const storage = {
      getItem: vi.fn(() => "{}"),
      setItem: vi.fn(),
    };
    const legacyWindow = {
      __CODEX_TASKBOARD_BOOTSTRAP__: undefined,
      __CODEX_TASKBOARD_SESSION__: undefined,
    };

    expect(writeLegacyDeviceWorkspacePaths({ project: "/legacy/project" }, storage, legacyWindow))
      .toBe(true);
    expect(writeLegacyProjectCodexIdentities({}, storage, legacyWindow)).toBe(true);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });
});
