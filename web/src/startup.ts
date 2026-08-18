export interface TaskboardStartupSteps {
  initializeSession: () => Promise<void>;
  initializeStorage: () => Promise<void>;
  renderApp: () => void;
  renderFailure: () => void;
}

export async function runTaskboardStartup(steps: TaskboardStartupSteps): Promise<void> {
  try {
    await steps.initializeSession();
    await steps.initializeStorage();
    steps.renderApp();
  } catch {
    steps.renderFailure();
  }
}

export function renderStartupFailure(documentRef: Document = document) {
  const root = documentRef.getElementById("root");
  if (!root) return;
  const panel = documentRef.createElement("main");
  panel.className = "startup-failure";
  const title = documentRef.createElement("h1");
  title.textContent = "Codex Taskboard could not start securely";
  const detail = documentRef.createElement("p");
  detail.textContent = "Restart the app. If the problem continues, run taskboard doctor in Terminal.";
  panel.append(title, detail);
  root.replaceChildren(panel);
}
