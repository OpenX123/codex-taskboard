import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { createTaskboardSupervisor } from "../scripts/taskboard-supervisor.mjs";

class ManagedChild extends EventEmitter {
  constructor(name, events) {
    super();
    this.name = name;
    this.events = events;
    this.exitCode = null;
    this.signalCode = null;
  }

  kill(signal) {
    this.events.push(["kill", this.name, signal]);
    this.signalCode = signal;
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  }

  unref() {}

  finish(code = 0, signal = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

test("an unhealthy live child exits before its replacement starts", async () => {
  const events = [];
  let sequence = 0;
  const supervisor = createTaskboardSupervisor({
    detached: false,
    isReachable: async () => false,
    waitUntilReachable: async (timeoutMs) => {
      events.push(["health", timeoutMs]);
      if (timeoutMs === 3_000) throw new Error("unhealthy");
    },
    start: () => {
      const child = new ManagedChild(`child-${++sequence}`, events);
      events.push(["start", child.name]);
      return child;
    },
  });

  await supervisor.ensure();
  await supervisor.ensure({ force: true });

  assert.deepEqual(events.slice(0, 6), [
    ["start", "child-1"],
    ["health", 10_000],
    ["health", 3_000],
    ["kill", "child-1", "SIGTERM"],
    ["start", "child-2"],
    ["health", 10_000],
  ]);
  await supervisor.stop();
});

test("an unexpected clean exit is still reported to supervision", async () => {
  const unexpected = [];
  let child;
  const supervisor = createTaskboardSupervisor({
    detached: false,
    isReachable: async () => false,
    waitUntilReachable: async () => {},
    start: () => {
      child = new ManagedChild("clean-exit", []);
      return child;
    },
    onUnexpectedExit: (code, signal) => unexpected.push([code, signal]),
  });

  await supervisor.ensure();
  child.finish(0);
  assert.deepEqual(unexpected, [[0, null]]);
});

test("an intentional stop never reports an unexpected exit", async () => {
  const unexpected = [];
  const supervisor = createTaskboardSupervisor({
    detached: false,
    isReachable: async () => false,
    waitUntilReachable: async () => {},
    start: () => new ManagedChild("stopped", []),
    onUnexpectedExit: (code, signal) => unexpected.push([code, signal]),
  });

  await supervisor.ensure();
  await supervisor.stop();
  assert.deepEqual(unexpected, []);
});
