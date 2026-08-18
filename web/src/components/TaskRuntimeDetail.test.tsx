import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskboardLanguageProvider } from "../i18n";
import type { Execution, LogicalWorkspace, WorkspaceBinding } from "../types";
import { TaskExecutionHistory } from "./TaskExecutionHistory";
import { TaskWorkspaceMapping } from "./TaskWorkspaceMapping";

const workspaces: LogicalWorkspace[] = [
  {
    id: "workspace-main",
    projectId: "local",
    name: "Main checkout",
    kind: "folder",
    repoKey: "github:openx/codex-taskboard",
    branch: "main",
    version: 1,
    createdAt: "2026-08-15T10:00:00.000Z",
    updatedAt: "2026-08-15T10:00:00.000Z",
  },
  {
    id: "workspace-review",
    projectId: "local",
    name: "Review worktree",
    kind: "worktree",
    repoKey: "github:openx/codex-taskboard",
    branch: "review/m2",
    version: 1,
    createdAt: "2026-08-15T10:00:00.000Z",
    updatedAt: "2026-08-15T10:00:00.000Z",
  },
];

function execution(overrides: Partial<Execution>): Execution {
  return {
    id: "execution-default",
    taskId: "task-1",
    workspaceId: null,
    deviceId: "device-1",
    hostId: "host-1",
    source: "manual",
    sourceInstanceId: null,
    threadId: null,
    runId: null,
    status: "unknown",
    detail: {},
    version: 1,
    startedAt: "2026-08-15T10:00:00.000Z",
    statusChangedAt: "2026-08-15T10:01:00.000Z",
    updatedAt: "2026-08-15T10:01:00.000Z",
    finishedAt: null,
    ...overrides,
  };
}

function english(children: ReactNode) {
  return <TaskboardLanguageProvider language="en">{children}</TaskboardLanguageProvider>;
}

afterEach(cleanup);

describe("task runtime detail", () => {
  it("renders every execution with workspace, lifecycle, source, and evidence", () => {
    const executions = [
      execution({
        id: "execution-new",
        workspaceId: "workspace-main",
        source: "codex-app-server",
        status: "running",
        detail: { needsUser: true, message: "Approve the filesystem change" },
        startedAt: "2026-08-15T12:00:00.000Z",
        statusChangedAt: "2026-08-15T12:01:00.000Z",
      }),
      execution({
        id: "execution-old",
        workspaceId: "workspace-review",
        source: "codex",
        status: "failed",
        detail: { error: "Focused test failed", message: "One assertion remains" },
        startedAt: "2026-08-15T10:00:00.000Z",
        statusChangedAt: "2026-08-15T10:04:00.000Z",
        finishedAt: "2026-08-15T10:04:00.000Z",
      }),
    ];

    render(english(<TaskExecutionHistory executions={executions} workspaces={workspaces} />));

    expect(screen.getByText("execution-new")).toBeTruthy();
    expect(screen.getByText("execution-old")).toBeTruthy();
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText("User input or approval required")).toBeTruthy();
    expect(screen.getByText("Approve the filesystem change")).toBeTruthy();
    expect(screen.getByText("Focused test failed")).toBeTruthy();
    expect(screen.getByText("One assertion remains")).toBeTruthy();
    expect(screen.getByText("Main checkout (workspace-main)")).toBeTruthy();
    expect(screen.getByText("Review worktree (workspace-review)")).toBeTruthy();
    expect(screen.getByText("Codex App Server")).toBeTruthy();
    expect(screen.getByText("Still active")).toBeTruthy();
    expect(screen.getAllByRole("time").length).toBeGreaterThanOrEqual(3);
  });

  it("shows current-device mappings and saves only an explicit pasted path", async () => {
    const existing: WorkspaceBinding = {
      workspaceId: "workspace-main",
      deviceId: "device-1",
      hostId: "host-1",
      codexProjectId: "codex-main",
      codexHostId: "local",
      absolutePath: "/Users/openx/main",
      repoFingerprint: null,
      version: 3,
      verifiedAt: "2026-08-15T12:00:00.000Z",
      updatedAt: "2026-08-15T12:00:00.000Z",
    };
    const onSave = vi.fn().mockImplementation(async ({ workspace, absolutePath, version }) => ({
      ...existing,
      workspaceId: workspace.id,
      absolutePath,
      version: version + 1,
    }));

    render(english(
      <TaskWorkspaceMapping
        workspaces={workspaces}
        bindings={[existing]}
        deviceId="device-1"
        hostId="host-1"
        onSave={onSave}
      />,
    ));

    expect(screen.getByText("/Users/openx/main")).toBeTruthy();
    expect(screen.getByText("Codex: codex-main · host local")).toBeTruthy();
    expect(screen.getByText("Unmapped on this device")).toBeTruthy();
    const inputs = screen.getAllByLabelText("Absolute directory path on this device");
    fireEvent.change(inputs[1], { target: { value: "/Users/openx/review" } });
    fireEvent.change(screen.getAllByLabelText("Codex project ID (optional)")[1], {
      target: { value: "codex-review" },
    });
    fireEvent.change(screen.getAllByLabelText("Codex host ID (optional)")[1], {
      target: { value: "ssh-review" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Validate and save" })[1]);

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith({
      workspace: workspaces[1],
      absolutePath: "/Users/openx/review",
      codexProjectId: "codex-review",
      codexHostId: "ssh-review",
      version: 0,
    });
  });

  it("fails closed when formal runtime identity is unavailable", () => {
    render(english(
      <TaskWorkspaceMapping
        workspaces={workspaces}
        bindings={[]}
        onSave={vi.fn()}
      />,
    ));

    expect(screen.getByText(/Runtime identity is unavailable/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Validate and save" })).toBeNull();
  });
});
