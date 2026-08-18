import { useMemo } from "react";

import { useTaskboardI18n } from "../i18n";
import type { Execution, LogicalWorkspace } from "../types";

interface TaskExecutionHistoryProps {
  executions: Execution[];
  workspaces: LogicalWorkspace[];
}

function detailEvidence(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (value === null || value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function TaskExecutionHistory({
  executions,
  workspaces,
}: TaskExecutionHistoryProps) {
  const { locale, text } = useTaskboardI18n();
  const workspaceById = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    [workspaces],
  );
  const ordered = useMemo(() => [...executions].sort((left, right) => (
    new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime()
  )), [executions]);
  const formatTime = (value: string) => new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));

  return (
    <section className="task-execution-history" aria-label={text("执行历史", "Execution history")}>
      <header>
        <h2>{text("执行历史", "Execution history")}</h2>
        <span>{ordered.length}</span>
      </header>
      {ordered.length === 0 ? (
        <p className="task-runtime-empty">
          {text(
            "尚无执行记录。Agent 状态不会自动更改任务状态。",
            "No execution yet. Agent activity never changes task status automatically.",
          )}
        </p>
      ) : (
        <ol>
          {ordered.map((execution) => {
            const workspace = execution.workspaceId
              ? workspaceById.get(execution.workspaceId)
              : undefined;
            const needsUser = execution.detail.needsUser === true;
            const message = detailEvidence(execution.detail.message);
            const error = detailEvidence(execution.detail.error);
            const status = {
              queued: text("排队中", "Queued"),
              running: needsUser
                ? text("需要你处理", "Needs you")
                : text("执行中", "Running"),
              succeeded: text("执行成功，等待人工验收", "Succeeded, awaiting review"),
              failed: text("执行失败", "Failed"),
              interrupted: text("执行已中断", "Interrupted"),
              unknown: text("运行状态未知", "Runtime status unknown"),
            }[execution.status];
            const source = {
              codex: "Codex",
              "codex-app-server": "Codex App Server",
              manual: text("手动上报", "Manual report"),
            }[execution.source];

            return (
              <li
                key={execution.id}
                className={`task-execution-record runtime-${needsUser ? "needs-you" : execution.status}`}
              >
                <div className="task-execution-topline">
                  <span className="runtime-badge"><i aria-hidden="true" />{status}</span>
                  <code>{execution.id}</code>
                </div>
                <dl>
                  <div>
                    <dt>{text("来源", "Source")}</dt>
                    <dd>{source}</dd>
                  </div>
                  <div>
                    <dt>{text("工作区", "Workspace")}</dt>
                    <dd>
                      {workspace
                        ? `${workspace.name} (${workspace.id})`
                        : execution.workspaceId
                          ? text(`未知工作区 (${execution.workspaceId})`, `Unknown workspace (${execution.workspaceId})`)
                          : text("未指定", "Not assigned")}
                    </dd>
                  </div>
                  <div>
                    <dt>{text("开始", "Started")}</dt>
                    <dd><time dateTime={execution.startedAt}>{formatTime(execution.startedAt)}</time></dd>
                  </div>
                  <div>
                    <dt>{text("结束", "Finished")}</dt>
                    <dd>{execution.finishedAt
                      ? <time dateTime={execution.finishedAt}>{formatTime(execution.finishedAt)}</time>
                      : text("尚未结束", "Still active")}</dd>
                  </div>
                </dl>
                {(needsUser || message || error) && (
                  <div className="task-execution-evidence">
                    {needsUser && <strong>{text("需要用户输入或审批", "User input or approval required")}</strong>}
                    {message && <p><span>{text("消息", "Message")}</span>{message}</p>}
                    {error && <p><span>{text("错误", "Error")}</span>{error}</p>}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
