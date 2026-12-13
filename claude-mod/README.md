# Fallow mod for Claude Code

A hooks module for Claude Code. After a `Read`, `Edit` or `Write` of a source
file, it runs `fallow inspect --file <path> --cloud --format compact` and adds
the output to the tool result: the static findings of the file and, with a
Fallow Cloud key from `fallow cloud login`, the production data of each
function. It also sets a status line entry, for example
`fallow user.ts: 2 findings | prod 1 called, 1 never_called`.

The run has a budget of 2 seconds. A failed start, a timeout, a non-zero exit or
empty output adds nothing, and the tool result stays as it was. A call that adds
nothing also clears the status line entry, so the entry never names an earlier
file.

The mod ships in the separate [`fallow-mod`](../fallow-mod/README.md) plugin.
That page tells why and how to install it.

## Layout

```text
src/fallow-mod.ts   The hooks module. The build copies it, because Claude Code reads it as source.
src/view.ts         The command, the reading of its result and the status line. Bundled with agent-view/.
test/mod.test.ts    claude plugin test, over the terminal and desktop surfaces, with a fake process.
types/              The small part of the mod API that CI type-checks against.
scripts/            build.mjs, plugin-test.mjs and compat-claude.sh.
```

## Develop

```bash
npm ci
npm run check   # typecheck and build into ../fallow-mod/hooks/
npm test        # needs Claude Code: stages the plugin, runs claude plugin validate and test
```

Commit the build output in `fallow-mod/hooks/`. CI rebuilds it and fails on a
difference. `CLAUDE_BIN=/path/to/claude npm test` tests another Claude Code
build.

`scripts/compat-claude.sh /path/to/claude` installs `fallow` and `fallow-mod`
from this marketplace into that Claude Code build, in a temporary `HOME`. It
prints the hook load lines of the debug log. Use it to check a Claude Code
release before you change `fallow-mod/hooks/hooks.json`.
