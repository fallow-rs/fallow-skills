# Review checks across v3 and v4

Run `fallow --version` in the same environment as the job. Inspect the saved report separately. A job that upgrades the CLI can still read reports from an earlier run. The bundled v3 CLI and its reference use the v3 names. Apply the following changes only to workflows that target v4.

## Check the scope

Keep the analyses and the rules of the original run. Check each option against the installed command's help.

| Purpose | CLI | MCP | Node | Action | GitLab |
|---|---|---|---|---|---|
| Include analyses | `--only-analyses` | `only_analyses` | `onlyAnalyses` | `only-analyses` | `FALLOW_ONLY_ANALYSES` |
| Exclude analyses | `--skip-analyses` | `skip_analyses` | `skipAnalyses` | `skip-analyses` | `FALLOW_SKIP_ANALYSES` |
| Include rules | `--only-rules` | `only_rules` | `onlyRules` | `only-rules` | `FALLOW_ONLY_RULES` |
| Exclude rules | `--skip-rules` | `skip_rules` | `skipRules` | `skip-rules` | `FALLOW_SKIP_RULES` |

Map v3 `--only` and `--skip` to the analysis options. Map a rule flag such as `--unused-exports` to `--only-rules unused-export`. Use a group such as `cycles` only for rule selection.

## Check each rule code

Use the v4 report's `findings[].rule` value for the configuration key, suppression token and `fallow explain` argument. Read the capability manifest's `rules` list in v4 and `issue_types` in v3.

- Replace `unused-exports` with `unused-export` and `require-suppression-reason` with `missing-suppression-reason`.
- Check that `coverage-gaps` and `weakened-tests` became `coverage-gap` and `weakened-test` in saved keys as well as in comments.
- When a change preserves a v3 `boundary-violation` setting, check its value on all three v4 codes. They are `boundary-violation`, `boundary-coverage` and `boundary-call-violation`.

## Verify the findings

| Check | v3 | v4 |
|---|---|---|
| Trace a clone group | `fallow dupes --trace <id>` | `fallow duplication --trace <id>` |
| Read a combined report | `dupes.clone_groups` | `duplication.findings` with rule `code-duplication` |
| Read the total | `total_issues` | `total_findings` |
| Enforce the gate | `--fail-on-issues` | `--fail-on-findings` |
| Action input and output | `fail-on-issues`, `issues` | `fail-on-findings`, `findings` |
| GitLab variable | `FALLOW_FAIL_ON_ISSUES` | `FALLOW_FAIL_ON_FINDINGS` |

Use the v4 `duplication` name for the command, report kind, analysis and baseline section. Check the configuration for `duplication`, `audit.duplication`, `production.duplication` and `baselines.duplication`. Compare counts from the same commit and scope. If a field is missing, verify the writer's version before reporting a zero count.
