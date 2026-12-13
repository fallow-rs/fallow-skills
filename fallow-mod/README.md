# Fallow mod for Claude Code

This plugin adds the Fallow mod to Claude Code. After a `Read`, `Edit` or
`Write` of a source file, the mod runs
`fallow inspect --file <path> --cloud --format compact` and adds the output to
the tool result. The output has the static findings of the file. With a Fallow
Cloud key from `fallow cloud login`, it also has the production data of each
function. The mod also sets a status line entry, for example
`fallow user.ts: 2 findings | prod 1 called, 1 never_called`.

## Install

```bash
/plugin marketplace add fallow-rs/fallow-skills
/plugin install fallow-mod@fallow-skills
```

The mod needs the `fallow` CLI on the `PATH` and Claude Code 2.1.312 or later.
An earlier Claude Code installs the plugin but does not load the mod.

## Why a separate plugin

A mod is a `modules` entry in `hooks/hooks.json`. Codex reads the
`hooks/hooks.json` of the `fallow` plugin and refuses that key. Codex then
loads no hook of the plugin, and the commit gate does not run. Only the Claude
marketplace lists `fallow-mod`, so Codex never installs it.

## Source

Do not edit `hooks/fallow-mod.ts`, `hooks/fallow-view.mjs` or
`hooks/fallow-view.d.mts`. The build in
[`claude-mod/`](../claude-mod/README.md) writes them.
