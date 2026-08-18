import { afterEach, describe, expect, it, vi } from "vitest";

import { renderStartupFailure, runTaskboardStartup } from "../startup";

afterEach(() => {
  document.body.replaceChildren();
});

describe("secure companion startup", () => {
  it("renders the app only after session IPC and storage initialization succeed", async () => {
    const order: string[] = [];
    await runTaskboardStartup({
      initializeSession: async () => { order.push("session"); },
      initializeStorage: async () => { order.push("storage"); },
      renderApp: () => { order.push("render"); },
      renderFailure: () => { order.push("failure"); },
    });

    expect(order).toEqual(["session", "storage", "render"]);
  });

  it("shows a fixed recovery message when secure session IPC is rejected", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const renderApp = vi.fn();
    await runTaskboardStartup({
      initializeSession: async () => {
        throw new Error("owner-token=must-not-be-rendered");
      },
      initializeStorage: vi.fn(),
      renderApp,
      renderFailure: () => renderStartupFailure(document),
    });

    expect(renderApp).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("could not start securely");
    expect(document.body.textContent).toContain("taskboard doctor");
    expect(document.body.textContent).not.toContain("owner-token");
  });
});
