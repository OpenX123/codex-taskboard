#!/usr/bin/env node

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveCodexExecutable } from "../shared/codex-executable.mjs";

async function loadRuntimeDescriptorModule() {
  const candidates = [
    new URL("../plugins/codex-taskboard/lib/runtime-descriptor.mjs", import.meta.url),
    new URL("../plugin/lib/runtime-descriptor.mjs", import.meta.url),
  ];
  let failure;
  for (const candidate of candidates) {
    try {
      return await import(candidate);
    } catch (error) {
      if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
      failure = error;
    }
  }
  throw failure ?? new Error("Taskboard runtime descriptor module was not found");
}

const {
  defaultRuntimeDescriptorPath,
  publicDescriptor,
  readRuntimeDescriptor,
} = await loadRuntimeDescriptorModule();

export const MARKETPLACE_NAME = "openx-codex-taskboard";
export const MARKETPLACE_SOURCE = "OpenX123/codex-taskboard";
export const PLUGIN_NAME = "codex-taskboard";
export const PLUGIN_SELECTOR = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
export const PLUGIN_VERSION = "2.0.0-beta.1";
export const MCP_SERVER_NAME = "codex-taskboard";
export const MIN_CODEX_CLI_VERSION = "0.147.0";
export const SUPPORTED_CODEX_CLI_RANGE = `>=${MIN_CODEX_CLI_VERSION}`;
export const MAC_APP_BUNDLE_ID = "com.openx123.codex-taskboard";
export const MAC_APP_TEAM_ID = "9Y3KFUUCJG";

export function parseCodexCliVersion(output) {
  const match = String(output).match(
    /(?:^|\s)(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=\s|$)/,
  );
  if (!match) {
    throw new Error(
      `Could not parse Codex CLI version; Codex Taskboard requires ${SUPPORTED_CODEX_CLI_RANGE}`,
    );
  }
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    throw new Error("Codex CLI version contains an unsupported numeric component");
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ?? null,
    version: `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ""}`,
  };
}

function compareVersion(left, right) {
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return left.prerelease.localeCompare(right.prerelease, "en", { numeric: true });
}

const minimumCodexCliVersion = parseCodexCliVersion(MIN_CODEX_CLI_VERSION);

export function assertSupportedCodexCliVersion(output) {
  const parsed = parseCodexCliVersion(output);
  if (compareVersion(parsed, minimumCodexCliVersion) < 0) {
    throw new Error(
      `Codex CLI ${parsed.version} is unsupported; Codex Taskboard requires ${SUPPORTED_CODEX_CLI_RANGE}`,
    );
  }
  return parsed;
}

export function resolveCodexPath({
  env = process.env,
  platform = process.platform,
  homeDirectory = os.homedir(),
} = {}) {
  return resolveCodexExecutable({
    explicit: env.CODEX_CLI_PATH ?? env.CODEX_EXECUTABLE,
    env,
    platform,
    homeDirectory,
  });
}

const sourcePluginRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "plugins",
  "codex-taskboard",
);

export async function runCommand(command, args = [], {
  cwd,
  env = process.env,
  timeoutMs = 20_000,
} = {}) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        signal: controller.signal,
        windowsHide: true,
      });
    } catch (error) {
      finish({ code: null, stdout, stderr, error });
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 1_000_000) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 1_000_000) stderr += chunk;
    });
    child.on("error", (error) => finish({ code: null, stdout, stderr, error }));
    child.on("close", (code, signal) => finish({ code, signal, stdout, stderr }));
  });
}

