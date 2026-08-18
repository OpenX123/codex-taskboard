import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

const HELPERS = [
  {
    name: "codex-taskboard-mcp",
    entrypoint: "Resources/app/plugins/codex-taskboard/bin/codex-taskboard-mcp.mjs",
    variable: "ADAPTER",
  },
  {
    name: "taskboard",
    entrypoint: "Resources/app/cli/taskboard.mjs",
    variable: "CLI",
  },
];

export function verifyPackagedHelperContract(appPath) {
  const macosDirectory = path.join(appPath, "Contents", "MacOS");
  const verified = [];
  for (const helper of HELPERS) {
    const helperPath = path.join(macosDirectory, helper.name);
    const details = lstatSync(helperPath);
    if (!details.isFile() || details.isSymbolicLink()) {
      throw new Error(`${helper.name} must be a regular file inside the signed App`);
    }
    if ((details.mode & 0o777) !== 0o755) {
      throw new Error(`${helper.name} must have mode 0755`);
    }

    const source = readFileSync(helperPath, "utf8");
    const expectedTarget = `${helper.variable}="$HELPER_DIR/../${helper.entrypoint}"`;
    if (!source.includes('NODE="$HELPER_DIR/node"') || !source.includes(expectedTarget)) {
      throw new Error(`${helper.name} does not target the bundled Node and expected App entrypoint`);
    }
    if (!source.includes(`exec "$NODE" "$${helper.variable}" "$@"`)) {
      throw new Error(`${helper.name} does not exec its frozen bundled entrypoint`);
    }
    if (/command\s+-v\s+node|\bexec\s+node\b|\/usr\/(?:local\/)?bin\/node/.test(source)) {
      throw new Error(`${helper.name} must not fall back to a system Node runtime`);
    }
    verified.push(helperPath);
  }
  return verified;
}
