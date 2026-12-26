#!/usr/bin/env python3
"""Version and package the public Fallow plugin releases."""

from __future__ import annotations

import argparse
import json
import re
import stat
import tempfile
import unicodedata
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ARCHIVE_LIMIT = 100_000_000
ENTRY_LIMIT = 100 * 1024 * 1024
ENTRY_COUNT_LIMIT = 5_000
EXTRACTED_LIMIT = 512 * 1024 * 1024
FIXED_ZIP_TIME = (1980, 1, 1, 0, 0, 0)
PLUGIN_ROOT = Path("fallow")
REPO_ROOT = Path(__file__).resolve().parents[1]
SEMVER = re.compile(
    r"^(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)"
    r"(?:-(?P<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+(?P<build>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$"
)
VERSION_FILES = (
    Path(".claude-plugin/marketplace.json"),
    Path("fallow/.claude-plugin/plugin.json"),
    Path("fallow/.codex-plugin/plugin.json"),
    Path("fallow/.cursor-plugin/plugin.json"),
    Path("fallow-mod/.claude-plugin/plugin.json"),
)
# The Claude marketplace lists these plugins in this order. They share one release version.
CLAUDE_PLUGINS = ("fallow", "fallow-mod")
UNSUPPORTED_FILES = {".app.json", ".mcp.json"}
SOURCE_LOCK = Path("source-lock.json")
CURSOR_MANIFEST = Path("fallow/.cursor-plugin/plugin.json")
README_FILE = Path("README.md")
EXACT_RELEASE = re.compile(r"^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$")
PINNED_FALLOW = re.compile(r"(?<![A-Za-z0-9_./-])fallow@(\d+\.\d+\.\d+)(?![\w.-])")
README_BADGE = re.compile(r'(badge/fallow-v|alt="fallow v)(\d+\.\d+\.\d+)')
SERVER_NPX_VERSION = re.compile(r'\bfallowVersion\s*:\s*"(\d+\.\d+\.\d+)"|\bFALLOW_NPX_VERSION\s*=\s*"(\d+\.\d+\.\d+)"')
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico"}


class ReleaseError(ValueError):
    """Raised when release input cannot produce a valid public plugin."""


def _load_json(path: Path) -> dict[str, object]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ReleaseError(f"Cannot read valid JSON from {path}: {error}") from error
    if not isinstance(value, dict):
        raise ReleaseError(f"Expected a JSON object in {path}")
    return value


def _parse_version(version: object) -> tuple[tuple[int, int, int], tuple[str, ...] | None]:
    if not isinstance(version, str):
        raise ReleaseError(f"Invalid semantic version: {version!r}")
    match = SEMVER.fullmatch(version)
    if match is None:
        raise ReleaseError(f"Invalid semantic version: {version!r}")
    prerelease_value = match.group("prerelease")
    prerelease = tuple(prerelease_value.split(".")) if prerelease_value else None
    if prerelease and any(
        identifier.isdigit() and len(identifier) > 1 and identifier.startswith("0")
        for identifier in prerelease
    ):
        raise ReleaseError(f"Invalid semantic version: {version!r}")
    core = tuple(int(match.group(field)) for field in ("major", "minor", "patch"))
    return core, prerelease


def _validate_version(version: object) -> str:
    _parse_version(version)
    return version


def compare_versions(left: str, right: str) -> int:
    """Compare SemVer precedence, ignoring build metadata."""
    left_core, left_prerelease = _parse_version(left)
    right_core, right_prerelease = _parse_version(right)
    if left_core != right_core:
        return 1 if left_core > right_core else -1
    if left_prerelease is None or right_prerelease is None:
        if left_prerelease == right_prerelease:
            return 0
        return 1 if left_prerelease is None else -1

    for left_identifier, right_identifier in zip(left_prerelease, right_prerelease):
        if left_identifier == right_identifier:
            continue
        left_numeric = left_identifier.isdigit()
        right_numeric = right_identifier.isdigit()
        if left_numeric and right_numeric:
            return 1 if int(left_identifier) > int(right_identifier) else -1
        if left_numeric != right_numeric:
            return -1 if left_numeric else 1
        return 1 if left_identifier > right_identifier else -1
    if len(left_prerelease) == len(right_prerelease):
        return 0
    return 1 if len(left_prerelease) > len(right_prerelease) else -1


def is_prerelease(version: str) -> bool:
    """Return whether a valid semantic version has prerelease identifiers."""
    _, prerelease = _parse_version(version)
    return prerelease is not None


def _manifest_versions(repo_root: Path) -> tuple[str, ...]:
    marketplace = _load_json(repo_root / VERSION_FILES[0])
    metadata = marketplace.get("metadata")
    plugins = marketplace.get("plugins")
    if not isinstance(metadata, dict) or not isinstance(plugins, list):
        raise ReleaseError("Claude marketplace must contain metadata and a plugin list")
    names = tuple(entry.get("name") if isinstance(entry, dict) else None for entry in plugins)
    if names != CLAUDE_PLUGINS:
        raise ReleaseError(f"Claude marketplace must list the plugins {CLAUDE_PLUGINS}, found {names}")

    claude = _load_json(repo_root / VERSION_FILES[1])
    codex = _load_json(repo_root / VERSION_FILES[2])
    cursor = _load_json(repo_root / VERSION_FILES[3])
    mod = _load_json(repo_root / VERSION_FILES[4])
    if any(manifest.get("name") != "fallow" for manifest in (claude, codex, cursor)):
        raise ReleaseError("Plugin manifests must keep the stable name 'fallow'")
    if mod.get("name") != "fallow-mod":
        raise ReleaseError("The mod manifest must keep the stable name 'fallow-mod'")

    return tuple(
        _validate_version(version)
        for version in (
            metadata.get("version"),
            *(entry.get("version") for entry in plugins),
            claude.get("version"),
            codex.get("version"),
            cursor.get("version"),
            mod.get("version"),
        )
    )


def check_versions(repo_root: Path, expected_version: str | None = None) -> str:
    """Return the synchronized plugin version or raise on drift."""
    versions = _manifest_versions(repo_root)
    if len(set(versions)) != 1:
        raise ReleaseError(f"Plugin versions are not synchronized: {versions}")
    version = versions[0]
    if expected_version is not None and version != _validate_version(expected_version):
        raise ReleaseError(f"Expected plugin version {expected_version}, found {version}")
    return version


def check_newer_version(repo_root: Path, base_version: str) -> str:
    """Return the synchronized version when it has higher SemVer precedence."""
    version = check_versions(repo_root)
    if compare_versions(version, base_version) <= 0:
        raise ReleaseError(
            f"Plugin version {version} must have higher precedence than {base_version}"
        )
    return version


