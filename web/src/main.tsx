import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { App } from "./App";
import { initializeTaskboardStorage } from "./storage";
import { renderStartupFailure, runTaskboardStartup } from "./startup";
import "./styles.css";

async function initializeCompanionSession() {
  if (window.__CODEX_TASKBOARD_BOOTSTRAP__ && !window.__CODEX_TASKBOARD_SESSION__) {
    const session = await invoke<{ origin: string; token: string }>("taskboard_web_session");
    if (session.origin !== window.__CODEX_TASKBOARD_BOOTSTRAP__.origin) {
      throw new Error("Tauri returned a Taskboard session for an unexpected origin");
    }
    window.__CODEX_TASKBOARD_SESSION__ = Object.freeze(session);
  }
}

void runTaskboardStartup({
  initializeSession: initializeCompanionSession,
  initializeStorage: initializeTaskboardStorage,
  renderApp: () => {
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  },
  renderFailure: () => renderStartupFailure(),
});
