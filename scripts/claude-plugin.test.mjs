import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const plugin = new URL("../fallow/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL(".claude-plugin/plugin.json", plugin), "utf8"));

test("the plugin has no top-level bin directory, which claude.ai and Cowork refuse to install", () => {
  assert.equal(existsSync(new URL("bin", plugin)), false);
});

test("the Claude manifest starts the bundled Fallow app from the plugin root", () => {
  const server = manifest.mcpServers?.["fallow-app"];
  assert.ok(server, "mcpServers.fallow-app is missing");
  assert.equal(server.command, "node");
  const [entry] = server.args;
  assert.match(entry, /^\$\{CLAUDE_PLUGIN_ROOT\}\//);
  const relative = entry.replace("${CLAUDE_PLUGIN_ROOT}/", "");
  assert.ok(existsSync(new URL(relative, plugin)), `${relative} is not in the plugin`);
});

const RUNNER = String.raw`(?:npx|pnpx|bunx|pnpm\s+dlx|yarn\s+dlx|npm\s+(?:exec|x))`;
const FLAGS = String.raw`((?:\s+-{1,2}[\w-]+(?:=\S+)?)*)`;
/** A runner that can download fallow, followed by fallow with no exact version. */
const UNPINNED = new RegExp(
  String.raw`\b${RUNNER}${FLAGS}\s+(?:(?:--package|-p)[=\s]+)?fallow(?:@(?!\d+\.\d+\.\d+(?![\w.-]))\S*)?(?![@\w./-])`,
  "gu",
);
/** These flags run an installed copy and download nothing. */
const NO_DOWNLOAD = /\s--no(?:-install)?(?![\w-])/u;
const PINNED = /(?<![A-Za-z0-9_./-])fallow@(\d+\.\d+\.\d+)(?![\w.-])/gu;
const IMAGE = /\.(png|jpe?g|gif|webp|ico)$/u;
const pluginRoot = fileURLToPath(plugin);
const pluginFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return pluginFiles(path);
    return IMAGE.test(entry.name) ? [] : [path];
  });

const unpinnedLaunchers = (text) =>
  [...text.matchAll(UNPINNED)].filter((match) => !NO_DOWNLOAD.test(match[1] ?? "")).map((match) => match[0]);

test("the launcher guard catches each form that can download fallow", () => {
  for (const form of [
    "npx fallow audit", "npx fallow@latest audit", "npx fallow@3 audit", "npx --yes fallow",
    "npx --prefer-offline fallow", "npx --package fallow fallow-mcp", "npx -p fallow fallow-mcp",
    "npx --package=fallow fallow-mcp", "pnpx fallow", "npm exec fallow", "npm x fallow",
    "bunx --bun fallow", "pnpm dlx fallow", "yarn dlx fallow", "npx  fallow",
  ]) {
    assert.equal(unpinnedLaunchers(form).length, 1, form);
  }
  for (const form of [
    "npx fallow@3.45.0 audit", "npx --no-install fallow", "npx --no fallow-mcp",
    "npx -p fallow@3.45.0 fallow-mcp", "node fallow.js", "npx fallow-mcp@3.45.0",
  ]) {
    assert.deepEqual(unpinnedLaunchers(form), [], form);
  }
});

test("no file in the plugin runs the fallow package without an exact version", () => {
  const found = pluginFiles(pluginRoot).flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, index) =>
        unpinnedLaunchers(line).map((hit) => `${relative(pluginRoot, path)}:${index + 1}: ${hit}`),
      ),
  );
  assert.deepEqual(found, [], "the Claude plugin directory refuses an unpinned launcher");
});

test("every fallow@X.Y.Z pin across the plugin, directory bundle, and README matches source-lock.json", () => {
  const lock = JSON.parse(readFileSync(new URL("../source-lock.json", import.meta.url), "utf8"));
  const pinned = lock.fallowVersion;
  assert.match(pinned, /^\d+\.\d+\.\d+$/u, "source-lock.json must declare an exact fallowVersion");

  const cliSource = readFileSync(new URL("../codex-app/src/server/fallow-cli.ts", import.meta.url), "utf8");
  assert.match(
    cliSource,
    /source-lock\.json/u,
    "codex-app/src/server/fallow-cli.ts must read FALLOW_NPX_VERSION from source-lock.json",
  );

  const builtServer = readFileSync(new URL("codex-app/server.mjs", plugin), "utf8");
  assert.ok(
    builtServer.includes(`"${pinned}"`),
    `fallow/codex-app/server.mjs does not carry fallowVersion ${pinned}; run npm run build in codex-app`,
  );

  for (const file of pluginFiles(pluginRoot)) {
    const pins = [...readFileSync(file, "utf8").matchAll(PINNED)].map((match) => match[1]);
    assert.ok(
      pins.every((pin) => pin === pinned),
      `${relative(pluginRoot, file)} pins ${pins.join(", ")}, not ${pinned}`,
    );
  }

  const directoryRoot = fileURLToPath(directory);
  for (const file of pluginFiles(directoryRoot)) {
    const pins = [...readFileSync(file, "utf8").matchAll(PINNED)].map((match) => match[1]);
    assert.ok(
      pins.every((pin) => pin === pinned),
      `claude-directory/fallow/${relative(directoryRoot, file)} pins ${pins.join(", ")}, not ${pinned}`,
    );
  }

  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const readmePins = [...readme.matchAll(PINNED)].map((match) => match[1]);
  assert.ok(readmePins.length > 0, "README.md must document the pinned Grok Build MCP package");
  assert.ok(
    readmePins.every((pin) => pin === pinned),
    `README.md pins ${readmePins.join(", ")}, not ${pinned}`,
  );
  assert.ok(
    readme.includes(`badge/fallow-v${pinned}-orange`),
    `README.md badge does not match fallowVersion ${pinned}`,
  );
});

const directory = new URL("../claude-directory/fallow/", import.meta.url);
const DIRECTORY_TYPES = /\.(md|json|ya?ml|txt|png)$|^LICENSE$/u;

test("the directory bundle holds only skills, text and images, and runs nothing", () => {
  const root = fileURLToPath(directory);
  const files = pluginFiles(root).map((path) => relative(root, path));
  assert.ok(files.includes(".claude-plugin/plugin.json"));
  for (const file of files) {
    assert.match(file.split("/").at(-1) ?? "", DIRECTORY_TYPES, `${file} is not a type the directory accepts`);
    assert.ok(!readFileSync(join(root, file), "utf8").startsWith("#!"), `${file} starts with #!`);
    assert.deepEqual(unpinnedLaunchers(readFileSync(join(root, file), "utf8")), [], file);
  }
  const listed = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8"));
  for (const field of ["mcpServers", "hooks", "commands", "agents", "lspServers", "bin"]) {
    assert.equal(listed[field], undefined, `the bundle manifest sets ${field}`);
  }
  assert.ok(!files.some((file) => /^(hooks|commands|scripts|bin)\//u.test(file)));
});
