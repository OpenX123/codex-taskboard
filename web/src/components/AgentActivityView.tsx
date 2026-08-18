import { useMemo } from "react";
import { useTaskboardI18n } from "../i18n";
import type {
  Execution,
  RuntimeSnapshot,
  Task,
} from "../types";
import type { RuntimeConnectionState } from "../runtimeClient";

interface AgentActivityViewProps {
  snapshot: RuntimeSnapshot | null;
  connection: RuntimeConnectionState;
  tasks: Task[];
  onOpenTask: (task: Task) => void;
}

const ACTIVE_STATES = new Set<Execution["status"]>(["queued", "running"]);
const TERMINAL_STATES = new Set<Execution["status"]>([
  "succeeded",
  "failed",
  "interrupted",
]);

function statusLabel(
  status: Execution["status"],
  text: (chinese: string, english: string) => string,
) {
  return {
    queued: text("排队中", "Queued"),
    running: text("执行中", "Running"),
    succeeded: text("执行成功", "Succeeded"),
    failed: text("执行失败", "Failed"),
    interrupted: text("已中断", "Interrupted"),
    unknown: text("状态未知", "Unknown"),
  }[status];
}

function ActivityCard({
  execution,
  task,
  onOpenTask,
}: {
  execution: Execution;
  task: Task | undefined;
  onOpenTask: (task: Task) => void;
}) {
  const { locale, text } = useTaskboardI18n();
  const timestamp = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(execution.statusChangedAt));
  const detail = typeof execution.detail.message === "string"
    ? execution.detail.message
    : typeof execution.detail.error === "string"
      ? execution.detail.error
      : null;

  return (
    <article className={`agent-activity-card runtime-${execution.status}`}>
      <button
        type="button"
        className="agent-activity-open"
        disabled={!task}
        onClick={() => task && onOpenTask(task)}
        aria-label={task
          ? text(`打开任务 ${task.identifier}`, `Open task ${task.identifier}`)
          : text("任务不可用", "Task unavailable")}
      />
      <div className="agent-activity-card-topline">
        <span className="runtime-badge">
          <i aria-hidden="true" />
          {statusLabel(execution.status, text)}
        </span>
        <time dateTime={execution.statusChangedAt}>{timestamp}</time>
      </div>
      <h3>{task?.title ?? text("未关联任务", "Unlinked task")}</h3>
      <p className="agent-activity-meta">
        {task ? `${task.identifier} · ` : ""}
        {execution.threadId
          ? text("已关联 Codex 任务", "Linked Codex task")
          : text("尚未关联 Codex 任务", "No Codex task linked")}
      </p>
      {detail && <p className="agent-activity-detail">{detail}</p>}
    </article>
  );
}

function ActivityGroup({
  title,
  empty,
  executions,
  tasksById,
  onOpenTask,
}: {
  title: string;
  empty: string;
  executions: Execution[];
  tasksById: Map<string, Task>;
  onOpenTask: (task: Task) => void;
}) {
  return (
    <section className="agent-activity-group">
      <header>
        <h2>{title}</h2>
        <span>{executions.length}</span>
      </header>
      {executions.length === 0 ? (
        <div className="agent-activity-empty">{empty}</div>
      ) : (
        <div className="agent-activity-grid">
          {executions.map((execution) => (
            <ActivityCard
              key={execution.id}
              execution={execution}
              task={tasksById.get(execution.taskId)}
              onOpenTask={onOpenTask}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export function AgentActivityView({
  snapshot,
  connection,
  tasks,
  onOpenTask,
}: AgentActivityViewProps) {
  const { locale, text } = useTaskboardI18n();
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const executions = useMemo(() => [...(snapshot?.executions ?? [])].sort((left, right) => (
    new Date(right.statusChangedAt).getTime() - new Date(left.statusChangedAt).getTime()
  )), [snapshot]);
  const needsYou = executions.filter((execution) => execution.detail.needsUser === true);
  const working = executions.filter((execution) => (
    ACTIVE_STATES.has(execution.status) && execution.detail.needsUser !== true
  ));
  const recent = executions.filter((execution) => (
    TERMINAL_STATES.has(execution.status) || execution.status === "unknown"
  ));
  const sourceAvailable = snapshot?.sources.some((source) => (
    source.status === "connected" || source.status === "live"
  )) ?? false;
  const generatedAt = snapshot?.generatedAt
    ? new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .format(new Date(snapshot.generatedAt))
    : null;

  return (
    <main className="agent-activity-view">
      <div className={`runtime-connection-banner state-${connection}`} role="status">
        <span>
          {connection === "live" && sourceAvailable
            ? text("Codex 状态已连接", "Codex status connected")
            : connection === "live"
              ? text("App Server 不可用；仅显示显式上报的执行", "App Server unavailable; showing explicitly reported executions")
            : connection === "unavailable"
              ? text("实时状态不可用；任务数据仍可正常使用", "Live status unavailable; task data still works")
              : text("正在连接 Codex 状态…", "Connecting to Codex status…")}
        </span>
        {generatedAt && <small>{text(`快照 ${generatedAt}`, `Snapshot ${generatedAt}`)}</small>}
      </div>
      <ActivityGroup
        title={text("需要你处理", "Needs you")}
        empty={text("当前没有等待输入或审批的执行", "No executions are waiting for input or approval")}
        executions={needsYou}
        tasksById={tasksById}
        onOpenTask={onOpenTask}
      />
      <ActivityGroup
        title={text("执行中", "Working")}
        empty={text("当前没有正在执行的任务", "No tasks are currently running")}
        executions={working}
        tasksById={tasksById}
        onOpenTask={onOpenTask}
      />
      <ActivityGroup
        title={text("最近执行", "Recent executions")}
        empty={text("还没有执行记录", "No execution history yet")}
        executions={recent.slice(0, 30)}
        tasksById={tasksById}
        onOpenTask={onOpenTask}
      />
    </main>
  );
}