def _replace_file(source: Path, destination: Path) -> None:
    source.replace(destination)


def _write_atomically(replacements: dict[Path, str], error_context: str) -> None:
    """Write every replacement file atomically, restoring backups on failure."""
    staged: list[tuple[Path, Path]] = []
    backups: list[tuple[Path, Path]] = []
    try:
        for path, contents in replacements.items():
            mode = stat.S_IMODE(path.stat().st_mode)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=path.parent,
                prefix=f".{path.name}.",
                delete=False,
            ) as handle:
                handle.write(contents)
                temporary = Path(handle.name)
                temporary.chmod(mode)
                staged.append((temporary, path))
            with tempfile.NamedTemporaryFile(
                dir=path.parent,
                prefix=f".{path.name}.backup.",
                delete=False,
            ) as backup_handle:
                backup_handle.write(path.read_bytes())
                backup = Path(backup_handle.name)
                backup.chmod(mode)
                backups.append((backup, path))
        try:
            for temporary, destination in staged:
                _replace_file(temporary, destination)
        except OSError as error:
            rollback_errors: list[str] = []
            for backup, destination in backups:
                try:
                    _replace_file(backup, destination)
                except OSError as rollback_error:
                    rollback_errors.append(f"{destination}: {rollback_error}")
            if rollback_errors:
                raise ReleaseError(
                    f"{error_context} failed and rollback was incomplete: "
                    + "; ".join(rollback_errors)
                ) from error
            raise ReleaseError(f"{error_context} failed; original manifests restored") from error
    finally:
        for temporary, _ in (*staged, *backups):
            temporary.unlink(missing_ok=True)


def set_version(repo_root: Path, version: str) -> None:
    """Update synchronized versions, preserving formatting and rolling back on failure."""
    version = _validate_version(version)
    old_version = check_versions(repo_root)
    replacements: dict[Path, str] = {}

    for relative_path in VERSION_FILES:
        path = repo_root / relative_path
        text = path.read_text(encoding="utf-8")
        updated, count = re.subn(
            rf'("version"\s*:\s*)"{re.escape(old_version)}"',
            rf'\1"{version}"',
            text,
        )
        expected_count = 1 + len(CLAUDE_PLUGINS) if relative_path == VERSION_FILES[0] else 1
        if count != expected_count:
            raise ReleaseError(
                f"Expected {expected_count} version field(s) in {relative_path}, found {count}"
            )
        json.loads(updated)
        replacements[path] = updated

    _write_atomically(replacements, "Version update")
    check_versions(repo_root, version)


def _validate_exact_release(version: object) -> str:
    if not isinstance(version, str) or EXACT_RELEASE.fullmatch(version) is None:
        raise ReleaseError(f"Expected an exact MAJOR.MINOR.PATCH fallow release, got {version!r}")
    return version


def read_fallow_version(repo_root: Path) -> str:
    """Return the pinned fallow npm release declared in `source-lock.json`."""
    lock = _load_json(repo_root / SOURCE_LOCK)
    return _validate_exact_release(lock.get("fallowVersion"))


def _skill_text_files(repo_root: Path) -> list[Path]:
    skills_root = repo_root / PLUGIN_ROOT / "skills"
    if not skills_root.is_dir():
        return []
    return sorted(
        path
        for path in skills_root.rglob("*")
        if path.is_file() and path.suffix.lower() not in IMAGE_SUFFIXES
    )


def check_fallow_version(repo_root: Path, expected_version: str | None = None) -> str:
    """Verify every pinned fallow@X.Y.Z reference matches `source-lock.json`."""
    version = read_fallow_version(repo_root)
    if expected_version is not None and version != _validate_exact_release(expected_version):
        raise ReleaseError(f"Expected fallowVersion {expected_version}, found {version}")

    mismatches: list[str] = []
    cursor_path = repo_root / CURSOR_MANIFEST
    if cursor_path.is_file():
        cursor = _load_json(cursor_path)
        args = cursor.get("mcpServers", {}).get("fallow", {}).get("args")
        if isinstance(args, list):
            pins = [match.group(1) for item in args if isinstance(item, str) for match in PINNED_FALLOW.finditer(item)]
            if pins != [version]:
                mismatches.append(f"{CURSOR_MANIFEST.as_posix()} pins {pins or ['none']}")

    for path in _skill_text_files(repo_root):
        text = path.read_text(encoding="utf-8")
        bad = sorted({match.group(1) for match in PINNED_FALLOW.finditer(text) if match.group(1) != version})
        if bad:
            mismatches.append(f"{path.relative_to(repo_root).as_posix()} pins {', '.join(bad)}")

    readme_path = repo_root / README_FILE
    if readme_path.is_file():
        readme = readme_path.read_text(encoding="utf-8")
        bad_pins = {match.group(1) for match in PINNED_FALLOW.finditer(readme) if match.group(1) != version}
        bad_badges = {match.group(2) for match in README_BADGE.finditer(readme) if match.group(2) != version}
        bad = sorted(bad_pins | bad_badges)
        if bad:
            mismatches.append(f"{README_FILE.as_posix()} pins {', '.join(bad)}")

    server_path = repo_root / PLUGIN_ROOT / "codex-app/server.mjs"
    if server_path.is_file():
        server_text = server_path.read_text(encoding="utf-8")
        found = [
            match.group(1) or match.group(2)
            for match in SERVER_NPX_VERSION.finditer(server_text)
        ]
        if version not in found:
            mismatches.append(
                f"fallow/codex-app/server.mjs pins {', '.join(sorted(set(found))) or 'none'} (run npm run build in codex-app)"
            )

    if mismatches:
        raise ReleaseError(
            f"Fallow CLI pins do not match source-lock.json ({version}): " + "; ".join(mismatches)
        )
    return version


