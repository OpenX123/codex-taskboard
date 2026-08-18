/// <reference types="vite/client" />

interface Window {
  __CODEX_TASKBOARD_BOOTSTRAP__?: Readonly<{
    origin: string;
  }>;
  __CODEX_TASKBOARD_SESSION__?: Readonly<{
    origin: string;
    token: string;
  }>;
}
