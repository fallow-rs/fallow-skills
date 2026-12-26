# Plugin releases

Fallow uses one semantic version for its Claude marketplace entries and the
plugin manifests for Claude, Codex, Grok Build (formerly Cursor), and
`fallow-mod`. Keep those versions synchronized so the
same source commit identifies the same public plugin release everywhere.
Claude's `plugin.json` remains the runtime authority. The marketplace copy is
retained as matching directory metadata and is checked against that authority.

## Prepare a release

1. Start from an up-to-date `main`.
2. Set the next plugin version:

   ```bash
   python3 scripts/plugin_release.py set-version 1.2.0
   python3 scripts/plugin_release.py directory-bundle
   ```

   The second command writes the new version into `claude-directory/fallow/`.

3. Review the manifest diff and validate the package:

   ```bash
   python3 scripts/plugin_release.py check --expected-version 1.2.0
   python3 -m unittest discover -s scripts -p 'test_*.py'
   python3 scripts/plugin_release.py package --expected-version 1.2.0
   ```

4. Commit the version and content changes together. Merge them to `main`.

## Release publication

The `Validate` workflow publishes a GitHub Release with
`fallow-plugin-<version>-openai.zip` and `fallow-app-<version>.mcpb` whenever
any of these events passes validation on `main`:

1. A merge to `main` advances `fallowVersion` in `source-lock.json` (for
   example, the release sync pull request opened by `fallow-rs/fallow` after a
   Fallow release is live on npm).
2. A maintainer runs `Validate` with `workflow_dispatch` on `main` and sets
   `publish_release: true` (for standalone plugin releases that do not change
   `fallowVersion`).
3. A maintainer pushes a signed tag `v<version>` pointing to `main`:

   ```bash
   git tag -s v1.2.0 -m "v1.2.0"
   git push origin v1.2.0
   ```

The workflow refuses a tag that does not match every manifest version. A
plugin-content pull request also fails unless its version has higher semantic
precedence than the base branch. An existing release asset is compared
byte-for-byte on workflow retries and is never silently replaced. Prerelease
versions such as `1.2.0-rc.1` create GitHub prereleases.

## Anthropic

The Claude marketplace reads the plugin directly from this Git repository.
Because Fallow declares an explicit version, installed copies update only after
the version changes. Third-party marketplaces do not enable auto-update by
default, so users can enable it in the marketplace settings or update manually:

```text
claude plugin marketplace update fallow-skills
claude plugin update fallow@fallow-skills
```

