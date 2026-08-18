import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const mainSource = await readFile(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
const buildSource = await readFile(new URL("../src-tauri/build.rs", import.meta.url), "utf8");
const companionSource = await readFile(
  new URL("../src-tauri/src/companion.rs", import.meta.url),
  "utf8",
);
const prepareSource = await readFile(
  new URL("../scripts/prepare-tauri-app.mjs", import.meta.url),
  "utf8",
);
const cargoManifest = await readFile(
  new URL("../src-tauri/Cargo.toml", import.meta.url),
  "utf8",
);
const tauriConfig = JSON.parse(
  await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);
const windowsConfig = JSON.parse(
  await readFile(new URL("../src-tauri/tauri.windows.conf.json", import.meta.url), "utf8"),
);
const releaseConfig = JSON.parse(
  await readFile(new URL("../src-tauri/release.json", import.meta.url), "utf8"),
);
const windowsGate = await readFile(
  new URL("../src-tauri/WINDOWS-BETA.md", import.meta.url),
  "utf8",
);
const mcpHelperSource = await readFile(
  new URL("../src-tauri/helpers/codex-taskboard-mcp", import.meta.url),
  "utf8",
);
const taskboardHelperSource = await readFile(
  new URL("../src-tauri/helpers/taskboard", import.meta.url),
  "utf8",
);
const preflightSource = await readFile(
  new URL("../scripts/preflight-macos-app.mjs", import.meta.url),
  "utf8",
);
const signMacosSource = await readFile(
  new URL("../scripts/sign-macos-app.mjs", import.meta.url),
  "utf8",
);
const verifyMacosSource = await readFile(
  new URL("../scripts/verify-macos-release.mjs", import.meta.url),
  "utf8",
);
const packagedTaskctlVerifierSource = await readFile(
  new URL("../scripts/verify-packaged-taskctl.mjs", import.meta.url),
  "utf8",
);
const defaultCapability = JSON.parse(
  await readFile(new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8"),
);
const webMainSource = await readFile(new URL("../web/src/main.tsx", import.meta.url), "utf8");

test("the beta companion has OpenX123 identity and trusts only its fork updater", () => {
  assert.equal(tauriConfig.version, "2.0.0-beta.1");
  assert.equal(tauriConfig.identifier, "com.openx123.codex-taskboard");
  assert.match(cargoManifest, /version = "2\.0\.0-beta\.1"/);
  assert.equal(tauriConfig.bundle.createUpdaterArtifacts, true);
  assert.equal(
    tauriConfig.plugins.updater.endpoints[0],
    "https://raw.githubusercontent.com/OpenX123/homebrew-tap/main/updater/codex-taskboard-beta.json",
  );
  assert.match(tauriConfig.plugins.updater.pubkey, /^dW50cnVzdGVk/);
  assert.equal(releaseConfig.appleTeamId, "9Y3KFUUCJG");
  assert.equal(releaseConfig.nodeTeamId, "HX7739G8FX");
  assert.equal(releaseConfig.updater.enabled, true);
  assert.equal(releaseConfig.updater.endpoint, tauriConfig.plugins.updater.endpoints[0]);
  assert.equal(releaseConfig.updater.privateKeyEnv, "TAURI_SIGNING_PRIVATE_KEY");
  assert.doesNotMatch(JSON.stringify(tauriConfig), /chuspeeism|23917A2697E5CC9D/);
});

test("the production entry compiles only the companion and bundles no injection path", () => {
  assert.match(mainSource, /#\[cfg\(any\(\)\)\]\s*mod legacy_launcher/);
  assert.match(mainSource, /fn main\(\) \{\s*companion::run\(\);\s*\}/);
  assert.match(prepareSource, /server/);
  assert.match(prepareSource, /dist["'], "web/);
  assert.match(
    prepareSource,
    /plugins["'], "codex-taskboard"\),[\s\S]*?appResources, "plugins", "codex-taskboard"/,
  );
  assert.match(prepareSource, /taskboard-setup\.mjs/);
  assert.match(prepareSource, /taskboard-doctor\.mjs/);
  assert.match(prepareSource, /taskboard-import-dashi\.mjs/);
  assert.match(prepareSource, /Legacy launcher script must not be bundled/);
});

test("the companion creates a resizable persisted window with tray and shortcut controls", () => {
  assert.match(companionSource, /const DEFAULT_WIDTH: u32 = 720/);
  assert.match(companionSource, /const DEFAULT_HEIGHT: u32 = 760/);
  assert.match(companionSource, /WebviewWindowBuilder::new/);
  assert.match(companionSource, /\.resizable\(true\)/);
  assert.match(
    companionSource,
    /WindowEvent::CloseRequested[\s\S]*?prevent_close\(\)[\s\S]*?\.hide\(\)/,
  );
  assert.match(companionSource, /WindowEvent::Moved/);
  assert.match(companionSource, /WindowEvent::Resized/);
  assert.match(companionSource, /window\.set_always_on_top\(enabled\)/);
  assert.match(companionSource, /CommandOrControl\+Alt\+B/);
  assert.match(companionSource, /MouseButton::Left/);
  assert.match(companionSource, /signal_hook::consts::SIGTERM/);
  assert.match(
    companionSource,
    /signals\.forever\(\)\.next\(\)[\s\S]*?stop_service\(&state\)[\s\S]*?app\.exit\(0\)/,
  );
});

test("Tauri separates the owner descriptor token from the IPC-only WebView session", () => {
  assert.match(companionSource, /let mut bytes = \[0_u8; 32\]/);
  assert.match(companionSource, /CODEX_TASKBOARD_TOKEN/);
  assert.match(companionSource, /CODEX_TASKBOARD_WEB_TOKEN/);
  assert.match(companionSource, /CODEX_TASKBOARD_DESCRIPTOR_PATH/);
  assert.match(companionSource, /runtime-descriptor\.json/);
  assert.match(
    companionSource,
    /window\.__CODEX_TASKBOARD_BOOTSTRAP__ = Object\.freeze\(\{bootstrap\}\);/,
  );
  assert.match(companionSource, /taskboard_web_session/);
  assert.match(companionSource, /state\.web_token\.clone\(\)/);
  assert.doesNotMatch(companionSource, /__CODEX_TASKBOARD_SESSION__ = Object\.freeze/);
  assert.match(companionSource, /on_navigation[\s\S]*?ascii_serialization\(\) == allowed_origin/);
  assert.match(companionSource, /REDACTED_OWNER_TOKEN/);
  assert.match(companionSource, /REDACTED_WEB_TOKEN/);
  assert.match(companionSource, /descriptor\.pid == pid && descriptor\.token == state\.token/);
  assert.match(companionSource, /Permissions::from_mode\(0o700\)/);
  assert.doesNotMatch(companionSource, /localStorage/);
  for (const field of [
    "schema_version: 2",
    "pid",
    "origin",
    "token",
    "service_version",
    "protocol_min: 1",
    "protocol_max: 1",
    "started_at",
  ]) {
    assert.match(companionSource, new RegExp(field));
  }
  assert.doesNotMatch(companionSource, /protocolVersion|startedAtMs|launcher-runtime\.json/);
  assert.equal(defaultCapability.local, false);
  assert.deepEqual(defaultCapability.remote, { urls: ["http://127.0.0.1:*"] });
  assert.ok(defaultCapability.permissions.includes("allow-taskboard-web-session"));
  assert.match(buildSource, /AppManifest::new\(\)\.commands\(&\["taskboard_web_session"\]\)/);
  assert.match(webMainSource, /runTaskboardStartup/);
  assert.match(webMainSource, /initializeSession: initializeCompanionSession/);
});

test("the OpenX companion never reuses Dashi's display-name data directory", () => {
  assert.match(companionSource, /app\.path\(\)\.app_data_dir\(\)/);
  assert.match(companionSource, /app\.path\(\)\.app_log_dir\(\)/);
  assert.doesNotMatch(companionSource, /Application Support\/Codex Taskboard/);
  assert.match(prepareSource, /Application Support\/com\.openx123\.codex-taskboard/);
  assert.doesNotMatch(
    prepareSource,
    /CODEX_TASKBOARD_DATA_DIR=.*Application Support\/Codex Taskboard/,
  );
});

test("the local service can request focus without leaking its control line into logs", () => {
  assert.match(companionSource, /WindowControlEnvelope/);
  assert.match(companionSource, /BoardOpenTarget/);
  assert.match(companionSource, /taskboard\.window\.show/);
  assert.match(companionSource, /taskboard\.window\.hide/);
  assert.match(
    companionSource,
    /Some\(WindowControlMessage::Show\(target\)\)[\s\S]*?show_target_and_focus\(&app, &state\)[\s\S]*?Some\(WindowControlMessage::Hide\)[\s\S]*?window\.hide\(\)/,
  );
  assert.match(companionSource, /query\.append_pair\("project", project_id\)/);
  assert.match(companionSource, /query\.append_pair\("issue", identifier\)/);
  assert.match(companionSource, /arg\(&state\.server_path\)/);
  assert.match(companionSource, /Automatic service restart failed/);
});

test("signed macOS helpers always invoke bundled Node without a system Node fallback", () => {
  assert.deepEqual(tauriConfig.bundle.externalBin, [
    "binaries/node",
    "binaries/codex-taskboard-mcp",
    "binaries/taskboard",
  ]);
  assert.deepEqual(windowsConfig.bundle.externalBin, ["binaries/node"]);
  assert.match(mcpHelperSource, /HELPER_DIR\/node/);
  assert.match(mcpHelperSource, /Resources\/app\/plugins\/codex-taskboard\/bin\/codex-taskboard-mcp\.mjs/);
  assert.match(taskboardHelperSource, /Resources\/app\/cli\/taskboard\.mjs/);
  assert.match(mcpHelperSource, /exec "\$NODE" "\$ADAPTER" "\$@"/);
  assert.match(taskboardHelperSource, /exec "\$NODE" "\$CLI" "\$@"/);
  assert.doesNotMatch(`${mcpHelperSource}\n${taskboardHelperSource}`, /command -v node|exec node\b/);
  assert.match(prepareSource, /chmod\(helperPath, 0o755\)/);
  assert.match(prepareSource, /verifyPreparedResources\(\)/);
});

test("macOS release gates sign and verify both packaged CLI helpers", () => {
  for (const source of [preflightSource, signMacosSource]) {
    assert.match(source, /const helperPaths = verifyPackagedHelperContract\(appPath\)/);
    assert.match(source, /\[\.\.\.helperPaths, launcherPath/);
  }
  for (const source of [preflightSource, signMacosSource, verifyMacosSource]) {
    assert.match(source, /helperPath[\s\S]*?codesign[\s\S]*?--verify/);
    assert.match(source, /helperPath[\s\S]*?hardened runtime flag/);
  }
  for (const source of [preflightSource, verifyMacosSource]) {
    assert.match(source, /realpathSync\([^)]*\.node\)[\s\S]*?realpathSync\(nodePath\)/);
  }
  assert.match(
    packagedTaskctlVerifierSource,
    /formal companion must reject legacy project mappings in beta/,
  );
});

test(
  "packaged macOS wrappers execute the sibling Node with their exact bundled entrypoint",
  { skip: process.platform !== "darwin" },
  async () => {
    const stagingRoot = await mkdtemp(path.join(tmpdir(), "codex-taskboard-packaged-helper-"));
    const macosDirectory = path.join(stagingRoot, "Contents", "MacOS");
    const capturePath = path.join(stagingRoot, "captured-args.txt");
    await mkdir(macosDirectory, { recursive: true });
    const fakeNodePath = path.join(macosDirectory, "node");
    await writeFile(
      fakeNodePath,
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$CODEX_TASKBOARD_HELPER_CAPTURE"\n',
    );
    await chmod(fakeNodePath, 0o755);

    for (const fixture of [
      {
        name: "codex-taskboard-mcp",
        source: mcpHelperSource,
        entrypoint: path.join(
          stagingRoot,
          "Contents",
          "Resources",
          "app",
          "plugins",
          "codex-taskboard",
          "bin",
          "codex-taskboard-mcp.mjs",
        ),
      },
      {
        name: "taskboard",
        source: taskboardHelperSource,
        entrypoint: path.join(
          stagingRoot,
          "Contents",
          "Resources",
          "app",
          "cli",
          "taskboard.mjs",
        ),
      },
    ]) {
      await mkdir(path.dirname(fixture.entrypoint), { recursive: true });
      await writeFile(fixture.entrypoint, "// packaged entrypoint fixture\n");
      const helperPath = path.join(macosDirectory, fixture.name);
      await writeFile(helperPath, fixture.source);
      await chmod(helperPath, 0o755);
      const result = spawnSync(helperPath, ["--self-check"], {
        encoding: "utf8",
        env: { ...process.env, CODEX_TASKBOARD_HELPER_CAPTURE: capturePath },
      });
      assert.equal(result.status, 0, result.stderr);
      const captured = (await readFile(capturePath, "utf8")).trim().split("\n");
      assert.equal(await realpath(captured[0]), await realpath(fixture.entrypoint));
      assert.equal(captured[1], "--self-check");
    }
  },
);

test("Windows Beta packaging fails closed until M5 ships a real signed helper executable", () => {
  assert.match(
    prepareSource,
    /Windows Beta packaging is blocked until M5 provides a real signed codex-taskboard-mcp\.exe/,
  );
  assert.match(windowsGate, /M4 beta is macOS-only/);
  assert.match(windowsGate, /Copying `node\.exe` or renaming a `\.cmd` file does not satisfy/);
  assert.doesNotMatch(prepareSource, /codex-taskboard-mcp-\$\{windowsTarget\}\.exe/);
});
