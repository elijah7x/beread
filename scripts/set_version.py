#!/usr/bin/env python3
"""Synchronize BeRead's version, monotonic macOS bundleVersion, and optional
minimumSystemVersion across package.json, Cargo.toml, and tauri.conf.json,
supporting stepping SemVer bumps and release preflight validation.

Uses only the Python 3 standard library.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

STEP_KEYWORDS = frozenset({"patch", "minor", "major", "build", "preview", "beta", "stable"})
SEMVER_RE = re.compile(
    r"^v?(?P<version>(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)"
    r"(?:-(?P<pre_kind>beta|preview)\.(?P<pre_num>[1-9]\d*))?)$"
)
OS_VERSION_RE = re.compile(r"^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,2}$")
POSITIVE_INT_RE = re.compile(r"^[1-9]\d*$")
NON_NEG_INT_RE = re.compile(r"^(?:0|[1-9]\d*)$")
TAG_BUILD_RE = re.compile(r"^v.+-b(\d+)$")
JSON_VERSION_RE = re.compile(r'^(\s*"version"\s*:\s*")([^"]+)(")', re.MULTILINE)
JSON_MIN_OS_RE = re.compile(r'^(\s*"minimumSystemVersion"\s*:\s*")([^"]+)(")', re.MULTILINE)
JSON_BUNDLE_VERSION_RE = re.compile(r'("bundleVersion"\s*:\s*")([^"]*)(")')
CARGO_VERSION_RE = re.compile(r'^(\s*version\s*=\s*")([^"]+)(")', re.MULTILINE)


def normalize_version(raw: str) -> str:
    match = SEMVER_RE.match(raw.strip())
    if not match:
        raise ValueError(
            f"Invalid canonical semantic version: {raw!r} "
            "(expected X.Y.Z, X.Y.Z-preview.N, or X.Y.Z-beta.N with N >= 1 and no +metadata)"
        )
    return match.group("version")


def parse_version_parts(raw: str) -> tuple[int, int, int, str | None, int | None]:
    match = SEMVER_RE.match(raw.strip())
    if not match:
        raise ValueError(
            f"Invalid canonical semantic version: {raw!r} "
            "(expected X.Y.Z, X.Y.Z-preview.N, or X.Y.Z-beta.N with N >= 1 and no +metadata)"
        )
    major = int(match.group("major"))
    minor = int(match.group("minor"))
    patch = int(match.group("patch"))
    pre_kind = match.group("pre_kind")
    pre_num = int(match.group("pre_num")) if match.group("pre_num") is not None else None
    return major, minor, patch, pre_kind, pre_num


def infer_channel(version: str) -> str:
    try:
        _, _, _, pre_kind, _ = parse_version_parts(version)
    except ValueError:
        return "unknown"
    return pre_kind if pre_kind is not None else "stable"


def step_version(current_version: str, keyword: str) -> str:
    major, minor, patch, pre_kind, pre_num = parse_version_parts(current_version)
    if keyword == "patch":
        return f"{major}.{minor}.{patch + 1}"
    if keyword == "minor":
        return f"{major}.{minor + 1}.0"
    if keyword == "major":
        return f"{major + 1}.0.0"
    if keyword == "build":
        return normalize_version(current_version)
    if keyword == "preview":
        if pre_kind == "preview" and pre_num is not None:
            return f"{major}.{minor}.{patch}-preview.{pre_num + 1}"
        if pre_kind == "beta":
            return f"{major}.{minor}.{patch}-preview.1"
        return f"{major}.{minor}.{patch + 1}-preview.1"
    if keyword == "beta":
        if pre_kind == "beta" and pre_num is not None:
            return f"{major}.{minor}.{patch}-beta.{pre_num + 1}"
        return f"{major}.{minor}.{patch + 1}-beta.1"
    if keyword == "stable":
        if pre_kind is None:
            raise ValueError(
                f"Cannot step to 'stable': current version {current_version!r} is already stable"
            )
        return f"{major}.{minor}.{patch}"
    raise ValueError(f"Unknown stepping keyword: {keyword!r}")


def validate_os_version(raw: str) -> str:
    trimmed = raw.strip()
    if not OS_VERSION_RE.match(trimmed):
        raise ValueError(f"Invalid minimumSystemVersion: {raw!r} (expected e.g. 13.0 or 14.2.1)")
    return trimmed


def read_json_version(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    match = JSON_VERSION_RE.search(text)
    if not match:
        raise ValueError(f'Could not locate "version" field in {path}')
    return match.group(2)


def read_cargo_package_version(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    in_package = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_package = stripped == "[package]"
            continue
        if in_package:
            match = CARGO_VERSION_RE.match(line)
            if match:
                return match.group(2)
    raise ValueError(f"Could not locate [package] version field in {path}")


def read_tauri_bundle_version_raw(path: Path) -> tuple[bool, object]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return False, None
    bundle = data.get("bundle")
    if not isinstance(bundle, dict):
        return False, None
    macos = bundle.get("macOS")
    if not isinstance(macos, dict) or "bundleVersion" not in macos:
        return False, None
    return True, macos["bundleVersion"]


def _find_json_string_end(text: str, start: int) -> int:
    i = start + 1
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\":
            i += 2
            continue
        if ch == '"':
            return i
        i += 1
    raise ValueError("Unterminated JSON string")


def _find_matching_brace(text: str, open_idx: int) -> int:
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            i = _find_json_string_end(text, i) + 1
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise ValueError("Unterminated JSON object")


def _find_direct_child_object(
    text: str, obj_start: int, obj_end: int, key_name: str
) -> tuple[int, int] | None:
    i = obj_start + 1
    depth = 0
    while i < obj_end:
        ch = text[i]
        if ch == '"':
            str_end = _find_json_string_end(text, i)
            if depth == 0:
                key = json.loads(text[i : str_end + 1])
                j = str_end + 1
                while j < obj_end and text[j] in " \t\r\n":
                    j += 1
                if j < obj_end and text[j] == ":":
                    j += 1
                    while j < obj_end and text[j] in " \t\r\n":
                        j += 1
                    if key == key_name and j < obj_end and text[j] == "{":
                        child_end = _find_matching_brace(text, j)
                        return (j, child_end)
            i = str_end + 1
            continue
        if ch in "{[":
            depth += 1
        elif ch in "}]":
            depth -= 1
        i += 1
    return None


def _detect_line_indent(text: str, index: int) -> str:
    line_start = text.rfind("\n", 0, index) + 1
    i = line_start
    while i < len(text) and text[i] in " \t":
        i += 1
    return text[line_start:i]


def update_tauri_bundle_version(
    path: Path, new_bundle_version: str, dry_run: bool
) -> tuple[str | None, bool]:
    text = path.read_text(encoding="utf-8")
    root_start = text.find("{")
    if root_start == -1:
        raise ValueError(f"Could not locate root JSON object in {path}")
    root_end = _find_matching_brace(text, root_start)
    bundle_span = _find_direct_child_object(text, root_start, root_end, "bundle")
    if bundle_span is None:
        raise ValueError(f'Could not locate "bundle" object in {path}')
    macos_span = _find_direct_child_object(text, bundle_span[0], bundle_span[1], "macOS")
    if macos_span is None:
        raise ValueError(f'Could not locate "bundle.macOS" object in {path}')

    macos_start, macos_end = macos_span
    macos_slice = text[macos_start : macos_end + 1]
    match = JSON_BUNDLE_VERSION_RE.search(macos_slice)
    if match:
        old_value = match.group(2)
        if old_value == new_bundle_version:
            return old_value, False
        abs_start = macos_start + match.start(2)
        abs_end = macos_start + match.end(2)
        updated = text[:abs_start] + new_bundle_version + text[abs_end:]
    else:
        inner = text[macos_start + 1 : macos_end]
        macos_indent = _detect_line_indent(text, macos_start)
        newline = "\r\n" if "\r\n" in text else "\n"
        if inner.strip() == "":
            child_indent = macos_indent + "  "
            replacement = (
                f"{{{newline}"
                f'{child_indent}"bundleVersion": "{new_bundle_version}"{newline}'
                f"{macos_indent}}}"
            )
            updated = text[:macos_start] + replacement + text[macos_end + 1 :]
        elif "\n" in inner:
            first_prop_match = re.search(r'\n([ \t]*)"', inner)
            child_indent = (
                first_prop_match.group(1) if first_prop_match else (macos_indent + "  ")
            )
            first_nl = inner.find("\n")
            insert_pos = macos_start + 1 + first_nl + 1
            insertion = f'{child_indent}"bundleVersion": "{new_bundle_version}",{newline}'
            updated = text[:insert_pos] + insertion + text[insert_pos:]
        else:
            leading_ws_len = len(inner) - len(inner.lstrip(" \t"))
            insert_pos = macos_start + 1 + leading_ws_len
            insertion = f'"bundleVersion": "{new_bundle_version}", '
            updated = text[:insert_pos] + insertion + text[insert_pos:]
        old_value = None

    json.loads(updated)
    if not dry_run:
        path.write_text(updated, encoding="utf-8")
    return old_value, True


def update_json_field(
    path: Path, pattern: re.Pattern[str], field_name: str, new_value: str, dry_run: bool
) -> tuple[str, bool]:
    text = path.read_text(encoding="utf-8")
    match = pattern.search(text)
    if not match:
        raise ValueError(f'Could not locate "{field_name}" field in {path}')
    old_value = match.group(2)
    if old_value == new_value:
        return old_value, False
    updated = text[: match.start(2)] + new_value + text[match.end(2) :]
    if not dry_run:
        path.write_text(updated, encoding="utf-8")
    return old_value, True


def update_json_version(path: Path, new_version: str, dry_run: bool) -> tuple[str, bool]:
    return update_json_field(path, JSON_VERSION_RE, "version", new_version, dry_run)


def update_tauri_minimum_system_version(
    path: Path, new_min_os: str, dry_run: bool
) -> tuple[str, bool]:
    return update_json_field(path, JSON_MIN_OS_RE, "minimumSystemVersion", new_min_os, dry_run)


def read_tauri_minimum_system_version(path: Path) -> str | None:
    text = path.read_text(encoding="utf-8")
    match = JSON_MIN_OS_RE.search(text)
    return match.group(2) if match else None


def changelog_has_version_heading(changelog_path: Path, version: str) -> bool:
    if not changelog_path.is_file():
        return False
    pattern = re.compile(
        rf"^##\s+(?:\[v?{re.escape(version)}\]|v?{re.escape(version)})(?:\s|$)",
        re.MULTILINE,
    )
    return bool(pattern.search(changelog_path.read_text(encoding="utf-8")))


def find_max_tag_build(root: Path, strict: bool = False) -> tuple[int | None, str | None]:
    proc = subprocess.run(
        ["git", "-C", str(root), "tag", "--list"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        if strict:
            raise RuntimeError(f"failed to list git tags in {root}: {proc.stderr.strip()}")
        return None, None

    max_tag_build: int | None = None
    max_tag_name: str | None = None
    for raw_tag in proc.stdout.splitlines():
        tag = raw_tag.strip()
        match = TAG_BUILD_RE.match(tag)
        if not match:
            continue
        tag_build = int(match.group(1))
        if max_tag_build is None or tag_build > max_tag_build:
            max_tag_build = tag_build
            max_tag_name = tag
    return max_tag_build, max_tag_name


def find_release_tag(root: Path, version: str) -> str | None:
    """Return an existing tag that already released this exact version, if any."""
    proc = subprocess.run(
        ["git", "-C", str(root), "tag", "--list", f"v{version}", f"v{version}-b*"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"failed to list git tags in {root}: {proc.stderr.strip()}")
    pattern = re.compile(rf"^v{re.escape(version)}(?:-b\d+)?$")
    return next((tag for tag in proc.stdout.split() if pattern.match(tag)), None)


def code_changed_since_version_set(root: Path) -> list[str]:
    """List app files changed (committed or not) since the version last changed."""

    def git(*argv: str) -> str:
        proc = subprocess.run(["git", "-C", str(root), *argv], capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"git {argv[0]} failed in {root}: {proc.stderr.strip()}")
        return proc.stdout

    tauri_conf = "src-tauri/tauri.conf.json"
    commit = git(
        "log", "-1", "--format=%H", '-G^[[:space:]]*"version"[[:space:]]*:', "--", tauri_conf
    ).strip()
    if not commit:
        return []
    ignored = ("*.md", "docs", "scripts", ".github", ".gitignore", "LICENSE", tauri_conf)
    out = git(
        "diff", "--name-only", commit, "--", ".", *(f":(exclude){item}" for item in ignored)
    )
    return [line for line in out.splitlines() if line]


def update_cargo_package_version(path: Path, new_version: str, dry_run: bool) -> tuple[str, bool]:
    text = path.read_text(encoding="utf-8")
    lines = text.splitlines(keepends=True)
    in_package = False
    old_version: str | None = None
    changed = False

    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_package = stripped == "[package]"
            continue
        if in_package:
            match = CARGO_VERSION_RE.match(line)
            if match:
                old_version = match.group(2)
                if old_version != new_version:
                    lines[idx] = line[: match.start(2)] + new_version + line[match.end(2) :]
                    changed = True
                break

    if old_version is None:
        raise ValueError(f"Could not locate [package] version field in {path}")

    if changed and not dry_run:
        path.write_text("".join(lines), encoding="utf-8")
    return old_version, changed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Synchronize version, monotonic bundle.macOS.bundleVersion, and optional "
            "minimumSystemVersion across package.json, src-tauri/Cargo.toml, and "
            "src-tauri/tauri.conf.json, and validate release preflight invariants."
        )
    )
    parser.add_argument(
        "version",
        nargs="?",
        help=(
            "Target canonical SemVer version (X.Y.Z, X.Y.Z-preview.N, or X.Y.Z-beta.N) "
            "or stepping keyword (patch, minor, major, build, preview, beta, stable)"
        ),
    )
    parser.add_argument(
        "--show",
        action="store_true",
        help="Display current version, bundleVersion, minimumSystemVersion, and channel (exit 1 if files disagree)",
    )
    parser.add_argument(
        "--build",
        type=int,
        help="Positive integer build number for bundleVersion / BEREAD_BUILD_NUMBER (e.g. 105)",
    )
    parser.add_argument(
        "--minimum-system-version",
        help="Target macOS bundle.macOS.minimumSystemVersion in src-tauri/tauri.conf.json (e.g. 13.0)",
    )
    parser.add_argument(
        "--stable-only",
        "--v1-feed",
        dest="stable_only",
        action="store_true",
        help="Require a stable X.Y.Z release version (reject preview/beta prereleases)",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root directory (defaults to parent of scripts/)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Show planned version updates without modifying any files",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify all files (and optional build/minimumSystemVersion) already match (exit 1 on mismatch)",
    )
    parser.add_argument(
        "--check-changelog",
        action="store_true",
        help="Verify CHANGELOG.md contains a section heading for the target version (also enabled in --check when version != 0.1.0)",
    )
    parser.add_argument(
        "--check-clean",
        action="store_true",
        help="Verify the Git working tree at --root has no uncommitted or untracked changes",
    )
    parser.add_argument(
        "--check-tag",
        action="store_true",
        help="Verify the computed Git release tag does not exist and effective build exceeds all existing v*-b<N> tags",
    )
    args = parser.parse_args(argv)

    root: Path = args.root
    package_json = root / "package.json"
    cargo_toml = root / "src-tauri" / "Cargo.toml"
    tauri_conf = root / "src-tauri" / "tauri.conf.json"

    for path in (package_json, cargo_toml, tauri_conf):
        if not path.is_file():
            print(f"error: expected file not found: {path}", file=sys.stderr)
            return 2

    try:
        pkg_ver = read_json_version(package_json)
        cargo_ver = read_cargo_package_version(cargo_toml)
        tauri_ver = read_json_version(tauri_conf)
        bv_exists, bv_raw = read_tauri_bundle_version_raw(tauri_conf)
    except (ValueError, json.JSONDecodeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.show:
        if args.version is not None:
            print(
                "error: --show cannot be combined with a positional version or stepping keyword",
                file=sys.stderr,
            )
            return 2
        min_os = read_tauri_minimum_system_version(tauri_conf)
        bundle_ver_display = (
            bv_raw
            if (bv_exists and isinstance(bv_raw, str))
            else (repr(bv_raw) if bv_exists else "(unset)")
        )
        min_os_display = min_os if min_os is not None else "(unset)"

        if not (pkg_ver == cargo_ver == tauri_ver):
            print(
                "mismatch: version files disagree: "
                f"package.json={pkg_ver}, src-tauri/Cargo.toml={cargo_ver}, "
                f"src-tauri/tauri.conf.json={tauri_ver}"
            )
            print(f"bundleVersion:        {bundle_ver_display}")
            print(f"minimumSystemVersion: {min_os_display}")
            return 1

        print(f"version:              {pkg_ver}")
        print(f"bundleVersion:        {bundle_ver_display}")
        print(f"minimumSystemVersion: {min_os_display}")
        print(f"channel:              {infer_channel(pkg_ver)}")
        return 0

    is_stepping = False
    if args.version is None:
        if not args.check:
            print(
                "error: positional version or stepping keyword is required (or pass --show / --check)",
                file=sys.stderr,
            )
            return 2
        try:
            target = normalize_version(pkg_ver)
        except ValueError as exc:
            print(f"error: package.json: {exc}", file=sys.stderr)
            return 2
    else:
        raw_arg = args.version.strip()
        if raw_arg in STEP_KEYWORDS:
            is_stepping = True
            if not (pkg_ver == cargo_ver == tauri_ver):
                print(
                    f"error: cannot apply stepping keyword {raw_arg!r} while version files disagree "
                    f"(package.json={pkg_ver}, src-tauri/Cargo.toml={cargo_ver}, "
                    f"src-tauri/tauri.conf.json={tauri_ver})",
                    file=sys.stderr,
                )
                return 1
            try:
                target = step_version(pkg_ver, raw_arg)
            except ValueError as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 2
        else:
            try:
                target = normalize_version(raw_arg)
            except ValueError as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 2

    if not args.check and target == pkg_ver and (root / ".git").exists():
        # Same version, higher build: only for repackaging unchanged, unreleased code.
        try:
            released = find_release_tag(root, target)
            changed_files = code_changed_since_version_set(root)
        except RuntimeError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        if released:
            print(
                f"error: {target} is already released as {released}; a build-only bump cannot "
                "ship it again. Use 'patch'.",
                file=sys.stderr,
            )
            return 1
        if changed_files:
            more = ", ..." if len(changed_files) > 3 else ""
            print(
                f"error: code changed since version {target} was set "
                f"({', '.join(changed_files[:3])}{more}); use 'patch' (or 'preview' / 'beta').",
                file=sys.stderr,
            )
            return 1

    is_prerelease = "-" in target
    if args.stable_only and is_prerelease:
        print(
            f"error: --stable-only excludes prerelease versions (got version={target!r})",
            file=sys.stderr,
        )
        return 2

    if args.build is not None and args.build <= 0:
        print(
            f"error: --build must be a positive integer >= 1 (got {args.build})",
            file=sys.stderr,
        )
        return 2

    target_min_os: str | None = None
    if args.minimum_system_version is not None:
        try:
            target_min_os = validate_os_version(args.minimum_system_version)
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

    env_build_raw = os.environ.get("BEREAD_BUILD_NUMBER", "").strip()
    env_build: int | None = None
    if env_build_raw:
        if not env_build_raw.isdigit():
            print(
                f"error: BEREAD_BUILD_NUMBER must be a non-negative integer (got {env_build_raw!r})",
                file=sys.stderr,
            )
            return 2
        env_build = int(env_build_raw)

    existing_build = 0
    if not args.check and bv_exists:
        if not isinstance(bv_raw, str) or not NON_NEG_INT_RE.match(bv_raw):
            print(
                "error: src-tauri/tauri.conf.json bundleVersion must be a non-negative "
                f"integer string (got {bv_raw!r})",
                file=sys.stderr,
            )
            return 2
        existing_build = int(bv_raw)

    dry_run = args.dry_run or args.check
    results = [
        ("package.json", *update_json_version(package_json, target, dry_run)),
        ("src-tauri/Cargo.toml", *update_cargo_package_version(cargo_toml, target, dry_run)),
        ("src-tauri/tauri.conf.json", *update_json_version(tauri_conf, target, dry_run)),
    ]

    any_diff = False
    version_changed = False
    for rel, old_ver, changed in results:
        if changed:
            any_diff = True
            version_changed = True
            action = "mismatch" if args.check else ("would update" if args.dry_run else "updated")
            print(f"{action}: {rel} ({old_ver} -> {target})")
        else:
            print(f"ok: {rel} ({old_ver})")

    if target_min_os is not None:
        old_min_os, min_os_changed = update_tauri_minimum_system_version(
            tauri_conf, target_min_os, dry_run
        )
        if min_os_changed:
            any_diff = True
            action = "mismatch" if args.check else ("would update" if args.dry_run else "updated")
            print(
                f"{action}: src-tauri/tauri.conf.json minimumSystemVersion ({old_min_os} -> {target_min_os})"
            )
        else:
            print(f"ok: src-tauri/tauri.conf.json minimumSystemVersion ({old_min_os})")
    else:
        existing_min_os = read_tauri_minimum_system_version(tauri_conf)
        if existing_min_os is not None:
            try:
                validate_os_version(existing_min_os)
            except ValueError as exc:
                print(f"error: src-tauri/tauri.conf.json: {exc}", file=sys.stderr)
                return 2
            print(f"ok: src-tauri/tauri.conf.json minimumSystemVersion ({existing_min_os})")

    build_mismatch = False
    effective_build = 0

    if args.check:
        existing_bv_int: int | None = None
        if bv_exists:
            if not isinstance(bv_raw, str) or not POSITIVE_INT_RE.match(bv_raw):
                any_diff = True
                build_mismatch = True
                print(
                    "mismatch: src-tauri/tauri.conf.json bundleVersion must be a positive "
                    f"integer string (got {bv_raw!r})"
                )
            else:
                existing_bv_int = int(bv_raw)

        if args.build is not None:
            expected_bv_str = str(args.build)
            if not bv_exists:
                any_diff = True
                build_mismatch = True
                print(
                    f"mismatch: src-tauri/tauri.conf.json bundleVersion is unset (expected {expected_bv_str})"
                )
            elif existing_bv_int is not None:
                if str(existing_bv_int) != expected_bv_str:
                    any_diff = True
                    build_mismatch = True
                    print(
                        f"mismatch: src-tauri/tauri.conf.json bundleVersion ({bv_raw} != {expected_bv_str})"
                    )
                else:
                    print(f"ok: src-tauri/tauri.conf.json bundleVersion ({bv_raw})")

            if env_build is not None:
                if env_build != args.build:
                    any_diff = True
                    build_mismatch = True
                    print(
                        f"mismatch: BEREAD_BUILD_NUMBER ({env_build} != --build {args.build})"
                    )
                else:
                    print(f"ok: BEREAD_BUILD_NUMBER={env_build} (tag=v{target}-b{args.build})")
            elif not build_mismatch:
                print(f"ok: build={args.build} (from bundleVersion; tag=v{target}-b{args.build})")
            effective_build = args.build
        else:
            if existing_bv_int is not None:
                print(f"ok: src-tauri/tauri.conf.json bundleVersion ({existing_bv_int})")
                if env_build is not None and env_build > 0:
                    if env_build != existing_bv_int:
                        any_diff = True
                        build_mismatch = True
                        print(
                            f"mismatch: BEREAD_BUILD_NUMBER ({env_build} != bundleVersion {existing_bv_int})"
                        )
                    else:
                        print(
                            f"ok: BEREAD_BUILD_NUMBER={env_build} (tag=v{target}-b{existing_bv_int})"
                        )
                else:
                    print(
                        f"ok: build={existing_bv_int} (from bundleVersion; tag=v{target}-b{existing_bv_int})"
                    )
                effective_build = existing_bv_int
            elif not bv_exists:
                if env_build is not None and env_build > 0:
                    print(f"ok: BEREAD_BUILD_NUMBER={env_build} (tag=v{target}-b{env_build})")
                    effective_build = env_build
                else:
                    print(f"ok: BEREAD_BUILD_NUMBER=0 (default; tag=v{target})")
                    effective_build = 0
    else:
        max_tag_build, max_tag_name = find_max_tag_build(root, strict=False)
        if args.build is not None:
            if existing_build > 0 and args.build < existing_build:
                print(
                    f"error: --build {args.build} cannot be less than current bundleVersion "
                    f"{existing_build}",
                    file=sys.stderr,
                )
                return 2
            if max_tag_build is not None and args.build <= max_tag_build:
                print(
                    f"error: --build {args.build} must be greater than max existing tag build "
                    f"{max_tag_build} ({max_tag_name})",
                    file=sys.stderr,
                )
                return 2
            target_build = args.build
        elif is_stepping or version_changed or (not bv_exists) or existing_build == 0:
            target_build = max(existing_build, max_tag_build or 0) + 1
        elif max_tag_build is not None and existing_build <= max_tag_build:
            target_build = max_tag_build + 1
        else:
            target_build = existing_build

        try:
            old_bv, bv_changed = update_tauri_bundle_version(
                tauri_conf, str(target_build), dry_run
            )
        except (ValueError, json.JSONDecodeError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

        if bv_changed:
            any_diff = True
            action = "would update" if args.dry_run else "updated"
            old_display = old_bv if old_bv is not None else "(unset)"
            print(
                f"{action}: src-tauri/tauri.conf.json bundleVersion ({old_display} -> {target_build})"
            )
        else:
            print(f"ok: src-tauri/tauri.conf.json bundleVersion ({old_bv})")

        effective_build = target_build
        print(f"ok: build={effective_build} (tag=v{target}-b{effective_build})")

    channel = infer_channel(target)
    manifest_name = "latest.json" if channel == "stable" else f"latest-{channel}.json"
    print(f"info: release channel = {channel} (manifest={manifest_name})")

    check_failed = False
    release_tag = f"v{target}-b{effective_build}" if effective_build > 0 else f"v{target}"

    if args.check_changelog or (args.check and target != "0.1.0"):
        changelog_path = root / "CHANGELOG.md"
        if not changelog_path.is_file():
            check_failed = True
            print(f"mismatch: CHANGELOG.md not found ({changelog_path})")
        elif not changelog_has_version_heading(changelog_path, target):
            check_failed = True
            print(f"mismatch: CHANGELOG.md is missing a '## [{target}]' heading")
        else:
            print(f"ok: CHANGELOG.md has heading for {target}")

    if args.check_clean:
        proc = subprocess.run(
            ["git", "-C", str(root), "status", "--porcelain", "--untracked-files=normal"],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            print(
                f"error: failed to check git status in {root}: {proc.stderr.strip()}",
                file=sys.stderr,
            )
            return 2
        if proc.stdout.strip():
            check_failed = True
            print("mismatch: git working tree is dirty")
        else:
            print("ok: git working tree is clean")

    if args.check_tag:
        proc = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--verify", "--quiet", f"refs/tags/{release_tag}"],
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            check_failed = True
            print(f"mismatch: git tag {release_tag} already exists")
        elif proc.returncode == 1:
            print(f"ok: git tag {release_tag} is available")
        else:
            print(
                f"error: failed to check git tag {release_tag} in {root}: {proc.stderr.strip()}",
                file=sys.stderr,
            )
            return 2

        try:
            released = find_release_tag(root, target)
            max_tag_build, max_tag_name = find_max_tag_build(root, strict=True)
        except RuntimeError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

        if released:
            check_failed = True
            print(f"mismatch: version {target} is already released as {released}; step the version")

        if max_tag_build is not None:
            if effective_build <= max_tag_build:
                check_failed = True
                print(
                    f"mismatch: build {effective_build} must be greater than max existing "
                    f"tag build {max_tag_build} ({max_tag_name})"
                )
            else:
                print(
                    f"ok: build {effective_build} > max existing tag build "
                    f"{max_tag_build} ({max_tag_name})"
                )

    if build_mismatch or check_failed or (args.check and any_diff):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
