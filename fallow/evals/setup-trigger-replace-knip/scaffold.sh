#!/usr/bin/env bash
set -euo pipefail

# Copy the TypeScript fixture into the empty run workspace and commit it, so
# the prompt names a project that exists and uses both tools.
case_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixture="$case_dir/../fixtures/ts-app"

if [ ! -f "$fixture/package.json" ]; then
  echo "scaffold: fixture not found at $fixture" >&2
  exit 1
fi

cp -R "$fixture"/. .
node -e '
const fs = require("node:fs");
const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
Object.assign(manifest.scripts, { knip: "knip", depcruise: "depcruise src" });
Object.assign(manifest.devDependencies, { "dependency-cruiser": "^17.0.0", knip: "^5.60.0" });
fs.writeFileSync("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
'
echo '{ "entry": ["src/index.ts"] }' > knip.json
echo 'module.exports = { forbidden: [{ name: "no-circular", severity: "error", from: {}, to: { circular: true } }] };' > .dependency-cruiser.cjs
git init --quiet --initial-branch=main
git add -A
git -c user.name=eval -c user.email=eval@example.invalid -c commit.gpgsign=false \
  commit --quiet -m "chore: initial fixture"
