import type {
  ActorIdentity,
  AiChatCatalog,
  AiChatAttachmentInput,
  AiChatRun,
  AiChatSandbox,
  AiChatThread,
  AiChatThreadSnapshot,
  Attachment,
  Comment,
  CodexThreadBinding,
  DevelopmentScan,
  HostContext,
  IssueRelationType,
  JiraConnection,
  Project,
  ProjectSummary,
  Task,
  TaskChangeActivity,
  TaskboardMetadata,
  TaskDraft,
  TaskStatus,
  WorkflowCapabilities,
  WorkflowWorkspaceRecord,
} from "./types";

const DEFAULT_USER_ACTOR: ActorIdentity = {
  type: "user",
  id: "local-user",
  name: "本地用户",
  avatarUrl: null,
};

let currentUserActor = DEFAULT_USER_ACTOR;
let apiText = (_chinese: string, english: string) => english;

export function setCurrentUserActor(actor?: ActorIdentity) {
  currentUserActor = actor?.type === "user" ? actor : DEFAULT_USER_ACTOR;
}

export function setApiText(text: typeof apiText) {
  apiText = text;
}

interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

type V1Project = Omit<Project, "workspacePath"> & { workspacePath?: never };
type V1Task = Omit<
  Task,
  "threadId" | "threadBinding" | "legacyLocalThreadId" | "developmentContext" | "conversationRefs"
>;
type V1Comment = Omit<Comment, "threadId" | "threadBinding" | "legacyLocalThreadId">;

function projectFromV1(project: V1Project): Project {
  return { ...project, workspacePath: null };
}

function taskFromV1(task: V1Task): Task {
  return {
    ...task,
    threadId: null,
    threadBinding: null,
    legacyLocalThreadId: null,
    developmentContext: null,
    conversationRefs: [],
  };
}

function commentFromV1(comment: V1Comment): Comment {
  return {
    ...comment,
    threadId: null,
    threadBinding: null,
    legacyLocalThreadId: null,
  };
}

function idempotencyKey(scope: string): string {
  return `${scope}:${globalThis.crypto.randomUUID()}`;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error?.message ?? apiText(`请求失败（${status}）`, `Request failed (${status})`));
    this.name = "ApiError";
    this.status = status;
    this.code = body.error?.code ?? "REQUEST_FAILED";
    this.details = body.error?.details;
  }
}

function companionSession() {
  return typeof window === "undefined" ? undefined : window.__CODEX_TASKBOARD_SESSION__;
}

export function resolveTaskboardUrl(path: string): string {
  const sessionOrigin = companionSession()?.origin;
  const browserBase = typeof document === "undefined"
    ? "http://127.0.0.1:47823/"
    : document.baseURI;
  return sessionOrigin
    ? new URL(path, `${sessionOrigin}/`).href
    : new URL(path.replace(/^\//, ""), browserBase).href;
}

function addSessionAuthorization(headers: Headers, targetUrl: string) {
  const session = companionSession();
  if (session?.token && new URL(targetUrl).origin === new URL(session.origin).origin) {
    headers.set("Authorization", `Bearer ${session.token}`);
  }
  return headers;
}

export function fetchTaskboard(path: string, init?: RequestInit) {
  const targetUrl = resolveTaskboardUrl(path);
  return fetch(targetUrl, {
    ...init,
    headers: addSessionAuthorization(new Headers(init?.headers), targetUrl),
  });
}

export async function hideTaskboardWindow(): Promise<boolean> {
  if (!companionSession()) return false;
  const result = await request<{ accepted: boolean }>("/v1/board/hide", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey("board-hide") },
    body: "{}",
  });
  return result.accepted === true;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    headers.set("X-Taskboard-User-Id", currentUserActor.id);
    headers.set("X-Taskboard-User-Name", encodeURIComponent(currentUserActor.name));
    if (currentUserActor.avatarUrl) {
      headers.set("X-Taskboard-User-Avatar", currentUserActor.avatarUrl);
    }
  }

  const readRequest = method === "GET" || method === "HEAD";
  const retryableRequest = readRequest || headers.has("Idempotency-Key");
  let response: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetchTaskboard(path, { ...init, headers });
      break;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (retryableRequest && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        continue;
      }
      const failure = error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : error instanceof TypeError
          ? "browser-network"
          : "network";
      throw new ApiError(0, {
        error: {
          code: readRequest ? "READ_FAILED" : "SERVICE_UNAVAILABLE",
          message: readRequest
            ? apiText(
                "暂时无法读取 Taskboard 数据。面板会自动重试，请稍后再试。",
                "Taskboard data is temporarily unavailable. The panel will retry automatically.",
              )
            : apiText(
                "暂时无法连接 Taskboard 服务，请稍后重试。",
                "The Taskboard service is temporarily unavailable. Try again later.",
              ),
          details: { method, failure },
        },
      });
    }
  }
  let body: T & ApiErrorBody;
  try {
    body = (await response.json()) as T & ApiErrorBody;
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    body = {} as T & ApiErrorBody;
  }

  if (!response.ok) throw new ApiError(response.status, body);
  return body;
}