See Anthropic's
[marketplace versioning documentation](https://code.claude.com/docs/en/plugin-marketplaces)
for the cache and update rules.

### Claude plugin directory

The directory lists `claude-directory/fallow` as a plugin bundle. That folder
holds the skills of the plugin, a manifest without `mcpServers`, the icon, the
license and a directory README. The directory accepts hooks, scripts, local MCP
servers and files other than Markdown, text, JSON, YAML and images only from
Verified organizations, and Anthropic grants that label during review, so the
commit gate, the statusline command and the Fallow app stay on the marketplace
install. `python3 scripts/plugin_release.py directory-bundle` rebuilds the
folder, CI fails when it is out of date, and the skill sync of fallow rebuilds
it after each sync.

The directory package can use existing MCP connections. It cannot register a server.
The generator removes the hosted server setup instructions and adds `--without mcp` to the setup commands.
The marketplace installation and the OpenAI ZIP retain the original instructions.

The directory refuses a skill that installs or downloads a program.
The generator removes each install step and each `npx` step from the skills.
The skills refer the user to the install section of the directory README.
That section names one exact release of `fallow` and of `cargo-fallow`.
`source-lock.json` sets the `fallow` release. `CARGO_FALLOW_VERSION` in `scripts/plugin_release.py` sets the `cargo-fallow` release.
The `directory-bundle` command, with or without `--check`, fails when a skill still has such a step.
The command also fails when a rewrite matches no text, because the source skill has a new wording.
To fix a failure, update `DIRECTORY_INSTALL_REWRITES`. CI runs the same check.

The directory accepts up to 500 KiB of text from an unverified organization.
The generator replaces the CLI pages in `DIRECTORY_CLI_HELP` with short pages.
Each short page names the `fallow` commands that print the reference. The marketplace retains the complete files.
The `agent` page is a short setup page without the MCP step. The bundle holds each other CLI page in full, without install steps. When the total is too large, add a page to `DIRECTORY_CLI_HELP`.
The directory README does not name the marketplace plugin, because the directory refuses a listing that sends users to another install.
The generator checks the total before it replaces the bundle. CI runs the same check.

The listing follows `main`, so a merged version bump is a new directory
version. The directory does not take `.mcpb` desktop extensions either, so the
Fallow app reaches Claude only through the marketplace install.

To submit or to check the listing:

1. Run `claude plugin validate ./claude-directory/fallow` from the repository root.
2. Open the [developer portal](https://claude.ai/directory/manage) in the Fallow
   organization, select **Submit new**, then **Plugin bundle**.
3. Enter `fallow-rs/fallow-skills` as the repository and `claude-directory/fallow`
   as the plugin path. Select **Validate**, and fix each finding that blocks.
4. Answer the data handling questions from the privacy section of
   `fallow/README.md`. The plugin reads no personal data, keeps no data, and
   sends data only when the user runs a Fallow Cloud command.
5. Select **Submit for review**, and keep the GitHub push webhook.

A reviewer reads the first version before it goes live.

### Claude Desktop extension

Each tag release also attaches `fallow-app-<version>.mcpb`, which
`plugin_release.py package-desktop` builds from the committed app bundle. It is
for people who install the app by hand in Claude Desktop. Users install a new
version by hand, so the README points to the release page, not a fixed file.
Desktop chat calls the extension through a bridge and shows the result as text.
It loads the dashboard view but does not send it the result, so the view shows a
note after 20 seconds.

### Pinned npx release

`fallowVersion` in `source-lock.json` is the single source of truth for the
published `fallow` npm release that every launcher in this repository pins.
`codex-app/src/server/fallow-cli.ts` imports `fallowVersion` from
`source-lock.json`, and `Validate` checks every skill, the Grok Build manifest,
`README.md`, and the built `fallow/codex-app/server.mjs` against it.

To raise the pinned Fallow release by hand:

```bash
python3 scripts/plugin_release.py set-fallow-version <version>
(cd codex-app && npm run build)
python3 scripts/plugin_release.py directory-bundle
python3 scripts/plugin_release.py check-fallow-version
```

## OpenAI

OpenAI public updates use the skills-only ZIP attached to the matching GitHub
release. Download that exact asset and upload it to the existing Fallow Code
Analysis plugin at https://platform.openai.com/plugins. Do not rebuild the ZIP
by hand. Select the Fallow organization first: an upload needs a verified
developer identity, and the personal organization has none.

The package intentionally contains the Codex manifest and only the skills and
visual assets referenced by it. OpenAI refuses a ZIP with lifecycle hooks or
app references. It excludes the Claude manifest,
MCP configuration, app configuration, screenshots, and unrelated repository
files. OpenAI requires the plugin name to remain stable and the manifest version
to change for a new release. See the
[skills-only archive validation rules](https://learn.chatgpt.com/docs/plugin-submission-errors)
for these update constraints.

The listing reads `websiteURL`, `supportURL`, `privacyPolicyURL` and
`termsOfServiceURL` from the `interface` of `fallow/.codex-plugin/plugin.json`.
A skills-only plugin needs no review test cases and no demo recording.

The directory cannot list the Fallow app. The portal connects only to a remote
MCP server by URL, and the app server runs locally. OpenAI also does not add an
MCP server to an existing skills-only plugin, so a hosted server needs a new
plugin. The app stays on the marketplace install.

Before submitting the update:

1. Summarize the changes since the previous submitted version in release notes.
2. Check the automated findings under Metadata & Skills. Copy them into an
   issue or a session when the package needs a fix.
3. Recheck the listing, policies, regional availability, and attestations.

OpenAI checks each skill before it enables submission. Wait for all checks to pass.
The publisher must confirm the attestations for each upload.
After approval, select the approved version and choose **Publish Version**.

After approval and publication:

1. Open the Plugins Directory in ChatGPT or Codex.
2. Confirm the displayed Fallow version matches the release tag.
3. Add Fallow with the `+` picker and run one starter prompt.
4. Confirm the response uses the updated skill behavior.

See OpenAI's
[plugin submission documentation](https://learn.chatgpt.com/docs/submit-plugins)
for the current review and publication flow.
