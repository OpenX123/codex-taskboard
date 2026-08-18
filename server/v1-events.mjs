export const V1_EVENT_SCOPES = [
  "projects",
  "tasks",
  "comments",
  "relations",
  "workspaces",
  "bindings",
  "executions",
  "threadLinks",
  "runtime",
];

export class V1EventHub {
  constructor({ currentRevision }) {
    this.currentRevision = currentRevision;
    this.clients = new Set();
    this.keepAlive = setInterval(() => {
      for (const response of this.clients) response.write(": keep-alive\n\n");
    }, 20_000);
    this.keepAlive.unref();
  }

  #message(scope, revision) {
    return `id: ${revision}\nevent: invalidate\ndata: ${JSON.stringify({ revision, scope })}\n\n`;
  }

  connect(request, response) {
    response.writeHead(200, {
      connection: "keep-alive",
      "cache-control": "no-cache, no-transform",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    });
    response.write("retry: 2000\n: connected; fetch snapshots after every reconnect\n\n");
    response.write(this.#message("runtime", this.currentRevision()));
    this.clients.add(response);
    request.once("close", () => this.clients.delete(response));
  }

  emit(scope, revision) {
    if (!V1_EVENT_SCOPES.includes(scope)) {
      throw new TypeError(`Unsupported v1 event scope '${scope}'`);
    }
    const message = this.#message(scope, revision);
    for (const response of this.clients) response.write(message);
  }

  close() {
    clearInterval(this.keepAlive);
    for (const response of this.clients) response.end();
    this.clients.clear();
  }
}
