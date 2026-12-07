# Fallow

Agent skills and public documentation MCP for [Fallow](https://fallow.tools): keep TypeScript, JavaScript, and Rust codebases clean without reading every line. No account is required.

## Skills

Loaded dynamically from [`fallow-rs/fallow-skills`](https://github.com/fallow-rs/fallow-skills) (`fallow/skills`):

- `fallow`: dead code, duplication, circular dependencies, complexity, architecture boundaries, and runtime coverage
- `fallow-review`: graph-grounded code review briefs for changed code
- `fallow-mutation`: mutation testing for TypeScript and JavaScript
- `fallow-setup`: repository quality-tooling and CI gate setup
- `fallow-cloud-setup`: Fallow Cloud beacon and CI pipeline setup
- `cargo-fallow`: Rust workspace analysis and mutation testing

## Tools

Wraps the public Fallow documentation MCP server at `https://fallow.tools/docs/mcp`:

- `search_docs`: search pages, sections, CLI flags, and config keys
- `read_page`: read a documentation page or section as Markdown
- `list_pages`: list documentation pages by tab or group
- `grep_docs`: search exact text across the documentation
- `get_cli_flag`: look up one CLI flag
- `read_skill`: read the public Fallow skill
- `submit_feedback`: generate a prefilled GitHub issue link

## Fallow Cloud

For hosted production runtime data, install `@fallow/fallow-cloud` separately.
