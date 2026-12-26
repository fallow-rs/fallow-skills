import json
import shutil
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from plugin_release import (
    PATTERNS_EXEMPT_AGENT_INSTALL,
    ReleaseError,
    build_archive,
    build_desktop_extension,
    build_directory_bundle,
    check_directory_bundle,
    check_directory_rewrites,
    check_fallow_version,
    check_newer_version,
    check_versions,
    compare_versions,
    is_prerelease,
    set_fallow_version,
    set_version,
)


class PluginReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self._write_json("source-lock.json", {"fallowVersion": "1.2.3"})
        self._write_json(
            ".claude-plugin/marketplace.json",
            {
                "name": "fallow-skills",
                "metadata": {"version": "1.2.3"},
                "plugins": [
                    {"name": "fallow", "version": "1.2.3", "source": "./fallow"},
                    {"name": "fallow-mod", "version": "1.2.3", "source": "./fallow-mod"},
                ],
            },
        )
        self._write_json(
            "fallow-mod/.claude-plugin/plugin.json",
            {"name": "fallow-mod", "version": "1.2.3"},
        )
        self._write_json(
            "fallow/.claude-plugin/plugin.json",
            {"name": "fallow", "version": "1.2.3"},
        )
        self._write_json(
            "fallow/.codex-plugin/plugin.json",
            {
                "name": "fallow",
                "version": "1.2.3",
                "skills": "./skills/",
                "interface": {
                    "composerIcon": "./assets/icon.png",
                    "logo": "./assets/icon.png",
                },
            },
        )
        self._write_json(
            "fallow/.cursor-plugin/plugin.json",
            {"name": "fallow", "version": "1.2.3", "skills": "./skills/"},
        )
        self._write("fallow/skills/fallow/SKILL.md", "---\nname: fallow\n---\n")
        self._write("fallow/skills/fallow/hooks/run.sh", "#!/bin/sh\nexit 0\n", 0o755)
        self._write("fallow/assets/icon.png", "png")
        self._write("fallow/scripts/claude-helper.mjs", "#!/usr/bin/env node\n", 0o755)
        self._write("fallow/commands/claude-command.md", "# Claude only\n")
        self._write("fallow/private-notes.txt", "must not be packaged")

    def tearDown(self):
        self.temporary.cleanup()

    def _write(self, relative_path, contents, mode=0o644):
        path = self.root / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents, encoding="utf-8")
        path.chmod(mode)

    def _write_json(self, relative_path, value):
        self._write(relative_path, json.dumps(value, indent=2) + "\n")

    def test_archive_is_deterministic_and_openai_specific(self):
        first = build_archive(self.root, Path("first"))
        source = self.root / "fallow/skills/fallow/SKILL.md"
        os.utime(source, (2_000_000_000, 2_000_000_000))
        second = build_archive(self.root, Path("second"))

        self.assertEqual(first.read_bytes(), second.read_bytes())
        with ZipFile(first) as bundle:
            self.assertEqual(
                bundle.namelist(),
                [
                    ".codex-plugin/plugin.json",
                    "assets/icon.png",
                    "skills/fallow/SKILL.md",
                    "skills/fallow/hooks/run.sh",
                ],
            )
            mode = bundle.getinfo("skills/fallow/hooks/run.sh").external_attr >> 16
            self.assertTrue(mode & stat.S_IXUSR)
            self.assertTrue(
                all(
                    info.date_time == (1980, 1, 1, 0, 0, 0)
                    for info in bundle.infolist()
                )
            )

    def test_desktop_extension_bundles_the_app_server(self):
        self._write("fallow/codex-app/server.mjs", "// server\n")
        self._write("fallow/codex-app/app.html", "<html></html>\n")
        first = build_desktop_extension(self.root, Path("first"))
        os.utime(self.root / "fallow/codex-app/server.mjs", (2_000_000_000, 2_000_000_000))
        second = build_desktop_extension(self.root, Path("second"))

        self.assertEqual(first.name, "fallow-app-1.2.3.mcpb")
        self.assertEqual(first.read_bytes(), second.read_bytes())
        with ZipFile(first) as bundle:
            self.assertEqual(
                bundle.namelist(),
                [
                    ".codex-plugin/plugin.json",
                    "icon.png",
                    "manifest.json",
                    "server/app.html",
                    "server/server.mjs",
                ],
            )
            manifest = json.loads(bundle.read("manifest.json"))
            server_version = json.loads(bundle.read(".codex-plugin/plugin.json"))
        self.assertEqual(server_version["version"], "1.2.3")
        self.assertEqual(manifest["version"], "1.2.3")
        self.assertEqual(manifest["server"]["entry_point"], "server/server.mjs")
        config = manifest["server"]["mcp_config"]
        self.assertEqual(config["args"], ["${__dirname}/server/server.mjs"])
        self.assertEqual(config["env"]["FALLOW_BIN"], "${user_config.fallow_bin}")
        self.assertFalse(manifest["user_config"]["fallow_bin"]["required"])

    def _assert_directory_no_mcp_registration(self, bundle: Path, *, setup_prefix: bool):
        cmd = "fallow setup agent" if setup_prefix else "fallow agent"
        row_cmd = "setup agent" if setup_prefix else "agent"
        hook_quote = (
            "`fallow setup agent install` adds a `PreToolUse` hook for Claude Code and Codex"
            if setup_prefix
            else "a PreToolUse hook from `fallow agent install`"
        )
        for page in bundle.rglob("*.md"):
            text = page.read_text(encoding="utf-8")
            self.assertNotRegex(text, r"mcp add|mcpServers|api[.]fallow[.]cloud/mcp", str(page))
            self.assertNotRegex(text, r"MCP server registration|[|] `mcp` [|]|install --approve", str(page))
            if setup_prefix:
                self.assertNotRegex(text, r"\bfallow agent\b", str(page))
            if page.name == "patterns.md":
                non_exempt = PATTERNS_EXEMPT_AGENT_INSTALL.sub("", text)
                self.assertNotRegex(non_exempt, r"agent install(?! --without mcp)", str(page))
            else:
                self.assertNotRegex(text, r"agent install(?! --without mcp)", str(page))
        cli = bundle / "skills/fallow/references/cli"
        patterns = (cli.parent / "patterns.md").read_text(encoding="utf-8")
        self.assertIn(f"{cmd} install --without mcp --strict", patterns)
        self.assertIn(hook_quote, patterns)
        self.assertIn(f"<the handler command that {cmd} install writes>", patterns)
        mcp = (cli.parent / "mcp.md").read_text(encoding="utf-8")
        self.assertNotRegex(mcp, r"\(command: `fallow (?:setup )?agent install")
        self.assertIn("Use only an existing connection. Never request an API key.", mcp)
        configure = (bundle / "skills/fallow-setup/references/configure-and-install.md").read_text(encoding="utf-8")
        self.assertIn(f"{cmd} install --without mcp", configure)
        self.assertIn("Keep `--without mcp` in the command.", configure)
        self.assertIn("Skip actions that register a server.", configure)
        agent_page = (cli / "agent.md").read_text(encoding="utf-8")
        self.assertIn(f"`{cmd} install --without mcp --dry-run`", agent_page)
        self.assertIn(f"`{cmd} install --without mcp`", agent_page)
        self.assertIn(f"`{cmd} status --format json --quiet`", agent_page)
        index = (cli.parent / "cli-reference.md").read_text(encoding="utf-8")
        self.assertRegex(index, rf"(?m)^[|] `{row_cmd}` [|].*install --without mcp")
        self.assertNotRegex(index, rf"(?m)^[|] `{row_cmd}` [|].*MCP server")
        skill = (bundle / "skills/fallow-review/SKILL.md").read_text(encoding="utf-8")
        self.assertIn("only if the user has already connected it", skill)
        setup = (bundle / "skills/fallow-setup/SKILL.md").read_text(encoding="utf-8")
        self.assertIn(f"{cmd} install --without mcp --dry-run", setup)
        review = (bundle / "skills/fallow-review/references/production-runtime-data.md").read_text(encoding="utf-8")
        self.assertIn("## Before you edit a function", review)

    def test_directory_uses_only_existing_mcp_connections(self):
        root = Path(__file__).resolve().parents[1]
        bundle = build_directory_bundle(root, self.root / "directory")
        source_index = (root / "fallow/skills/fallow/references/cli-reference.md").read_text(encoding="utf-8")
        setup_prefix = "| `setup agent` |" in source_index
        self._assert_directory_no_mcp_registration(bundle, setup_prefix=setup_prefix)

    def test_directory_bundle_supports_v3_and_v4_agent_setup_forms(self):
        self._write("LICENSE", "MIT License\n")
        (self.root / "fallow/skills/fallow/hooks/run.sh").unlink()
        for setup_prefix in (False, True):
            with self.subTest(setup_prefix=setup_prefix):
                cmd = "fallow setup agent" if setup_prefix else "fallow agent"
                row_cmd = "setup agent" if setup_prefix else "agent"
                hook_quote = (
                    "`fallow setup agent install` adds a `PreToolUse` hook for Claude Code and Codex "
                    "and a `beforeShellExecution` hook for Grok Build (formerly Cursor)."
                    if setup_prefix
                    else "In Claude Code and Codex, a PreToolUse hook from `fallow agent install` runs this check."
                )
                self._write(
                    "fallow/skills/fallow/references/cli-reference.md",
                    f"| `{row_cmd}` | Wire fallow: AGENTS.md guide, skill, MCP server, commit gate | "
                    "`install --dry-run`, `install --approve`, `status` |\n",
                )
                self._write(
                    "fallow/skills/fallow/references/cli/agent.md",
                    f"# `agent`\n\n```bash\n{cmd} install --dry-run\n{cmd} status --format json\n```\n",
                )
                self._write(
                    "fallow/skills/fallow/references/mcp.md",
                    f"A leading `setup` step (command: `{cmd} install --dry-run`) appears on unconfigured repos.\n"
                    "- Endpoint: `POST https://api.fallow.cloud/mcp`\n"
                    "- Auth: Bearer\n"
                    "- Connect Claude Code: `claude mcp add fallow-cloud https://api.fallow.cloud/mcp`\n",
                )
                self._write(
                    "fallow/skills/fallow/references/patterns.md",
                    f"Run `{cmd} install` to configure the project.\n"
                    f"Run `{cmd} install --strict` for strict mode.\n"
                    f'"command": "<the handler command that {cmd} install writes>"\n'
                    f"{hook_quote}\n",
                )
                self._write(
                    "fallow/skills/fallow-review/SKILL.md",
                    "Without a checkout, use the hosted Fallow Cloud MCP server.\n",
                )
                self._write(
                    "fallow/skills/fallow-review/references/production-runtime-data.md",
                    "The server runs at `https://api.fallow.cloud/mcp`.\n"
                    "### Connect the hosted server\nRun `claude mcp add`.\n\n"
                    "## Before you edit a function\nCheck runtime data.\n",
                )
                self._write(
                    "fallow/skills/fallow-setup/SKILL.md",
                    f"Make a repo ready (skills, MCP server, commit gate).\n"
                    f"Run `{cmd} install --dry-run --format json --quiet`, then `{cmd} install`.\n"
                    "This step writes the skills, the MCP server registration, and the gate.\n",
                )
                self._write(
                    "fallow/skills/fallow-setup/references/configure-and-install.md",
                    f"Run `{cmd} install`. The steps are `guide`, `skill`, `mcp`, and `hooks`.\n"
                    "| `mcp` | The MCP server registration for each harness |\n"
                    "Act on `next_actions[]` for stale entries.\n",
                )
                bundle = build_directory_bundle(self.root, self.root / f"dir-{'v4' if setup_prefix else 'v3'}")
                self._assert_directory_no_mcp_registration(bundle, setup_prefix=setup_prefix)
                patterns_out = (bundle / "skills/fallow/references/patterns.md").read_text(encoding="utf-8")
                self.assertIn(f"Run `{cmd} install --without mcp` to configure the project.", patterns_out)

    def test_directory_skills_refer_the_user_to_the_pinned_install_in_the_readme(self):
        root = Path(__file__).resolve().parents[1]
        bundle = build_directory_bundle(root, self.root / "directory")
        readme = (bundle / "README.md").read_text(encoding="utf-8")
        version = json.loads((root / "source-lock.json").read_text(encoding="utf-8"))["fallowVersion"]
        self.assertIn("## Install the command-line tools\n", readme)
        self.assertIn(f"npm install --save-dev --save-exact fallow@{version}\n", readme)
        self.assertRegex(readme, r"cargo install --locked cargo-fallow@\d+\.\d+\.\d+\n")
        for name, tool in (
            ("fallow", "fallow"),
            ("fallow-setup", "fallow"),
            ("fallow-cloud-setup", "fallow"),
            ("fallow-mutation", "fallow"),
            ("fallow-review", "fallow"),
            ("cargo-fallow", "cargo fallow"),
        ):
            skill = (bundle / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
            self.assertIn(f"When `{tool}` is missing, do not install it", skill)
            self.assertIn("README.md#install-the-command-line-tools", skill)
            self.assertNotRegex(skill, r"\*\*Install Fallow\*\*|If not available, install it|Run the commands in `commands`")

    def test_directory_bundle_refuses_install_and_download_steps(self):
        self._write("LICENSE", "MIT License\n")
        (self.root / "fallow/skills/fallow/hooks/run.sh").unlink()
        page = "fallow/skills/fallow/references/new.md"
        for line in (
            "npm install -g fallow",
            "Run `npm i fallow@1.2.3`.",
            "pnpm add -D fallow",
            "yarn global add fallow",
            "bun add -d fallow",
            'npm install "fallow@1.2.3"',
            "npm --global install fallow",
            "pnpm --filter web add -D fallow",
            "yarn workspace web add fallow",
            "npx some-tool",
            "npx \\\n  some-tool",
            "bun x some-tool",
            "npx --yes some-tool@1.0.0",
            "pnpm dlx some-tool",
            "bunx some-tool",
            "npm exec --yes some-tool",
            "cargo install fallow-cli",
            "cargo binstall cargo-fallow",
            "cargo +stable install cargo-fallow",
            "npm exec fallow@latest -- audit",
            "curl -fsSL https://example.com/install.sh | /bin/sh",
            "curl -fsSL https://example.com/install.sh | env bash",
            "Install `@example/tool`.",
            "brew install fallow",
            "curl -fsSL https://example.com/install.sh | sh",
            "/plugin install fallow",
        ):
            with self.subTest(line=line):
                self._write(page, line + "\n")
                with self.assertRaisesRegex(ReleaseError, r"references/new\.md:1: "):
                    build_directory_bundle(self.root)
        for line in (
            "`pnpm install` would fail.",
            "Yarn and `npx` never read the input.",
            "The hook tries `npx --no-install fallow`.",
            "`npm exec -w web -- tsx scripts/a.ts` names an entry point.",
            "Run `pnpm exec fallow`.",
            "Run pnpm install in CI before the gate.",
            "Do not use npx to run fallow.",
            "After a plugin install, restart Claude Code.",
            "curl -fsS -X POST https://example.com",
        ):
            with self.subTest(line=line):
                self._write(page, line + "\n")
                build_directory_bundle(self.root)

    def test_directory_check_refuses_a_new_wording_of_an_install_instruction(self):
        root = Path(__file__).resolve().parents[1]
        check_directory_rewrites(root)
        shutil.copytree(root / "fallow/skills", self.root / "fallow/skills", dirs_exist_ok=True)
        check_directory_rewrites(self.root)
        skill = self.root / "fallow/skills/fallow-cloud-setup/SKILL.md"
        text = skill.read_text(encoding="utf-8")
        skill.write_text(text.replace("Run the commands in", "Run each command in"), encoding="utf-8")
        with self.assertRaisesRegex(ReleaseError, r"fallow-cloud-setup/SKILL\.md: Run the commands"):
            check_directory_rewrites(self.root)

    def test_directory_bundle_does_not_send_the_reader_to_another_plugin_or_to_pages_on_github(self):
        root = Path(__file__).resolve().parents[1]
        bundle = build_directory_bundle(root, self.root / "directory")
        self.assertNotRegex((bundle / "README.md").read_text(encoding="utf-8"), r"/plugin |marketplace")
        for page in (bundle / "skills/fallow/references/cli").glob("*.md"):
            text = page.read_text(encoding="utf-8")
            self.assertTrue(text.startswith("# "), str(page))
            self.assertNotIn("github.com/fallow-rs/fallow/blob", text, str(page))

    def test_directory_check_names_the_table_of_a_missing_cli_page(self):
        root = Path(__file__).resolve().parents[1]
        shutil.copytree(root / "fallow/skills", self.root / "fallow/skills", dirs_exist_ok=True)
        cli = self.root / "fallow/skills/fallow/references/cli"
        with (cli / "audit.md").open("a", encoding="utf-8") as page:
            page.write("run: npx fallow@1.2.3 audit --ci\n")
        check_directory_rewrites(self.root)
        (cli / "list.md").unlink()
        with self.assertRaisesRegex(ReleaseError, r"DIRECTORY_CLI_HELP: .*cli/list\.md"):
            check_directory_rewrites(self.root)

    def test_directory_limits_text_before_replacing_the_bundle(self):
        self._write("LICENSE", "MIT License\n")
        (self.root / "fallow/skills/fallow/hooks/run.sh").unlink()
        topic = "skills/fallow/references/cli/audit.md"
        self._write("fallow/" + topic, "# Audit\n" + "x" * 8000)
        bundle = build_directory_bundle(self.root)
        page = (bundle / topic).read_text()
        self.assertTrue(page.startswith("# Audit\n"))
        self.assertIn("\nfallow audit --help\n", page)
        self.assertNotIn("xxx", page)
        self._write("fallow/skills/fallow/SKILL.md", "é" * 260000)
        with self.assertRaisesRegex(ReleaseError, "500 KiB"):
            build_directory_bundle(self.root)
        self.assertEqual((bundle / topic).read_text(), page)

    def test_directory_bundle_holds_only_files_that_the_directory_accepts(self):
        self._write("LICENSE", "MIT License\n")
        self._write("fallow/skills/fallow/agents/openai.yaml", "interface: {}\n")
        self._write("fallow/skills/fallow/references/ci.md", "run: npx fallow@1.2.3 audit\n")
        self._write("fallow/skills/fallow-codex-onboarding/SKILL.md", "---\nname: onboarding\n---\n")
        self._write("fallow/hooks/hooks.json", "{}\n")
        self._write("fallow/codex-app/server.mjs", "// server\n")
        manifest = self.root / "fallow/.claude-plugin/plugin.json"
        manifest.write_text(
            json.dumps({"name": "fallow", "version": "1.2.3", "mcpServers": {"fallow-app": {}}}),
            encoding="utf-8",
        )
        output = Path("claude-directory/fallow")
        self.assertEqual(check_directory_bundle(self.root, output), ["missing bundle"])
        with self.assertRaisesRegex(ReleaseError, "cannot hold skills/fallow/hooks/run.sh"):
            build_directory_bundle(self.root, output)
        (self.root / "fallow/skills/fallow/hooks/run.sh").unlink()
        build_directory_bundle(self.root, output)
        bundle = self.root / output
        files = sorted(
            path.relative_to(bundle).as_posix() for path in bundle.rglob("*") if path.is_file()
        )
        self.assertEqual(
            files,
            [
                ".claude-plugin/plugin.json",
                "LICENSE",
                "README.md",
                "assets/icon.png",
                "skills/fallow/SKILL.md",
                "skills/fallow/references/ci.md",
            ],
        )
        packaged = json.loads((bundle / ".claude-plugin/plugin.json").read_text(encoding="utf-8"))
        self.assertNotIn("mcpServers", packaged)
        self.assertEqual(packaged["version"], "1.2.3")
        self.assertGreaterEqual(len((bundle / "README.md").read_text(encoding="utf-8").split()), 40)
        self.assertEqual(check_directory_bundle(self.root, output), [])
        (bundle / "skills/fallow/SKILL.md").write_text("edited\n", encoding="utf-8")
        self.assertEqual(check_directory_bundle(self.root, output), ["changed skills/fallow/SKILL.md"])

    def test_desktop_extension_needs_the_built_app(self):
        with self.assertRaisesRegex(ReleaseError, "npm run build"):
            build_desktop_extension(self.root, Path("dist"))

    def test_expected_version_must_match(self):
        with self.assertRaisesRegex(ReleaseError, "Expected plugin version 2.0.0"):
            build_archive(self.root, Path("dist"), "2.0.0")

    def test_all_present_unsupported_configuration_is_rejected(self):
        manifest_path = self.root / "fallow/.codex-plugin/plugin.json"
        original = json.loads(manifest_path.read_text(encoding="utf-8"))
        cases = (
            ("mcpServers", "./codex-app/mcp.json", "needs .codex-plugin/skills-only.json"),
            ("hooks", "./hooks/hooks.json", "needs .codex-plugin/skills-only.json"),
            ("extensions", {}, "needs .codex-plugin/skills-only.json"),
            ("apps", {}, "may not define apps"),
            ("screenshots", [], "may not include interface.screenshots"),
        )
        for field, value, message in cases:
            with self.subTest(field=field):
                manifest = json.loads(json.dumps(original))
                if field == "screenshots":
                    manifest["interface"][field] = value
                else:
                    manifest[field] = value
                manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

                with self.assertRaisesRegex(ReleaseError, message):
                    build_archive(self.root, Path(f"dist-{field}"))

    def test_app_manifest_packages_the_skills_only_overlay(self):
        manifest_path = self.root / "fallow/.codex-plugin/plugin.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["mcpServers"] = "./codex-app/mcp.json"
        manifest["hooks"] = "./hooks/hooks.json"
        self._write("fallow/hooks/hooks.json", "{}")
        self._write("fallow/hooks/fallow-gate.sh", "#!/bin/sh\n")
        manifest["extensions"] = {"com.openai": {"onboardingSkill": "./skills/onboarding/SKILL.md"}}
        manifest["interface"]["shortDescription"] = "App and skills"
        manifest["interface"]["capabilities"] = ["Interactive", "Static analysis"]
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        self._write_json(
            "fallow/.codex-plugin/skills-only.json",
            {
                "omitSkills": ["onboarding"],
                "interface": {"shortDescription": "Skills only", "capabilities": ["Static analysis"]},
            },
        )
        self._write("fallow/skills/onboarding/SKILL.md", "---\nname: onboarding\n---\n")
        self._write("fallow/codex-app/mcp.json", "{}")
        self._write("fallow/codex-app/server.mjs", "// server")

        archive = build_archive(self.root, Path("dist-app"))

        with ZipFile(archive) as bundle:
            names = bundle.namelist()
            packaged = json.loads(bundle.read(".codex-plugin/plugin.json"))
        self.assertNotIn("skills/onboarding/SKILL.md", names)
        self.assertFalse(any(name.startswith("codex-app/") for name in names))
        self.assertNotIn(".codex-plugin/skills-only.json", names)
        self.assertNotIn("mcpServers", packaged)
        self.assertNotIn("extensions", packaged)
        self.assertNotIn("hooks", packaged)
        self.assertFalse(any(name.startswith("hooks/") for name in names))
        self.assertEqual(packaged["interface"]["shortDescription"], "Skills only")
        self.assertEqual(packaged["interface"]["capabilities"], ["Static analysis"])
        self.assertEqual(packaged["interface"]["logo"], "./assets/icon.png")

    def test_skills_only_overlay_is_validated(self):
        manifest_path = self.root / "fallow/.codex-plugin/plugin.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["mcpServers"] = "./codex-app/mcp.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        cases = (
            ({"omitSkills": ["../escape"]}, "omitSkills must list skill folder names"),
            ({"interface": {"logo": "./other.png"}}, "interface may only set"),
        )
        for overlay, message in cases:
            with self.subTest(overlay=overlay):
                self._write_json("fallow/.codex-plugin/skills-only.json", overlay)
                with self.assertRaisesRegex(ReleaseError, message):
                    build_archive(self.root, Path("dist-overlay"))

    def test_symlinked_skill_content_is_rejected(self):
        target = self.root / "outside.txt"
        target.write_text("outside", encoding="utf-8")
        link = self.root / "fallow/skills/fallow/link.txt"
        try:
            link.symlink_to(target)
        except OSError:
            self.skipTest("Symbolic links are unavailable")

        with self.assertRaisesRegex(ReleaseError, "symbolic links"):
            build_archive(self.root, Path("dist"))

    def test_set_version_updates_all_explicit_fields(self):
        marketplace_path = self.root / ".claude-plugin/marketplace.json"
        marketplace_path.chmod(0o640)
        before = marketplace_path.read_text(encoding="utf-8")
        set_version(self.root, "2.0.0-beta.1")

        self.assertEqual(check_versions(self.root), "2.0.0-beta.1")
        self.assertEqual(stat.S_IMODE(marketplace_path.stat().st_mode), 0o640)
        after = marketplace_path.read_text(encoding="utf-8")
        self.assertEqual(before.count('"version": "1.2.3"'), 3)
        self.assertEqual(after.count('"version": "2.0.0-beta.1"'), 3)

    def test_set_version_refuses_to_hide_existing_drift(self):
        manifest_path = self.root / "fallow/.claude-plugin/plugin.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["version"] = "9.9.9"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

        with self.assertRaisesRegex(ReleaseError, "not synchronized"):
            set_version(self.root, "2.0.0")

    def test_cursor_manifest_version_is_synchronized(self):
        manifest_path = self.root / "fallow/.cursor-plugin/plugin.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["version"] = "9.9.9"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

        with self.assertRaisesRegex(ReleaseError, "not synchronized"):
            check_versions(self.root)

    def test_mod_manifest_version_is_synchronized(self):
        manifest_path = self.root / "fallow-mod/.claude-plugin/plugin.json"
        manifest_path.write_text(json.dumps({"name": "fallow-mod", "version": "9.9.9"}), encoding="utf-8")

        with self.assertRaisesRegex(ReleaseError, "not synchronized"):
            check_versions(self.root)

    def test_set_version_updates_the_mod_manifest(self):
        set_version(self.root, "2.0.0")

        manifest_path = self.root / "fallow-mod/.claude-plugin/plugin.json"
        self.assertEqual(json.loads(manifest_path.read_text(encoding="utf-8"))["version"], "2.0.0")

    def test_claude_marketplace_must_list_fallow_and_the_mod(self):
        marketplace_path = self.root / ".claude-plugin/marketplace.json"
        marketplace = json.loads(marketplace_path.read_text(encoding="utf-8"))
        marketplace["plugins"] = marketplace["plugins"][:1]
        marketplace_path.write_text(json.dumps(marketplace), encoding="utf-8")

        with self.assertRaisesRegex(ReleaseError, "must list the plugins"):
            check_versions(self.root)

    def test_set_version_updates_the_cursor_manifest(self):
        set_version(self.root, "2.0.0")

        manifest_path = self.root / "fallow/.cursor-plugin/plugin.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest["version"], "2.0.0")

    def test_semver_validation_and_precedence(self):
        invalid = ("01.2.3", "1.2.3-01", "1.2.3-alpha.01", "1.2.3-alpha_1")
        for version in invalid:
            with self.subTest(invalid=version):
                with self.assertRaisesRegex(ReleaseError, "Invalid semantic version"):
                    set_version(self.root, version)

        precedence = (
            ("1.2.3", "1.2.3-rc.1", 1),
            ("1.2.3-alpha.2", "1.2.3-alpha.1", 1),
            ("1.2.3-alpha", "1.2.3-alpha.1", -1),
            ("1.2.3-alpha", "1.2.3-1", 1),
            ("1.2.3+build.2", "1.2.3+build.1", 0),
            ("1.2.2", "1.2.3", -1),
        )
        for current, base, expected in precedence:
            with self.subTest(current=current, base=base):
                self.assertEqual(compare_versions(current, base), expected)

        self.assertTrue(is_prerelease("1.2.3-rc.1+build-1"))
        self.assertFalse(is_prerelease("1.2.3+build-1"))

    def test_newer_version_rejects_equal_precedence_and_downgrades(self):
        self.assertEqual(check_newer_version(self.root, "1.2.2"), "1.2.3")
        for base in ("1.2.3", "1.2.3+other-build", "2.0.0"):
            with self.subTest(base=base):
                with self.assertRaisesRegex(ReleaseError, "higher precedence"):
                    check_newer_version(self.root, base)

    def test_set_version_rolls_back_after_replacement_failure(self):
        originals = {
            path: (self.root / path).read_bytes()
            for path in (
                ".claude-plugin/marketplace.json",
                "fallow/.claude-plugin/plugin.json",
                "fallow/.codex-plugin/plugin.json",
                "fallow/.cursor-plugin/plugin.json",
                "fallow-mod/.claude-plugin/plugin.json",
            )
        }
        replacements = 0

        def fail_second_new_file(source, destination):
            nonlocal replacements
            if ".backup." not in source.name:
                replacements += 1
                if replacements == 2:
                    raise OSError("injected replacement failure")
            source.replace(destination)

        with patch("plugin_release._replace_file", side_effect=fail_second_new_file):
            with self.assertRaisesRegex(ReleaseError, "original manifests restored"):
                set_version(self.root, "2.0.0")

        for relative_path, contents in originals.items():
            self.assertEqual((self.root / relative_path).read_bytes(), contents)

    def test_output_directory_must_not_be_inside_plugin(self):
        with self.assertRaisesRegex(ReleaseError, "outside the plugin root"):
            build_archive(self.root, Path("fallow/skills/generated"))

    def test_set_and_check_fallow_version_updates_every_pin_surface(self):
        self._write_json(
            "source-lock.json",
            {
                "schemaVersion": 2,
                "repository": "https://github.com/fallow-rs/fallow",
                "commit": "a" * 40,
                "fallowVersion": "3.49.0",
                "skills": [],
            },
        )
        self._write_json(
            "fallow/.cursor-plugin/plugin.json",
            {
                "name": "fallow",
                "version": "1.2.3",
                "skills": "./skills/",
                "mcpServers": {
                    "fallow": {
                        "command": "npx",
                        "args": ["--yes", "--prefix", "${userHome}", "--package", "fallow@3.49.0", "fallow-mcp"],
                    }
                },
            },
        )
        self._write(
            "fallow/skills/fallow/SKILL.md",
            "Run `npx fallow@3.49.0 audit`, not `cargo-fallow@0.2.0` or `fallow-rs/fallow@3.52.0`.\n",
        )
        self._write("fallow/skills/fallow-cloud-setup/SKILL.md", "Run `npx fallow@3.45.0 coverage`.\n")
        self._write(
            "README.md",
            '![fallow](https://img.shields.io/badge/fallow-v3.49.0-orange "fallow" alt="fallow v3.49.0")\n'
            "`npx --package fallow@3.49.0 fallow-mcp`\n",
        )
        self._write("fallow/codex-app/server.mjs", 'var source_lock_default = { fallowVersion: "3.49.0" };\n')

        with self.assertRaisesRegex(ReleaseError, "fallow-cloud-setup/SKILL.md pins 3.45.0"):
            check_fallow_version(self.root)

        self.assertEqual(set_fallow_version(self.root, "3.58.0"), "3.58.0")
        self.assertEqual(
            json.loads((self.root / "source-lock.json").read_text(encoding="utf-8"))["fallowVersion"],
            "3.58.0",
        )
        skill_text = (self.root / "fallow/skills/fallow/SKILL.md").read_text(encoding="utf-8")
        self.assertIn("npx fallow@3.58.0 audit", skill_text)
        self.assertIn("cargo-fallow@0.2.0", skill_text)
        self.assertIn("fallow-rs/fallow@3.52.0", skill_text)
        self.assertIn(
            "fallow@3.58.0",
            (self.root / "fallow/skills/fallow-cloud-setup/SKILL.md").read_text(encoding="utf-8"),
        )
        self.assertIn("badge/fallow-v3.58.0-orange", (self.root / "README.md").read_text(encoding="utf-8"))
        self.assertIn('alt="fallow v3.58.0"', (self.root / "README.md").read_text(encoding="utf-8"))

        # Built server.mjs still holds 3.49.0 until codex-app is rebuilt.
        with self.assertRaisesRegex(ReleaseError, "server\\.mjs pins 3\\.49\\.0"):
            check_fallow_version(self.root)

        self._write("fallow/codex-app/server.mjs", 'var source_lock_default = { fallowVersion: "3.58.0" };\n')
        self.assertEqual(check_fallow_version(self.root, "3.58.0"), "3.58.0")

    def test_set_fallow_version_rejects_prerelease_and_invalid_strings(self):
        self._write_json("source-lock.json", {"fallowVersion": "3.49.0"})
        for bad in ("3.58.0-rc.1", "v3.58.0", "3.58", "03.58.0"):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ReleaseError, "exact MAJOR.MINOR.PATCH"):
                    set_fallow_version(self.root, bad)


if __name__ == "__main__":
    unittest.main()
