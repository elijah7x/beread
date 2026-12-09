#!/usr/bin/env python3
"""Synchronize BeRead's version (and optional macOS minimumSystemVersion) across
package.json, Cargo.toml, and tauri.conf.json, and validate BEREAD_BUILD_NUMBER.

Uses only the Python 3 standard library.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

SEMVER_RE = re.compile(
    r"^v?(?P<version>(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)"
    r"(?:-(?:beta|preview)\.[1-9]\d*)?)$"
)
OS_VERSION_RE = re.compile(r"^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,2}$")
JSON_VERSION_RE = re.compile(r'^(\s*"version"\s*:\s*")([^"]+)(")', re.MULTILINE)
JSON_MIN_OS_RE = re.compile(r'^(\s*"minimumSystemVersion"\s*:\s*")([^"]+)(")', re.MULTILINE)
CARGO_VERSION_RE = re.compile(r'^(\s*version\s*=\s*")([^"]+)(")', re.MULTILINE)


def normalize_version(raw: str) -> str:
    match = SEMVER_RE.match(raw.strip())
    if not match:
        raise ValueError(
            f"Invalid canonical semantic version: {raw!r} "
            "(expected X.Y.Z, X.Y.Z-preview.N, or X.Y.Z-beta.N with N >= 1 and no +metadata)"
        )
    return match.group("version")


def validate_os_version(raw: str) -> str:
    trimmed = raw.strip()
    if not OS_VERSION_RE.match(trimmed):
        raise ValueError(f"Invalid minimumSystemVersion: {raw!r} (expected e.g. 13.0 or 14.2.1)")
    return trimmed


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
            "Synchronize version (and optional minimumSystemVersion) in package.json, "
            "src-tauri/Cargo.toml, and src-tauri/tauri.conf.json, and validate BEREAD_BUILD_NUMBER."
        )
    )
    parser.add_argument(
        "version",
        help="Target canonical SemVer version (X.Y.Z, X.Y.Z-preview.N, or X.Y.Z-beta.N)",
    )
    parser.add_argument(
        "--build",
        type=int,
        help="Positive integer build number for BEREAD_BUILD_NUMBER (e.g. 105)",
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
    args = parser.parse_args(argv)

    try:
        target = normalize_version(args.version)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    is_prerelease = "-" in target
    if args.stable_only and is_prerelease:
        print(
            f"error: --stable-only excludes prerelease versions (got version={target!r})",
            file=sys.stderr,
        )
        return 2

    if args.build is not None and args.build <= 0:
        print(f"error: --build must be a positive integer >= 1 (got {args.build})", file=sys.stderr)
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

    root: Path = args.root
    package_json = root / "package.json"
    cargo_toml = root / "src-tauri" / "Cargo.toml"
    tauri_conf = root / "src-tauri" / "tauri.conf.json"

    for path in (package_json, cargo_toml, tauri_conf):
        if not path.is_file():
            print(f"error: expected file not found: {path}", file=sys.stderr)
            return 2

    dry_run = args.dry_run or args.check
    results = [
        ("package.json", *update_json_version(package_json, target, dry_run)),
        ("src-tauri/Cargo.toml", *update_cargo_package_version(cargo_toml, target, dry_run)),
        ("src-tauri/tauri.conf.json", *update_json_version(tauri_conf, target, dry_run)),
    ]

    any_diff = False
    for rel, old_ver, changed in results:
        if changed:
            any_diff = True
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
            print(f"{action}: src-tauri/tauri.conf.json minimumSystemVersion ({old_min_os} -> {target_min_os})")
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
    if args.build is not None:
        if env_build is None:
            any_diff = True
            build_mismatch = True
            print(
                f"mismatch: BEREAD_BUILD_NUMBER is unset (build.rs embeds 0 != --build {args.build})"
            )
        elif env_build != args.build:
            any_diff = True
            build_mismatch = True
            print(
                f"mismatch: BEREAD_BUILD_NUMBER ({env_build} != --build {args.build})"
            )
        else:
            print(f"ok: BEREAD_BUILD_NUMBER={args.build} (tag=v{target}-b{args.build})")
    elif env_build is not None and env_build > 0:
        print(f"ok: BEREAD_BUILD_NUMBER={env_build} (tag=v{target}-b{env_build})")
    else:
        print(f"ok: BEREAD_BUILD_NUMBER=0 (default; tag=v{target})")

    channel = target.split("-", 1)[1].split(".", 1)[0] if is_prerelease else "stable"
    manifest_name = "latest.json" if channel == "stable" else f"latest-{channel}.json"
    print(f"info: release channel = {channel} (manifest={manifest_name})")

    if build_mismatch or (args.check and any_diff):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
