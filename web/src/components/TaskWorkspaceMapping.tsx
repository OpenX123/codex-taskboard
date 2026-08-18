import { useEffect, useMemo, useState, type FormEvent } from "react";

import { useTaskboardI18n } from "../i18n";
import type { LogicalWorkspace, WorkspaceBinding } from "../types";

export interface WorkspaceBindingSaveRequest {
  workspace: LogicalWorkspace;
  absolutePath: string;
  codexProjectId: string | null;
  codexHostId: string | null;
  version: number;
}

interface TaskWorkspaceMappingProps {
  workspaces: LogicalWorkspace[];
  bindings: WorkspaceBinding[];
  deviceId?: string;
  hostId?: string;
  onSave: (request: WorkspaceBindingSaveRequest) => Promise<WorkspaceBinding>;
}

export function TaskWorkspaceMapping({
  workspaces,
  bindings,
  deviceId,
  hostId,
  onSave,
}: TaskWorkspaceMappingProps) {
  const { locale, text } = useTaskboardI18n();
  const currentBindings = useMemo(() => new Map(bindings
    .filter((binding) => binding.deviceId === deviceId && binding.hostId === hostId)
    .map((binding) => [binding.workspaceId, binding])), [bindings, deviceId, hostId]);
  const bindingProjection = workspaces.map((workspace) => {
    const binding = currentBindings.get(workspace.id);
    return [
      workspace.id,
      binding?.version ?? 0,
      binding?.absolutePath ?? "",
      binding?.codexProjectId ?? "",
      binding?.codexHostId ?? "",
    ].join(":");
  }).join("|");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [identityDrafts, setIdentityDrafts] = useState<Record<string, {
    codexProjectId: string;
    codexHostId: string;
  }>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    setDrafts(Object.fromEntries(workspaces.map((workspace) => [
      workspace.id,
      currentBindings.get(workspace.id)?.absolutePath ?? "",
    ])));
    setIdentityDrafts(Object.fromEntries(workspaces.map((workspace) => {
      const binding = currentBindings.get(workspace.id);
      return [workspace.id, {
        codexProjectId: binding?.codexProjectId ?? "",
        codexHostId: binding?.codexHostId ?? "",
      }];
    })));
  // The projection changes only when a logical workspace or persisted binding changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindingProjection]);

  async function save(event: FormEvent, workspace: LogicalWorkspace) {
    event.preventDefault();
    const absolutePath = (drafts[workspace.id] ?? "").trim();
    const codexProjectId = (identityDrafts[workspace.id]?.codexProjectId ?? "").trim();
    const codexHostId = (identityDrafts[workspace.id]?.codexHostId ?? "").trim();
    if (!absolutePath) {
      setErrors((current) => ({
        ...current,
        [workspace.id]: text("请粘贴绝对目录路径。", "Paste an absolute directory path."),
      }));
      return;
    }
    if (Boolean(codexProjectId) !== Boolean(codexHostId)) {
      setErrors((current) => ({
        ...current,
        [workspace.id]: text(
          "Codex 项目 ID 与 Codex 主机 ID 必须同时填写或同时留空。",
          "Codex project ID and Codex host ID must both be set or both be empty.",
        ),
      }));
      return;
    }
    setSavingId(workspace.id);
    setErrors((current) => ({ ...current, [workspace.id]: "" }));
    try {
      const binding = await onSave({
        workspace,
        absolutePath,
        codexProjectId: codexProjectId || null,
        codexHostId: codexHostId || null,
        version: currentBindings.get(workspace.id)?.version ?? 0,
      });
      setDrafts((current) => ({ ...current, [workspace.id]: binding.absolutePath }));
    } catch (error) {
      setErrors((current) => ({
        ...current,
        [workspace.id]: error instanceof Error
          ? error.message
          : text("工作区映射未保存。", "Workspace mapping was not saved."),
      }));
    } finally {
      setSavingId(null);
    }
  }

  return (
    <section className="task-workspace-mapping" aria-label={text("工作区映射", "Workspace mapping")}>
      <header>
        <h2>{text("工作区映射", "Workspace mapping")}</h2>
        <span>{workspaces.length}</span>
      </header>
      {!deviceId || !hostId ? (
        <p className="workspace-mapping-empty">
          {text("运行时身份不可用，无法安全写入本机映射。", "Runtime identity is unavailable, so a local mapping cannot be saved safely.")}
        </p>
      ) : workspaces.length === 0 ? (
        <p className="workspace-mapping-empty">
          {text("此项目尚无逻辑工作区。", "This project has no logical workspace yet.")}
        </p>
      ) : (
        <div className="workspace-mapping-list">
          {workspaces.map((workspace) => {
            const binding = currentBindings.get(workspace.id);
            return (
              <article key={workspace.id} className="workspace-mapping-record">
                <div className="workspace-mapping-heading">
                  <strong>{workspace.name}</strong>
                  <span>{workspace.kind}{workspace.branch ? ` · ${workspace.branch}` : ""}</span>
                </div>
                {binding ? (
                  <div className="workspace-mapping-current">
                    <span>{text("已映射到当前设备", "Mapped on this device")}</span>
                    <code>{binding.absolutePath}</code>
                    {binding.codexProjectId && binding.codexHostId && (
                      <small>
                        Codex: {binding.codexProjectId} · {text("主机", "host")} {binding.codexHostId}
                      </small>
                    )}
                    {binding.verifiedAt && (
                      <small>
                        {text("已验证 ", "Verified ")}
                        <time dateTime={binding.verifiedAt}>{new Intl.DateTimeFormat(locale, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(binding.verifiedAt))}</time>
                      </small>
                    )}
                  </div>
                ) : (
                  <p className="workspace-mapping-unmapped">
                    {text("当前设备尚未映射", "Unmapped on this device")}
                  </p>
                )}
                <form onSubmit={(event) => void save(event, workspace)}>
                  <label htmlFor={`workspace-path-${workspace.id}`}>
                    {text("本机绝对目录路径", "Absolute directory path on this device")}
                  </label>
                  <div>
                    <input
                      id={`workspace-path-${workspace.id}`}
                      type="text"
                      value={drafts[workspace.id] ?? ""}
                      placeholder="/Users/name/project"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setDrafts((current) => ({
                        ...current,
                        [workspace.id]: event.target.value,
                      }))}
                    />
                    <button className="button secondary" type="submit" disabled={savingId !== null}>
                      {savingId === workspace.id
                        ? text("验证中…", "Validating…")
                        : text("验证并保存", "Validate and save")}
                    </button>
                  </div>
                  <div className="workspace-codex-identity-fields">
                    <input
                      type="text"
                      aria-label={text("Codex 项目 ID（可选）", "Codex project ID (optional)")}
                      value={identityDrafts[workspace.id]?.codexProjectId ?? ""}
                      placeholder={text("Codex 项目 ID（可选）", "Codex project ID (optional)")}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setIdentityDrafts((current) => ({
                        ...current,
                        [workspace.id]: {
                          codexProjectId: event.target.value,
                          codexHostId: current[workspace.id]?.codexHostId ?? "",
                        },
                      }))}
                    />
                    <input
                      type="text"
                      aria-label={text("Codex 主机 ID（可选）", "Codex host ID (optional)")}
                      value={identityDrafts[workspace.id]?.codexHostId ?? ""}
                      placeholder={text("Codex 主机 ID（可选）", "Codex host ID (optional)")}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setIdentityDrafts((current) => ({
                        ...current,
                        [workspace.id]: {
                          codexProjectId: current[workspace.id]?.codexProjectId ?? "",
                          codexHostId: event.target.value,
                        },
                      }))}
                    />
                  </div>
                  {errors[workspace.id] && <p role="alert">{errors[workspace.id]}</p>}
                </form>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
