# Fallow public skills

This public repository owns portable end-user skills for the released Fallow
product. It does not own Fallow maintainer workflows, private cloud knowledge,
or public user documentation.

## Start here

- Skill content lives under `fallow/skills/`.
- Each skill listed in `source-lock.json` follows the pinned public product
  contract. The lock declares `commit` (the Fallow source commit),
  `fallowVersion` (the published `fallow` npm release pinned across every
  launcher and `codex-app`), and one entry per released Fallow skill with a
  source root, a target root, and transforms. Use
  `python3 scripts/plugin_release.py set-fallow-version <version>` followed by
  `(cd codex-app && npm run build)` and
  `python3 scripts/plugin_release.py directory-bundle` to update `fallowVersion`.
- `cargo-fallow-source-lock.json` pins the `cargo-fallow` skill from
  `fallow-rs/cargo-fallow` in the same shape. Run the check with
  `--lock cargo-fallow-source-lock.json`.
- Skills that no lock lists, such as `fallow-review`, belong to this
  repository. The source contract check ignores them.
- Do not edit `fallow/skills/fallow`, `fallow-setup` or `cargo-fallow` here.
  Edit the source repository; the sync pull request brings the change.
- `claude-directory/fallow/` is generated. After a change under
  `fallow/skills/`, run `python3 scripts/plugin_release.py directory-bundle`.
- A change under `fallow/` or `fallow-mod/` needs a higher version in all plugin
  manifests. `python3 scripts/plugin_release.py set-version <version>` sets them.
  The pre-commit hook and CI refuse the change without it.
- Agent-specific interface files may wrap a skill, but must not fork its
  authored instructions.
- `codex-app/` holds the source of the Fallow app for Codex: an MCP server and
  an MCP App that use the OpenAI MCP extensions. `npm run build` there writes
  the bundled output to `fallow/codex-app/`, which is committed because a
  plugin install runs no build step. CI rebuilds it and fails on a difference.
  Never edit `fallow/codex-app/` by hand. See `codex-app/README.md`.
- `agent-view/` holds the TypeScript core that the Codex app and the Claude
  Code mod share: contracts, normalization, the view model of
  `fallow inspect --cloud`, and one fixture set. It imports no `node:` module.
  `npm test` in `codex-app/` runs its tests.
- `claude-mod/` holds the source of the Fallow mod for Claude Code. `npm run
  build` there writes the mod into `fallow-mod/hooks/`, which is committed. CI
  rebuilds it and fails on a difference. The mod ships in the separate
  `fallow-mod` plugin, which only the Claude marketplace lists: Codex refuses
  the `modules` key and would then drop the commit gate of `fallow`. Never add
  `modules` to `fallow/hooks/hooks.json`. `npm test` there needs Claude Code; it
  runs `claude plugin validate` and `claude plugin test` on a staged copy.
- `executor-apps/` holds the Executor apps for Fallow (`fallow` for
  zero-account skills and public docs MCP, and `fallow-cloud` for the hosted
  Fallow Cloud MCP server). See `executor-apps/README.md`.
- The OpenAI directory submission stays skills-only.
  `fallow/.codex-plugin/skills-only.json` tells `scripts/plugin_release.py`
  which manifest fields and skills to leave out of that ZIP.
- Public user guidance belongs in
  [`fallow-rs/docs`](https://github.com/fallow-rs/docs).
- Open-source maintainer workflows belong in
  [`fallow-rs/fallow`](https://github.com/fallow-rs/fallow).

## Validation

Run the checks for the paths that you changed:

| Changed path | Checks |
|---|---|
| `fallow/skills/**` | `python3 scripts/validate_skill_frontmatter.py .`, `python3 scripts/plugin_release.py directory-bundle`, `node --test scripts/*.test.mjs` |
| `codex-app/**` or `agent-view/**` | `(cd codex-app && npm ci && npm run check)` |
| `claude-mod/**` | `(cd claude-mod && npm ci && npm run check)`; `npm test` there needs Claude Code |
| `scripts/**` | `node --test scripts/*.test.mjs` and `python3 -m unittest discover -s scripts -p 'test_*.py'` |

CI runs the source contract checks against the pinned commits. Run them
locally only when you change a lock file or `check-source-contract.mjs`:

```bash
FALLOW_SOURCE_DIR=/path/to/pinned/fallow node scripts/check-source-contract.mjs
CARGO_FALLOW_SOURCE_DIR=/path/to/pinned/cargo-fallow node scripts/check-source-contract.mjs --lock cargo-fallow-source-lock.json
```

The source contract check fails closed when the pinned source is absent,
incorrect, or has drifted. Never copy private content or machine-local paths
into this repository.

Keep skills concise, use progressive disclosure through direct references, and
require a dry run before destructive Fallow operations.

## Write for the reader

Write code comments, docs, commit messages, PR text, and changelog entries
for a reader who did not see the session. Do not put the conversation, the
prompt, discarded attempts, or the edit history into them. Describe the code
as it is now. For a regression, state what breaks without the code, and link
the issue. `scripts/check-comment-quality.mjs` blocks narration and history
comments in the `.githooks/pre-commit` hook, in the `Validate` CI workflow,
and in Claude edits.

## Task completion

A task is done only when all of these are true:

- every pull request of the task is merged to `main`, and the CI of the
  merged commit is green;
- every companion pull request in another repository is merged;
- every follow-up that the work found is fixed, or has a GitHub issue that
  the final report links;
- the touched branches and worktrees are clean.

An open pull request is not done. This is also true while CI runs. A note in a
scratch file or in the chat report does not track a follow-up. When a merge is
blocked, report the pull request, the blocker, and the next action.

Sign each commit with `git commit -S -s`. The DCO check requires the sign-off.