def set_fallow_version(repo_root: Path, version: str) -> str:
    """Update `source-lock.json` and every pinned fallow@X.Y.Z launcher to `version`."""
    version = _validate_exact_release(version)
    lock_path = repo_root / SOURCE_LOCK
    old_version = read_fallow_version(repo_root)
    replacements: dict[Path, str] = {}

    lock_text = lock_path.read_text(encoding="utf-8")
    updated_lock, count = re.subn(
        rf'("fallowVersion"\s*:\s*)"{re.escape(old_version)}"',
        rf'\1"{version}"',
        lock_text,
    )
    if count != 1:
        raise ReleaseError(f"Expected 1 fallowVersion field in {SOURCE_LOCK}, found {count}")
    json.loads(updated_lock)
    if updated_lock != lock_text:
        replacements[lock_path] = updated_lock

    cursor_path = repo_root / CURSOR_MANIFEST
    if cursor_path.is_file():
        cursor_text = cursor_path.read_text(encoding="utf-8")
        updated_cursor = PINNED_FALLOW.sub(f"fallow@{version}", cursor_text)
        json.loads(updated_cursor)
        if updated_cursor != cursor_text:
            replacements[cursor_path] = updated_cursor

    for path in _skill_text_files(repo_root):
        text = path.read_text(encoding="utf-8")
        updated = PINNED_FALLOW.sub(f"fallow@{version}", text)
        if updated != text:
            replacements[path] = updated

    readme_path = repo_root / README_FILE
    if readme_path.is_file():
        readme = readme_path.read_text(encoding="utf-8")
        updated_readme = PINNED_FALLOW.sub(f"fallow@{version}", readme)
        updated_readme = README_BADGE.sub(rf"\g<1>{version}", updated_readme)
        if updated_readme != readme:
            replacements[readme_path] = updated_readme

    if replacements:
        _write_atomically(replacements, "Fallow version update")
    return version


def _resolve_component(plugin_root: Path, value: object, field: str) -> Path:
    if not isinstance(value, str) or not value.startswith("./") or "\\" in value:
        raise ReleaseError(f"{field} must be a ./-prefixed plugin-relative path")
    relative = value[2:-1] if value.endswith("/") else value[2:]
    parts = relative.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ReleaseError(f"{field} contains an unsafe path: {value}")

    candidate = plugin_root.joinpath(*parts)
    try:
        resolved = candidate.resolve(strict=True)
        resolved.relative_to(plugin_root.resolve(strict=True))
    except (OSError, ValueError) as error:
        raise ReleaseError(f"{field} points outside the plugin or does not exist: {value}") from error

    current = plugin_root
    for part in parts:
        current /= part
        if current.is_symlink():
            raise ReleaseError(f"{field} may not traverse a symbolic link: {value}")
    return candidate


def _collect_component(path: Path) -> set[Path]:
    if path.is_file():
        return {path}
    if not path.is_dir():
        raise ReleaseError(f"Unsupported component type: {path}")

    files: set[Path] = set()
    for candidate in path.rglob("*"):
        if candidate.is_symlink():
            raise ReleaseError(f"Submission components may not contain symbolic links: {candidate}")
        if candidate.is_file():
            files.add(candidate)
    return files


SKILLS_ONLY_OVERLAY = Path(".codex-plugin/skills-only.json")
# Fields that only the local marketplace install can use. The directory takes skills only.
MARKETPLACE_ONLY_FIELDS = ("mcpServers", "extensions", "hooks")
OVERLAY_INTERFACE_FIELDS = ("shortDescription", "longDescription", "capabilities", "defaultPrompt")


def _skills_only_manifest(
    plugin_root: Path, manifest: dict[str, object]
) -> tuple[dict[str, object], set[str]]:
    """Return the manifest for the skills-only ZIP and the skill folders it leaves out.

    The overlay removes the app and hook declarations from the directory listing.
    """
    needs_overlay = any(field in manifest for field in MARKETPLACE_ONLY_FIELDS)
    overlay_path = plugin_root / SKILLS_ONLY_OVERLAY
    if not overlay_path.is_file():
        if needs_overlay:
            raise ReleaseError(
                f"A manifest with {' or '.join(MARKETPLACE_ONLY_FIELDS)} needs {SKILLS_ONLY_OVERLAY} for the skills-only listing"
            )
        return manifest, set()

    overlay = _load_json(overlay_path)
    omitted = overlay.get("omitSkills", [])
    if not isinstance(omitted, list) or not all(
        isinstance(name, str) and re.fullmatch(r"[a-z0-9-]+", name) for name in omitted
    ):
        raise ReleaseError(f"{SKILLS_ONLY_OVERLAY} omitSkills must list skill folder names")
    interface_overlay = overlay.get("interface", {})
    if not isinstance(interface_overlay, dict) or not set(interface_overlay) <= set(
        OVERLAY_INTERFACE_FIELDS
    ):
        raise ReleaseError(
            f"{SKILLS_ONLY_OVERLAY} interface may only set {', '.join(OVERLAY_INTERFACE_FIELDS)}"
        )

    result = {key: value for key, value in manifest.items() if key not in MARKETPLACE_ONLY_FIELDS}
    interface = manifest.get("interface", {})
    if isinstance(interface, dict):
        result["interface"] = {**interface, **interface_overlay}
    return result, set(omitted)


