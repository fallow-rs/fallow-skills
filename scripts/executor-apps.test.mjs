import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../executor-apps/", import.meta.url));
const APPS = ["fallow", "fallow-cloud"];
const PACKAGE_SCOPE = "@fallow.executor.community/";
const FORBIDDEN_PATHS = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", ".env", ".npmrc"];

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

test("both Executor apps have valid scoped manifests and matching framework pins", () => {
  const manifests = APPS.map((app) => ({
    app,
    pkg: readJson(join(root, app, "package.json")),
  }));

  for (const { app, pkg } of manifests) {
    assert.equal(pkg.name, `${PACKAGE_SCOPE}${app}`);
    assert.equal(pkg.private, true);
    assert.equal(pkg.type, "module");
    assert.equal(typeof pkg.description, "string");
    assert.ok(pkg.description.length > 0 && pkg.description.length <= 2000, `${app} description length`);
    assert.match(pkg.dependencies?.apps ?? "", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
    assert.match(pkg.dependencies?.["@modelcontextprotocol/sdk"] ?? "", /^\d+\.\d+\.\d+$/u);
  }

  const [first, second] = manifests;
  assert.equal(first.pkg.dependencies.apps, second.pkg.dependencies.apps);
  assert.equal(
    first.pkg.dependencies["@modelcontextprotocol/sdk"],
    second.pkg.dependencies["@modelcontextprotocol/sdk"],
  );
});

test("both Executor apps ship a valid ui/icon.svg matching their embedded AppIcon", () => {
  for (const app of APPS) {
    const svgPath = join(root, app, "ui", "icon.svg");
    assert.equal(existsSync(svgPath), true, `${app} is missing ui/icon.svg`);
    const svg = readFileSync(svgPath, "utf8");
    assert.ok(Buffer.byteLength(svg, "utf8") <= 64 * 1024);
    assert.match(svg, /<svg\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u);
    assert.doesNotMatch(svg, /<!DOCTYPE|<script|<foreignObject|\son[a-z]+\s*=|xlink:href|href=/iu);

    const iconModule = readFileSync(join(root, app, "icon.ts"), "utf8");
    const expectedBase64 = Buffer.from(svg, "utf8").toString("base64");
    assert.ok(
      iconModule.includes(`data:image/svg+xml;base64,${expectedBase64}`),
      `${app}/icon.ts does not match ${app}/ui/icon.svg`,
    );
  }
});

test("the open-source fallow app requires no account and wraps the public docs MCP", () => {
  const source = readFileSync(join(root, "fallow", "index.ts"), "utf8");
  assert.ok(source.includes("https://fallow.tools/docs/mcp"));
  assert.ok(source.includes("githubSkills"));
  assert.ok(source.includes("fallow-rs/fallow-skills"));
  assert.ok(source.includes("fallow/skills"));
  assert.doesNotMatch(source, /\bdefineProvider\b|\baccounts\b/u);
});

test("the fallow-cloud app restricts Bearer credentials to api.fallow.cloud", () => {
  const provider = readFileSync(join(root, "fallow-cloud", "provider.ts"), "utf8");
  assert.ok(provider.includes('hosts: ["api.fallow.cloud"]'));
  assert.ok(provider.includes("https://api.fallow.cloud/mcp"));
  assert.ok(provider.includes("bearer(token)"));
  assert.ok(provider.includes("mcpHealth"));

  const index = readFileSync(join(root, "fallow-cloud", "index.ts"), "utf8");
  assert.ok(index.includes("fallow-cloud-setup"));
  assert.ok(index.includes("accountRouter"));
});

test("Executor app folders contain no lockfiles or blocked config files", () => {
  for (const app of APPS) {
    for (const forbidden of FORBIDDEN_PATHS) {
      assert.equal(existsSync(join(root, app, forbidden)), false, `${app}/${forbidden} must not exist`);
    }
  }
});
