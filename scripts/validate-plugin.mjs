#!/usr/bin/env node

import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { load as loadYaml } from "js-yaml";

import { TOOL_DEFINITIONS } from "../plugins/codex-taskboard/bin/codex-taskboard-mcp.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = path.join(projectRoot, "plugins", "codex-taskboard");
const expectedTools = [
  "board_open",
  "projects_list",
  "tasks_list",
  "task_get",
  "task_create",
  "task_claim",
  "task_update",
  "comment_add",
  "task_link_thread",
  "runtime_get",
];

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

async function jsonFile(filename) {
  return JSON.parse(await readFile(filename, "utf8"));
}

async function pathExists(filename) {
  try {
    await stat(filename);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function skillFrontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  invariant(match, "manage-taskboard/SKILL.md must start with YAML frontmatter");
  const frontmatter = loadYaml(match[1]);
  invariant(frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter), "Skill frontmatter must be an object");
  return frontmatter;
}

export async function validatePlugin() {
  const packageManifest = await jsonFile(path.join(projectRoot, "package.json"));
  const manifest = await jsonFile(path.join(pluginRoot, ".codex-plugin", "plugin.json"));
  const marketplace = await jsonFile(path.join(projectRoot, ".agents", "plugins", "marketplace.json"));
  const mcp = await jsonFile(path.join(pluginRoot, ".mcp.json"));
  const skillSource = await readFile(path.join(pluginRoot, "skills", "manage-taskboard", "SKILL.md"), "utf8");
  const skill = skillFrontmatter(skillSource);
  const agent = loadYaml(await readFile(
    path.join(pluginRoot, "skills", "manage-taskboard", "agents", "openai.yaml"),
    "utf8",
  ));

  invariant(manifest.name === "codex-taskboard", "plugin name must be codex-taskboard");
  invariant(manifest.version === "2.0.0-beta.1", "plugin version must be 2.0.0-beta.1");
  invariant(manifest.version === packageManifest.version, "plugin and package versions must match");
  invariant(manifest.author?.name === "OpenX123", "plugin author must be OpenX123");
  invariant(manifest.license === "Apache-2.0", "plugin license must be Apache-2.0");
  invariant(manifest.skills === "./skills/", "plugin skills path must be ./skills/");
  invariant(manifest.mcpServers === "./.mcp.json", "plugin MCP path must be ./.mcp.json");
  invariant(!Object.hasOwn(manifest, "hooks"), "public beta plugin must not declare hooks");
  invariant(!(await pathExists(path.join(pluginRoot, "hooks"))), "public beta plugin must not contain a hooks directory");
  invariant(Array.isArray(manifest.interface?.defaultPrompt), "interface.defaultPrompt must be an array");
  invariant(manifest.interface.defaultPrompt.length > 0 && manifest.interface.defaultPrompt.length <= 3, "interface.defaultPrompt must contain 1 to 3 prompts");

  invariant(marketplace.name === "openx-codex-taskboard", "marketplace name must be openx-codex-taskboard");
  invariant(Array.isArray(marketplace.plugins) && marketplace.plugins.length === 1, "marketplace must publish exactly one plugin");
  invariant(marketplace.plugins[0].name === "codex-taskboard", "marketplace plugin name mismatch");
  invariant(marketplace.plugins[0].source?.source === "local", "marketplace plugin source must be local to the Git snapshot");
  invariant(marketplace.plugins[0].source?.path === "./plugins/codex-taskboard", "marketplace plugin path mismatch");

  const mcpServers = Object.entries(mcp.mcpServers ?? {});
  invariant(mcpServers.length === 1 && mcpServers[0][0] === "codex-taskboard", "plugin must declare exactly one codex-taskboard MCP server");
  const server = mcpServers[0][1];
  invariant(server.command === "./bin/taskboard-mcp", "MCP must use the relative launcher");
  invariant(JSON.stringify(server.args) === JSON.stringify(["--stdio"]), "MCP launcher args must be [--stdio]");
  invariant(server.cwd === ".", "MCP launcher cwd must be the plugin root");
  invariant(Array.isArray(server.env_vars) && server.env_vars.includes("CODEX_TASKBOARD_DESCRIPTOR_PATH"), "MCP must forward CODEX_TASKBOARD_DESCRIPTOR_PATH");
  invariant(server.env_vars.includes("CODEX_THREAD_ID"), "MCP must forward the exact current CODEX_THREAD_ID");

  invariant(JSON.stringify(TOOL_DEFINITIONS.map((tool) => tool.name)) === JSON.stringify(expectedTools), "MCP tool surface does not match the frozen ten-tool contract");
  invariant(!TOOL_DEFINITIONS.some((tool) => /(raw|http|sql|app_server|approve|shell|exec)/i.test(tool.name)), "MCP exposes a prohibited raw capability");
  for (const toolName of ["task_create", "task_claim", "comment_add", "task_link_thread"]) {
    const tool = TOOL_DEFINITIONS.find((candidate) => candidate.name === toolName);
    const keySchema = tool?.inputSchema?.properties?.idempotencyKey;
    invariant(keySchema?.type === "string", `${toolName} must accept an optional idempotencyKey`);
    invariant(!(tool.inputSchema.required ?? []).includes("idempotencyKey"), `${toolName} idempotencyKey must remain optional`);
    invariant(keySchema.maxLength === 128, `${toolName} idempotencyKey must match the local API limit`);
  }
  const claimSchema = TOOL_DEFINITIONS.find((tool) => tool.name === "task_claim")?.inputSchema;
  invariant(!Object.hasOwn(claimSchema?.properties ?? {}, "source"), "task_claim must not expose execution source");
  invariant(!Object.hasOwn(claimSchema?.properties ?? {}, "sourceInstanceId"), "task_claim must not expose sourceInstanceId");
  for (const toolName of ["task_create", "task_update"]) {
    const statuses = TOOL_DEFINITIONS.find((tool) => tool.name === toolName)
      ?.inputSchema?.properties?.status?.enum;
    invariant(Array.isArray(statuses), `${toolName} must constrain task status`);
    invariant(statuses.includes("in_review"), `${toolName} must allow agents to submit in_review`);
    invariant(!statuses.includes("done"), `${toolName} must reserve done for explicit user acceptance`);
  }
  const linkSchema = TOOL_DEFINITIONS.find((tool) => tool.name === "task_link_thread")?.inputSchema;
  invariant(linkSchema?.required?.includes("executionId"), "task_link_thread must require an executionId");

  invariant(JSON.stringify(Object.keys(skill).sort()) === JSON.stringify(["description", "name"]), "standard Skill frontmatter may contain only name and description");
  invariant(skill.name === "manage-taskboard", "Skill name must be manage-taskboard");
  invariant(/Do not call raw HTTP, SQL, Codex App Server, or hidden approval mechanisms\./.test(skillSource), "Skill must prohibit bypass paths");
  invariant(/retry the identical logical operation with the same key/i.test(skillSource), "Skill must require stable idempotency keys across unknown-outcome retries");
  invariant(/top-level `deviceId` and `hostId` returned by `runtime_get`/.test(skillSource), "Skill must use the formal runtime identity");
  invariant(/Never infer identity from a source, binding, workspace, recent window, or hard-coded default\./.test(skillSource), "Skill must prohibit guessed runtime identity");
  invariant(/An Agent cannot move a Task to `done`/.test(skillSource), "Skill must leave done acceptance to the Taskboard UI");
  invariant(/never bypass this with the CLI fallback/.test(skillSource), "Skill CLI fallback must not bypass user acceptance");
  invariant(agent?.dependencies?.tools?.some((tool) => tool.type === "mcp" && tool.value === "codex-taskboard"), "Skill agent manifest must depend on the codex-taskboard MCP server");

  await access(path.join(projectRoot, "LICENSE"), constants.R_OK);
  await access(path.join(pluginRoot, "bin", "taskboard-mcp"), constants.X_OK);
  await access(path.join(pluginRoot, "bin", "codex-taskboard-mcp.mjs"), constants.R_OK);

  return {
    ok: true,
    plugin: `${manifest.name}@${manifest.version}`,
    marketplace: marketplace.name,
    skill: skill.name,
    tools: expectedTools,
    hooks: false,
  };
}

export async function main(argv = process.argv.slice(2), output = process.stdout) {
  const unknown = argv.filter((argument) => argument !== "--json");
  invariant(unknown.length === 0, `Unknown option: ${unknown[0]}`);
  const result = await validatePlugin();
  output.write(argv.includes("--json")
    ? `${JSON.stringify(result, null, 2)}\n`
    : `Plugin validation passed: ${result.plugin}; ${result.tools.length} tools; hooks absent.\n`);
  return 0;
}

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entrypoint === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(`Plugin validation failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
