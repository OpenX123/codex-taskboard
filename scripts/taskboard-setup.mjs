#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MARKETPLACE_NAME,
  MARKETPLACE_SOURCE,
  MCP_SERVER_NAME,
  PLUGIN_NAME,
  PLUGIN_SELECTOR,
  PLUGIN_VERSION,
  assertSupportedCodexCliVersion,
  discoverBundledHelper,
  ensureCompanionRunning,
  findInstalledMacApp,
  inspectRelativePluginLauncher,
  marketplaceSourceMatches,
  quoteArg,
  resolveCodexPath,
  runDoctor,
  runCommand,
  verifyInstalledMacApp,
} from "./taskboard-doctor.mjs";

function parseJson(result, label) {
  if (result?.code !== 0) {
    throw new Error(result?.error?.message || result?.stderr?.trim() || `${label} exited with code ${String(result?.code)}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

function commandAction(kind, args, status, message) {
  return { kind, command: args, status, message };
}

function findMarketplace(payload) {
  return (payload?.marketplaces ?? []).find((entry) => entry.name === MARKETPLACE_NAME) ?? null;
}

function findPlugin(payload) {
  return [...(payload?.installed ?? []), ...(payload?.available ?? [])].find(
    (entry) => entry.pluginId === PLUGIN_SELECTOR
      || (entry.name === PLUGIN_NAME && entry.marketplaceName === MARKETPLACE_NAME),
  ) ?? null;
}

function mcpMatches(payload, helperPath) {
  const transport = payload?.transport ?? payload;
  return transport?.type === "stdio"
    && path.resolve(transport.command ?? "") === path.resolve(helperPath)
    && Array.isArray(transport.args)
    && transport.args.includes("--stdio");
}

async function runRequired(runner, command, args, options) {
  const result = await runner(command, args, options);
  if (result.code !== 0) {
    throw new Error(result.error?.message || result.stderr?.trim() || `${command} ${args.join(" ")} failed`);
  }
  return result;
}

export function parseSetupArgs(argv) {
  const allowed = new Set(["--json", "--dry-run", "--install-mcp-fallback"]);
  for (const argument of argv) {
    if (!allowed.has(argument)) throw new Error(`Unknown setup option: ${argument}`);
  }
  return {
    json: argv.includes("--json"),
    dryRun: argv.includes("--dry-run"),
    installMcpFallback: argv.includes("--install-mcp-fallback"),
  };
}

export async function runSetup({
  env = process.env,
  platform = process.platform,
  homeDirectory,
  runner = runCommand,
  dryRun = false,
  installMcpFallback = false,
  ensureCompanion = ensureCompanionRunning,
  doctor = runDoctor,
  appCandidates,
  statImplementation,
} = {}) {
  const codexPath = resolveCodexPath({ env, platform, homeDirectory });
  const actions = [];

  if (platform === "darwin" && !dryRun) {
    const appPath = await findInstalledMacApp({
      homeDirectory,
      appCandidates,
      statImplementation,
    });
    await verifyInstalledMacApp(appPath, { env, runner });
  }

  const version = await runner(codexPath, ["--version"], { env });
  if (version.code !== 0) {
    throw new Error("Codex CLI is unavailable. Install or update Codex Desktop, then run taskboard setup again.");
  }
  assertSupportedCodexCliVersion(version.stdout);

  let marketplacePayload = parseJson(
    await runner(codexPath, ["plugin", "marketplace", "list", "--json"], { env }),
    "codex plugin marketplace list",
  );
  let marketplace = findMarketplace(marketplacePayload);
  if (marketplaceSourceMatches(marketplace) === false) {
    throw new Error(
      `${MARKETPLACE_NAME} is already configured from an unexpected source. Refusing to install over that name.`,
    );
  }
  if (!marketplace) {
    const args = ["plugin", "marketplace", "add", MARKETPLACE_SOURCE, "--json"];
    if (!dryRun) await runRequired(runner, codexPath, args, { env });
    actions.push(commandAction("marketplace", [codexPath, ...args], dryRun ? "planned" : "installed", `${MARKETPLACE_NAME} marketplace`));
  } else {
    actions.push(commandAction("marketplace", null, "unchanged", `${MARKETPLACE_NAME} marketplace is already configured`));
  }

  let pluginPayload = parseJson(
    await runner(codexPath, ["plugin", "list", "--available", "--json"], { env }),
    "codex plugin list",
  );
  let plugin = findPlugin(pluginPayload);
  const pluginReady = plugin?.installed === true && plugin?.enabled === true && plugin.version === PLUGIN_VERSION;
  if (!pluginReady) {
    if (marketplace && plugin && plugin.version !== PLUGIN_VERSION) {
      const upgradeArgs = ["plugin", "marketplace", "upgrade", MARKETPLACE_NAME, "--json"];
      if (!dryRun) await runRequired(runner, codexPath, upgradeArgs, { env });
      actions.push(commandAction("marketplace-upgrade", [codexPath, ...upgradeArgs], dryRun ? "planned" : "updated", `refresh ${MARKETPLACE_NAME}`));
    }
    const args = ["plugin", "add", PLUGIN_SELECTOR, "--json"];
    if (!dryRun) await runRequired(runner, codexPath, args, { env });
    actions.push(commandAction("plugin", [codexPath, ...args], dryRun ? "planned" : "installed", `${PLUGIN_SELECTOR} ${PLUGIN_VERSION}`));
  } else {
    actions.push(commandAction("plugin", null, "unchanged", `${PLUGIN_SELECTOR} ${PLUGIN_VERSION} is already installed and enabled`));
  }

  const launcher = plugin?.source?.path
    ? await inspectRelativePluginLauncher(plugin.source.path, { env, platform, runner })
    : null;
  const helper = await discoverBundledHelper({ env, platform, homeDirectory, runner });
  if (helper?.registrationAllowed) {
    const fallbackCommand = [codexPath, "mcp", "add", MCP_SERVER_NAME, "--", helper.path, "--stdio"];
    if (!installMcpFallback && launcher?.ok) {
      actions.push(commandAction(
        "mcp-fallback",
        null,
        "not-needed",
        "relative plugin launcher passed self-check; no global fallback was registered",
      ));
    } else if (!installMcpFallback) {
      actions.push(commandAction(
        "mcp-fallback",
        fallbackCommand,
        "available",
        `${helper.message}; use --install-mcp-fallback only if the relative plugin launcher is incompatible`,
      ));
    } else {
      const current = await runner(codexPath, ["mcp", "get", MCP_SERVER_NAME, "--json"], { env });
      if (current.code === 0) {
        const payload = parseJson(current, "codex mcp get");
        if (!mcpMatches(payload, helper.path)) {
          throw new Error(
            `${MCP_SERVER_NAME} is already registered with different settings. Refusing to overwrite it automatically.`,
          );
        }
        actions.push(commandAction("mcp-fallback", null, "unchanged", "absolute signed-helper fallback is already registered"));
      } else {
        if (!dryRun) await runRequired(runner, codexPath, fallbackCommand.slice(1), { env });
        actions.push(commandAction(
          "mcp-fallback",
          fallbackCommand,
          dryRun ? "planned" : "installed",
          helper.message,
        ));
      }
    }
  } else if (installMcpFallback) {
    throw new Error(
      "No signed native helper or wrapper using the signed Desktop bundled Node was found; fallback was not registered.",
    );
  } else if (launcher?.ok) {
    actions.push(commandAction(
      "mcp-fallback",
      null,
      "not-needed",
      "relative plugin launcher passed self-check; no global fallback was registered",
    ));
  } else {
    actions.push(commandAction(
      "mcp-fallback",
      null,
      "unavailable",
      helper?.message ?? "no App-bundled absolute MCP helper was found; the plugin relative launcher remains the default",
    ));
  }

  let companion = null;
  let doctorReport = null;
  let postInstallError = null;
  if (!dryRun) {
    try {
      companion = await ensureCompanion({ env, platform, homeDirectory, runner });
      actions.push(commandAction(
        "companion",
        null,
        companion.started ? "started" : "ready",
        companion.started ? "Codex Taskboard.app was started and became ready" : "Codex Taskboard companion is ready",
      ));
    } catch (error) {
      postInstallError = error instanceof Error ? error.message : String(error);
      actions.push(commandAction("companion", null, "failed", postInstallError));
    }
    try {
      doctorReport = await doctor({ env, platform, homeDirectory, runner });
      actions.push(commandAction(
        "doctor",
        null,
        doctorReport.ok ? "passed" : "failed",
        doctorReport.ok ? "post-install doctor passed" : "post-install doctor found blocking checks",
      ));
      if (!doctorReport.ok && !postInstallError) postInstallError = "post-install doctor found blocking checks";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      postInstallError ??= message;
      actions.push(commandAction("doctor", null, "failed", message));
    }
  }

  return {
    schemaVersion: 1,
    ok: dryRun || postInstallError === null,
    dryRun,
    pluginVersion: PLUGIN_VERSION,
    actions,
    companion,
    doctor: doctorReport,
    ...(postInstallError === null ? {} : { postInstallError }),
    restartRequired: !dryRun,
    message: dryRun
      ? "No changes were made. Run setup without --dry-run, then restart Codex Desktop."
      : postInstallError
        ? "Plugin configuration finished, but companion or doctor verification failed. Review the report, then restart Codex Desktop after resolving it."
        : "Companion and doctor verification passed. Restart Codex Desktop now so it reloads the plugin and MCP server.",
  };
}

export function formatSetupReport(report) {
  const lines = [
    report.dryRun
      ? "Codex Taskboard setup plan"
      : report.ok
        ? "Codex Taskboard setup complete"
        : "Codex Taskboard setup needs attention",
  ];
  for (const action of report.actions) {
    lines.push(`- ${action.kind}: ${action.status} — ${action.message}`);
    if (action.command && ["available", "planned"].includes(action.status)) {
      lines.push(`  ${action.command.map(quoteArg).join(" ")}`);
    }
  }
  if (report.doctor) {
    for (const entry of report.doctor.checks ?? []) {
      if (entry.status === "pass") continue;
      lines.push(`  doctor ${entry.status}: ${entry.name} — ${entry.message}`);
    }
  }
  lines.push(report.message);
  return `${lines.join("\n")}\n`;
}

export async function main(argv = process.argv.slice(2), overrides = {}) {
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;
  const jsonRequested = argv.includes("--json");
  let options;
  try {
    options = parseSetupArgs(argv);
    const report = await runSetup({ ...overrides, ...options });
    stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatSetupReport(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const payload = { schemaVersion: 1, ok: false, error: { code: "SETUP_FAILED", message } };
    stderr.write(options?.json || jsonRequested ? `${JSON.stringify(payload, null, 2)}\n` : `taskboard setup failed: ${message}\n`);
    return 1;
  }
}

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entrypoint === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
