import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("Homebrew cask renderer pins the signed beta DMG checksum", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-taskboard-cask."));
  const dmg = path.join(root, "release.dmg");
  const output = path.join(root, "codex-taskboard.rb");
  await writeFile(dmg, "signed-dmg-fixture");
  execFileSync(process.execPath, ["scripts/render-homebrew-cask.mjs", dmg, output], {
    cwd: path.resolve("."),
  });
  const source = await readFile(output, "utf8");
  assert.match(source, /version "2\.0\.0-beta\.1"/);
  assert.match(source, /sha256 "[a-f0-9]{64}"/);
  assert.doesNotMatch(source, /:no_check/);
  assert.match(source, /OpenX123\/codex-taskboard\/releases/);
  assert.match(source, /Contents\/MacOS\/taskboard/);
  assert.doesNotMatch(source, /Application Support\/Codex Taskboard/);
  assert.match(source, /Library\/Logs\/com\.openx123\.codex-taskboard/);
});

test("Homebrew cask renderer supports a canonical local DMG for pre-publication lifecycle tests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-taskboard-cask-local."));
  const dmg = path.join(root, "Codex Taskboard beta.dmg");
  const output = path.join(root, "codex-taskboard.rb");
  await writeFile(dmg, "signed-local-dmg-fixture");
  const localUrl = pathToFileURL(dmg).href;
  execFileSync(process.execPath, [
    "scripts/render-homebrew-cask.mjs",
    dmg,
    output,
    localUrl,
  ], { cwd: path.resolve(".") });
  const source = await readFile(output, "utf8");
  assert.equal(source.includes(localUrl), true);
  const urlLine = source.split("\n").find((line) => line.trimStart().startsWith("url "));
  assert.equal(urlLine?.includes(localUrl), true);
  assert.doesNotMatch(urlLine ?? "", /github\.com\/OpenX123/);
});
