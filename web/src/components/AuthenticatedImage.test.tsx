import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthenticatedImage } from "./AuthenticatedImage";

describe("AuthenticatedImage", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    window.__CODEX_TASKBOARD_SESSION__ = Object.freeze({
      origin: "http://127.0.0.1:49152",
      token: "test-session-token",
    });
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:taskboard-attachment");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    delete window.__CODEX_TASKBOARD_SESSION__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses the companion Bearer token for local attachment content", async () => {
    fetchMock.mockResolvedValue(new Response(new Blob(["image"]), { status: 200 }));
    render(<AuthenticatedImage src="api/attachments/attachment-1/content" alt="evidence" />);

    await waitFor(() => expect(screen.getByRole("img", { name: "evidence" }).getAttribute("src"))
      .toBe("blob:taskboard-attachment"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:49152/v1/attachments/attachment-1/content");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer test-session-token");
  });

  it("never sends the companion credential to an external image host", () => {
    render(<AuthenticatedImage src="https://images.example.test/evidence.png" alt="external" />);

    expect(screen.getByRole("img", { name: "external" }).getAttribute("src"))
      .toBe("https://images.example.test/evidence.png");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
