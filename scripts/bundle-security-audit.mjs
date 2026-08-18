import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

const FORBIDDEN_PATH_PARTS = [
  "codex-cdp",
  "codex-injector",
  "taskboard-supervisor",
  "launcher-runtime.json",
  "login data",
  "cookies",
];

const FORBIDDEN_TEXT_MARKERS = [
  "Page.setBypassCSP",
  "--remote-debugging-port",
  "codex-injector",
  "codex-cdp",
  "taskboard-supervisor",
  "Login Data For Account",
  "codex-browser-app/Cookies",
];

const TEXT_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".json",
  ".md",
  ".mjs",
  ".svg",
  ".txt",
]);

async function walk(root, relative = "") {
  const files = [];
  for (const name of (await readdir(path.join(root, relative))).sort()) {
    const childRelative = path.join(relative, name);
    const details = await lstat(path.join(root, childRelative));
    if (details.isSymbolicLink()) {
      throw new Error(`Bundled application resources must not contain symlinks: ${childRelative}`);
    }
    if (details.isDirectory()) files.push(...await walk(root, childRelative));
    else if (details.isFile()) files.push({ path: childRelative, size: details.size });
  }
  return files;
}

export async function auditBundledApplicationResources(root) {
  const files = await walk(root);
  let textFileCount = 0;
  for (const file of files) {
    const normalizedPath = file.path.split(path.sep).join("/").toLowerCase();
    const pathMarker = FORBIDDEN_PATH_PARTS.find((marker) => normalizedPath.includes(marker));
    if (pathMarker) {
      throw new Error(`Forbidden legacy/private resource '${pathMarker}' found in bundle path: ${file.path}`);
    }
    if (!TEXT_EXTENSIONS.has(path.extname(file.path).toLowerCase())) continue;
    if (file.size > 8 * 1024 * 1024) {
      throw new Error(`Refusing to skip oversized bundled text resource during security audit: ${file.path}`);
    }
    textFileCount += 1;
    const contents = await readFile(path.join(root, file.path), "utf8");
    const textMarker = FORBIDDEN_TEXT_MARKERS.find((marker) => contents.includes(marker));
    if (textMarker) {
      throw new Error(`Forbidden legacy/private marker '${textMarker}' found in bundled file: ${file.path}`);
    }
  }
  return Object.freeze({ fileCount: files.length, textFileCount, forbiddenMatchCount: 0 });
}