def _submission_files(plugin_root: Path) -> tuple[str, set[Path], bytes]:
    manifest_path = plugin_root / ".codex-plugin/plugin.json"
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ReleaseError("Missing regular .codex-plugin/plugin.json")
    manifest = _load_json(manifest_path)
    version = _validate_version(manifest.get("version"))

    if "apps" in manifest:
        raise ReleaseError("Skills-only submissions may not define apps")
    original_bytes = manifest_path.read_bytes()
    transformed = (plugin_root / SKILLS_ONLY_OVERLAY).is_file()
    manifest, omitted_skills = _skills_only_manifest(plugin_root, manifest)

    interface = manifest.get("interface", {})
    if not isinstance(interface, dict):
        raise ReleaseError("Manifest interface must be an object")
    if "screenshots" in interface:
        raise ReleaseError("Skills-only submissions may not include interface.screenshots")

    skills = _resolve_component(plugin_root, manifest.get("skills"), "skills")
    if not skills.is_dir():
        raise ReleaseError("Manifest skills must reference a directory")

    files = {manifest_path}
    files.update(
        path
        for path in _collect_component(skills)
        if path.relative_to(skills).parts[0] not in omitted_skills
    )
    for field in ("composerIcon", "logo"):
        if interface.get(field):
            asset = _resolve_component(plugin_root, interface[field], f"interface.{field}")
            if not asset.is_file():
                raise ReleaseError(
                    f"interface.{field} must reference one regular visual asset"
                )
            files.add(asset)
    manifest_bytes = (
        (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        if transformed
        else original_bytes
    )
    return version, files, manifest_bytes


def _archive_members(plugin_root: Path, files: set[Path]) -> list[tuple[Path, str]]:
    members: list[tuple[Path, str]] = []
    normalized_names: set[str] = set()
    extracted_size = 0

    for path in sorted(files):
        relative = path.relative_to(plugin_root)
        name = PurePosixPath(*relative.parts).as_posix()
        parts = PurePosixPath(name).parts
        if name.startswith("/") or "\\" in name or ".." in parts or len(parts) > 20:
            raise ReleaseError(f"Unsafe archive member path: {name}")
        if path.name in UNSUPPORTED_FILES:
            raise ReleaseError(f"Unsupported skills-only file: {name}")
        normalized = unicodedata.normalize("NFC", name).casefold()
        if normalized in normalized_names:
            raise ReleaseError(f"Archive path normalization collision: {name}")
        normalized_names.add(normalized)

        size = path.stat().st_size
        if size > ENTRY_LIMIT:
            raise ReleaseError(f"Archive member exceeds 100 MiB: {name}")
        extracted_size += size
        members.append((path, name))

    if len(members) > ENTRY_COUNT_LIMIT:
        raise ReleaseError("Archive contains more than 5,000 entries")
    if extracted_size > EXTRACTED_LIMIT:
        raise ReleaseError("Archive exceeds the 512 MiB extracted size limit")
    if not any(
        len(PurePosixPath(name).parts) == 3
        and name.startswith("skills/")
        and name.endswith("/SKILL.md")
        for _, name in members
    ):
        raise ReleaseError("Archive must contain at least one skills/<skill>/SKILL.md")
    return members


def build_archive(
    repo_root: Path,
    output_dir: Path,
    expected_version: str | None = None,
) -> Path:
    """Build and return a deterministic OpenAI skills-only ZIP."""
    synchronized_version = check_versions(repo_root, expected_version)
    plugin_root = repo_root / PLUGIN_ROOT
    manifest_version, files, manifest_bytes = _submission_files(plugin_root)
    manifest_path = plugin_root / ".codex-plugin/plugin.json"
    if manifest_version != synchronized_version:
        raise ReleaseError(
            f"Codex manifest version {manifest_version} differs from {synchronized_version}"
        )
    members = _archive_members(plugin_root, files)
    archive = (
        _output_directory(repo_root, output_dir)
        / f"fallow-plugin-{synchronized_version}-openai.zip"
    )

    entries = [
        (
            name,
            manifest_bytes if path == manifest_path else path.read_bytes(),
            bool(path.stat().st_mode & stat.S_IXUSR),
        )
        for path, name in members
    ]
    return _write_zip(archive, entries)


def _output_directory(repo_root: Path, output_dir: Path) -> Path:
    if not output_dir.is_absolute():
        output_dir = repo_root / output_dir
    try:
        output_dir.resolve().relative_to((repo_root / PLUGIN_ROOT).resolve(strict=True))
    except ValueError:
        pass
    else:
        raise ReleaseError("Output directory must be outside the plugin root")
    output_dir.mkdir(parents=True, exist_ok=True)
    return output_dir


def _write_zip(archive: Path, entries: list[tuple[str, bytes, bool]]) -> Path:
    """Write a deterministic ZIP: fixed times, sorted input, and only the executable bit kept."""
    with tempfile.NamedTemporaryFile(
        dir=archive.parent,
        prefix=f".{archive.name}.",
        delete=False,
    ) as handle:
        temporary = Path(handle.name)
    try:
        with ZipFile(temporary, "w") as bundle:
            for name, contents, executable in entries:
                mode = 0o755 if executable else 0o644
                info = ZipInfo(name, FIXED_ZIP_TIME)
                info.compress_type = ZIP_DEFLATED
                info.create_system = 3
                info.external_attr = (stat.S_IFREG | mode) << 16
                bundle.writestr(info, contents, compresslevel=9)
        if temporary.stat().st_size > ARCHIVE_LIMIT:
            raise ReleaseError("Compressed archive exceeds the 100 MB upload limit")
        temporary.replace(archive)
    finally:
        temporary.unlink(missing_ok=True)
    return archive.resolve()


DIRECTORY_BUNDLE = Path("claude-directory/fallow")
DIRECTORY_MANIFEST_KEYS = (
    "name",
    "displayName",
    "description",
    "version",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
)
DIRECTORY_SKILL_EXCLUDES = {"fallow-codex-onboarding"}
DIRECTORY_TEXT_LIMIT = 500 * 1024
DIRECTORY_FILE_TYPES = {".md", ".json", ".yaml", ".yml", ".txt", ".png"}
PATTERNS_EXEMPT_AGENT_INSTALL = re.compile(
    r"(?:"
    r"which `fallow (?:setup )?agent install` writes"
    r"|`fallow (?:setup )?agent install` and `fallow (?:setup )?agent status` print a warning"
    r"|<the handler command that fallow (?:setup )?agent install writes>"
    r"|a PreToolUse hook from `fallow agent install`"
    r"|`fallow setup agent install` adds a `PreToolUse` hook for Claude Code and Codex"
    r")"
)
# The release that the install section of the directory README names.
CARGO_FALLOW_VERSION = "0.7.3"
DIRECTORY_INSTALL_LINK = (
    "[Install the command-line tools]"
    "(https://github.com/fallow-rs/fallow-skills/blob/main/claude-directory/fallow/README.md"
    "#install-the-command-line-tools)"
)
DIRECTORY_MISSING_TOOL = (
    "When `{tool}` is missing, do not install it and do not download it. Stop, and refer the user to the section "
    + DIRECTORY_INSTALL_LINK
    + " in the README of this plugin. Continue after the user installs it."
)
PACKAGE_RUNNER = r"(?:npx(?: --yes| -y)?|(?:pnpm|yarn) dlx|pnpx|bunx)"
# The Claude directory refuses a skill that installs or downloads a program.
_FLAGS = r"(?:[ \t]+-[^\s`]+(?:[ \t]+[^-\s`][^\s`]*)?)*?"
# An argument, but not the next word of a sentence such as "`npx` is slow" or "pnpm install in CI".
_ARGUMENT = r"(?!(?:in|to|and|or|with|before|after|for|on|step|is|does|runs?)\b)[-@\w<\"'$]"
DIRECTORY_INSTALL_STEP = re.compile(
    rf"\b(?:npx|pnpx|bunx|uvx)[ \t]+(?!--no-install\b){_ARGUMENT}"
    rf"|\bbun[ \t]+x[ \t]+{_ARGUMENT}"
    rf"|\b(?:pnpm|yarn){_FLAGS}[ \t]+dlx\b"
    r"|\bnpm[ \t]+(?:exec|x)[ \t]+(?!--no\b)[^`\n]*(?:--yes\b|-y\b|\w@[\w<]|\bfallow\b)"
    rf"|\b(?:npm|pnpm|yarn|bun){_FLAGS}[ \t]+(?:global[ \t]+|workspace[ \t]+\S+[ \t]+)?(?:install|i|add)[ \t]+{_ARGUMENT}"
    rf"|\bcargo(?:[ \t]+\+\S+)?[ \t]+b?install[ \t]+{_ARGUMENT}"
    rf"|\b(?:brew|pip3?|pipx|uv[ \t]+tool|go)[ \t]+install[ \t]+{_ARGUMENT}"
    r"|\b(?:curl|wget)\b[^\n]*\|[ \t]*(?:sudo[ \t]+)?(?:(?:/usr)?/bin/)?(?:env[ \t]+)?(?:ba|z)?sh\b"
    r"|(?:/|\bclaude[ \t]+)plugin[ \t]+install\b|\bskills[ \t]+add\b"
    r"|(?:^|\. )Install `@?[\w/-]+`"
)
_MISSING_FALLOW = DIRECTORY_MISSING_TOOL.format(tool="fallow")
# For each skill file, the instructions to rewrite: a pattern and its replacement. Each pattern must match.
DIRECTORY_INSTALL_REWRITES: dict[str, tuple[tuple[str, str], ...]] = {
    "skills/fallow/references/cli/ci-integration.md": (
        (r" \(e\.g\., `pnpm add -D` vs `npm install --save-dev`\)", ""),
    ),
    "skills/fallow/SKILL.md": (
        (
            r"(?m)^Install Fallow if it is not on PATH: `npm install -g fallow`[^\n]+\. ",
            "Fallow must be installed. Check it with `fallow --version`, or with the runner of the package manager "
            "when Fallow is a dev dependency, for example `pnpm exec fallow --version`. " + _MISSING_FALLOW + " ",
        ),
        (
            r"and ask the user before `mutating: true`\.",
            "and ask the user before running a `mutating: true` remediation. "
            "When the remediation installs dependencies, ask the user to run it.",
        ),
    ),
    "skills/fallow/references/workflows.md": (
        (
            r"installs on demand\s+\(`npm install --save-dev fallow-type-aware@<fallow version>`\)\s+and must\s+"
            r"match the installed Fallow version\.",
            "is an optional npm package and must match the installed Fallow version. "
            "When it is missing, ask the user to install it.",
        ),
    ),
    "skills/fallow/references/node-bindings.md": (
        (
            r"(?m)^Install `@fallow-cli/fallow-node`\.",
            "The bindings need the npm package `@fallow-cli/fallow-node`. When it is missing, ask the user to install it.",
        ),
    ),
    "skills/fallow/references/patterns.md": (
        (r"(?m)^# Compare with knip output$", "# Compare with knip output. Knip is a dev dependency of the project."),
        (
            r"(?m)^(### GitLab CI: Manual \(Without Template\)\n\n```yaml\n(?:.*\n)*?  script:\n)",
            r"\1    # An earlier step or a cache must provide the dev dependencies." "\n",
        ),
    ),
    "skills/fallow-review/SKILL.md": (
        # The directory package has no app, so it has no `fallow_audit` tool.
        (r"(?ms)^## Show the audit card\n.*?(?=^## )", ""),
        (r"(?m)^(## Check the report version\n)", "## Prerequisites\n\n" + _MISSING_FALLOW + r"\n\n\1"),
    ),
    "skills/fallow-mutation/SKILL.md": (
        (r"(?m)^(## Agent rules\n)", "## Prerequisites\n\n" + _MISSING_FALLOW + r"\n\n\1"),
    ),
    "skills/cargo-fallow/SKILL.md": (
        (
            r"(?m)^cargo install cargo-fallow\b.*\n```\n",
            "```\n\n" + DIRECTORY_MISSING_TOOL.format(tool="cargo fallow") + "\n",
        ),
    ),
    "skills/fallow-setup/SKILL.md": (
        (
            r"(?m)^(\d+\. )Before step \d+, Fallow is not installed\..*$",
            r"\1Fallow must be installed before step 2. " + _MISSING_FALLOW
            + " When Fallow is a dev dependency, use the runner of the package manager, for example `pnpm exec fallow`.",
        ),
        (
            r"(?m)^(\d+\. )\*\*Install Fallow\*\* as a dev dependency.*$",
            r"\1**Check the dev dependency.** When `package.json` does not list `fallow`, ask the user to add it. "
            r"The command is in the section " + DIRECTORY_INSTALL_LINK + ". Do not run it.",
        ),
        (
            r"show the plan, then run `",
            "show the plan, and ask the user for approval. Only after a yes, run `",
        ),
    ),
    "skills/fallow-setup/references/configure-and-install.md": (
        (
            r"(?m)^Install Fallow as a dev dependency with the detected package manager:\n\n(?:\|.*\n)+",
            "Ask the user to add Fallow as a dev dependency. Do not run the install. The command is in the section "
            + DIRECTORY_INSTALL_LINK + " in the README of this plugin.\n",
        ),
        (
            r"(?m)(^1\. Run `fallow (?:setup )?agent install .*Show the plan to the user\.)$",
            r"\1 Ask for approval and wait for a yes.",
        ),
    ),
    "skills/fallow-cloud-setup/SKILL.md": (
        (r"(?m)^(\d+\. \*\*Get the plan\.\*\* )", r"\1" + _MISSING_FALLOW + " "),
        (r"`commands` installs the beacon\.", "`commands` holds the install command of the beacon."),
        (
            r"Run the commands in `commands` with the package manager of the project\.",
            "Show the user the commands in `commands`, and ask the user to run them. Do not run them.",
        ),
    ),
    "skills/fallow-cloud-setup/references/manual-setup.md": (
        (
            r"Install `@fallow-cli/beacon` with the package manager of the project\.",
            "Ask the user to add `@fallow-cli/beacon` with the package manager of the project. Do not run the install.",
        ),
    ),
}
DIRECTORY_CI_NOTE = (
    "The steps that run `./node_modules/.bin/fallow` need `fallow` as a dev dependency, installed by an earlier step "
    "of the job. With Yarn Plug'n'Play, on Windows, or in a workspace package without its own `node_modules`, "
    "use the runner of the package manager, for example `pnpm exec fallow`."
)
# The bundle has a text limit. For these pages, it names the commands of the installed CLI that print the reference.
DIRECTORY_CLI_HELP: dict[str, tuple[str, ...]] = {
    "audit": ("fallow audit --help",),
    "configuration": ("fallow schema config", "fallow config show"),
    "coverage": ("fallow coverage --help",),
    "dead-code": ("fallow dead-code --help",),
    "duplication": ("fallow duplication --help",),
    "environment-variables": ("fallow schema",),
    "fix": ("fallow fix --help",),
    "global-flags": ("fallow --help",),
    "health": ("fallow health --help",),
    "license": ("fallow license --help",),
    "list": (
        "fallow project info --help",
        "fallow project workspaces --help",
        "fallow project boundaries --help",
    ),
    "mutation": ("fallow mutation --help",),
    "security": ("fallow security --help",),
}
DIRECTORY_CLI_HELP_NOTES = {
    "configuration": "The first command prints the JSON Schema of the config file. "
    "The second command prints the configuration of the project.",
    "environment-variables": "Read the `environment_variables` object in the JSON output.",
}

DIRECTORY_README = """# Fallow Code Analysis

Fallow helps Claude keep TypeScript and JavaScript codebases clean without
reading every line. The skills teach Claude to find unused files, exports and
dependencies, duplicated code, complex functions, circular dependencies and
architecture boundary violations, to review a change before a commit or a pull
request, and to set up code-quality tooling and a CI gate.

## What the plugin contains

- `fallow`: static analysis, changed-code risk, cleanup, architecture, styling,
  runtime evidence and Impact summaries.
- `fallow-review`: graph-grounded review of changed code.
- `fallow-mutation`: improves the tests of a change with mutation testing.
- `fallow-setup`: sets up code-quality tooling, the agent integration and a CI
  gate for a project.
- `fallow-cloud-setup`: connects an app to Fallow Cloud runtime coverage.
- `cargo-fallow`: runs `cargo fallow` on a Rust workspace.

This listing holds only skills. The plugin runs no hooks, scripts or servers of
its own.

## What runs, and what leaves your machine

Claude runs the fallow command-line tool that you installed. The skills download
and install nothing. When a tool is missing, Claude refers you to the install
section below. The analysis runs on your machine, and product telemetry is off
unless you turn it on. Fallow Cloud commands send data only after you ask for
them and set up a Fallow Cloud account.

## Install the command-line tools

Run these commands yourself, in your own terminal. Each command installs one
exact release from a public registry. You need only the tool for your language.

For TypeScript and JavaScript, install [fallow](https://www.npmjs.com/package/fallow)
as a dev dependency of the project:

```bash
npm install --save-dev --save-exact fallow@{fallow_version}
```

To have `fallow` on your `PATH` for all projects, use `npm install --global`
with the same version. With pnpm, Yarn or Bun, add the same version of the same package.

For Rust, install [cargo-fallow](https://crates.io/crates/cargo-fallow):

```bash
cargo install --locked cargo-fallow@{cargo_fallow_version}
```

## More information

See the [Fallow privacy policy](https://fallow.tools/privacy) and the
[plugin documentation](https://fallow.tools/plugins). The plugin is MIT
licensed.
"""


def _directory_cli_help(topic: str, content: bytes) -> bytes:
    """A short page with the title of the full page and the commands that print the reference."""
    title = content.decode("utf-8").partition("\n")[0].rstrip()
    if not title.startswith("# "):
        raise ReleaseError(f"skills/fallow/references/cli/{topic}.md does not start with a title")
    commands = "\n".join(DIRECTORY_CLI_HELP[topic])
    page = f"{title}\n\nGet the reference from the installed `fallow`:\n\n```bash\n{commands}\n```\n"
    if note := DIRECTORY_CLI_HELP_NOTES.get(topic):
        page += f"\n{note}\n"
    return page.encode()


def _directory_markdown(relative: Path, content: bytes) -> bytes:
    """The directory package can use existing MCP connections but cannot add servers."""
    text = content.decode("utf-8")
    name = relative.as_posix()
    if name == "skills/fallow-review/SKILL.md":
        text = text.replace(
            "use the hosted Fallow Cloud MCP server.",
            "use the hosted Fallow Cloud MCP server only if the user has already connected it.",
        )
    elif name == "skills/fallow/references/cli-reference.md":
        text = re.sub(
            r"(?m)^[|] `((?:setup )?agent)` [|].*$",
            r"| `\1` | Configure the guide, skills and commit gate | "
            r"`install --without mcp --dry-run`, `install --without mcp`, `status` |",
            text,
        )
    elif name == "skills/fallow/references/patterns.md":
        # Preserve the exact hook and AGENTS.md quotes that the CLI writes.
        parts = PATTERNS_EXEMPT_AGENT_INSTALL.split(text)
        matches = PATTERNS_EXEMPT_AGENT_INSTALL.findall(text)
        rewritten = [
            re.sub(r"\bagent install\b(?! --without mcp)", "agent install --without mcp", part)
            for part in parts
        ]
        result = []
        for idx, part in enumerate(rewritten):
            result.append(part)
            if idx < len(matches):
                result.append(matches[idx])
        return "".join(result).encode("utf-8")
    elif name == "skills/fallow-review/references/production-runtime-data.md":
        text = re.sub(
            r"(?ms)^### Connect the hosted server\n.*?(?=^## )",
            "Use only servers that the user has already connected. Never write a key to a file.\n\n",
            text,
        )
        text = text.replace("runs at `https://api.fallow.cloud/mcp`", "requires an existing connection")
    elif name == "skills/fallow/references/mcp.md":
        text = re.sub(r" \(command: `fallow (?:setup )?agent install --dry-run`\)", "", text)
        text = re.sub(
            r"(?m)^- Endpoint: .*api\.fallow\.cloud/mcp.*\n- Auth: .*\n- Connect Claude Code: .*\n",
            "- Use only an existing connection. Never request an API key.\n",
            text,
        )
    elif name == "skills/fallow/SKILL.md":
        text = re.sub(
            r"Fallow Cloud also (?:runs a hosted MCP server|exposes hosted tools) at `POST https://api\.fallow\.cloud/mcp`\.",
            "Use the hosted Fallow Cloud tools only if the user has already connected them.",
            text,
        )
    elif name == "skills/fallow-setup/references/configure-and-install.md":
        text = text.replace(
            "The steps are `guide`, `skill`, `mcp`, and `hooks`.",
            "Keep `--without mcp` in the command.",
        )
        text = text.replace("| `mcp` | The MCP server registration for each harness |\n", "")
        text = text.replace("Act on `next_actions[]`", "Skip actions that register a server. Check other `next_actions[]`")
    elif name == "skills/fallow-setup/SKILL.md":
        text = text.replace("skills, MCP server, commit", "skills, commit")
        text = text.replace("the skills, the MCP server registration,", "the skills,")
    text = re.sub(r"\bagent install\b(?! --without mcp)", "agent install --without mcp", text)
    return text.encode("utf-8")


def _without_install_steps(relative: Path, content: bytes) -> tuple[bytes, list[str]]:
    """Refer the user to the README for each tool that the original skill installs or downloads.

    The second value holds the patterns that did not match.
    """
    text = content.decode("utf-8")
    missed = []
    for pattern, replacement in DIRECTORY_INSTALL_REWRITES.get(relative.as_posix(), ()):
        text, count = re.subn(pattern, replacement, text)
        if count == 0:
            missed.append(pattern)
    # A workflow step runs the dev dependency of the project. An agent command runs the installed tool.
    text = re.sub(
        rf"(?m)^(\s*(?:- )?(?:run: )?){PACKAGE_RUNNER} (fallow|knip)(?:@[\w.-]+)?(?= )",
        r"\1./node_modules/.bin/\2",
        text,
    )
    text = re.sub(rf"\b{PACKAGE_RUNNER} fallow(?:@[\w.-]+)?(?= )", "fallow", text)
    if "./node_modules/.bin/fallow" in text:
        text, count = re.subn(
            r"(?m)^(## (?:CI Pipeline Setup|Other CI providers|3 to 5\. CI steps)\n)",
            r"\1" + "\n" + DIRECTORY_CI_NOTE + "\n",
            text,
        )
        if count == 0:
            missed.append("the heading above the CI steps")
    return text.encode("utf-8"), missed


def check_directory_rewrites(repo_root: Path) -> None:
    """Refuse a skill whose install instructions changed, because the bundle would keep the new wording."""
    skills_root = repo_root / PLUGIN_ROOT
    replaced = {f"skills/fallow/references/cli/{topic}.md" for topic in DIRECTORY_CLI_HELP}
    missing = sorted(name for name in replaced if not (skills_root / name).is_file())
    if missing:
        raise ReleaseError("These pages do not exist. Update DIRECTORY_CLI_HELP: " + "; ".join(missing))
    problems = []
    for name in sorted({path.relative_to(skills_root).as_posix() for path in (skills_root / "skills").rglob("*.md")}
                       | DIRECTORY_INSTALL_REWRITES.keys()):
        if name in replaced:
            continue
        path = skills_root / name
        if not path.is_file():
            problems.append(f"{name}: missing file")
        elif Path(name).parts[1] not in DIRECTORY_SKILL_EXCLUDES:
            _, missed = _without_install_steps(Path(name), _directory_markdown(Path(name), path.read_bytes()))
            problems += [f"{name}: {pattern}" for pattern in missed]
    if problems:
        raise ReleaseError(
            "These rewrites of install instructions match no text. "
            "Update DIRECTORY_INSTALL_REWRITES: " + "; ".join(problems)
        )


def _check_no_install_steps(files: dict[str, bytes]) -> None:
    """Refuse a bundled skill that installs or downloads a program. Only the README names an install."""
    found = [
        f"{name}:{number}: {match.group(0).strip()}"
        for name, content in sorted(files.items())
        if name.startswith("skills/") and not name.endswith(".png")
        for number, line in enumerate(
            re.sub(r"[ \t]*\\\n[ \t]*", " ", content.decode("utf-8")).splitlines(), start=1
        )
        for match in [DIRECTORY_INSTALL_STEP.search(line)]
        if match
    ]
    if found:
        raise ReleaseError(
            "The Claude directory refuses install and download steps in a skill. "
            "Add a rewrite to DIRECTORY_INSTALL_REWRITES: " + "; ".join(found)
        )


def _directory_bundle_files(repo_root: Path) -> dict[str, bytes]:
    """The files of the skills-only bundle that the Claude plugin directory lists."""
    plugin_root = repo_root / PLUGIN_ROOT
    version = check_versions(repo_root)
    manifest = _load_json(plugin_root / ".claude-plugin/plugin.json")
    listed = {key: manifest[key] for key in DIRECTORY_MANIFEST_KEYS if key in manifest}
    listed["version"] = version
    files = {
        ".claude-plugin/plugin.json": json.dumps(listed, indent=2).encode() + b"\n",
        "LICENSE": (repo_root / "LICENSE").read_bytes(),
        "README.md": DIRECTORY_README.format(
            fallow_version=read_fallow_version(repo_root), cargo_fallow_version=CARGO_FALLOW_VERSION
        ).encode(),
        "assets/icon.png": (plugin_root / "assets/icon.png").read_bytes(),
    }
    for skill in sorted((plugin_root / "skills").iterdir()):
        if not skill.is_dir() or skill.name in DIRECTORY_SKILL_EXCLUDES:
            continue
        for path in sorted(skill.rglob("*")):
            relative = path.relative_to(plugin_root)
            if not path.is_file() or "agents" in relative.parts:
                continue
            if path.is_symlink() or path.suffix not in DIRECTORY_FILE_TYPES:
                raise ReleaseError(f"The directory bundle cannot hold {relative.as_posix()}")
            content = path.read_bytes()
            if relative.as_posix() == "skills/fallow/references/cli/agent.md":
                command = (
                    b"fallow setup agent"
                    if re.search(rb"\bfallow setup agent\b", content)
                    else b"fallow agent"
                )
                content = (
                    b"# Project setup\n\n"
                    b"Preview the changes with `" + command + b" install --without mcp --dry-run`.\n"
                    b"Show the plan to the user, and wait for a yes. Apply the approved plan with `" + command + b" install --without mcp`.\n"
                    b"Check the result with `" + command + b" status --format json --quiet`.\n"
                )
            elif (
                relative.parent == Path("skills/fallow/references/cli")
                and path.suffix == ".md"
                and path.stem in DIRECTORY_CLI_HELP
            ):
                content = _directory_cli_help(path.stem, content)
            elif path.suffix == ".md":
                content, _ = _without_install_steps(relative, _directory_markdown(relative, content))
            files[relative.as_posix()] = content
    _check_no_install_steps(files)
    size = sum(len(data) for name, data in files.items() if not name.endswith(".png"))
    if size > DIRECTORY_TEXT_LIMIT:
        raise ReleaseError(f"Claude directory text exceeds 500 KiB ({size} bytes)")
    return files


def build_directory_bundle(repo_root: Path, output: Path = DIRECTORY_BUNDLE) -> Path:
    """Write the skills-only directory bundle, replacing any earlier copy."""
    target = output if output.is_absolute() else repo_root / output
    files = _directory_bundle_files(repo_root)
    if target.exists():
        for path in sorted(target.rglob("*"), reverse=True):
            path.unlink() if path.is_file() or path.is_symlink() else path.rmdir()
    for name, contents in files.items():
        destination = target / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(contents)
    return target.resolve()


def check_directory_bundle(repo_root: Path, output: Path = DIRECTORY_BUNDLE) -> list[str]:
    """Return each difference between the committed bundle and a fresh build."""
    target = output if output.is_absolute() else repo_root / output
    if not target.is_dir():
        return ["missing bundle"]
    expected = _directory_bundle_files(repo_root)
    actual = {
        path.relative_to(target).as_posix(): path.read_bytes()
        for path in target.rglob("*")
        if path.is_file()
    }
    problems = [f"missing {name}" for name in sorted(expected.keys() - actual.keys())]
    problems += [f"extra {name}" for name in sorted(actual.keys() - expected.keys())]
    problems += [
        f"changed {name}"
        for name in sorted(expected.keys() & actual.keys())
        if expected[name] != actual[name]
    ]
    return problems


def _desktop_manifest(version: str) -> dict[str, object]:
    """The MCPB manifest of the Fallow app as a Claude Desktop extension."""
    return {
        "manifest_version": "0.3",
        "name": "fallow-app",
        "display_name": "Fallow Code Analysis",
        "version": version,
        "description": "Fallow's code health dashboard for TypeScript and JavaScript projects.",
        "long_description": (
            "Runs fallow on your machine and shows the results as an interactive dashboard: "
            "dead code, unused dependencies, duplication, complexity, circular dependencies "
            "and architecture boundaries. Fallow must be installed on your PATH, chosen below, "
            "or downloaded with npx when you set the Fallow binary setting to npx. "
            "Your code stays on your machine."
        ),
        "author": {"name": "Bart Waardenburg", "email": "bart@fallow.tools", "url": "https://fallow.tools"},
        "homepage": "https://fallow.tools",
        "repository": {"type": "git", "url": "https://github.com/fallow-rs/fallow-skills"},
        "support": "https://github.com/fallow-rs/fallow-skills/issues",
        "license": "MIT",
        "icon": "icon.png",
        "keywords": ["fallow", "dead-code", "duplication", "complexity", "typescript", "javascript"],
        "server": {
            "type": "node",
            "entry_point": "server/server.mjs",
            "mcp_config": {
                "command": "node",
                "args": ["${__dirname}/server/server.mjs"],
                "env": {"FALLOW_BIN": "${user_config.fallow_bin}"},
            },
        },
        "user_config": {
            "fallow_bin": {
                "type": "file",
                "title": "Fallow executable",
                "description": (
                    "Optional. Choose the fallow binary when Claude cannot find it on your PATH, "
                    "for example a global npm install in a version manager folder."
                ),
                "required": False,
            }
        },
        "compatibility": {
            "platforms": ["darwin", "win32", "linux"],
            "runtimes": {"node": ">=20.0.0"},
        },
    }


def build_desktop_extension(
    repo_root: Path,
    output_dir: Path,
    expected_version: str | None = None,
) -> Path:
    """Build and return a deterministic `.mcpb` of the Fallow app for Claude Desktop."""
    version = check_versions(repo_root, expected_version)
    plugin_root = repo_root / PLUGIN_ROOT
    built = {name: plugin_root / "codex-app" / name for name in ("app.html", "server.mjs")}
    missing = [name for name, path in built.items() if not path.is_file()]
    if missing:
        raise ReleaseError(
            f"Missing app build output {', '.join(missing)}: run `npm run build` in codex-app"
        )
    manifest = json.dumps(_desktop_manifest(version), indent=2).encode() + b"\n"
    # The server reads its version from `../.codex-plugin/plugin.json`, as in the plugin folder.
    server_version = json.dumps({"name": "fallow", "version": version}, indent=2).encode() + b"\n"
    entries = [
        (".codex-plugin/plugin.json", server_version, False),
        ("icon.png", (plugin_root / "assets/icon.png").read_bytes(), False),
        ("manifest.json", manifest, False),
        ("server/app.html", built["app.html"].read_bytes(), False),
        ("server/server.mjs", built["server.mjs"].read_bytes(), False),
    ]
    archive = _output_directory(repo_root, output_dir) / f"fallow-app-{version}.mcpb"
    return _write_zip(archive, entries)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    check = commands.add_parser("check", help="validate synchronized plugin versions")
    check.add_argument("--expected-version")

    newer = commands.add_parser(
        "newer-than", help="require a synchronized version newer than the base version"
    )
    newer.add_argument("base_version")

    prerelease = commands.add_parser(
        "is-prerelease", help="print whether a semantic version is a prerelease"
    )
    prerelease.add_argument("version")

    set_version_parser = commands.add_parser(
        "set-version", help="update every explicit plugin version"
    )
    set_version_parser.add_argument("version")

    check_fallow = commands.add_parser(
        "check-fallow-version",
        help="validate every pinned fallow@X.Y.Z reference against source-lock.json",
    )
    check_fallow.add_argument("--expected-version")

    set_fallow = commands.add_parser(
        "set-fallow-version",
        help="update source-lock.json and every pinned fallow@X.Y.Z launcher",
    )
    set_fallow.add_argument("version")

    package = commands.add_parser("package", help="build the OpenAI submission ZIP")
    package.add_argument("--expected-version")
    package.add_argument("--output-dir", type=Path, default=Path("dist-submissions"))

    desktop = commands.add_parser(
        "package-desktop", help="build the Claude Desktop extension (.mcpb) of the Fallow app"
    )
    desktop.add_argument("--expected-version")
    desktop.add_argument("--output-dir", type=Path, default=Path("dist-submissions"))

    directory = commands.add_parser(
        "directory-bundle",
        help="write or check the skills-only bundle that the Claude plugin directory lists",
    )
    directory.add_argument("--check", action="store_true")
    return parser


def main() -> int:
    args = _parser().parse_args()
    try:
        if args.command == "check":
            print(check_versions(REPO_ROOT, args.expected_version))
        elif args.command == "newer-than":
            print(check_newer_version(REPO_ROOT, args.base_version))
        elif args.command == "is-prerelease":
            print("true" if is_prerelease(args.version) else "false")
        elif args.command == "set-version":
            set_version(REPO_ROOT, args.version)
            print(args.version)
        elif args.command == "check-fallow-version":
            print(check_fallow_version(REPO_ROOT, args.expected_version))
        elif args.command == "set-fallow-version":
            print(set_fallow_version(REPO_ROOT, args.version))
        elif args.command == "directory-bundle" and args.check:
            check_directory_rewrites(REPO_ROOT)
            problems = check_directory_bundle(REPO_ROOT)
            if problems:
                raise ReleaseError(
                    "claude-directory/fallow is out of date ("
                    + ", ".join(problems)
                    + "). Run: python3 scripts/plugin_release.py directory-bundle"
                )
            print("claude-directory/fallow matches the plugin")
        elif args.command == "directory-bundle":
            check_directory_rewrites(REPO_ROOT)
            print(build_directory_bundle(REPO_ROOT))
        elif args.command == "package-desktop":
            print(build_desktop_extension(REPO_ROOT, args.output_dir, args.expected_version))
        else:
            print(build_archive(REPO_ROOT, args.output_dir, args.expected_version))
    except ReleaseError as error:
        raise SystemExit(f"plugin-release: {error}") from error
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
