#!/usr/bin/env python3
"""Synchronize BeRead's version across package.json, Cargo.toml, and tauri.conf.json.

Uses only the Python 3 standard library.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

SEMVER_RE = re.compile(
    r"^v?(?P<version>(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)"
    r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$"
)
JSON_VERSION_RE = re.compile(r'^(\s*"version"\s*:\s*")([^"]+)(")', re.MULTILINE)
CARGO_VERSION_RE = re.compile(r'^(\s*version\s*=\s*")([^"]+)(")', re.MULTILINE)


def normalize_version(raw: str) -> str:
    match = SEMVER_RE.match(raw.strip())
    if not match:
        raise ValueError(f"Invalid semantic version: {raw!r}")
    return match.group("version")


def update_json_version(path: Path, new_version: str, dry_run: bool) -> tuple[str, bool]:
    text = path.read_text(encoding="utf-8")
    match = JSON_VERSION_RE.search(text)
    if not match:
        raise ValueError(f"Could not locate \"version\" field in {path}")
    old_version = match.group(2)
    if old_version == new_version:
        return old_version, False
    updated = text[: match.start(2)] + new_version + text[match.end(2) :]
    if not dry_run:
        path.write_text(updated, encoding="utf-8")
    return old_version, True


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
        description="Synchronize version in package.json, src-tauri/Cargo.toml, and src-tauri/tauri.conf.json."
    )
    parser.add_argument("version", help="Target SemVer version (e.g. 0.2.0 or 0.2.0-beta.1)")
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
        help="Verify all three files already match the target version (exit 1 on mismatch)",
    )
    args = parser.parse_args(argv)

    try:
        target = normalize_version(args.version)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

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

    if args.check and any_diff:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
