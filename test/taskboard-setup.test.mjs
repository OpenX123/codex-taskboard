import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { main as taskboardMain } from "../cli/taskboard.mjs";
import {
  ensureCompanionDescriptor,
  runDoctor,
} from "../scripts/taskboard-doctor.mjs";
import { runSetup } from "../scripts/taskboard-setup.mjs";

const DESCRIPTOR = {
  schemaVersion: 2,
  pid: 1234,
  origin: "http://127.0.0.1:55123",
  token: "owner-token-must-not-leak-1234",
  serviceVersion: "2.0.0-beta.1",
  protocolMin: 1,
  protocolMax: 1,
  startedAt: "2026-08-15T00:00:00.000Z",
};

function postInstallStubs() {
  return {
    ensureCompanion: async () => ({
      ok: true,
      started: false,
      appPath: null,
      descriptor: {
        schemaVersion: DESCRIPTOR.schemaVersion,
        pid: DESCRIPTOR.pid,
        origin: DESCRIPTOR.origin,
        serviceVersion: DESCRIPTOR.serviceVersion,
        protocolMin: DESCRIPTOR.protocolMin,
        protocolMax: DESCRIPTOR.protocolMax,
        startedAt: DESCRIPTOR.startedAt,
      },
      snapshot: { protocolVersion: 1, instanceId: "instance-1", revision: 7 },
    }),
    doctor: async () => ({ schemaVersion: 1, ok: true, checks: [] }),
  };
}

function capture() {
  let value = "";
  return {
    stream: { write(chunk) { value += chunk; } },
    text: () => value,
    json: () => JSON.parse(value),
  };
}

function successJson(value) {
  return { code: 0, stdout: JSON.stringify(value), stderr: "" };
}

function setupRunner({ marketplaceInstalled, pluginInstalled, calls }) {
  return async (command, args) => {
    calls.push([command, ...args]);
    const key = args.join(" ");
    if (key === "--version") return { code: 0, stdout: "codex-cli 0.147.0\n", stderr: "" };
    if (key === "plugin marketplace list --json") {
      return successJson({ marketplaces: marketplaceInstalled ? [{ name: "openx-codex-taskboard" }] : [] });
    }
    if (key === "plugin list --available --json") {
      return successJson({
        installed: pluginInstalled ? [{
          pluginId: "codex-taskboard@openx-codex-taskboard",
          name: "codex-taskboard",
          marketplaceName: "openx-codex-taskboard",
          version: "2.0.0-beta.1",
          installed: true,
          enabled: true,
        }] : [],
        available: [],
      });
    }
    if (key === "plugin marketplace add OpenX123/codex-taskboard --json") return successJson({ ok: true });
    if (key === "plugin add codex-taskboard@openx-codex-taskboard --json") return successJson({ ok: true });
    throw new Error(`Unexpected command: ${command} ${key}`);
  };
}

