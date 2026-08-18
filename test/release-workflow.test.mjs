import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflow = await readFile(
  new URL("../.github/workflows/release-macos.yml", import.meta.url),
  "utf8",
);

function position(fragment) {
  const index = workflow.indexOf(fragment);
  assert.notEqual(index, -1, `release workflow is missing: ${fragment}`);
  return index;
}

test("the release workflow runs every source and plugin gate before packaging", () => {
  const qualityGate = position("- name: Run release quality gates");
  const prepare = position("- name: Prepare universal app resources");
  assert.ok(qualityGate < prepare);
  assert.match(workflow, /npm run check/);
  assert.match(workflow, /npm run plugin:validate/);
  assert.match(
    workflow,
    /cargo test --manifest-path src-tauri\/Cargo\.toml --no-default-features/,
  );
});

test("beta releases are marked prerelease and use a beta-aware updater feed", () => {
  assert.match(workflow, /PRERELEASE_ARGS\+=\(--prerelease\)/);
  assert.match(workflow, /\^\(\\d\+\)\\\.\(\\d\+\)\\\.\(\\d\+\)\(\?:-/);
  assert.match(
    workflow,
    /updater\/codex-taskboard-beta\.json/,
  );
});

test("Homebrew lifecycle validation and staging happen before publication", () => {
  const homebrewGate = position(
    "- name: Validate and stage Homebrew Cask before public release",
  );
  const publish = position("- name: Publish verified Release");
  assert.ok(homebrewGate < publish);

  for (const required of [
    "brew install --cask \"$LOCAL_CASK\"",
    "taskboard setup --json",
    "taskboard doctor --json",
    "release-gate-sentinel",
    "brew uninstall --cask codex-taskboard",
    "git -C \"$TAP_ROOT\" push origin \"$CASK_COMMIT:refs/heads/main\"",
  ]) {
    assert.match(workflow, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  assert.match(workflow, /gh auth setup-git --hostname github\.com/);
  assert.match(workflow, /Compensate Homebrew tap if Release publication fails/);
  assert.match(workflow, /failure\(\) \|\| cancelled\(\)/);
});

test("the lifecycle gate stops only the verified installed companion process", () => {
  assert.match(
    workflow,
    /APP_EXECUTABLE="\/Applications\/Codex Taskboard\.app\/Contents\/MacOS\/codex-taskboard-launcher"/,
  );
  assert.match(workflow, /APP_COMMAND=.*ps -p/);
  assert.match(workflow, /if \[\[ "\$APP_COMMAND" != "\$APP_EXECUTABLE" \]\]/);
  assert.match(workflow, /\/bin\/kill -TERM "\$APP_PID"/);
  assert.match(workflow, /runtime-descriptor\.json/);
  assert.doesNotMatch(workflow, /pkill -x "Codex Taskboard"/);
});
