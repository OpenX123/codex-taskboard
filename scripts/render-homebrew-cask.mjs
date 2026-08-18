#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dmgPath = process.argv[2] ? path.resolve(process.argv[2]) : null;
const outputPath = process.argv[3] ? path.resolve(process.argv[3]) : null;
const requestedUrl = process.argv[4] ?? null;
if (!dmgPath || !outputPath) {
  throw new Error("Usage: render-homebrew-cask.mjs <signed-dmg> <output-cask.rb> [artifact-url]");
}

const packageJson = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
const version = packageJson.version;
const sha256 = createHash("sha256").update(await readFile(dmgPath)).digest("hex");
const artifactName = `Codex.Taskboard_${version}_macOS-universal.dmg`;
const artifactUrl = requestedUrl ?? `https://github.com/OpenX123/codex-taskboard/releases/download/v#{version}/${artifactName}`;
const parsedArtifactUrl = new URL(artifactUrl);
if (!["https:", "file:"].includes(parsedArtifactUrl.protocol)) {
  throw new Error("Homebrew artifact URL must use HTTPS or a local file URL");
}
if (parsedArtifactUrl.protocol === "file:" && artifactUrl !== pathToFileURL(fileURLToPath(parsedArtifactUrl)).href) {
  throw new Error("Homebrew local artifact URL must be canonical");
}
const source = `cask "codex-taskboard" do
  version "${version}"
  sha256 "${sha256}"

  url "${artifactUrl}"
  name "Codex Taskboard"
  desc "Unofficial local-first task board companion for Codex"
  homepage "https://github.com/OpenX123/codex-taskboard"

  depends_on macos: ">= :sonoma"

  app "Codex Taskboard.app"
  binary "#{appdir}/Codex Taskboard.app/Contents/MacOS/taskboard", target: "taskboard"

  zap trash: [
    "~/Library/Logs/com.openx123.codex-taskboard",
    "~/Library/Preferences/com.openx123.codex-taskboard.plist",
    "~/Library/Saved Application State/com.openx123.codex-taskboard.savedState",
  ]
end
`;

await writeFile(outputPath, source, { mode: 0o644 });
console.log(`Rendered ${outputPath} for Codex Taskboard ${version}`);