function trustedMacAppRunner({
  signatureValid = true,
  bundleIdentifier = "com.openx123.codex-taskboard",
  teamIdentifier = "9Y3KFUUCJG",
  hardenedRuntime = true,
  launches = [],
  calls = [],
} = {}) {
  return async (command, args) => {
    calls.push([command, ...args]);
    if (command === "/usr/bin/codesign" && args[0] === "--verify") {
      return { code: signatureValid ? 0 : 1, stdout: "", stderr: signatureValid ? "" : "invalid signature" };
    }
    if (command === "/usr/bin/codesign" && args[0] === "-dv") {
      return {
        code: 0,
        stdout: "",
        stderr: [
          `Identifier=${bundleIdentifier}`,
          `flags=0x${hardenedRuntime ? "10000(runtime)" : "0(none)"}`,
          `TeamIdentifier=${teamIdentifier}`,
        ].join("\n"),
      };
    }
    if (command === "/usr/libexec/PlistBuddy") {
      return { code: 0, stdout: `${bundleIdentifier}\n`, stderr: "" };
    }
    if (command === "/usr/bin/open") {
      launches.push([command, ...args]);
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected trust-gate command: ${command} ${args.join(" ")}`);
  };
}

test("setup installs the marketplace and plugin once, then makes no mutation on an exact installed state", async () => {
  const firstCalls = [];
  const first = await runSetup({
    env: { CODEX_CLI_PATH: "/Applications/Codex.app/Contents/Resources/codex" },
    platform: "linux",
    homeDirectory: "/tmp/test-home",
    runner: setupRunner({ marketplaceInstalled: false, pluginInstalled: false, calls: firstCalls }),
    ...postInstallStubs(),
  });
  assert.equal(first.ok, true);
  assert.deepEqual(firstCalls.filter((call) => call.includes("add")), [
    [
      "/Applications/Codex.app/Contents/Resources/codex",
      "plugin",
      "marketplace",
      "add",
      "OpenX123/codex-taskboard",
      "--json",
    ],
    [
      "/Applications/Codex.app/Contents/Resources/codex",
      "plugin",
      "add",
      "codex-taskboard@openx-codex-taskboard",
      "--json",
    ],
  ]);
  assert.equal(first.restartRequired, true);
  assert.equal(first.companion.ok, true);
  assert.equal(first.doctor.ok, true);

  const secondCalls = [];
  const second = await runSetup({
    env: { CODEX_CLI_PATH: "codex" },
    platform: "linux",
    homeDirectory: "/tmp/test-home",
    runner: setupRunner({ marketplaceInstalled: true, pluginInstalled: true, calls: secondCalls }),
    ...postInstallStubs(),
  });
  assert.equal(second.ok, true);
  assert.equal(secondCalls.some((call) => call.includes("add")), false);
  assert.deepEqual(second.actions.map((action) => action.status), [
    "unchanged",
    "unchanged",
    "unavailable",
    "ready",
    "passed",
  ]);
  assert.equal(JSON.stringify(second).includes(DESCRIPTOR.token), false);
});

test("setup dry-run reports the exact install plan without running mutation commands", async () => {
  const calls = [];
  const report = await runSetup({
    env: { CODEX_CLI_PATH: "codex" },
    platform: "linux",
    homeDirectory: "/tmp/test-home",
    dryRun: true,
    runner: setupRunner({ marketplaceInstalled: false, pluginInstalled: false, calls }),
    ensureCompanion: async () => assert.fail("dry-run must not start the companion"),
    doctor: async () => assert.fail("dry-run must not run post-install doctor"),
  });
  assert.equal(calls.some((call) => call.includes("add")), false);
  assert.deepEqual(report.actions.slice(0, 2).map((action) => action.status), ["planned", "planned"]);
  assert.deepEqual(report.actions[0].command, [
    "codex",
    "plugin",
    "marketplace",
    "add",
    "OpenX123/codex-taskboard",
    "--json",
  ]);
  assert.deepEqual(report.actions[1].command, [
    "codex",
    "plugin",
    "add",
    "codex-taskboard@openx-codex-taskboard",
    "--json",
  ]);
  assert.equal(report.restartRequired, false);
});

test("macOS setup dry-run does not require an installed App", async () => {
  const calls = [];
  const report = await runSetup({
    env: { CODEX_CLI_PATH: "codex" },
    platform: "darwin",
    homeDirectory: "/tmp/no-installed-taskboard",
    dryRun: true,
    runner: setupRunner({ marketplaceInstalled: false, pluginInstalled: false, calls }),
    statImplementation: async () => assert.fail("dry-run must not look for an installed App"),
    ensureCompanion: async () => assert.fail("dry-run must not start the companion"),
    doctor: async () => assert.fail("dry-run must not run post-install doctor"),
  });
  assert.equal(report.ok, true);
  assert.equal(calls.some((call) => call.includes("add")), false);
});

test("macOS setup rejects an untrusted installed App before marketplace, plugin, or MCP mutation", async () => {
  const cases = [
    {
      name: "signature",
      runnerOptions: { signatureValid: false },
      expected: /failed strict signature verification/,
    },
    {
      name: "bundle",
      runnerOptions: { bundleIdentifier: "com.attacker.codex-taskboard" },
      expected: /bundle identifier com\.attacker\.codex-taskboard/,
    },
    {
      name: "team",
      runnerOptions: { teamIdentifier: "ATTACKER123" },
      expected: /Apple Team ATTACKER123/,
    },
    {
      name: "runtime",
      runnerOptions: { hardenedRuntime: false },
      expected: /hardened runtime/,
    },
  ];

  for (const fixture of cases) {
    const calls = [];
    const runner = trustedMacAppRunner({ ...fixture.runnerOptions, calls });
    await assert.rejects(
      () => runSetup({
        env: { CODEX_CLI_PATH: "codex" },
        platform: "darwin",
        homeDirectory: "/Users/test",
        appCandidates: ["/Applications/Codex Taskboard.app"],
        statImplementation: async () => ({ isDirectory: () => true }),
        runner,
        ...postInstallStubs(),
      }),
      fixture.expected,
    );

    const mutationCalls = calls.filter(([, ...args]) => (
      args[0] === "plugin"
      && (args.includes("add") || args.includes("upgrade"))
    ) || (args[0] === "mcp" && args[1] === "add"));
    assert.deepEqual(mutationCalls, [], `${fixture.name}: setup must fail before every Codex mutation`);
    assert.equal(
      calls.some(([, ...args]) => args[0] === "plugin" || args[0] === "mcp"),
      false,
      `${fixture.name}: setup must not inspect mutable Codex configuration before App trust passes`,
    );
  }
});

test("doctor independently repeats the macOS App trust verification after setup preflight", async () => {
  const trustCalls = [];
  const codexCalls = [];
  const trustRunner = trustedMacAppRunner({ calls: trustCalls });
  const codexRunner = setupRunner({
    marketplaceInstalled: true,
    pluginInstalled: true,
    calls: codexCalls,
  });
  const runner = async (command, args, options) => {
    if (command === "/usr/bin/codesign" || command === "/usr/libexec/PlistBuddy") {
      return trustRunner(command, args, options);
    }
    return codexRunner(command, args, options);
  };
  const appOptions = {
    env: { CODEX_CLI_PATH: "codex" },
    platform: "darwin",
    homeDirectory: "/Users/test",
    appCandidates: ["/Applications/Codex Taskboard.app"],
    statImplementation: async () => ({ isDirectory: () => true }),
    runner,
  };

  const setup = await runSetup({ ...appOptions, ...postInstallStubs() });
  assert.equal(setup.ok, true);
  assert.equal(trustCalls.filter((call) => call[1] === "--verify").length, 1);

  const descriptorError = new Error("descriptor missing");
  descriptorError.code = "DESCRIPTOR_NOT_FOUND";
  const doctor = await runDoctor({
    ...appOptions,
    pluginRoot: "/tmp/no-taskboard-plugin",
    readDescriptor: async () => { throw descriptorError; },
    fetchImplementation: async () => assert.fail("missing descriptor must skip the runtime API"),
  });
  assert.equal(doctor.checks.find((entry) => entry.name === "desktop-signature").status, "pass");
  assert.equal(trustCalls.filter((call) => call[1] === "--verify").length, 2);
});

test("setup dry-run rejects too-old and unparseable Codex CLI versions before capability commands", async () => {
  for (const [output, expected] of [
    ["codex-cli 0.146.9\n", />=0\.147\.0/],
    ["codex-cli nightly\n", /Could not parse Codex CLI version/],
  ]) {
    const calls = [];
    await assert.rejects(
      () => runSetup({
        env: { CODEX_CLI_PATH: "codex" },
        platform: "linux",
        homeDirectory: "/tmp/test-home",
        dryRun: true,
        runner: async (command, args) => {
          calls.push([command, ...args]);
          assert.deepEqual(args, ["--version"]);
          return { code: 0, stdout: output, stderr: "" };
        },
      }),
      expected,
    );
    assert.deepEqual(calls, [["codex", "--version"]]);
  }
});

test("setup refreshes an existing marketplace before replacing a stale plugin version", async () => {
  const calls = [];
  const runner = async (command, args) => {
    calls.push([command, ...args]);
    const key = args.join(" ");
    if (key === "--version") return { code: 0, stdout: "codex-cli 0.147.0\n", stderr: "" };
    if (key === "plugin marketplace list --json") {
      return successJson({ marketplaces: [{ name: "openx-codex-taskboard" }] });
    }
    if (key === "plugin list --available --json") {
      return successJson({ installed: [{
        pluginId: "codex-taskboard@openx-codex-taskboard",
        version: "1.0.5",
        installed: true,
        enabled: true,
      }], available: [] });
    }
    if (key === "plugin marketplace upgrade openx-codex-taskboard --json") return successJson({ ok: true });
    if (key === "plugin add codex-taskboard@openx-codex-taskboard --json") return successJson({ ok: true });
    throw new Error(`Unexpected command: ${command} ${key}`);
  };
  await runSetup({
    env: { CODEX_CLI_PATH: "codex" },
    platform: "linux",
    homeDirectory: "/tmp/test-home",
    runner,
    ...postInstallStubs(),
  });
  assert.deepEqual(calls.filter((call) => call.includes("upgrade") || call.includes("add")), [
    ["codex", "plugin", "marketplace", "upgrade", "openx-codex-taskboard", "--json"],
    ["codex", "plugin", "add", "codex-taskboard@openx-codex-taskboard", "--json"],
  ]);
});

test("fallback registration is explicit and preserves an absolute helper path with spaces and Chinese as one argv", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "Taskboard 应用 "));
  t.after(async () => rm(temporaryRoot, { recursive: true, force: true }));
  const appPath = path.join(temporaryRoot, "Codex Taskboard.app");
  const helperDirectory = path.join(appPath, "Contents", "MacOS");
  await mkdir(helperDirectory, { recursive: true });
  const helperPath = path.join(helperDirectory, "codex-taskboard-mcp");
  const nodePath = path.join(helperDirectory, "node");
  await writeFile(helperPath, "#!/bin/sh\nexec \"$CODEX_TASKBOARD_NODE\" adapter.mjs \"$@\"\n");
  await writeFile(nodePath, "signed node fixture\n");
  await chmod(helperPath, 0o755);
  await chmod(nodePath, 0o755);

  const calls = [];
  const runner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "/usr/bin/codesign" && args[0] === "--verify") {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "/usr/bin/codesign" && args[0] === "-dv") {
      return {
        code: 0,
        stdout: "",
        stderr: "flags=0x10000(runtime)\nTeamIdentifier=9Y3KFUUCJG",
      };
    }
    if (command === "/usr/libexec/PlistBuddy") {
      return { code: 0, stdout: "com.openx123.codex-taskboard\n", stderr: "" };
    }
    const key = args.join(" ");
    if (key === "--version") return { code: 0, stdout: "codex-cli 0.147.0\n", stderr: "" };
    if (key === "plugin marketplace list --json") return successJson({ marketplaces: [{ name: "openx-codex-taskboard" }] });
    if (key === "plugin list --available --json") return successJson({ installed: [{
      pluginId: "codex-taskboard@openx-codex-taskboard",
      version: "2.0.0-beta.1",
      installed: true,
      enabled: true,
    }], available: [] });
    if (key === "mcp get codex-taskboard --json") return { code: 1, stdout: "", stderr: "not found" };
    if (args[0] === "mcp" && args[1] === "add") return { code: 0, stdout: "", stderr: "" };
    throw new Error(`Unexpected command: ${command} ${key}`);
  };

  const env = { CODEX_CLI_PATH: "codex", CODEX_TASKBOARD_MCP_HELPER: helperPath };
  const withoutFlag = await runSetup({
    env,
    platform: "darwin",
    homeDirectory: temporaryRoot,
    appCandidates: [appPath],
    runner,
    ...postInstallStubs(),
  });
  assert.equal(withoutFlag.actions.find((action) => action.kind === "mcp-fallback").status, "available");
  assert.equal(calls.some((call) => call[1] === "mcp" && call[2] === "add"), false);

  const withFlag = await runSetup({
    env,
    platform: "darwin",
    homeDirectory: temporaryRoot,
    appCandidates: [appPath],
    runner,
    installMcpFallback: true,
    ...postInstallStubs(),
  });
  assert.equal(withFlag.actions.find((action) => action.kind === "mcp-fallback").status, "installed");
  const addCall = calls.find((call) => call[0] === "codex" && call[1] === "mcp" && call[2] === "add");
  assert.deepEqual(addCall, [
    "codex",
    "mcp",
    "add",
    "codex-taskboard",
    "--",
    helperPath,
    "--stdio",
  ]);
});

test("doctor reports legacy launcher-runtime.json as incompatible diagnostic input without exposing its token", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "Taskboard doctor "));
  t.after(async () => rm(temporaryRoot, { recursive: true, force: true }));
  const legacyPath = path.join(temporaryRoot, "launcher-runtime.json");
  const formalPath = path.join(temporaryRoot, "runtime-descriptor.json");
  const secret = "legacy-secret-must-not-leak";
  await writeFile(legacyPath, JSON.stringify({
    version: 1,
    url: "http://127.0.0.1:47823",
    token: secret,
  }), { mode: 0o600 });
  await chmod(legacyPath, 0o600);

  const runner = async (command, args) => {
    const key = args.join(" ");
    if (key === "--version") return { code: 0, stdout: "codex-cli 0.147.0\n", stderr: "" };
    if (key === "plugin marketplace list --json") return successJson({ marketplaces: [{ name: "openx-codex-taskboard" }] });
    if (key === "plugin list --available --json") return successJson({ installed: [{
      pluginId: "codex-taskboard@openx-codex-taskboard",
      version: "2.0.0-beta.1",
      installed: true,
      enabled: true,
    }], available: [] });
    if (args[0] === "--self-check") return successJson({ helper: "node-adapter", nodeVersion: "22.5.0" });
    throw new Error(`Unexpected command: ${command} ${key}`);
  };
  const report = await runDoctor({
    env: {
      CODEX_CLI_PATH: "codex",
      CODEX_TASKBOARD_DESCRIPTOR_PATH: formalPath,
      CODEX_TASKBOARD_RUNTIME_FILE: legacyPath,
    },
    platform: "linux",
    homeDirectory: temporaryRoot,
    runner,
  });
  const runtimeCheck = report.checks.find((entry) => entry.name === "runtime-descriptor");
  assert.equal(runtimeCheck.status, "fail");
  assert.equal(runtimeCheck.details.legacy.schema, "v1");
  assert.match(runtimeCheck.details.legacy.message, /diagnostic-only/);
  assert.equal(JSON.stringify(report).includes(secret), false);
});

test("taskboard --version is stable for the packaged Homebrew lifecycle", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await taskboardMain(["--version"], {
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  assert.equal(exitCode, 0);
  assert.equal(stdout.text(), "codex-taskboard 2.0.0-beta.1\n");
  assert.equal(stderr.text(), "");
});

test("taskboard ctl delegates to taskctl's strict descriptor v1 contract", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await taskboardMain(["ctl", "project", "list", "--json"], {
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: { CODEX_TASKBOARD_DESCRIPTOR_PATH: "/tmp/Taskboard 数据/runtime-descriptor.json" },
    readRuntimeDescriptor: async () => DESCRIPTOR,
    fetch: async (url, init) => {
      assert.equal(url.toString(), `${DESCRIPTOR.origin}/v1/projects`);
      assert.equal(init.headers.authorization, `Bearer ${DESCRIPTOR.token}`);
      assert.equal(init.headers["x-taskboard-protocol"], "1");
      assert.equal(init.redirect, "manual");
      return new Response(JSON.stringify([{ id: "local" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(stdout.json(), [{ id: "local" }]);
  assert.equal(stderr.text(), "");
});

test("taskboard open uses the strict descriptor bearer and fixed /v1 board route", async () => {
  const stdout = capture();
  const stderr = capture();
  const calls = [];
  const signatureRunner = trustedMacAppRunner();
  const exitCode = await taskboardMain([
    "open",
    "--project",
    "project-alpha",
    "--task",
    "TASK:1",
    "--json",
  ], {
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: { CODEX_TASKBOARD_DESCRIPTOR_PATH: "/tmp/任务 看板/runtime-descriptor.json" },
    platform: "darwin",
    stat: async (filePath) => {
      assert.equal(filePath, "/Applications/Codex Taskboard.app");
      return { isDirectory: () => true };
    },
    readRuntimeDescriptor: async (filePath) => {
      assert.equal(filePath, "/tmp/任务 看板/runtime-descriptor.json");
      return DESCRIPTOR;
    },
    runner: signatureRunner,
    idempotencyKey: () => "open-idempotency-key",
    fetch: async (url, init) => {
      calls.push({ url: url.toString(), init });
      if (url.pathname === "/v1/runtime/snapshot") {
        return new Response(JSON.stringify({ protocolVersion: 1, instanceId: "instance-1", revision: 8 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      assert.equal(url.pathname, "/v1/board/open");
      return new Response(JSON.stringify({ accepted: true, target: { projectId: "project-alpha", taskId: "TASK:1" } }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(stdout.json(), {
    schemaVersion: 1,
    ok: true,
    opened: true,
    companionStarted: false,
    target: { projectId: "project-alpha", taskId: "TASK:1" },
  });
  assert.equal(stderr.text(), "");
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), [
    "/v1/runtime/snapshot",
    "/v1/board/open",
  ]);
  for (const call of calls) {
    assert.equal(call.init.headers.authorization, `Bearer ${DESCRIPTOR.token}`);
    assert.equal(call.init.redirect, "manual");
  }
  assert.equal(calls[1].init.headers["idempotency-key"], "open-idempotency-key");
  assert.deepEqual(JSON.parse(calls[1].init.body), { projectId: "project-alpha", taskId: "TASK:1" });
  assert.equal(stdout.text().includes(DESCRIPTOR.token), false);
});

test("taskboard open starts only an installed macOS companion and waits for its descriptor", async () => {
  const stdout = capture();
  const stderr = capture();
  const launches = [];
  let descriptorReads = 0;
  const exitCode = await taskboardMain(["open", "--json"], {
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    platform: "darwin",
    homeDirectory: "/Users/测试 用户",
    attempts: 2,
    sleep: async () => {},
    readRuntimeDescriptor: async () => {
      descriptorReads += 1;
      if (descriptorReads === 1) {
        const error = new Error("descriptor missing");
        error.code = "DESCRIPTOR_NOT_FOUND";
        throw error;
      }
      return DESCRIPTOR;
    },
    stat: async (filePath) => {
      assert.equal(filePath, "/Applications/Codex Taskboard.app");
      return { isDirectory: () => true };
    },
    runner: trustedMacAppRunner({ launches }),
    idempotencyKey: () => "open-after-launch",
    fetch: async (url) => new Response(JSON.stringify(
      url.pathname === "/v1/runtime/snapshot"
        ? { protocolVersion: 1, instanceId: "instance-2", revision: 1 }
        : { accepted: true, target: {} },
    ), { status: url.pathname === "/v1/runtime/snapshot" ? 200 : 202 }),
  });
  assert.equal(exitCode, 0);
  assert.equal(stdout.json().companionStarted, true);
  assert.equal(stderr.text(), "");
  assert.deepEqual(launches, [["/usr/bin/open", "/Applications/Codex Taskboard.app"]]);
});

test("companion auto-launch rejects same-name apps with invalid signature, bundle, team, or runtime", async () => {
  const cases = [
    {
      name: "signature",
      runnerOptions: { signatureValid: false },
      expected: /failed strict signature verification/,
    },
    {
      name: "bundle",
      runnerOptions: { bundleIdentifier: "com.attacker.codex-taskboard" },
      expected: /bundle identifier com\.attacker\.codex-taskboard/,
    },
    {
      name: "team",
      runnerOptions: { teamIdentifier: "ATTACKER123" },
      expected: /Apple Team ATTACKER123/,
    },
    {
      name: "runtime",
      runnerOptions: { hardenedRuntime: false },
      expected: /hardened runtime/,
    },
  ];

  for (const fixture of cases) {
    const launches = [];
    await assert.rejects(
      () => ensureCompanionDescriptor({
        env: {},
        platform: "darwin",
        homeDirectory: "/Users/test",
        readDescriptor: async () => {
          const error = new Error("descriptor missing");
          error.code = "DESCRIPTOR_NOT_FOUND";
          throw error;
        },
        statImplementation: async () => ({ isDirectory: () => true }),
        runner: trustedMacAppRunner({ ...fixture.runnerOptions, launches }),
        fetchImplementation: async () => assert.fail(`${fixture.name}: fetch must not run`),
      }),
      fixture.expected,
    );
    assert.deepEqual(launches, [], `${fixture.name}: untrusted app must not launch`);
  }
});

test("taskboard open fails closed off macOS when the formal descriptor is missing", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await taskboardMain(["open", "--json"], {
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    platform: "linux",
    homeDirectory: "/tmp/no-taskboard",
    readRuntimeDescriptor: async () => {
      const error = new Error("descriptor missing; start Codex Taskboard first");
      error.code = "DESCRIPTOR_NOT_FOUND";
      throw error;
    },
    runner: async () => assert.fail("non-macOS open must not launch an app"),
    fetch: async () => assert.fail("missing descriptor must not guess or call a port"),
  });
  assert.equal(exitCode, 1);
  assert.equal(stdout.text(), "");
  assert.equal(stderr.json().error.code, "OPEN_FAILED");
  assert.equal(stderr.text().includes("47823"), false);
});
