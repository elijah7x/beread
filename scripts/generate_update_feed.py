#!/usr/bin/env python3
"""Generate or update Tauri v2 static signed update manifests for BeRead.

Produces channel manifests (latest.json, latest-preview.json, latest-beta.json)
for tauri-plugin-updater, enriched with BeRead metadata read via Update.raw_json.
Uses only the Python 3 standard library.
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import datetime as dt
import hashlib
import json
import os
import platform
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Iterator

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows fallback
    fcntl = None  # type: ignore[assignment]

DEFAULT_REPO_URL = "https://github.com/elijah7x/beread"
DEFAULT_OUTPUT_BY_CHANNEL = {
    "stable": Path("latest.json"),
    "preview": Path("latest-preview.json"),
    "beta": Path("latest-beta.json"),
}
SEMVER_RE = re.compile(
    r"^(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)"
    r"(?:-(?P<ch>preview|beta)\.(?P<pre>[1-9]\d*))?$"
)
CHANNEL_RANK = {"beta": 0, "preview": 1, "stable": 2}
TAG_RE = re.compile(
    r"^v(?P<version>(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)"
    r"(?:-(?:preview|beta)\.[1-9]\d*)?)(?:-b(?P<build>[1-9]\d*))?$"
)
OS_VERSION_RE = re.compile(r"^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,2}$")
PUB_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
AARCH64_RE = re.compile(r"(?<![a-z0-9])(aarch64|arm64|apple-silicon)(?![a-z0-9])")
X86_64_RE = re.compile(r"(?<![a-z0-9])(x86_64|amd64|x64|intel)(?![a-z0-9])")
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")


def compute_file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_canonical_version(raw: str) -> tuple[str, str]:
    trimmed = raw.strip()
    match = SEMVER_RE.match(trimmed)
    if not match:
        raise ValueError(
            f"Invalid canonical SemVer: {raw!r} (expected X.Y.Z, X.Y.Z-preview.N, or X.Y.Z-beta.N with N >= 1)"
        )
    return trimmed, match.group("ch") or "stable"


def release_order_key(raw_version: str, build: int) -> tuple[int, int, int, int, int, int]:
    match = SEMVER_RE.match(raw_version.strip())
    if not match:
        raise ValueError(f"Invalid canonical SemVer in manifest comparison: {raw_version!r}")
    if type(build) is not int or build < 0:
        raise ValueError(f"Invalid build number in manifest comparison: {build!r}")
    ch = match.group("ch") or "stable"
    pre_num = int(match.group("pre")) if match.group("pre") else 0
    return (
        int(match.group("major")),
        int(match.group("minor")),
        int(match.group("patch")),
        CHANNEL_RANK[ch],
        pre_num,
        build,
    )


def extract_existing_version_and_build(existing: dict[str, Any], path: Path) -> tuple[str, int]:
    raw_ver = existing.get("version")
    if not isinstance(raw_ver, str) or not raw_ver.strip():
        raise ValueError(f"Existing manifest {path} is missing a valid 'version' string")
    ver, _ = parse_canonical_version(raw_ver)

    raw_build = existing.get("build", 0)
    if raw_build is None:
        build = 0
    elif type(raw_build) is int and raw_build >= 0:
        build = raw_build
    else:
        raise ValueError(f"Existing manifest {path} has invalid 'build': {raw_build!r}")

    if build == 0 and isinstance(existing.get("tag_name"), str):
        tag_match = TAG_RE.match(existing["tag_name"].strip())
        if tag_match and tag_match.group("version") == ver and tag_match.group("build"):
            build = int(tag_match.group("build"))

    return ver, build


def validate_os_version(raw: str) -> str:
    trimmed = raw.strip()
    if not OS_VERSION_RE.match(trimmed):
        raise ValueError(f"Invalid minimum_system_version: {raw!r} (expected e.g. 13.0 or 14.2.1)")
    return trimmed


def default_minimum_system_version() -> str | None:
    tauri_conf = Path(__file__).resolve().parent.parent / "src-tauri" / "tauri.conf.json"
    try:
        data = json.loads(tauri_conf.read_text(encoding="utf-8"))
        raw = data.get("bundle", {}).get("macOS", {}).get("minimumSystemVersion")
        return validate_os_version(raw) if isinstance(raw, str) and raw.strip() else None
    except (OSError, ValueError, TypeError):
        return None


def validate_pub_date(raw: str) -> str:
    trimmed = raw.strip()
    if not PUB_DATE_RE.match(trimmed):
        raise ValueError(f"Invalid --pub-date: {raw!r} (expected YYYY-MM-DDTHH:MM:SSZ)")
    dt.datetime.strptime(trimmed, "%Y-%m-%dT%H:%M:%SZ")
    return trimmed


def validate_https_url(raw: str, flag_name: str) -> str:
    url = raw.strip()
    if not url.startswith("https://") or len(url) <= len("https://"):
        raise ValueError(f"{flag_name} must be a valid HTTPS URL (got {raw!r})")
    return url


def resolve_build_and_tag(cli_build: int | None, tag_arg: str | None, version: str) -> tuple[int, str]:
    trimmed_tag = tag_arg.strip() if tag_arg is not None else ""
    tag_build = 0
    if trimmed_tag:
        match = TAG_RE.match(trimmed_tag)
        if not match:
            raise ValueError(f"Invalid --tag: {tag_arg!r} (expected v{version} or v{version}-b<N>)")
        if match.group("version") != version:
            raise ValueError(f"Tag {tag_arg!r} does not match release version {version!r}")
        tag_build = int(match.group("build")) if match.group("build") else 0

    if cli_build is not None:
        if cli_build <= 0:
            raise ValueError(f"--build must be a positive integer >= 1 (got {cli_build})")
        build = cli_build
    else:
        env_raw = os.environ.get("BEREAD_BUILD_NUMBER", "").strip()
        if env_raw and not env_raw.isdigit():
            raise ValueError(f"BEREAD_BUILD_NUMBER must be a non-negative integer (got {env_raw!r})")
        build = int(env_raw) if env_raw else 0

    if tag_build > 0:
        if build > 0 and build != tag_build:
            raise ValueError(f"Conflicting build number: build={build} disagrees with --tag {tag_arg!r}")
        build = tag_build

    return build, trimmed_tag or (f"v{version}-b{build}" if build > 0 else f"v{version}")


def detect_arch(artifact_name: str, cli_arch: str | None) -> str:
    if cli_arch is not None:
        return cli_arch
    lower = artifact_name.lower()
    has_arm, has_x64 = bool(AARCH64_RE.search(lower)), bool(X86_64_RE.search(lower))
    if has_arm and has_x64:
        raise ValueError(f"Ambiguous architecture in filename {artifact_name!r}; pass --arch explicitly")
    if has_arm:
        return "aarch64"
    if has_x64:
        return "x86_64"
    machine = platform.machine().strip().lower()
    if machine in ("arm64", "aarch64"):
        return "aarch64"
    if machine in ("x86_64", "amd64"):
        return "x86_64"
    raise ValueError(f"Unable to detect architecture for {artifact_name!r} (host={machine!r}); pass --arch")


@contextmanager
def manifest_file_lock(output_path: Path) -> Iterator[None]:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = output_path.parent / f".{output_path.name}.lock"
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        if fcntl is not None:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if fcntl is not None:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(serialized)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Generate or merge a Tauri v2 signed update manifest for BeRead.")
    p.add_argument("--version", required=True, help="Canonical SemVer (X.Y.Z, X.Y.Z-preview.N, or X.Y.Z-beta.N)")
    p.add_argument("--artifact", required=True, type=Path, help="Path to updater archive (e.g. BeRead.app.tar.gz)")
    p.add_argument("--sig", type=Path, help="Path to Minisign .sig file (defaults to <artifact>.sig)")
    p.add_argument("--output", type=Path, help="Output manifest path (defaults by channel: latest[-channel].json)")
    p.add_argument("--channel", choices=("stable", "preview", "beta"), help="Release channel (must match --version)")
    p.add_argument("--arch", choices=("aarch64", "x86_64"), help="Target macOS arch (auto-detected if omitted)")
    p.add_argument("--build", type=int, help="Positive build number (or BEREAD_BUILD_NUMBER / -b<N> in --tag)")
    p.add_argument("--tag", help="Git tag (defaults to v<version>-b<build> when build > 0, else v<version>)")
    p.add_argument("--repo-url", default=DEFAULT_REPO_URL, help=f"GitHub repo HTTPS URL (default: {DEFAULT_REPO_URL})")
    p.add_argument("--download-url", help="Direct HTTPS download URL for --artifact")
    p.add_argument("--release-url", help="HTTPS release page URL (defaults to <repo-url>/releases/tag/<tag>)")
    notes = p.add_mutually_exclusive_group()
    notes.add_argument("--notes", help="Release notes Markdown text")
    notes.add_argument("--notes-file", type=Path, help="Read release notes Markdown from file")
    p.add_argument("--pub-date", help="UTC ISO-8601 timestamp YYYY-MM-DDTHH:MM:SSZ (defaults to now)")
    p.add_argument("--minimum-system-version", help="Minimum macOS version (defaults to src-tauri/tauri.conf.json)")
    return p


def prev_str(prev: dict[str, Any] | None, key: str, strip: bool = True) -> str | None:
    val = prev.get(key) if prev else None
    return (val.strip() if strip else val) if isinstance(val, str) else None


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        version, channel = parse_canonical_version(args.version)
        if args.channel is not None and args.channel != channel:
            raise ValueError(f"--channel {args.channel!r} disagrees with version {version!r} ({channel!r})")

        build_number, tag_name = resolve_build_and_tag(args.build, args.tag, version)
        artifact_path: Path = args.artifact
        if not artifact_path.is_file():
            raise ValueError(f"Artifact file not found: {artifact_path}")
        asset_size = artifact_path.stat().st_size
        if asset_size <= 0:
            raise ValueError(f"Artifact file is empty: {artifact_path}")
        asset_sha256 = compute_file_sha256(artifact_path)

        sig_path = args.sig if args.sig is not None else Path(f"{artifact_path}.sig")
        if not sig_path.is_file():
            raise ValueError(f"Signature file not found: {sig_path}")
        signature = sig_path.read_text(encoding="utf-8").strip()
        if not signature:
            raise ValueError(f"Signature file is empty: {sig_path}")

        platform_key = f"darwin-{detect_arch(artifact_path.name, args.arch)}"
        repo_url = validate_https_url(args.repo_url, "--repo-url").rstrip("/")
        download_url = validate_https_url(
            args.download_url or f"{repo_url}/releases/download/{tag_name}/{artifact_path.name}", "--download-url"
        )
        release_url = validate_https_url(args.release_url or f"{repo_url}/releases/tag/{tag_name}", "--release-url")

        notes_override: str | None = None
        if args.notes_file is not None:
            if not args.notes_file.is_file():
                raise ValueError(f"Notes file not found: {args.notes_file}")
            notes_override = args.notes_file.read_text(encoding="utf-8").strip()
        elif args.notes is not None:
            notes_override = args.notes.strip()

        pub_date_override = validate_pub_date(args.pub_date) if args.pub_date is not None else None
        min_os_override = (
            validate_os_version(args.minimum_system_version) if args.minimum_system_version is not None else None
        )
        output_path = args.output if args.output is not None else DEFAULT_OUTPUT_BY_CHANNEL[channel]

        with manifest_file_lock(output_path):
            existing: dict[str, Any] | None = None
            if output_path.exists():
                loaded = json.loads(output_path.read_text(encoding="utf-8"))
                if not isinstance(loaded, dict):
                    raise ValueError(f"Existing manifest {output_path} must be a JSON object")
                existing = loaded

            same_release = False
            if existing is not None:
                existing_ver, existing_build = extract_existing_version_and_build(existing, output_path)
                incoming_key = release_order_key(version, build_number)
                existing_key = release_order_key(existing_ver, existing_build)
                if incoming_key < existing_key or (existing_build > 0 and build_number < existing_build):
                    raise ValueError(
                        f"Refusing to overwrite newer manifest {output_path} "
                        f"(version={existing_ver}, build={existing_build}) with older release "
                        f"(version={version}, build={build_number})"
                    )
                same_release = existing_ver == version and existing_build == build_number
            prev = existing if same_release else None

            platforms: dict[str, dict[str, Any]] = {}
            if prev is not None and isinstance(prev.get("platforms"), dict):
                for key, entry in prev["platforms"].items():
                    if isinstance(key, str) and isinstance(entry, dict):
                        sig_val, url_val = entry.get("signature"), entry.get("url")
                        if isinstance(sig_val, str) and isinstance(url_val, str):
                            plat_entry: dict[str, Any] = {"signature": sig_val, "url": url_val}
                            prev_size = entry.get("size")
                            if type(prev_size) is int and prev_size > 0:
                                plat_entry["size"] = prev_size
                            prev_sha256 = entry.get("sha256")
                            if isinstance(prev_sha256, str) and SHA256_HEX_RE.match(prev_sha256):
                                plat_entry["sha256"] = prev_sha256
                            platforms[key] = plat_entry
            platforms[platform_key] = {
                "signature": signature,
                "url": download_url,
                "size": asset_size,
                "sha256": asset_sha256,
            }

            now_iso = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            manifest: dict[str, Any] = {
                "version": version,
                "notes": notes_override if notes_override is not None else (prev_str(prev, "notes", strip=False) or ""),
                "pub_date": pub_date_override or prev_str(prev, "pub_date") or now_iso,
                "platforms": dict(sorted(platforms.items())),
                "build": build_number,
                "channel": channel,
                "tag_name": tag_name,
                "release_url": (
                    release_url if args.release_url is not None else (prev_str(prev, "release_url") or release_url)
                ),
            }
            resolved_min_os = (
                min_os_override or prev_str(prev, "minimum_system_version") or default_minimum_system_version()
            )
            if resolved_min_os is not None:
                manifest["minimum_system_version"] = resolved_min_os

            atomic_write_json(output_path, manifest)
    except (ValueError, OSError, UnicodeDecodeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    action = "Merged" if same_release else "Wrote"
    print(
        f"{action} {output_path}: version={version} build={build_number} channel={channel} "
        f"platform={platform_key} size={asset_size} sha256={asset_sha256} platforms={','.join(manifest['platforms'])}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
