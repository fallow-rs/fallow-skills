import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMod, buildTest } from "./build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "..");
const plugin = join(source, "..", "fallow-mod");

/**
 * `claude plugin test` runs the `*.test.ts` files of a plugin folder. The tests do not ship with
 * the plugin, so this script copies the `fallow-mod` plugin to a temporary folder, builds the mod
 * into it, adds the bundled tests and runs Claude Code there. Set CLAUDE_BIN to test another
 * Claude Code build.
 */
const stage = mkdtempSync(join(tmpdir(), "fallow-mod-test-"));
try {
  cpSync(plugin, stage, { recursive: true });
  await buildMod(join(stage, "hooks"));
  for (const name of readdirSync(join(source, "test")).filter((file) => file.endsWith(".test.ts"))) {
    await buildTest(join(source, "test", name), join(stage, "test", name));
  }
  const claude = process.env.CLAUDE_BIN ?? "claude";
  for (const args of [["plugin", "validate", stage], ["plugin", "test", stage]]) {
    const result = spawnSync(claude, args, { stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