export interface TaskboardStreamEvent {
  type: string;
  data: string;
}

export function subscribeTaskboardEvents(options: {
  path: string;
  onOpen?: () => void;
  onEvent: (event: TaskboardStreamEvent) => void;
  onError?: () => void;
}): () => void {
  const controller = new AbortController();
  const run = async () => {
    let retry = 250;
    while (!controller.signal.aborted) {
      try {
        const response = await fetchTaskboard(options.path, {
          headers: { Accept: "text/event-stream" },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`Event stream failed (${response.status})`);
        options.onOpen?.();
        retry = 250;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let eventType = "message";
        let dataLines: string[] = [];
        const dispatch = () => {
          if (dataLines.length === 0) return;
          options.onEvent({ type: eventType, data: dataLines.join("\n") });
          eventType = "message";
          dataLines = [];
        };
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (;;) {
            const newline = buffer.indexOf("\n");
            if (newline < 0) break;
            const line = buffer.slice(0, newline).replace(/\r$/, "");
            buffer = buffer.slice(newline + 1);
            if (line === "") dispatch();
            else if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
        }
        dispatch();
        if (!controller.signal.aborted) throw new Error("Event stream closed");
      } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
        options.onError?.();
      }
      if (controller.signal.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = globalThis.setTimeout(resolve, retry);
        controller.signal.addEventListener("abort", () => {
          globalThis.clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      retry = Math.min(3_000, retry * 2);
    }
  };
  void run();
  return () => controller.abort();
}

export async function listProjects(signal?: AbortSignal): Promise<Project[]> {
  const projects = await request<V1Project[]>("/v1/projects", { signal });
  return projects.map(projectFromV1);
}

export async function getJiraConnection(signal?: AbortSignal): Promise<JiraConnection> {
  try {
    const data = await request<{ connection: JiraConnection }>("/api/local/jira-connection", { signal });
    return data.connection;
  } catch (error) {
    if (
      error instanceof ApiError
      && (error.code === "LOCAL_COMPANION_REQUIRED" || error.status === 404)
    ) {
      return {
        configured: false,
        baseUrl: null,
        username: null,
        displayName: null,
        projects: [],
        projectId: "jira-my-tasks",
        lastSyncedAt: null,
        insecureHttp: false,
      };
    }
    throw error;
  }
}

export async function configureJiraConnection(input: {
  baseUrl: string;
  username: string;
  password: string;
  projects: string[];
}): Promise<JiraConnection> {
  const data = await request<{ connection: JiraConnection }>("/api/local/jira-connection", {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return data.connection;
}

export async function syncJiraConnection(): Promise<JiraConnection> {
  const data = await request<{ connection: JiraConnection }>("/api/local/jira-connection/sync", {
    method: "POST",
  });
  return data.connection;
}

export async function getProjectSummary(
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectSummary> {
  return request<ProjectSummary>(
    `/api/local/projects/${encodeURIComponent(projectId)}/summary`,
    { signal },
  );
}

export async function getTaskboardMetadata(signal?: AbortSignal): Promise<TaskboardMetadata> {
  return request<TaskboardMetadata>("/api/meta", { signal });
}

export async function getTaskboardRevision(
  since: number,
  signal?: AbortSignal,
): Promise<{ changed: boolean; revision: number }> {
  const query = new URLSearchParams({ since: String(since) });
  return request<{ changed: boolean; revision: number }>(`/api/revisions?${query}`, { signal });
}

export async function getHostRuntime(signal?: AbortSignal): Promise<HostContext | null> {
  const data = await request<{
    runtime: (Pick<HostContext, "threadId" | "threadRunning" | "threadTodoProgress"> & {
      codexProjectId: string | null;
      codexProjectKind: "local" | "remote" | null;
      codexHostId: string | null;
      workspacePath: string | null;
      updatedAt: number;
    }) | null;
  }>("/api/local/host-runtime", { signal });
  if (!data.runtime) return null;
  const { codexProjectId, codexProjectKind, codexHostId, workspacePath } = data.runtime;
  return {
    threadId: data.runtime.threadId,
    threadRunning: data.runtime.threadRunning,
    threadTodoProgress: data.runtime.threadTodoProgress,
    ...(codexProjectId && codexProjectKind && codexHostId && workspacePath
      ? {
          projectId: codexProjectId,
          workspacePath,
          projects: [{
            id: codexProjectId,
            name: codexProjectId,
            projectKind: codexProjectKind,
            workspacePath,
            hostId: codexHostId,
          }],
        }
      : {}),
  };
}

export async function publishHostRuntime(context: HostContext): Promise<void> {
  if (!context.threadId || context.threadRunning === undefined) return;
  const project = context.projects?.find((candidate) => candidate.id === context.projectId);
  await request("/api/local/host-runtime", {
    method: "PUT",
    body: JSON.stringify({
      threadId: context.threadId,
      threadRunning: context.threadRunning,
      threadTodoProgress: context.threadTodoProgress ?? null,
      codexProjectId: project?.id ?? null,
      codexProjectKind: project?.projectKind ?? null,
      codexHostId: project?.hostId ?? null,
      workspacePath: project?.workspacePath ?? null,
    }),
  });
}

export async function getAiChatCatalog(
  projectId: string,
  signal?: AbortSignal,
): Promise<AiChatCatalog> {
  return request<AiChatCatalog>(
    `/api/local/ai/catalog?projectId=${encodeURIComponent(projectId)}`,
    { signal },
  );
}

export async function listAiChatThreads(signal?: AbortSignal): Promise<AiChatThread[]> {
  const data = await request<{ threads: AiChatThread[] }>("/api/local/ai/threads", { signal });
  return data.threads;
}

export async function createAiChatThread(input: {
  projectId: string;
  issueId?: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
  sandbox?: AiChatSandbox;
}): Promise<AiChatThread> {
  const data = await request<{ thread: AiChatThread }>("/api/local/ai/threads", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.thread;
}

export async function getAiChatThread(
  threadId: string,
  signal?: AbortSignal,
): Promise<AiChatThreadSnapshot> {
  return request<AiChatThreadSnapshot>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}`,
    { signal },
  );
}

export async function updateAiChatThread(
  threadId: string,
  input: {
    title?: string;
    model?: string;
    reasoningEffort?: string;
    sandbox?: AiChatSandbox;
  },
): Promise<AiChatThread> {
  const data = await request<{ thread: AiChatThread }>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    },
  );
  return data.thread;
}

export async function deleteAiChatThread(threadId: string): Promise<void> {
  await request<void>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}`,
    { method: "DELETE" },
  );
}

export async function startAiChatTurn(
  threadId: string,
  input: {
    message: string;
    skillIds?: string[];
    attachments?: AiChatAttachmentInput[];
    dangerFullAccessConfirmed?: boolean;
  },
): Promise<AiChatRun> {
  const data = await request<{ run: AiChatRun }>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}/turns`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  return data.run;
}

export async function interruptAiChatRun(runId: string): Promise<AiChatRun> {
  const data = await request<{ run: AiChatRun }>(
    `/api/local/ai/runs/${encodeURIComponent(runId)}/interrupt`,
    { method: "POST" },
  );
  return data.run;
}

export function subscribeAiChatThread(
  threadId: string,
  onHint: (type: "ai.event" | "ai.run") => void,
  onError?: () => void,
): () => void {
  return subscribeTaskboardEvents({
    path: `/api/local/ai/threads/${encodeURIComponent(threadId)}/events`,
    onEvent: (event) => {
      if (event.type === "ai.event" || event.type === "ai.run") onHint(event.type);
    },
    onError,
  });
}

export async function listDeviceWorkspaces(signal?: AbortSignal): Promise<Record<string, string>> {
  try {
    const data = await request<{ workspaces: Record<string, string> }>("/api/device-workspaces", { signal });
    return data.workspaces;
  } catch (error) {
    if (error instanceof ApiError && error.code === "LOCAL_COMPANION_REQUIRED") return {};
    throw error;
  }
}

export async function listWorkflowCapabilities(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<WorkflowCapabilities> {
  const query = new URLSearchParams();
  if (workspacePath) query.set("workspacePath", workspacePath);
  const suffix = query.size > 0 ? `?${query}` : "";
  return request<WorkflowCapabilities>(`/api/workflow-capabilities${suffix}`, { signal });
}

export async function getWorkflowWorkspace<T>(
  projectId: string,
  signal?: AbortSignal,
): Promise<WorkflowWorkspaceRecord<T>> {
  const data = await request<{ workflow: WorkflowWorkspaceRecord<T> }>(
    `/api/projects/${encodeURIComponent(projectId)}/workflow-workspace`,
    { signal },
  );
  return data.workflow;
}

export async function saveWorkflowWorkspace<T>(
  projectId: string,
  workspace: T,
  version: number,
): Promise<WorkflowWorkspaceRecord<T>> {
  const data = await request<{ workflow: WorkflowWorkspaceRecord<T> }>(
    `/api/projects/${encodeURIComponent(projectId)}/workflow-workspace`,
    {
      method: "PUT",
      body: JSON.stringify({ version, workspace }),
    },
  );
  return data.workflow;
}

export async function createProject(input: {
  id: string;
  name: string;
  workspacePath: string | null;
}): Promise<Project> {
  const project = await request<V1Project>("/v1/projects", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey("project-create") },
    body: JSON.stringify({ id: input.id, name: input.name }),
  });
  return projectFromV1(project);
}

export async function createProjectLabel(projectId: string, label: string): Promise<Project> {
  const project = await request<V1Project>(
    `/v1/projects/${encodeURIComponent(projectId)}/labels`,
    {
      method: "POST",
      body: JSON.stringify({ label }),
    },
  );
  return projectFromV1(project);
}

export async function deleteProjectLabel(projectId: string, label: string): Promise<Project> {
  const project = await request<V1Project>(
    `/v1/projects/${encodeURIComponent(projectId)}/labels`,
    {
      method: "DELETE",
      body: JSON.stringify({ label }),
    },
  );
  return projectFromV1(project);
}

export async function deleteProject(projectId: string): Promise<void> {
  await request(`/v1/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
}

export async function listDevelopmentContexts(
  projectId: string,
  codexProjectId?: string,
  codexThreadId?: string,
  signal?: AbortSignal,
  workspacePath?: string,
): Promise<DevelopmentScan> {
  const query = new URLSearchParams();
  if (codexProjectId) query.set("codexProjectId", codexProjectId);
  if (codexThreadId) query.set("codexThreadId", codexThreadId);
  if (workspacePath) query.set("workspacePath", workspacePath);
  const suffix = query.size > 0 ? `?${query}` : "";
  return request<DevelopmentScan>(
    `/api/projects/${encodeURIComponent(projectId)}/development-contexts${suffix}`,
    { signal },
  );
}

async function listTasksByArchive(
  projectId: string,
  archived: "true" | "false",
  signal?: AbortSignal,
): Promise<Task[]> {
  const params = new URLSearchParams({ projectId, archived });
  const tasks = await request<V1Task[]>(`/v1/tasks?${params}`, { signal });
  return tasks.map(taskFromV1);
}

export function listTasks(projectId: string, signal?: AbortSignal): Promise<Task[]> {
  return listTasksByArchive(projectId, "false", signal);
}

export async function getTask(taskId: string, signal?: AbortSignal): Promise<Task> {
  const task = await request<V1Task>(
    `/v1/tasks/${encodeURIComponent(taskId)}`,
    { signal },
  );
  return taskFromV1(task);
}

export function listArchivedTasks(projectId: string, signal?: AbortSignal): Promise<Task[]> {
  return listTasksByArchive(projectId, "true", signal);
}

export async function createTask(projectId: string, draft: TaskDraft, threadId?: string): Promise<Task> {
  const { assigneeTarget: _assigneeTarget, developmentContext: _developmentContext, ...v1Draft } = draft;
  const task = await request<V1Task>("/v1/tasks", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey("task-create") },
    body: JSON.stringify({ projectId, ...v1Draft }),
  });
  return taskFromV1(task);
}

export async function updateTask(task: Task, draft: TaskDraft, threadId?: string): Promise<Task> {
  const { assigneeTarget: _assigneeTarget, developmentContext: _developmentContext, ...v1Draft } = draft;
  const updated = await request<V1Task>(`/v1/tasks/${encodeURIComponent(task.id)}`, {
    method: "PATCH",
    body: JSON.stringify({ version: task.version, ...v1Draft }),
  });
  return taskFromV1(updated);
}

export async function moveTask(
  task: Task,
  status: TaskStatus,
  sortOrder?: number,
  threadBinding?: CodexThreadBinding | null,
  threadId?: string,
): Promise<Task> {
  const moved = await request<V1Task>(
    `/v1/tasks/${encodeURIComponent(task.id)}/move`,
    {
      method: "POST",
      body: JSON.stringify({
        version: task.version,
        status,
        ...(sortOrder === undefined ? {} : { sortOrder }),
      }),
    },
  );
  return taskFromV1(moved);
}

export async function archiveTask(task: Task, threadId?: string): Promise<Task> {
  const archived = await request<V1Task>(
    `/v1/tasks/${encodeURIComponent(task.id)}/archive`,
    {
      method: "POST",
      body: JSON.stringify({ version: task.version }),
    },
  );
  return taskFromV1(archived);
}

export async function restoreTask(task: Task, threadId?: string): Promise<Task> {
  const restored = await request<V1Task>(
    `/v1/tasks/${encodeURIComponent(task.id)}/restore`,
    {
      method: "POST",
      body: JSON.stringify({ version: task.version }),
    },
  );
  return taskFromV1(restored);
}

export async function deleteArchivedTask(task: Task): Promise<void> {
  await request(`/v1/tasks/${encodeURIComponent(task.id)}`, {
    method: "DELETE",
    body: JSON.stringify({ version: task.version }),
  });
}

export async function addTaskRelation(
  task: Task,
  type: IssueRelationType,
  relatedTaskId: string,
  threadId?: string,
): Promise<{ task: Task; relatedTask: Task }> {
  const result = await request<{ task: V1Task; relatedTask: V1Task }>(
    `/v1/tasks/${encodeURIComponent(task.id)}/relations/${type}/${encodeURIComponent(relatedTaskId)}`,
    {
      method: "POST",
      body: JSON.stringify({ version: task.version }),
    },
  );
  return { task: taskFromV1(result.task), relatedTask: taskFromV1(result.relatedTask) };
}

export async function removeTaskRelation(
  task: Task,
  type: IssueRelationType,
  relatedTaskId: string,
  threadId?: string,
): Promise<{ task: Task; relatedTask: Task }> {
  const result = await request<{ task: V1Task; relatedTask: V1Task }>(
    `/v1/tasks/${encodeURIComponent(task.id)}/relations/${type}/${encodeURIComponent(relatedTaskId)}`,
    {
      method: "DELETE",
      body: JSON.stringify({ version: task.version }),
    },
  );
  return { task: taskFromV1(result.task), relatedTask: taskFromV1(result.relatedTask) };
}

export async function listComments(taskId: string, signal?: AbortSignal): Promise<Comment[]> {
  const comments = await request<V1Comment[]>(
    `/v1/tasks/${encodeURIComponent(taskId)}/comments`,
    { signal },
  );
  return comments.map(commentFromV1);
}

export async function listTaskActivities(
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskChangeActivity[]> {
  return request<TaskChangeActivity[]>(
    `/v1/tasks/${encodeURIComponent(taskId)}/activities`,
    { signal },
  );
}

export async function createComment(
  taskId: string,
  body: string,
  threadId?: string,
  threadBinding?: CodexThreadBinding | null,
): Promise<Comment> {
  const comment = await request<V1Comment>(
    `/v1/tasks/${encodeURIComponent(taskId)}/comments`,
    {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey("comment-create") },
      body: JSON.stringify({ body }),
    },
  );
  return commentFromV1(comment);
}

export async function updateComment(comment: Comment, body: string, threadId?: string): Promise<Comment> {
  const updated = await request<V1Comment>(
    `/v1/comments/${encodeURIComponent(comment.id)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ version: comment.version, body }),
    },
  );
  return commentFromV1(updated);
}

export async function deleteComment(comment: Comment, threadId?: string): Promise<void> {
  await request(`/v1/comments/${encodeURIComponent(comment.id)}`, {
    method: "DELETE",
    body: JSON.stringify({ version: comment.version }),
  });
}

export async function listAttachments(taskId: string, signal?: AbortSignal): Promise<Attachment[]> {
  return request<Attachment[]>(
    `/v1/tasks/${encodeURIComponent(taskId)}/attachments`,
    { signal },
  );
}

export async function listCommentAttachments(
  commentId: string,
  signal?: AbortSignal,
): Promise<Attachment[]> {
  return request<Attachment[]>(
    `/v1/comments/${encodeURIComponent(commentId)}/attachments`,
    { signal },
  );
}

export async function uploadAttachment(taskId: string, file: File): Promise<Attachment> {
  return request<Attachment>(
    `/v1/tasks/${encodeURIComponent(taskId)}/attachments`,
    {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "Idempotency-Key": idempotencyKey("task-attachment-upload"),
        "X-Taskboard-Filename": encodeURIComponent(file.name),
      },
      body: file,
    },
  );
}

export async function uploadCommentAttachment(commentId: string, file: File): Promise<Attachment> {
  return request<Attachment>(
    `/v1/comments/${encodeURIComponent(commentId)}/attachments`,
    {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "Idempotency-Key": idempotencyKey("comment-attachment-upload"),
        "X-Taskboard-Filename": encodeURIComponent(file.name),
      },
      body: file,
    },
  );
}

export async function deleteAttachment(attachment: Attachment): Promise<void> {
  await request(`/v1/attachments/${encodeURIComponent(attachment.id)}`, {
    method: "DELETE",
  });
}

export function attachmentContentUrl(attachment: Attachment): string {
  return `/v1/attachments/${encodeURIComponent(attachment.id)}/content`;
}

export function attachmentDownloadUrl(attachment: Attachment): string {
  return `/v1/attachments/${encodeURIComponent(attachment.id)}/download`;
}

export function taskboardAttachmentContentPath(value: string): string | null {
  const relativeMatch = value.match(/^\/?(?:v1|api)\/attachments\/([^/?#]+)\/content$/);
  if (relativeMatch) return `/v1/attachments/${relativeMatch[1]}/content`;

  try {
    const url = new URL(value);
    const match = url.pathname.match(/^\/(?:v1|api)\/attachments\/([^/]+)\/content$/);
    const isLoopback = url.hostname === "127.0.0.1"
      || url.hostname === "[::1]"
      || url.hostname === "::1"
      || url.hostname === "localhost";
    return isLoopback && match ? `/v1/attachments/${match[1]}/content` : null;
  } catch {
    return null;
  }
}

export function resolvePersistedAttachmentUrl(value: string): string {
  const attachmentPath = taskboardAttachmentContentPath(value);
  return attachmentPath ? resolveTaskboardUrl(attachmentPath) : value;
}

export function markdownIncludesAttachment(markdown: string, attachment: Attachment): boolean {
  const attachmentId = encodeURIComponent(attachment.id);
  return markdown.includes(`v1/attachments/${attachmentId}/content`)
    || markdown.includes(`api/attachments/${attachmentId}/content`);
}