function parseJsonResult(result, label) {
  if (result?.code !== 0) {
    const message = result?.error?.message || result?.stderr?.trim() || `${label} exited with code ${String(result?.code)}`;
    throw new Error(message);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

function check(name, status, message, details) {
  return { name, status, message, ...(details === undefined ? {} : { details }) };
}

async function isRegularFile(filePath) {
  try {
    return (await lstat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(filePath, statImplementation = lstat) {
  try {
    return (await statImplementation(filePath)).isDirectory();
  } catch {
    return false;
  }
}

export async function findInstalledMacApp({
  homeDirectory = os.homedir(),
  appCandidates,
  statImplementation = lstat,
} = {}) {
  const candidates = appCandidates ?? [
    "/Applications/Codex Taskboard.app",
    path.join(homeDirectory, "Applications", "Codex Taskboard.app"),
  ];
  for (const candidate of candidates) {
    if (await isDirectory(candidate, statImplementation)) return candidate;
  }
  throw new Error("Codex Taskboard.app is not installed in /Applications or ~/Applications");
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function redactSecret(value, secret) {
  const text = String(value);
  return secret && text.includes(secret) ? text.split(secret).join("[REDACTED]") : text;
}

class CompanionProbeError extends Error {
  constructor(message, { retryable = false, cause } = {}) {
    super(message, { cause });
    this.name = "CompanionProbeError";
    this.retryable = retryable;
  }
}

async function probeCompanion({
  descriptorPath,
  platform,
  readDescriptor,
  fetchImplementation,
}) {
  let descriptor;
  try {
    descriptor = await readDescriptor(descriptorPath, { platform });
  } catch (error) {
    if (error?.code === "DESCRIPTOR_NOT_FOUND") {
      throw new CompanionProbeError(error.message, { retryable: true, cause: error });
    }
    throw error;
  }
  let response;
  try {
    response = await fetchImplementation(new URL("/v1/runtime/snapshot", `${descriptor.origin}/`), {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${descriptor.token}`,
        "x-taskboard-protocol": "1",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    throw new CompanionProbeError("Codex Taskboard companion is not reachable", {
      retryable: true,
      cause: error,
    });
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new CompanionProbeError("Codex Taskboard companion returned invalid JSON");
  }
  if (!response.ok) {
    throw new CompanionProbeError(redactSecret(
      payload?.error?.message || `Codex Taskboard companion returned HTTP ${response.status}`,
      descriptor.token,
    ));
  }
  if (payload?.protocolVersion !== 1) {
    throw new CompanionProbeError("Codex Taskboard companion does not support runtime protocol 1");
  }
  return { descriptor, snapshot: payload };
}

export async function ensureCompanionDescriptor({
  env = process.env,
  platform = process.platform,
  homeDirectory = os.homedir(),
  runner = runCommand,
  fetchImplementation = globalThis.fetch,
  readDescriptor = readRuntimeDescriptor,
  statImplementation = lstat,
  sleep = delay,
  attempts = 40,
  intervalMs = 250,
  appCandidates,
} = {}) {
  if (typeof fetchImplementation !== "function") throw new Error("fetch is unavailable");
  const descriptorPath = defaultRuntimeDescriptorPath({ env, platform, homeDirectory });
  let verifiedAppPath = null;
  if (platform === "darwin") {
    verifiedAppPath = await findInstalledMacApp({
      homeDirectory,
      appCandidates,
      statImplementation,
    });
    await verifyInstalledMacApp(verifiedAppPath, { env, runner });
  }
  try {
    const current = await probeCompanion({ descriptorPath, platform, readDescriptor, fetchImplementation });
    return {
      ok: true,
      started: false,
      appPath: verifiedAppPath,
      descriptor: current.descriptor,
      snapshot: {
        protocolVersion: current.snapshot.protocolVersion,
        instanceId: current.snapshot.instanceId ?? null,
        revision: current.snapshot.revision ?? null,
      },
    };
  } catch (error) {
    if (!(error instanceof CompanionProbeError) || !error.retryable) throw error;
    if (platform !== "darwin") throw error;
  }

  const appPath = verifiedAppPath;
  const launched = await runner("/usr/bin/open", [appPath], { env });
  if (launched.code !== 0) {
    throw new Error(launched.error?.message || launched.stderr?.trim() || "Could not start Codex Taskboard.app");
  }

  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(intervalMs);
    try {
      const current = await probeCompanion({ descriptorPath, platform, readDescriptor, fetchImplementation });
      return {
        ok: true,
        started: true,
        appPath,
        descriptor: current.descriptor,
        snapshot: {
          protocolVersion: current.snapshot.protocolVersion,
          instanceId: current.snapshot.instanceId ?? null,
          revision: current.snapshot.revision ?? null,
        },
      };
    } catch (error) {
      lastError = error;
      if (!(error instanceof CompanionProbeError) || !error.retryable) throw error;
    }
  }
  throw new Error(`Codex Taskboard.app started but its owner-only runtime descriptor did not become ready: ${lastError?.message ?? "timeout"}`);
}

export async function ensureCompanionRunning(options = {}) {
  const result = await ensureCompanionDescriptor(options);
  return { ...result, descriptor: publicDescriptor(result.descriptor) };
}

function legacyRuntimeDescriptorPath({ env, platform, homeDirectory }) {
  if (env.CODEX_TASKBOARD_RUNTIME_FILE) return path.resolve(env.CODEX_TASKBOARD_RUNTIME_FILE);
  if (platform === "darwin") {
    return path.join(homeDirectory, "Library/Application Support/Codex Taskboard/launcher-runtime.json");
  }
  if (platform === "win32" && env.APPDATA) {
    return path.join(env.APPDATA, "Codex Taskboard", "launcher-runtime.json");
  }
  return path.join(env.XDG_DATA_HOME || path.join(homeDirectory, ".local", "share"), "Codex Taskboard", "launcher-runtime.json");
}

function binaryKind(header) {
  if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) return "pe";
  if (header.length >= 4 && header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return "elf";
  if (header.length >= 4) {
    const magic = header.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(magic)) {
      return "mach-o";
    }
  }
  return "text";
}

async function macSignatureValid(filePath, runner) {
  const result = await runner("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", filePath]);
  return result.code === 0;
}

export async function verifyInstalledMacApp(appPath, {
  env = process.env,
  runner = runCommand,
} = {}) {
  if (!(await macSignatureValid(appPath, runner))) {
    throw new Error("Installed Codex Taskboard.app failed strict signature verification");
  }

  const signing = await runner("/usr/bin/codesign", ["-dv", "--verbose=4", appPath], { env });
  if (signing.code !== 0) {
    throw new Error(signing.error?.message || signing.stderr?.trim() || "Could not inspect the installed App signature");
  }
  const signingDetails = `${signing.stdout ?? ""}\n${signing.stderr ?? ""}`;
  const teamIdentifier = signingDetails.match(/^TeamIdentifier=([^\r\n]+)$/m)?.[1]?.trim() ?? null;
  if (teamIdentifier !== MAC_APP_TEAM_ID) {
    throw new Error(
      `Installed Codex Taskboard.app has Apple Team ${teamIdentifier ?? "unknown"}; expected ${MAC_APP_TEAM_ID}`,
    );
  }
  const flags = signingDetails.match(/^flags=([^\r\n]+)$/m)?.[1] ?? "";
  if (!/\bruntime\b/.test(flags)) {
    throw new Error("Installed Codex Taskboard.app is not signed with the hardened runtime option");
  }

  const infoPath = path.join(appPath, "Contents", "Info.plist");
  const bundle = await runner(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleIdentifier", infoPath],
    { env },
  );
  if (bundle.code !== 0) {
    throw new Error(bundle.error?.message || bundle.stderr?.trim() || "Could not inspect the installed App bundle identifier");
  }
  const bundleIdentifier = bundle.stdout.trim();
  if (bundleIdentifier !== MAC_APP_BUNDLE_ID) {
    throw new Error(
      `Installed Codex Taskboard.app has bundle identifier ${bundleIdentifier || "unknown"}; expected ${MAC_APP_BUNDLE_ID}`,
    );
  }

  return {
    appPath,
    bundleIdentifier,
    teamIdentifier,
    hardenedRuntime: true,
  };
}

function enclosingMacApp(filePath) {
  const parsed = path.parse(filePath);
  const parts = filePath.slice(parsed.root.length).split(path.sep);
  const appIndex = parts.findIndex((part) => part.toLowerCase().endsWith(".app"));
  if (appIndex === -1) return null;
  return path.join(parsed.root, ...parts.slice(0, appIndex + 1));
}

async function windowsSignatureValid(filePath, runner, env) {
  const powershell = env.SystemRoot
    ? path.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  const result = await runner(powershell, [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "(Get-AuthenticodeSignature -LiteralPath $args[0]).Status",
    filePath,
  ]);
  return result.code === 0 && result.stdout.trim().toLowerCase() === "valid";
}

export function bundledHelperCandidates({
  env = process.env,
  platform = process.platform,
  homeDirectory = os.homedir(),
} = {}) {
  const candidates = [];
  if (env.CODEX_TASKBOARD_MCP_HELPER && path.isAbsolute(env.CODEX_TASKBOARD_MCP_HELPER)) {
    candidates.push(path.normalize(env.CODEX_TASKBOARD_MCP_HELPER));
  }
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Codex Taskboard.app/Contents/MacOS/codex-taskboard-mcp",
      path.join(homeDirectory, "Applications/Codex Taskboard.app/Contents/MacOS/codex-taskboard-mcp"),
    );
  } else if (platform === "win32" && env.LOCALAPPDATA) {
    candidates.push(
      path.join(env.LOCALAPPDATA, "Programs", "Codex Taskboard", "codex-taskboard-mcp.exe"),
      path.join(env.LOCALAPPDATA, "Codex Taskboard", "codex-taskboard-mcp.exe"),
    );
  }
  return [...new Set(candidates)];
}

export async function classifyBundledHelper(filePath, {
  env = process.env,
  platform = process.platform,
  runner = runCommand,
} = {}) {
  if (!(await isRegularFile(filePath))) return null;
  const handle = await open(filePath, constants.O_RDONLY);
  let header;
  try {
    header = Buffer.alloc(512);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    header = header.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  const kind = binaryKind(header);
  if (kind !== "text") {
    const signatureValid = platform === "darwin"
      ? await macSignatureValid(filePath, runner)
      : platform === "win32"
        ? await windowsSignatureValid(filePath, runner, env)
        : false;
    return {
      path: filePath,
      kind: signatureValid ? "native-signed" : "native-unverified",
      executableKind: kind,
      registrationAllowed: signatureValid,
      message: signatureValid
        ? "native signed helper"
        : "native helper present, but its platform signature was not verified",
    };
  }

  const text = header.toString("utf8");
  if (!text.startsWith("#!") || !/node|CODEX_TASKBOARD_NODE/i.test(text)) {
    return {
      path: filePath,
      kind: "wrapper-unverified",
      executableKind: "text",
      registrationAllowed: false,
      message: "text launcher present, but it is not a recognized bundled-Node wrapper",
    };
  }
  const nodePath = path.join(path.dirname(filePath), platform === "win32" ? "node.exe" : "node");
  const nodePresent = await isRegularFile(nodePath);
  const nodeSigned = nodePresent && (
    platform === "darwin"
      ? await macSignatureValid(nodePath, runner)
      : platform === "win32"
        ? await windowsSignatureValid(nodePath, runner, env)
        : false
  );
  const appPath = platform === "darwin" ? enclosingMacApp(filePath) : null;
  const appSigned = platform !== "darwin" || (appPath && await macSignatureValid(appPath, runner));
  const trustedWrapper = nodeSigned && appSigned;
  return {
    path: filePath,
    kind: trustedWrapper ? "wrapper-signed-node" : "wrapper-unverified",
    executableKind: "text",
    nodePath: nodePresent ? nodePath : null,
    appPath,
    registrationAllowed: trustedWrapper,
    message: trustedWrapper
      ? "wrapper using the signed Desktop bundled Node in a verified App bundle (not a native helper)"
      : "wrapper present, but its bundled Node and App bundle signatures were not both verified",
  };
}

export async function discoverBundledHelper(options = {}) {
  for (const candidate of bundledHelperCandidates(options)) {
    const classification = await classifyBundledHelper(candidate, options);
    if (classification) return classification;
  }
  return null;
}

function installedPlugin(payload) {
  const entries = [...(payload?.installed ?? []), ...(payload?.available ?? [])];
  return entries.find((entry) => entry.pluginId === PLUGIN_SELECTOR)
    ?? entries.find((entry) => entry.name === PLUGIN_NAME && entry.marketplaceName === MARKETPLACE_NAME)
    ?? null;
}

function installedMarketplace(payload) {
  return (payload?.marketplaces ?? []).find((entry) => entry.name === MARKETPLACE_NAME) ?? null;
}

export function marketplaceSourceMatches(entry) {
  const source = entry?.marketplaceSource?.source;
  if (typeof source !== "string" || !source.trim()) return null;
  const normalized = source.toLowerCase().replace(/\\/g, "/").replace(/\.git$/, "");
  return normalized.includes("openx123/codex-taskboard");
}

function registeredFallback(payload, helperPath) {
  const transport = payload?.transport ?? payload;
  return transport?.type === "stdio"
    && path.resolve(transport.command ?? "") === path.resolve(helperPath)
    && Array.isArray(transport.args)
    && transport.args.includes("--stdio");
}

async function runLauncher(filePath, runner, env, platform) {
  if (platform === "win32" && filePath.toLowerCase().endsWith(".cmd")) {
    return runner(env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "call", filePath, "--self-check"], { env });
  }
  return runner(filePath, ["--self-check"], { env });
}

export async function inspectRelativePluginLauncher(pluginRoot, {
  env = process.env,
  platform = process.platform,
  runner = runCommand,
} = {}) {
  const launcherPath = path.join(path.resolve(pluginRoot), "bin", "taskboard-mcp");
  if (!(await isRegularFile(launcherPath))) {
    return { ok: false, launcherPath, message: "relative plugin launcher was not found" };
  }
  const result = await runLauncher(launcherPath, runner, env, platform);
  if (result.code !== 0) {
    return {
      ok: false,
      launcherPath,
      message: result.stderr?.trim() || result.error?.message || `launcher exited with code ${String(result.code)}`,
    };
  }
  try {
    const selfCheck = JSON.parse(result.stdout);
    return { ok: true, launcherPath, selfCheck };
  } catch {
    return { ok: false, launcherPath, message: "relative plugin launcher returned invalid self-check JSON" };
  }
}

export async function runDoctor({
  env = process.env,
  platform = process.platform,
  homeDirectory = os.homedir(),
  runner = runCommand,
  fetchImplementation = globalThis.fetch,
  readDescriptor = readRuntimeDescriptor,
  pluginRoot = sourcePluginRoot,
  statImplementation = lstat,
  appCandidates,
} = {}) {
  const checks = [];
  const codexPath = resolveCodexPath({ env, platform, homeDirectory });

  if (platform === "darwin") {
    try {
      const appPath = await findInstalledMacApp({
        homeDirectory,
        appCandidates,
        statImplementation,
      });
      const identity = await verifyInstalledMacApp(appPath, { env, runner });
      checks.push(check(
        "desktop-signature",
        "pass",
        `installed App is signed by ${identity.teamIdentifier} with hardened runtime`,
        identity,
      ));
    } catch (error) {
      checks.push(check("desktop-signature", "fail", error.message));
    }
  }

  const version = await runner(codexPath, ["--version"], { env });
  let codexCompatible = false;
  if (version.code === 0) {
    try {
      const parsedVersion = assertSupportedCodexCliVersion(version.stdout);
      codexCompatible = true;
      checks.push(check(
        "codex",
        "pass",
        `Codex CLI ${parsedVersion.version} is supported (${SUPPORTED_CODEX_CLI_RANGE})`,
      ));
    } catch (error) {
      checks.push(check("codex", "fail", error.message));
    }
  } else {
    checks.push(check("codex", "fail", "Codex CLI is unavailable", version.error?.message || version.stderr?.trim()));
  }

  let plugin = null;
  if (codexCompatible) {
    try {
      const marketplaces = parseJsonResult(
        await runner(codexPath, ["plugin", "marketplace", "list", "--json"], { env }),
        "codex plugin marketplace list",
      );
      const marketplace = installedMarketplace(marketplaces);
      const marketplaceMatches = marketplaceSourceMatches(marketplace);
      checks.push(marketplace && marketplaceMatches !== false
        ? check("marketplace", "pass", `${MARKETPLACE_NAME} is configured`)
        : marketplace
          ? check("marketplace", "fail", `${MARKETPLACE_NAME} points to an unexpected source`)
        : check("marketplace", "fail", `${MARKETPLACE_NAME} is not configured; run taskboard setup`));

      const plugins = parseJsonResult(
        await runner(codexPath, ["plugin", "list", "--available", "--json"], { env }),
        "codex plugin list",
      );
      plugin = installedPlugin(plugins);
      if (plugin?.installed && plugin?.enabled && plugin.version === PLUGIN_VERSION) {
        checks.push(check("plugin", "pass", `${PLUGIN_SELECTOR} ${PLUGIN_VERSION} is installed and enabled`));
      } else if (plugin?.installed) {
        checks.push(check("plugin", "fail", `${PLUGIN_SELECTOR} is installed but not ready`, {
          version: plugin.version ?? null,
          enabled: plugin.enabled === true,
          expectedVersion: PLUGIN_VERSION,
        }));
      } else {
        checks.push(check("plugin", "fail", `${PLUGIN_SELECTOR} is not installed; run taskboard setup`));
      }
    } catch (error) {
      checks.push(check("plugin", "fail", "Codex plugin state could not be inspected", error.message));
    }
  }

  const effectivePluginRoot = plugin?.source?.path ? path.resolve(plugin.source.path) : pluginRoot;
  const launcher = await inspectRelativePluginLauncher(effectivePluginRoot, { env, platform, runner });
  if (launcher.ok) {
    checks.push(check("plugin-launcher", "pass", `relative plugin launcher works with Node ${launcher.selfCheck.nodeVersion ?? "unknown"}`, {
      launcherPath: launcher.launcherPath,
      helper: launcher.selfCheck.helper ?? null,
    }));
  } else {
    checks.push(check("plugin-launcher", "fail", "relative plugin launcher is incompatible", {
      launcherPath: launcher.launcherPath,
      message: launcher.message,
    }));
  }

  let descriptorPath = null;
  let descriptor = null;
  try {
    descriptorPath = defaultRuntimeDescriptorPath({ env, platform, homeDirectory });
    descriptor = await readDescriptor(descriptorPath, { platform });
    checks.push(check("runtime-descriptor", "pass", "owner-only schemaVersion 2 descriptor is compatible", {
      path: descriptorPath,
      descriptor: publicDescriptor(descriptor),
    }));
  } catch (error) {
    const legacyPath = legacyRuntimeDescriptorPath({ env, platform, homeDirectory });
    let legacy = null;
    if (await isRegularFile(legacyPath)) {
      try {
        const legacyPayload = JSON.parse(await readFile(legacyPath, "utf8"));
        legacy = {
          path: legacyPath,
          schema: legacyPayload?.version === 1 && typeof legacyPayload?.url === "string" ? "v1" : "unknown",
          message: "legacy launcher-runtime.json is diagnostic-only and is never used as an authentication source",
        };
      } catch {
        legacy = { path: legacyPath, schema: "unreadable", message: "legacy launcher-runtime.json is not valid JSON" };
      }
    }
    checks.push(check("runtime-descriptor", "fail", error.message, {
      path: descriptorPath,
      code: error.code ?? "DESCRIPTOR_ERROR",
      ...(legacy ? { legacy } : {}),
    }));
  }

  if (descriptor && typeof fetchImplementation === "function") {
    try {
      const response = await fetchImplementation(new URL("/v1/runtime/snapshot", `${descriptor.origin}/`), {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${descriptor.token}`,
          "x-taskboard-protocol": "1",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(redactSecret(payload?.error?.message || `HTTP ${response.status}`, descriptor.token));
      }
      if (payload?.protocolVersion !== 1) throw new Error("runtime snapshot did not report protocolVersion 1");
      checks.push(check("runtime-api", "pass", "authenticated /v1/runtime/snapshot is reachable", {
        instanceId: payload.instanceId ?? null,
        revision: payload.revision ?? null,
      }));
    } catch (error) {
      checks.push(check(
        "runtime-api",
        "fail",
        "authenticated runtime API check failed",
        redactSecret(error.message, descriptor.token),
      ));
    }
  } else {
    checks.push(check("runtime-api", "fail", "runtime API check skipped because the descriptor is unavailable"));
  }

  if (env.CODEX_TASKBOARD_MCP_HELPER && !path.isAbsolute(env.CODEX_TASKBOARD_MCP_HELPER)) {
    checks.push(check(
      "bundled-helper-override",
      "warn",
      "CODEX_TASKBOARD_MCP_HELPER must be absolute and the relative override was ignored",
    ));
  }
  const helper = await discoverBundledHelper({ env, platform, homeDirectory, runner });
  if (helper) {
    checks.push(check(
      "bundled-helper",
      helper.registrationAllowed ? "pass" : "warn",
      helper.message,
      { path: helper.path, kind: helper.kind, nodePath: helper.nodePath ?? null, appPath: helper.appPath ?? null },
    ));
  } else {
    checks.push(check("bundled-helper", "warn", "no App-bundled absolute MCP helper was found"));
  }

  if (codexCompatible && helper?.registrationAllowed) {
    const registered = await runner(codexPath, ["mcp", "get", MCP_SERVER_NAME, "--json"], { env });
    if (registered.code === 0) {
      try {
        const payload = JSON.parse(registered.stdout);
        checks.push(registeredFallback(payload, helper.path)
          ? check("mcp-fallback", "pass", "absolute signed-helper fallback is registered", helper.path)
          : check("mcp-fallback", "warn", "an MCP entry with this name exists but does not match the discovered helper"));
      } catch {
        checks.push(check("mcp-fallback", "warn", "registered MCP fallback returned invalid JSON"));
      }
    } else {
      checks.push(check("mcp-fallback", "warn", "absolute helper is available but not registered", {
        command: [codexPath, "mcp", "add", MCP_SERVER_NAME, "--", helper.path, "--stdio"],
      }));
    }
  } else if (!helper?.registrationAllowed) {
    checks.push(check("mcp-fallback", "warn", "fallback registration is unavailable until a signed native helper or signed-Node wrapper is installed"));
  }

  return {
    schemaVersion: 1,
    ok: !checks.some((entry) => entry.status === "fail"),
    pluginVersion: PLUGIN_VERSION,
    checks,
    restartRequired: true,
    message: "Restart Codex after installing or changing the plugin or MCP fallback.",
  };
}

export function formatDoctorReport(report) {
  const lines = [report.ok ? "Codex Taskboard doctor: ready" : "Codex Taskboard doctor: attention required"];
  for (const entry of report.checks) {
    const mark = entry.status === "pass" ? "PASS" : entry.status === "warn" ? "WARN" : "FAIL";
    lines.push(`[${mark}] ${entry.name}: ${entry.message}`);
    if (entry.details?.command) lines.push(`       ${entry.details.command.map(quoteArg).join(" ")}`);
  }
  lines.push("Restart Codex after installation or configuration changes.");
  return `${lines.join("\n")}\n`;
}

export function quoteArg(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:@=-]+$/.test(text) ? text : JSON.stringify(text);
}

export async function main(argv = process.argv.slice(2), overrides = {}) {
  const json = argv.includes("--json");
  const unknown = argv.filter((arg) => arg !== "--json");
  if (unknown.length > 0) {
    const message = `Unknown doctor option: ${unknown[0]}`;
    (overrides.stderr ?? process.stderr).write(json
      ? `${JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "DOCTOR_USAGE", message } }, null, 2)}\n`
      : `${message}\n`);
    return 2;
  }
  try {
    const report = await runDoctor(overrides);
    (overrides.stdout ?? process.stdout).write(json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    (overrides.stderr ?? process.stderr).write(json
      ? `${JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "DOCTOR_FAILED", message } }, null, 2)}\n`
      : `taskboard doctor failed: ${message}\n`);
    return 1;
  }
}

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entrypoint === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
