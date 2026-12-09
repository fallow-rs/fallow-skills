# Dependency decisions

A `dependency` decision batches the changed entries of one `package.json` by kind. This file holds the details that apply when you frame one.

- `blast` and `internal_consumer_count` are each a union over the batched packages.
- An entry outside `dependencies` shows a `(dev)`, `(optional)`, or `(peer)` tag in the question.
- `digest.deltas` carries the keys as `dependency_added` (`<manifest>::<name>`) and `dependency_major_bumped` (`<manifest>::<name>@<from>-><to>`); both lists are always present, possibly empty.
- Minor and patch bumps and non-numeric ranges (workspace, file, git, tags) are never candidates.
- A `dependency` decision has no `suppress` action: it anchors on `package.json`, which cannot carry a comment, so never paste a `// fallow-ignore` line into a manifest.
- The `decision_surface` MCP tool surfaces the same dependency decisions as the CLI.
- Framing rule: cite the changelog question ("which documented change in `<from>` to `<to>` reaches these N importers?"); do not guess the behavior change.
