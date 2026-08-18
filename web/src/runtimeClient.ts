import { ApiError } from "./api";
import type {
  Execution,
  LogicalWorkspace,
  RuntimeSnapshot,
  WorkspaceBinding,
} from "./types";

export type RuntimeConnectionState = "connecting" | "live" | "reconnecting" | "unavailable";

export interface V1Invalidation {
  revision: number;
  scope: string;
}

function endpoint(pathname: string) {
  const session = window.__CODEX_TASKBOARD_SESSION__;
  const origin = session?.origin ?? window.location.origin;
  return new URL(pathname, `${origin}/`).href;
}

function authorizedHeaders(init?: HeadersInit) {
  const headers = new Headers(init);
  const token = window.__CODEX_TASKBOARD_SESSION__?.token;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

async function readError(response: Response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

export async function requestV1<T>(pathname: string, init?: RequestInit): Promise<T> {
  const headers = authorizedHeaders(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(endpoint(pathname), { ...init, headers });
  if (!response.ok) throw new ApiError(response.status, await readError(response));
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function getRuntimeSnapshot(signal?: AbortSignal) {
  return requestV1<RuntimeSnapshot>("/v1/runtime/snapshot", { signal });
}

export function listExecutions(taskId?: string, signal?: AbortSignal) {
  const query = taskId ? `?taskId=${encodeURIComponent(taskId)}` : "";
  return requestV1<Execution[]>(`/v1/executions${query}`, { signal });
}

export function listLogicalWorkspaces(projectId: string, signal?: AbortSignal) {
  const query = `?projectId=${encodeURIComponent(projectId)}`;
  return requestV1<LogicalWorkspace[]>(`/v1/workspaces${query}`, { signal });
}

export interface WorkspaceBindingInput {
  version: number;
  deviceId: string;
  hostId: string;
  codexProjectId?: string | null;
  codexHostId?: string | null;
  absolutePath: string;
  repoFingerprint?: string | null;
}

export function putWorkspaceBinding(
  workspaceId: string,
  input: WorkspaceBindingInput,
) {
  return requestV1<WorkspaceBinding>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/binding`,
    {
      method: "PUT",
      body: JSON.stringify(input),
    },
  );
}

function parseInvalidation(data: string): V1Invalidation | null {
  try {
    const value = JSON.parse(data) as Partial<V1Invalidation>;
    if (!Number.isSafeInteger(value.revision) || typeof value.scope !== "string") return null;
    return value as V1Invalidation;
  } catch {
    return null;
  }
}

async function readInvalidationStream(
  signal: AbortSignal,
  onInvalidation: (event: V1Invalidation) => void,
  onOpen: () => void,
) {
  const response = await fetch(endpoint("/v1/events"), {
    headers: authorizedHeaders({ Accept: "text/event-stream" }),
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new ApiError(response.status, await readError(response));
  if (!response.body) throw new Error("Runtime event stream is unavailable");
  onOpen();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  const dispatch = () => {
    if (dataLines.length === 0) return;
    const event = parseInvalidation(dataLines.join("\n"));
    dataLines = [];
    if (event) onInvalidation(event);
  };

  while (!signal.aborted) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line === "") dispatch();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
  }
  dispatch();
  if (!signal.aborted) throw new Error("Runtime event stream closed");
}

export function subscribeRuntimeInvalidations(options: {
  signal: AbortSignal;
  onInvalidation: (event: V1Invalidation) => void;
  onOpen?: () => void;
  onConnectionChange?: (state: RuntimeConnectionState) => void;
}) {
  const { signal, onInvalidation, onOpen, onConnectionChange } = options;
  void (async () => {
    let attempt = 0;
    onConnectionChange?.("connecting");
    while (!signal.aborted) {
      try {
        await readInvalidationStream(signal, onInvalidation, () => {
          attempt = 0;
          onConnectionChange?.("live");
          onOpen?.();
        });
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
      }
      if (signal.aborted) return;
      attempt += 1;
      onConnectionChange?.(attempt >= 3 ? "unavailable" : "reconnecting");
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, Math.min(3_000, 300 * (2 ** attempt)));
        signal.addEventListener("abort", () => {
          window.clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      if (!signal.aborted) onConnectionChange?.("connecting");
    }
  })();
}
