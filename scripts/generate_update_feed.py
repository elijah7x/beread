#!/usr/bin/env python3
"""Generate or update BeRead's schema_version 1 static update feed (updates.json).

Computes the SHA-256 checksum and byte size of a release artifact (.dmg or
.app.tar.gz) and merges the release metadata into an updates.json feed file
suitable for hosting on GitHub Pages / static mirrors.

Uses only the Python 3 standard library.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

DEFAULT_REPO_URL = "https://github.com/elijah7x/beread"
SCHEMA_VERSION = 1
SEMVER_RE = re.compile(
    r"^v?(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)"
    r"(?:-(?P<pre>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)


def parse_semver(raw: str) -> tuple[str, tuple[int, int, int, int, tuple[tuple[int, int | str], ...]]]:
    """Parse a SemVer string and return (normalized_version, sort_key).

    The sort key orders stable releases above prereleases with the same
    major.minor.patch, and compares numeric prerelease identifiers numerically
    and lower than alphanumeric identifiers per SemVer 2.0.0.
    """
    trimmed = raw.strip()
    match = SEMVER_RE.match(trimmed)
    if not match:
        raise ValueError(f"Invalid semantic version: {raw!r}")

    major = int(match.group("major"))
    minor = int(match.group("minor"))
    patch = int(match.group("patch"))
    pre = match.group("pre")

    normalized = f"{major}.{minor}.{patch}"
    if pre:
        normalized = f"{normalized}-{pre}"
        pre_parts: list[tuple[int, int | str]] = []
        for ident in pre.split("."):
            if ident.isdigit():
                pre_parts.append((0, int(ident)))
            else:
                pre_parts.append((1, ident))
        # stable_flag = 0 for prerelease, 1 for stable
        key = (major, minor, patch, 0, tuple(pre_parts))
    else:
        key = (major, minor, patch, 1, ())

    return normalized, key


def semver_sort_key(version: str) -> tuple[int, int, int, int, tuple[tuple[int, int | str], ...]]:
    _, key = parse_semver(version)
    return key


def compute_sha256_and_size(path: Path) -> tuple[str, int]:
    """Stream-hash a file with SHA-256 and return (hex_digest, byte_size)."""
    hasher = hashlib.sha256()
    total_size = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            hasher.update(chunk)
            total_size += len(chunk)
    return hasher.hexdigest(), total_size


def extract_changelog_section(changelog_path: Path, target_version: str) -> str:
    """Extract the Markdown body for target_version from CHANGELOG.md."""
    text = changelog_path.read_text(encoding="utf-8")
    heading_re = re.compile(r"^##\s+\[?v?([^\s\]()]+)\]?(?:\s+.*)?$")
    collecting = False
    lines: list[str] = []

    for line in text.splitlines():
        m = heading_re.match(line.strip())
        if m:
            if collecting:
                break
            candidate = m.group(1).strip()
            try:
                norm, _ = parse_semver(candidate)
            except ValueError:
                continue
            if norm == target_version:
                collecting = True
            continue
        if collecting:
            lines.append(line)

    return "\n".join(lines).strip()


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_existing_releases(output_path: Path) -> list[dict[str, Any]]:
    if not output_path.exists():
        return []
    raw = json.loads(output_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Existing feed {output_path} must be a JSON object")
    schema = raw.get("schema_version")
    if schema is not None and schema != SCHEMA_VERSION:
        raise ValueError(
            f"Unsupported existing schema_version {schema!r} in {output_path} (expected {SCHEMA_VERSION})"
        )
    releases: list[dict[str, Any]] = []
    if isinstance(raw.get("releases"), list):
        releases.extend(item for item in raw["releases"] if isinstance(item, dict))
    elif isinstance(raw.get("latest"), dict):
        releases.append(raw["latest"])
    return releases


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".updates-", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(serialized)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def infer_platform_and_arch(asset_name: str) -> tuple[str, str]:
    lower = asset_name.lower()
    if lower.endswith((".dmg", ".app.tar.gz", ".pkg")):
        platform = "macos"
    elif lower.endswith((".msi", ".exe")):
        platform = "windows"
    elif lower.endswith((".appimage", ".deb", ".rpm")):
        platform = "linux"
    else:
        platform = "macos"

    if any(tok in lower for tok in ("universal", "all-arch")):
        arch = "universal"
    elif any(tok in lower for tok in ("aarch64", "arm64", "apple-silicon")):
        arch = "aarch64"
    elif any(tok in lower for tok in ("x86_64", "x64", "amd64", "intel")):
        arch = "x86_64"
    else:
        arch = "universal"

    return platform, arch


def normalize_existing_assets(entry: dict[str, Any]) -> list[dict[str, Any]]:
    raw_assets = entry.get("assets")
    assets: list[dict[str, Any]] = []
    if isinstance(raw_assets, list):
        for item in raw_assets:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or item.get("asset_name") or "").strip()
            download_url = str(
                item.get("download_url")
                or item.get("browser_download_url")
                or item.get("url")
                or ""
            ).strip()
            size = item.get("size", item.get("asset_size"))
            sha256 = str(item.get("sha256") or "").strip().lower()
            if not name or not download_url or not isinstance(size, int) or size <= 0 or not sha256:
                continue
            inferred_platform, inferred_arch = infer_platform_and_arch(name)
            platform = str(item.get("platform") or inferred_platform).strip().lower()
            arch = str(item.get("arch") or inferred_arch).strip().lower()
            assets.append(
                {
                    "name": name,
                    "download_url": download_url,
                    "size": size,
                    "sha256": sha256,
                    "platform": platform,
                    "arch": arch,
                }
            )
    elif (
        isinstance(entry.get("download_url"), str)
        and isinstance(entry.get("asset_size"), int)
        and entry["asset_size"] > 0
        and isinstance(entry.get("sha256"), str)
    ):
        name = str(entry.get("asset_name") or Path(entry["download_url"]).name).strip()
        platform, arch = infer_platform_and_arch(name)
        assets.append(
            {
                "name": name,
                "download_url": entry["download_url"].strip(),
                "size": entry["asset_size"],
                "sha256": entry["sha256"].strip().lower(),
                "platform": platform,
                "arch": arch,
            }
        )
    return assets


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Compute SHA-256/size for a BeRead release asset and update schema_version=1 updates.json."
    )
    parser.add_argument("--version", required=True, help="Release SemVer version (e.g. 0.2.0 or 0.2.0-beta.1)")
    parser.add_argument("--tag", help="Git tag name (defaults to v<version>)")
    parser.add_argument("--dmg", required=True, type=Path, help="Path to the .dmg or .app.tar.gz artifact")
    parser.add_argument(
        "--platform",
        choices=("macos", "windows", "linux"),
        help="Target OS platform for this artifact (inferred from filename if omitted)",
    )
    parser.add_argument(
        "--arch",
        choices=("aarch64", "x86_64", "universal"),
        help="Target CPU architecture for this artifact (inferred from filename if omitted)",
    )
    parser.add_argument(
        "--output",
        default=Path("updates.json"),
        type=Path,
        help="Destination updates.json path (merged if it already exists)",
    )
    parser.add_argument("--name", help="Release display title (defaults to 'BeRead <version>')")
    parser.add_argument("--notes", help="Release notes Markdown text")
    parser.add_argument("--notes-file", type=Path, help="Read release notes Markdown from file")
    parser.add_argument(
        "--changelog",
        type=Path,
        help="Fallback CHANGELOG.md path to extract notes for --version if --notes/--notes-file are omitted",
    )
    parser.add_argument("--release-url", help="Release page URL (defaults to GitHub tag URL)")
    parser.add_argument("--download-url", help="Direct HTTPS asset download URL")
    parser.add_argument("--published-at", help="ISO-8601 UTC publish timestamp (defaults to now)")
    prerelease_group = parser.add_mutually_exclusive_group()
    prerelease_group.add_argument("--prerelease", action="store_true", help="Mark release as prerelease")
    prerelease_group.add_argument("--stable", action="store_true", help="Mark release as stable")
    parser.add_argument(
        "--max-releases",
        type=int,
        default=20,
        help="Maximum number of historical releases to retain in updates.json (default: 20)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        version, _ = parse_semver(args.version)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    dmg_path: Path = args.dmg
    if not dmg_path.is_file():
        print(f"error: artifact file not found: {dmg_path}", file=sys.stderr)
        return 2

    tag_name = args.tag.strip() if args.tag else f"v{version}"
    asset_name = dmg_path.name
    inferred_platform, inferred_arch = infer_platform_and_arch(asset_name)
    platform = args.platform or inferred_platform
    arch = args.arch or inferred_arch
    release_url = (
        args.release_url.strip()
        if args.release_url
        else f"{DEFAULT_REPO_URL}/releases/tag/{tag_name}"
    )
    download_url = (
        args.download_url.strip()
        if args.download_url
        else f"{DEFAULT_REPO_URL}/releases/download/{tag_name}/{asset_name}"
    )

    if not download_url.startswith("https://"):
        print(f"error: --download-url must use HTTPS: {download_url}", file=sys.stderr)
        return 2

    explicit_notes = args.notes_file is not None or args.notes is not None or args.changelog is not None
    if args.notes_file is not None:
        if not args.notes_file.is_file():
            print(f"error: notes file not found: {args.notes_file}", file=sys.stderr)
            return 2
        body = args.notes_file.read_text(encoding="utf-8").strip()
    elif args.notes is not None:
        body = args.notes.strip()
    elif args.changelog is not None and args.changelog.is_file():
        body = extract_changelog_section(args.changelog, version)
    else:
        body = ""

    if args.prerelease:
        is_prerelease = True
    elif args.stable:
        is_prerelease = False
    else:
        is_prerelease = "-" in version

    sha256_hex, asset_size = compute_sha256_and_size(dmg_path)
    if asset_size <= 0:
        print(f"error: artifact file is empty: {dmg_path}", file=sys.stderr)
        return 2

    published_at = args.published_at.strip() if args.published_at else utc_now_iso()
    name = args.name.strip() if args.name else f"BeRead {version}"

    new_asset: dict[str, Any] = {
        "name": asset_name,
        "download_url": download_url,
        "size": asset_size,
        "sha256": sha256_hex,
        "platform": platform,
        "arch": arch,
    }

    existing = load_existing_releases(args.output)
    by_version: dict[str, dict[str, Any]] = {}
    for entry in existing:
        entry_ver = entry.get("version")
        if not isinstance(entry_ver, str):
            continue
        try:
            norm_ver, _ = parse_semver(entry_ver)
        except ValueError:
            continue
        normalized_assets = normalize_existing_assets(entry)
        normalized_entry = {
            "version": norm_ver,
            "tag_name": str(entry.get("tag_name") or f"v{norm_ver}"),
            "name": str(entry.get("name") or f"BeRead {norm_ver}"),
            "body": str(entry.get("body") or ""),
            "published_at": str(entry.get("published_at") or published_at),
            "release_url": str(
                entry.get("release_url")
                or f"{DEFAULT_REPO_URL}/releases/tag/{entry.get('tag_name') or f'v{norm_ver}'}"
            ),
            "prerelease": bool(entry.get("prerelease", "-" in norm_ver)),
            "assets": normalized_assets,
        }
        by_version[norm_ver] = normalized_entry

    prev = by_version.get(version)
    merged_assets: list[dict[str, Any]] = []
    if prev is not None:
        for asset in prev.get("assets", []):
            if (asset.get("platform"), asset.get("arch")) == (platform, arch):
                continue
            merged_assets.append(asset)
    merged_assets.append(new_asset)
    merged_assets.sort(key=lambda a: (str(a.get("platform", "")), str(a.get("arch", "")), str(a.get("name", ""))))

    merged_body = body if explicit_notes or prev is None else str(prev.get("body") or "")
    merged_published_at = (
        published_at
        if args.published_at or prev is None
        else str(prev.get("published_at") or published_at)
    )
    merged_name = name if args.name or prev is None else str(prev.get("name") or name)
    merged_release_url = (
        release_url
        if args.release_url or prev is None
        else str(prev.get("release_url") or release_url)
    )

    by_version[version] = {
        "version": version,
        "tag_name": tag_name,
        "name": merged_name,
        "body": merged_body,
        "published_at": merged_published_at,
        "release_url": merged_release_url,
        "prerelease": is_prerelease,
        "assets": merged_assets,
    }

    sorted_releases = sorted(
        by_version.values(),
        key=lambda item: semver_sort_key(str(item["version"])),
        reverse=True,
    )
    if args.max_releases > 0:
        sorted_releases = sorted_releases[: args.max_releases]

    latest_stable = next(
        (item for item in sorted_releases if not bool(item.get("prerelease", False))),
        None,
    )
    latest = latest_stable if latest_stable is not None else sorted_releases[0]

    feed = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": utc_now_iso(),
        "latest": latest,
        "releases": sorted_releases,
    }

    atomic_write_json(args.output, feed)
    print(
        f"Updated {args.output}: version={version} platform={platform} arch={arch} "
        f"asset={asset_name} size={asset_size} sha256={sha256_hex}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
