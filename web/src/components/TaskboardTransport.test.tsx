import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchTaskboard } from "../api";
import { subscribeRuntimeInvalidations } from "../runtimeClient";

describe("Taskboard authenticated transport", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    window.__CODEX_TASKBOARD_SESSION__ = Object.freeze({
      origin: "http://127.0.0.1:49152",
      token: "test-session-token",
    });
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    delete window.__CODEX_TASKBOARD_SESSION__;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("adds the companion Bearer only to the companion origin", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await fetchTaskboard("/v1/projects");
    await fetchTaskboard("https://outside.example.test/v1/projects");

    const [localUrl, localInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [externalUrl, externalInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(localUrl).toBe("http://127.0.0.1:49152/v1/projects");
    expect(new Headers(localInit.headers).get("Authorization"))
      .toBe("Bearer test-session-token");
    expect(externalUrl).toBe("https://outside.example.test/v1/projects");
    expect(new Headers(externalInit.headers).has("Authorization")).toBe(false);
  });

  it("signals live and requests reconciliation on every initial or reconnected stream", async () => {
    vi.useFakeTimers();
    const streamControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    fetchMock.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamControllers.push(controller);
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const connectionStates: string[] = [];
    const reconcile = vi.fn();
    const controller = new AbortController();

    subscribeRuntimeInvalidations({
      signal: controller.signal,
      onInvalidation: vi.fn(),
      onOpen: reconcile,
      onConnectionChange: (state) => connectionStates.push(state),
    });
    await vi.waitFor(() => expect(streamControllers).toHaveLength(1));
    expect(connectionStates).toEqual(["connecting", "live"]);
    expect(reconcile).toHaveBeenCalledTimes(1);

    streamControllers[0].close();
    await vi.waitFor(() => expect(connectionStates).toContain("reconnecting"));
    await vi.runOnlyPendingTimersAsync();
    await vi.waitFor(() => expect(streamControllers).toHaveLength(2));
    expect(connectionStates.slice(-2)).toEqual(["connecting", "live"]);
    expect(reconcile).toHaveBeenCalledTimes(2);

    controller.abort();
    streamControllers[1].close();
  });
});
