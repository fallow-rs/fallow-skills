import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "..");
// The mod ships in its own Claude-only plugin. Codex reads `fallow/hooks/hooks.json` and refuses the `modules` key.
const DEFAULT_OUTPUT = join(source, "..", "fallow-mod", "hooks");
const BANNER = "// Built from claude-mod/ in fallow-rs/fallow-skills. Do not edit; run `npm run build`.";

/**
 * Writes `fallow-view.d.mts` next to the bundle. `claude plugin validate --strict` type-checks
 * `fallow-mod.ts`, and an import of `fallow-view.mjs` without types fails that check.
 */
const writeViewTypes = async (outdir) => {
  const declarations = await mkdtemp(join(tmpdir(), "fallow-mod-types-"));
  try {
    const tsc = join(source, "node_modules", ".bin", "tsc");
    const args = ["-p", join(source, "tsconfig.json"), "--noEmit", "false", "--declaration", "--emitDeclarationOnly"];
    const result = spawnSync(tsc, [...args, "--rootDir", join(source, ".."), "--outDir", declarations], { stdio: "inherit" });
    if (result.status !== 0) throw new Error("tsc could not write the declarations of view.ts");
    const types = await readFile(join(declarations, "claude-mod", "src", "view.d.ts"), "utf8");
    if (/^\s*(import|export .* from)\b/m.test(types)) throw new Error("view.d.ts must not import other files");
    await writeFile(join(outdir, "fallow-view.d.mts"), `${BANNER}\n${types}`);
  } finally {
    await rm(declarations, { recursive: true, force: true });
  }
};

/**
 * Writes the mod into a hooks folder. Claude Code reads the hooks module as source: `register` and
 * each `$` call must stay as written. So `fallow-mod.ts` is copied with one import changed, and only
 * `view.ts` with the shared `agent-view/` core is bundled into `fallow-view.mjs`. A mod loads only
 * files of its own plugin folder, so the core cannot stay a separate import.
 */
export const buildMod = async (outdir = DEFAULT_OUTPUT) => {
  await mkdir(outdir, { recursive: true });
  await build({
    entryPoints: [join(source, "src", "view.ts")],
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2022",
    outfile: join(outdir, "fallow-view.mjs"),
    legalComments: "none",
    banner: { js: BANNER },
    logLevel: "warning",
  });
  const mod = await readFile(join(source, "src", "fallow-mod.ts"), "utf8");
  if (!mod.includes('from "./view.ts"')) throw new Error("fallow-mod.ts must import ./view.ts");
  await writeFile(
    join(outdir, "fallow-mod.ts"),
    `${BANNER}\n${mod.replace('from "./view.ts"', 'from "./fallow-view.mjs"')}`,
  );
  await writeViewTypes(outdir);
  console.log(`Built the Fallow mod into ${outdir}`);
};

/** Bundles one test file with its fixtures, for `claude plugin test` in a staging folder. */
export const buildTest = async (entry, outfile) => {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2022",
    outfile,
    external: ["claude-code", "claude-code/*"],
    loader: { ".txt": "text" },
    legalComments: "none",
    logLevel: "warning",
  });
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  await buildMod(values.out ?? DEFAULT_OUTPUT);
}
