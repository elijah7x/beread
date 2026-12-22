#!/usr/bin/env bash
set -euo pipefail

readonly BUNDLE_ID="app.beread.desktop"
readonly APP_NAME="BeRead"
readonly APP_BUNDLE_NAME="BeRead.app"
readonly VOLUME_NAME="BeRead"
readonly RUNNING_APP_PATTERN='/BeRead\.app/Contents/MacOS/beread$'
readonly INSTALL_TARGET="/Applications/BeRead.app"

CHECK_ONLY=0
SKIP_BUILD=0
CUSTOM_APP=""
SKIP_NOTARIZE=0
NO_WAIT=0
ALLOW_DIRTY="${BEREAD_ALLOW_DIRTY:-0}"
OVERWRITE=0
INSTALL_AFTER=0
BUILD_NUMBER="${BEREAD_BUILD_NUMBER:-}"
ENTITLEMENTS_OVERRIDE="${BEREAD_ENTITLEMENTS:-}"
NOTARY_PROFILE="${NOTARY_PROFILE:-Notarize}"
TEAM_ID="${BEREAD_TEAM_ID:-}"
EXPLICIT_SIGNING_IDENTITY="${BEREAD_SIGNING_IDENTITY:-}"
ARTIFACTS_ROOT_OVERRIDE="${BEREAD_ARTIFACTS_ROOT:-}"
TAURI_KEY_FILE=""
REQUIRE_UPDATER=0

nested_list=""
tmp_dmg=""
tmp_work_dir=""
install_tmp=""
backup_app=""
target_app="$INSTALL_TARGET"
install_tmp_created=0
backup_created=0

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

log() {
  printf '==> %s\n' "$*"
}

cleanup() {
  local exit_status=$?
  if [[ -n "$nested_list" && -f "$nested_list" ]]; then
    rm -f "$nested_list"
  fi
  if [[ -n "$tmp_dmg" && -f "$tmp_dmg" ]]; then
    rm -f "$tmp_dmg"
  fi
  if [[ -n "$tmp_work_dir" && -d "$tmp_work_dir" ]]; then
    rm -rf "$tmp_work_dir"
  fi
  if [[ "$backup_created" -eq 1 && -n "$backup_app" && -e "$backup_app" && ! -e "$target_app" && ! -L "$target_app" ]]; then
    mv "$backup_app" "$target_app" || true
  fi
  if [[ "$install_tmp_created" -eq 1 && -n "$install_tmp" && -e "$install_tmp" ]]; then
    rm -rf "$install_tmp"
  fi
  return "$exit_status"
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: scripts/release_notarize.sh [options]

Build (optional), Developer ID sign, package into a ULMO DMG, notarize,
staple, verify with Gatekeeper, and optionally install BeRead.app.

Options:
  --check-only              Run preflight checks, print PASS summary, and exit 0
  --skip-build              Reuse existing BeRead.app without running pnpm tauri build
  --app <path>              Use an existing BeRead.app bundle (implies --skip-build)
  --skip-notarize           Sign and package DMG only; skip notarization, stapling, and spctl
  --no-wait                 Submit app archive to notarytool without waiting and print follow-up commands
  --allow-dirty             Allow running with uncommitted or untracked changes in Git
  --build <N>               Non-negative integer build number included in artifact paths (env: BEREAD_BUILD_NUMBER, default: tauri.conf.json bundle.macOS.bundleVersion or 0)
  --overwrite               Allow replacing an existing release directory or DMG for the same version-build
  --entitlements <path>     Explicit entitlements plist for BeRead.app (env: BEREAD_ENTITLEMENTS; otherwise preserves existing entitlements)
  --install                 Atomically install the notarized+stapled app to /Applications/BeRead.app
  --notary-profile <name>   notarytool keychain profile (env: NOTARY_PROFILE, default: Notarize)
  --team-id <team>          Apple Developer Team ID (required unless BEREAD_TEAM_ID is set)
  --tauri-key-file <path>   Path to Tauri Minisign private key file for signing BeRead.app.tar.gz
  --updater                 Require updater signing key (TAURI_SIGNING_PRIVATE_KEY or --tauri-key-file); incompatible with --skip-notarize / --no-wait
  -h, --help                Show this help message and exit

Environment variables:
  NOTARY_PROFILE            Default notarytool keychain profile (default: Notarize)
  BEREAD_TEAM_ID            Apple Developer Team ID (required unless --team-id is passed)
  BEREAD_BUILD_NUMBER       Non-negative integer build number for CFBundleVersion & artifact paths (default: tauri.conf.json bundle.macOS.bundleVersion or 0)
  BEREAD_ENTITLEMENTS       Optional explicit entitlements plist path for BeRead.app
  BEREAD_SIGNING_IDENTITY   Optional explicit SHA-1 or certificate name for codesigning
  BEREAD_ALLOW_DIRTY        Set to 1 to allow dirty working tree (default: 0)
  BEREAD_ARTIFACTS_ROOT     Optional absolute path outside the repo for outputs
                            (default: <repo_parent>/local-packages)
  TAURI_SIGNING_PRIVATE_KEY Optional Tauri Minisign private key for signing BeRead.app.tar.gz
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD
                            Optional password for the Tauri Minisign private key
EOF
}

require_option_value() {
  local flag="$1"
  local remaining="$2"
  local value="${3:-}"
  if [[ "$remaining" -lt 2 || -z "$value" ]]; then
    die "option $flag requires a non-empty value"
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --check-only)
        CHECK_ONLY=1
        shift
        ;;
      --skip-build)
        SKIP_BUILD=1
        shift
        ;;
      --app)
        require_option_value "$1" "$#" "${2:-}"
        CUSTOM_APP="$2"
        SKIP_BUILD=1
        shift 2
        ;;
      --app=*)
        CUSTOM_APP="${1#--app=}"
        [[ -n "$CUSTOM_APP" ]] || die "option --app requires a non-empty value"
        SKIP_BUILD=1
        shift
        ;;
      --skip-notarize)
        SKIP_NOTARIZE=1
        shift
        ;;
      --no-wait)
        NO_WAIT=1
        shift
        ;;
      --allow-dirty)
        ALLOW_DIRTY=1
        shift
        ;;
      --build)
        require_option_value "$1" "$#" "${2:-}"
        BUILD_NUMBER="$2"
        shift 2
        ;;
      --build=*)
        BUILD_NUMBER="${1#--build=}"
        [[ -n "$BUILD_NUMBER" ]] || die "option --build requires a non-empty value"
        shift
        ;;
      --overwrite)
        OVERWRITE=1
        shift
        ;;
      --entitlements)
        require_option_value "$1" "$#" "${2:-}"
        ENTITLEMENTS_OVERRIDE="$2"
        shift 2
        ;;
      --entitlements=*)
        ENTITLEMENTS_OVERRIDE="${1#--entitlements=}"
        [[ -n "$ENTITLEMENTS_OVERRIDE" ]] || die "option --entitlements requires a non-empty value"
        shift
        ;;
      --install)
        INSTALL_AFTER=1
        shift
        ;;
      --notary-profile)
        require_option_value "$1" "$#" "${2:-}"
        NOTARY_PROFILE="$2"
        shift 2
        ;;
      --notary-profile=*)
        NOTARY_PROFILE="${1#--notary-profile=}"
        [[ -n "$NOTARY_PROFILE" ]] || die "option --notary-profile requires a non-empty value"
        shift
        ;;
      --team-id)
        require_option_value "$1" "$#" "${2:-}"
        TEAM_ID="$2"
        shift 2
        ;;
      --team-id=*)
        TEAM_ID="${1#--team-id=}"
        [[ -n "$TEAM_ID" ]] || die "option --team-id requires a non-empty value"
        shift
        ;;
      --tauri-key-file)
        require_option_value "$1" "$#" "${2:-}"
        TAURI_KEY_FILE="$2"
        shift 2
        ;;
      --tauri-key-file=*)
        TAURI_KEY_FILE="${1#--tauri-key-file=}"
        [[ -n "$TAURI_KEY_FILE" ]] || die "option --tauri-key-file requires a non-empty value"
        shift
        ;;
      --updater)
        REQUIRE_UPDATER=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "unknown option: $1 (run with --help for usage)"
        ;;
    esac
  done
}

check_required_tools() {
  local tools=(git python3 codesign security diskutil shasum ditto)
  local tool
  if [[ "$SKIP_BUILD" -eq 0 || -n "${TAURI_SIGNING_PRIVATE_KEY:-}" || -n "$TAURI_KEY_FILE" ]]; then
    tools+=(pnpm)
  fi
  if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" || -n "$TAURI_KEY_FILE" ]]; then
    tools+=(tar)
  fi
  if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
    tools+=(xcrun spctl)
  fi
  if [[ "$INSTALL_AFTER" -eq 1 ]]; then
    tools+=(pgrep)
  fi
  for tool in "${tools[@]}"; do
    command -v "$tool" >/dev/null 2>&1 || die "missing required CLI tool: $tool"
  done
}

read_tauri_bundle_version() {
  local repo_root="$1"
  python3 - "${repo_root}/src-tauri/tauri.conf.json" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        data = json.load(f)
except FileNotFoundError:
    print("0")
    sys.exit(0)
except Exception as exc:
    print(f"error: failed to parse {sys.argv[1]}: {exc}", file=sys.stderr)
    sys.exit(1)

bundle = data.get("bundle") if isinstance(data, dict) else None
macos = bundle.get("macOS") if isinstance(bundle, dict) else None
bundle_ver = macos.get("bundleVersion") if isinstance(macos, dict) else None
if bundle_ver is None:
    print("0")
elif isinstance(bundle_ver, str):
    trimmed = bundle_ver.strip()
    print(trimmed if trimmed else "0")
else:
    print(str(bundle_ver))
PY
}

assert_outside_repo() {
  local repo_root="$1"
  local candidate="$2"
  local label="$3"
  python3 - "$repo_root" "$candidate" "$label" <<'PY'
import os
import sys

repo_real = os.path.realpath(sys.argv[1])
cand_real = os.path.realpath(sys.argv[2])
label = sys.argv[3]

if os.path.commonpath([repo_real, cand_real]) == repo_real:
    print(
        f"error: {label} must be strictly outside the Git repository root "
        f"(repo={repo_real}, path={cand_real})",
        file=sys.stderr,
    )
    sys.exit(1)
PY
}

read_and_verify_version() {
  local repo_root="$1"
  local expected_bundle_id="$2"
  python3 - "$repo_root" "$expected_bundle_id" <<'PY'
import json
import os
import re
import sys

SEMVER_RE = re.compile(
    r"^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)"
    r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
CARGO_VERSION_RE = re.compile(r'^\s*version\s*=\s*"([^"]+)"\s*(?:#.*)?$')

repo_root = sys.argv[1]
expected_bundle_id = sys.argv[2]

pkg_path = os.path.join(repo_root, "package.json")
cargo_path = os.path.join(repo_root, "src-tauri", "Cargo.toml")
tauri_path = os.path.join(repo_root, "src-tauri", "tauri.conf.json")

for path in (pkg_path, cargo_path, tauri_path):
    if not os.path.isfile(path):
        print(f"error: expected version file not found: {path}", file=sys.stderr)
        sys.exit(1)

with open(pkg_path, "r", encoding="utf-8") as f:
    pkg_data = json.load(f)
pkg_ver = pkg_data.get("version")
if not isinstance(pkg_ver, str) or not pkg_ver:
    print("error: package.json is missing a valid string 'version'", file=sys.stderr)
    sys.exit(1)

in_package = False
cargo_ver = None
with open(cargo_path, "r", encoding="utf-8") as f:
    for line in f:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_package = stripped == "[package]"
            continue
        if in_package:
            m = CARGO_VERSION_RE.match(line)
            if m:
                cargo_ver = m.group(1)
                break
if not cargo_ver:
    print("error: src-tauri/Cargo.toml is missing [package] version", file=sys.stderr)
    sys.exit(1)

with open(tauri_path, "r", encoding="utf-8") as f:
    tauri_data = json.load(f)
tauri_ver = tauri_data.get("version")
if not isinstance(tauri_ver, str) or not tauri_ver:
    print("error: src-tauri/tauri.conf.json is missing a valid string 'version'", file=sys.stderr)
    sys.exit(1)

bundle_id = tauri_data.get("identifier")
if bundle_id != expected_bundle_id:
    print(
        f"error: src-tauri/tauri.conf.json identifier mismatch: "
        f"expected {expected_bundle_id!r}, got {bundle_id!r}",
        file=sys.stderr,
    )
    sys.exit(1)

if not (pkg_ver == cargo_ver == tauri_ver):
    print(
        "error: version mismatch across repo files: "
        f"package.json={pkg_ver!r}, src-tauri/Cargo.toml={cargo_ver!r}, "
        f"src-tauri/tauri.conf.json={tauri_ver!r}",
        file=sys.stderr,
    )
    sys.exit(1)

if not SEMVER_RE.match(pkg_ver):
    print(f"error: invalid SemVer version {pkg_ver!r}", file=sys.stderr)
    sys.exit(1)

print(pkg_ver)
PY
}

resolve_signing_identity() {
  local team_id="$1"
  local explicit="$2"
  local identities_output
  identities_output="$(security find-identity -v -p codesigning 2>&1)" \
    || die "security find-identity -v -p codesigning failed: $identities_output"

  python3 - "$team_id" "$explicit" "$identities_output" <<'PY'
import re
import sys

team_id = sys.argv[1]
explicit = sys.argv[2].strip()
raw = sys.argv[3]

LINE_RE = re.compile(r'^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"\s*$')
SHA1_RE = re.compile(r"^[0-9A-Fa-f]{40}$")
DEV_ID_PREFIX = "Developer ID Application:"
team_token = f"({team_id})"

seen = set()
identities = []
for line in raw.splitlines():
    m = LINE_RE.match(line)
    if not m:
        continue
    sha1 = m.group(1).upper()
    name = m.group(2)
    if sha1 in seen:
        continue
    seen.add(sha1)
    identities.append((sha1, name))

if explicit:
    if SHA1_RE.match(explicit):
        target_sha1 = explicit.upper()
        matches = [item for item in identities if item[0] == target_sha1]
    else:
        matches = [item for item in identities if item[1] == explicit]

    if len(matches) == 0:
        print(
            f"error: BEREAD_SIGNING_IDENTITY ({explicit!r}) did not match any valid codesigning identity",
            file=sys.stderr,
        )
        sys.exit(1)
    if len(matches) > 1:
        print(
            f"error: BEREAD_SIGNING_IDENTITY ({explicit!r}) matched multiple valid identities; "
            "specify its 40-character SHA-1 hash instead:",
            file=sys.stderr,
        )
        for sha1, name in matches:
            print(f"  {sha1}  {name}", file=sys.stderr)
        sys.exit(1)

    sha1, name = matches[0]
    if not name.startswith(DEV_ID_PREFIX):
        print(
            f"error: identity {name!r} ({sha1}) is not a '{DEV_ID_PREFIX}' certificate",
            file=sys.stderr,
        )
        sys.exit(1)
    if team_token not in name:
        print(
            f"error: identity {name!r} ({sha1}) does not match team {team_id!r} "
            "(pass --team-id or set BEREAD_TEAM_ID)",
            file=sys.stderr,
        )
        sys.exit(1)

    # Prefer explicit SHA-1 for unambiguous signing when provided as a hash.
    chosen = sha1 if SHA1_RE.match(explicit) else name
    print(f"{chosen}\t{sha1}\t{name}")
    sys.exit(0)

team_matches = [
    item for item in identities
    if item[1].startswith(DEV_ID_PREFIX) and team_token in item[1]
]
if len(team_matches) == 0:
    print(
        f"error: no valid '{DEV_ID_PREFIX}' identity found for team {team_id!r}. "
        "Install the certificate in your keychain or set BEREAD_SIGNING_IDENTITY.",
        file=sys.stderr,
    )
    sys.exit(1)
if len(team_matches) > 1:
    print(
        f"error: multiple valid '{DEV_ID_PREFIX}' identities found for team {team_id!r}; "
        "set BEREAD_SIGNING_IDENTITY to a SHA-1 hash or exact name:",
        file=sys.stderr,
    )
    for sha1, name in team_matches:
        print(f"  {sha1}  {name}", file=sys.stderr)
    sys.exit(1)

sha1, name = team_matches[0]
print(f"{name}\t{sha1}\t{name}")
PY
}

verify_app_info_plist() {
  local app_path="$1"
  local expected_bundle_id="$2"
  local expected_version="$3"
  local expected_build="${4:-}"
  local plist_path="${app_path}/Contents/Info.plist"
  [[ -d "$app_path" ]] || die "app bundle directory not found: $app_path"
  [[ -f "$plist_path" ]] || die "Info.plist not found: $plist_path"

  python3 - "$app_path" "$plist_path" "$expected_bundle_id" "$expected_version" "$expected_build" <<'PY'
import os
import plistlib
import sys

app_path, plist_path, expected_id, expected_ver, expected_build = sys.argv[1:6]
with open(plist_path, "rb") as f:
    info = plistlib.load(f)

bundle_id = info.get("CFBundleIdentifier")
short_ver = info.get("CFBundleShortVersionString")
bundle_ver = info.get("CFBundleVersion")
exec_name = info.get("CFBundleExecutable")

if bundle_id != expected_id:
    print(
        f"error: Info.plist CFBundleIdentifier mismatch: expected {expected_id!r}, got {bundle_id!r}",
        file=sys.stderr,
    )
    sys.exit(1)
if short_ver != expected_ver:
    print(
        f"error: Info.plist CFBundleShortVersionString mismatch: expected {expected_ver!r}, got {short_ver!r}",
        file=sys.stderr,
    )
    sys.exit(1)
if not isinstance(bundle_ver, str) or not bundle_ver.strip():
    print("error: Info.plist is missing CFBundleVersion", file=sys.stderr)
    sys.exit(1)
if expected_build and bundle_ver != expected_build:
    print(
        f"error: Info.plist CFBundleVersion mismatch: expected {expected_build!r}, got {bundle_ver!r}",
        file=sys.stderr,
    )
    sys.exit(1)
if not isinstance(exec_name, str) or not exec_name:
    print("error: Info.plist is missing CFBundleExecutable", file=sys.stderr)
    sys.exit(1)

exec_path = os.path.join(app_path, "Contents", "MacOS", exec_name)
if not (os.path.isfile(exec_path) and os.access(exec_path, os.X_OK)):
    print(f"error: bundle executable not found or not executable: {exec_path}", file=sys.stderr)
    sys.exit(1)
PY
}

verify_changelog_heading() {
  local repo_root="$1"
  local version="$2"
  local changelog_path="${repo_root}/CHANGELOG.md"
  [[ -f "$changelog_path" ]] || die "CHANGELOG.md not found at ${changelog_path}"
  python3 - "$changelog_path" "$version" <<'PY'
import re
import sys

changelog_path, version = sys.argv[1:3]
with open(changelog_path, "r", encoding="utf-8") as f:
    content = f.read()

pattern = re.compile(
    rf"^##\s+(?:\[v?{re.escape(version)}\]|v?{re.escape(version)})(?:\s|$)",
    re.MULTILINE,
)
if not pattern.search(content):
    print(
        f"error: CHANGELOG.md is missing a '## [{version}]' version heading ({changelog_path})",
        file=sys.stderr,
    )
    sys.exit(1)
PY
}

verify_notary_profile() {
  local profile="$1"
  local output
  if ! output="$(xcrun notarytool history --keychain-profile "$profile" --output-format json 2>&1)"; then
    die "notarytool keychain profile '${profile}' check failed: ${output}"
  fi
}

tauri_conf_requests_updater_artifacts() {
  local repo_root="$1"
  python3 - "${repo_root}/src-tauri/tauri.conf.json" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    sys.exit(1)

val = data.get("bundle", {}).get("createUpdaterArtifacts")
sys.exit(0 if val else 1)
PY
}

list_nested_sign_targets() {
  local app_path="$1"
  local out_file="$2"
  python3 - "$app_path" "$out_file" <<'PY'
import os
import struct
import sys

MACHO_MAGICS = {
    b"\xfe\xed\xfa\xce",  # MH_MAGIC
    b"\xce\xfa\xed\xfe",  # MH_CIGAM
    b"\xfe\xed\xfa\xcf",  # MH_MAGIC_64
    b"\xcf\xfa\xed\xfe",  # MH_CIGAM_64
    b"\xca\xfe\xba\xbf",  # FAT_MAGIC_64
    b"\xbf\xba\xfe\xca",  # FAT_CIGAM_64
}
FAT_MAGIC = b"\xca\xfe\xba\xbe"
BUNDLE_EXTS = (".framework", ".app", ".xpc", ".appex", ".plugin", ".bundle")


def is_macho(path: str) -> bool:
    try:
        with open(path, "rb") as f:
            header = f.read(8)
    except OSError:
        return False
    if len(header) < 4:
        return False
    magic = header[:4]
    if magic in MACHO_MAGICS:
        return True
    if magic == FAT_MAGIC and len(header) == 8:
        nfat_arch = struct.unpack(">I", header[4:8])[0]
        return 1 <= nfat_arch <= 32
    return False


def depth(path: str) -> int:
    return len(path.split(os.sep))


app_path = sys.argv[1]
out_file = sys.argv[2]
macho_files = []
bundles = []

for sub in ("Contents/Helpers", "Contents/Frameworks"):
    base = os.path.join(app_path, sub)
    if not os.path.isdir(base):
        continue
    for root, dirs, files in os.walk(base, followlinks=False):
        for d in dirs:
            full = os.path.join(root, d)
            if not os.path.islink(full) and d.endswith(BUNDLE_EXTS):
                bundles.append(full)
        for fn in files:
            full = os.path.join(root, fn)
            if not os.path.islink(full) and os.path.isfile(full) and is_macho(full):
                macho_files.append(full)

ordered = sorted(macho_files, key=lambda p: (-depth(p), p)) + sorted(
    bundles, key=lambda p: (-depth(p), p)
)

with open(out_file, "wb") as out:
    for item in ordered:
        out.write(os.fsencode(item) + b"\x00")
PY
}

sign_target_preserving_entitlements() {
  local target="$1"
  local identity="$2"
  local explicit_entitlements="${3:-}"
  local tmp_ent=""
  local preserved_count=0

  if [[ -n "$explicit_entitlements" ]]; then
    [[ -f "$explicit_entitlements" && -s "$explicit_entitlements" ]] \
      || die "entitlements file not found or empty: $explicit_entitlements"
    if grep -q 'get-task-allow' "$explicit_entitlements"; then
      die "explicit entitlements file must not contain get-task-allow: $explicit_entitlements"
    fi
    codesign --force --options runtime --timestamp --entitlements "$explicit_entitlements" --sign "$identity" "$target"
    return 0
  fi

  tmp_ent="$(mktemp "${tmp_work_dir:-${TMPDIR:-/tmp}}/entitlements.XXXXXX.plist")"
  preserved_count="$(python3 - "$target" "$tmp_ent" <<'PY'
import plistlib
import subprocess
import sys

target, out_path = sys.argv[1], sys.argv[2]
proc = subprocess.run(
    ["codesign", "-d", "--entitlements", "-", "--xml", target],
    capture_output=True,
)
raw = proc.stdout
if proc.returncode != 0 or not raw.strip():
    print("0")
    sys.exit(0)

start = raw.find(b"<?xml")
if start == -1:
    start = raw.find(b"<plist")
if start == -1:
    print("0")
    sys.exit(0)

try:
    data = plistlib.loads(raw[start:])
except Exception:
    print("0")
    sys.exit(0)

if not isinstance(data, dict):
    print("0")
    sys.exit(0)

data.pop("com.apple.security.get-task-allow", None)
if not data:
    print("0")
    sys.exit(0)

with open(out_path, "wb") as f:
    plistlib.dump(data, f, fmt=plistlib.FMT_XML)
print(len(data))
PY
)"

  if [[ "$preserved_count" -gt 0 ]]; then
    codesign --force --options runtime --timestamp --entitlements "$tmp_ent" --sign "$identity" "$target"
  else
    codesign --force --options runtime --timestamp --sign "$identity" "$target"
  fi
  rm -f "$tmp_ent"
}

verify_app_signature() {
  local app_path="$1"
  local team_id="$2"
  local app_sign_details
  local app_entitlements

  codesign --verify --deep --strict --verbose=2 "$app_path"
  app_sign_details="$(codesign -dvvv "$app_path" 2>&1)"

  grep -q '^Authority=Developer ID Application:' <<<"$app_sign_details" \
    || die "signed app missing Authority=Developer ID Application:"
  grep -qE 'flags=.*runtime' <<<"$app_sign_details" \
    || die "signed app missing hardened runtime flag (flags=.*runtime)"
  grep -qE '^Timestamp=' <<<"$app_sign_details" \
    || die "signed app missing Timestamp="
  if grep -qE '^Timestamp=none([[:space:]]|$)' <<<"$app_sign_details"; then
    die "signed app has Timestamp=none"
  fi
  grep -qxF "TeamIdentifier=${team_id}" <<<"$app_sign_details" \
    || die "signed app TeamIdentifier does not match ${team_id}"

  if ! app_entitlements="$(codesign -d --entitlements - "$app_path" 2>/dev/null)"; then
    die "failed to inspect entitlements of $app_path"
  fi
  if grep -q 'get-task-allow' <<<"$app_entitlements"; then
    die "signed app unexpectedly contains get-task-allow entitlement"
  fi
}

verify_dmg_signature() {
  local dmg_path="$1"
  local team_id="$2"
  local dmg_sign_details

  codesign --verify --strict --verbose=2 "$dmg_path"
  dmg_sign_details="$(codesign -dvvv "$dmg_path" 2>&1)"

  grep -q '^Authority=Developer ID Application:' <<<"$dmg_sign_details" \
    || die "signed DMG missing Authority=Developer ID Application:"
  grep -qE '^Timestamp=' <<<"$dmg_sign_details" \
    || die "signed DMG missing Timestamp="
  if grep -qE '^Timestamp=none([[:space:]]|$)' <<<"$dmg_sign_details"; then
    die "signed DMG has Timestamp=none"
  fi
  grep -qxF "TeamIdentifier=${team_id}" <<<"$dmg_sign_details" \
    || die "signed DMG TeamIdentifier does not match ${team_id}"
}

parse_notary_receipt() {
  local receipt_path="$1"
  python3 - "$receipt_path" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception as exc:
    print("")
    print("")
    print(f"parse-error: {exc}")
    sys.exit(0)

if not isinstance(data, dict):
    print("")
    print("")
    print("invalid-receipt-json")
    sys.exit(0)

sub_id = str(data.get("id") or "").replace("\r", " ").replace("\n", " ")
status = str(data.get("status") or "").replace("\r", " ").replace("\n", " ")
message = str(data.get("message") or "").replace("\r", " ").replace("\n", " ")
print(sub_id)
print(status)
print(message)
PY
}

normalize_abs_path() {
  python3 - "$1" <<'PY'
import os
import sys

print(os.path.abspath(sys.argv[1]))
PY
}

print_followup_commands() {
  local sub_id="$1"
  local profile="$2"
  local staged_app="$3"
  local log_path="$4"
  local q_id q_profile q_app q_log
  printf -v q_id '%q' "$sub_id"
  printf -v q_profile '%q' "$profile"
  printf -v q_app '%q' "$staged_app"
  printf -v q_log '%q' "$log_path"

  printf '\nFollow-up commands after Apple finishes processing the app archive:\n'
  if [[ -n "$sub_id" ]]; then
    printf '  xcrun notarytool wait %s --keychain-profile %s\n' "$q_id" "$q_profile"
    printf '  xcrun notarytool log %s --keychain-profile %s %s\n' "$q_id" "$q_profile" "$q_log"
  fi
  printf '  # After Accepted, staple BeRead.app first, then package, sign, notarize, and staple the DMG:\n'
  printf '  xcrun stapler staple %s && xcrun stapler validate %s\n' "$q_app" "$q_app"
  printf '  spctl -a -vvv -t exec %s\n' "$q_app"
}

check_app_not_running() {
  if pgrep -f "$RUNNING_APP_PATTERN" >/dev/null 2>&1; then
    die "BeRead appears to be running. Quit BeRead normally before using --install (this script never force-quits)."
  fi
}

install_app_atomically() {
  local staged_app="$1"
  local install_dir="/Applications"
  local install_tmp_path="${install_dir}/.BeRead.app.new.$$"
  local backup_app_path="${install_dir}/.BeRead.app.backup.$$"

  [[ -d "$install_dir" && -w "$install_dir" ]] \
    || die "cannot write to $install_dir to install $INSTALL_TARGET"
  check_app_not_running

  install_tmp="$install_tmp_path"
  backup_app="$backup_app_path"
  target_app="$INSTALL_TARGET"

  log "Staging notarized app into $install_tmp"
  install_tmp_created=1
  ditto "$staged_app" "$install_tmp"

  codesign --verify --deep --strict "$install_tmp"
  xcrun stapler validate "$install_tmp"

  check_app_not_running

  if [[ -e "$target_app" || -L "$target_app" ]]; then
    log "Swapping $target_app atomically (with rollback backup)"
    mv "$target_app" "$backup_app"
    backup_created=1
    if mv "$install_tmp" "$target_app"; then
      install_tmp_created=0
      if [[ -e "$target_app" ]]; then
        rm -rf "$backup_app"
        backup_created=0
      fi
    else
      if mv "$backup_app" "$target_app"; then
        backup_created=0
        rm -rf "$install_tmp"
        install_tmp_created=0
        die "failed to move staged app to $target_app; restored previous installation"
      fi
      backup_created=0
      rm -rf "$install_tmp"
      install_tmp_created=0
      die "failed to move staged app to $target_app AND failed to restore backup at $backup_app"
    fi
  else
    log "Installing $target_app"
    mv "$install_tmp" "$target_app"
    install_tmp_created=0
  fi

  log "Installed: $target_app"
}

main() {
  parse_args "$@"

  if [[ "$ALLOW_DIRTY" != "0" && "$ALLOW_DIRTY" != "1" ]]; then
    die "BEREAD_ALLOW_DIRTY must be 0 or 1 (got: $ALLOW_DIRTY)"
  fi
  if [[ -z "$NOTARY_PROFILE" ]]; then
    die "NOTARY_PROFILE must not be empty"
  fi
  if [[ -z "$TEAM_ID" ]]; then
    die "Apple Developer Team ID is required; pass --team-id <TEAM_ID> or set BEREAD_TEAM_ID"
  fi
  if [[ ! "$TEAM_ID" =~ ^[A-Za-z0-9]+$ ]]; then
    die "invalid team ID: $TEAM_ID"
  fi
  if [[ -n "$ARTIFACTS_ROOT_OVERRIDE" && "$ARTIFACTS_ROOT_OVERRIDE" != /* ]]; then
    die "BEREAD_ARTIFACTS_ROOT must be an absolute path (got: $ARTIFACTS_ROOT_OVERRIDE)"
  fi
  if [[ -n "$ENTITLEMENTS_OVERRIDE" && ! -f "$ENTITLEMENTS_OVERRIDE" ]]; then
    die "entitlements file not found: $ENTITLEMENTS_OVERRIDE"
  fi
  if [[ -n "$TAURI_KEY_FILE" ]]; then
    [[ -f "$TAURI_KEY_FILE" && -r "$TAURI_KEY_FILE" && -s "$TAURI_KEY_FILE" ]] \
      || die "Tauri signing key file not found, unreadable, or empty: $TAURI_KEY_FILE"
  fi
  local has_updater_key=0
  if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" || -n "$TAURI_KEY_FILE" ]]; then
    has_updater_key=1
  fi
  if [[ "$REQUIRE_UPDATER" -eq 1 && "$has_updater_key" -eq 0 ]]; then
    die "--updater requires TAURI_SIGNING_PRIVATE_KEY or --tauri-key-file"
  fi
  if [[ "$REQUIRE_UPDATER" -eq 1 && "$SKIP_NOTARIZE" -eq 1 ]]; then
    die "--updater cannot be used with --skip-notarize (updater artifacts require a notarized and stapled app)"
  fi
  if [[ "$REQUIRE_UPDATER" -eq 1 && "$NO_WAIT" -eq 1 ]]; then
    die "--updater cannot be used with --no-wait (updater artifacts require a notarized and stapled app)"
  fi
  if [[ "$INSTALL_AFTER" -eq 1 && "$SKIP_NOTARIZE" -eq 1 ]]; then
    die "--install cannot be used with --skip-notarize"
  fi
  if [[ "$INSTALL_AFTER" -eq 1 && "$NO_WAIT" -eq 1 ]]; then
    die "--install cannot be used with --no-wait"
  fi

  check_required_tools

  if [[ -n "$TAURI_KEY_FILE" ]]; then
    TAURI_KEY_FILE="$(normalize_abs_path "$TAURI_KEY_FILE")"
  fi

  local script_dir repo_root version artifacts_root release_dir app_stage_dir staged_app staging_dir dmg_path
  script_dir="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  repo_root="$(git -C "${script_dir}/.." rev-parse --show-toplevel)" \
    || die "unable to locate Git repository root from ${script_dir}/.."

  if [[ -z "$BUILD_NUMBER" ]]; then
    BUILD_NUMBER="$(read_tauri_bundle_version "$repo_root")"
  fi
  if [[ ! "$BUILD_NUMBER" =~ ^(0|[1-9][0-9]*)$ ]]; then
    die "build number must be a non-negative integer without leading zeros (got: $BUILD_NUMBER)"
  fi
  if [[ "$BUILD_NUMBER" -gt 0 && ! -x /usr/libexec/PlistBuddy ]]; then
    die "missing required macOS tool: /usr/libexec/PlistBuddy"
  fi

  if [[ "$ALLOW_DIRTY" -eq 0 ]]; then
    local dirty_status
    dirty_status="$(git -C "$repo_root" status --porcelain --untracked-files=normal)"
    if [[ -n "$dirty_status" ]]; then
      printf 'error: working tree is dirty; commit/stash changes or pass --allow-dirty:\n%s\n' "$dirty_status" >&2
      exit 1
    fi
  else
    log "Dirty working tree allowed (--allow-dirty / BEREAD_ALLOW_DIRTY=1)"
  fi

  version="$(read_and_verify_version "$repo_root" "$BUNDLE_ID")"
  if [[ -f "${repo_root}/scripts/set_version.py" ]]; then
    local set_ver_args=("$version" --check --check-changelog --check-tag --root "$repo_root")
    if [[ "$BUILD_NUMBER" -gt 0 ]]; then
      set_ver_args+=(--build "$BUILD_NUMBER")
    fi
    log "Running scripts/set_version.py ${set_ver_args[*]}"
    BEREAD_BUILD_NUMBER="$BUILD_NUMBER" python3 "${repo_root}/scripts/set_version.py" "${set_ver_args[@]}"
  fi
  verify_changelog_heading "$repo_root" "$version"

  local updater_artifacts_configured=0
  if tauri_conf_requests_updater_artifacts "$repo_root"; then
    updater_artifacts_configured=1
  fi
  if [[ "$has_updater_key" -eq 0 && "$updater_artifacts_configured" -eq 1 ]]; then
    printf 'warning: TAURI_SIGNING_PRIVATE_KEY (and --tauri-key-file) is not set; updater artifacts (.app.tar.gz / .sig) will be skipped and tauri build will disable createUpdaterArtifacts\n' >&2
  fi

  if [[ -n "$ARTIFACTS_ROOT_OVERRIDE" ]]; then
    artifacts_root="$(normalize_abs_path "$ARTIFACTS_ROOT_OVERRIDE")"
  else
    artifacts_root="$(normalize_abs_path "$(dirname "$repo_root")/local-packages")"
  fi
  release_dir="${artifacts_root}/beread/${version}-${BUILD_NUMBER}"
  app_stage_dir="${release_dir}/app"
  staged_app="${app_stage_dir}/${APP_BUNDLE_NAME}"
  staging_dir="${release_dir}/DMG"
  dmg_path="${artifacts_root}/${APP_NAME}-${version}-${BUILD_NUMBER}.dmg"

  assert_outside_repo "$repo_root" "$artifacts_root" "artifacts root"
  assert_outside_repo "$repo_root" "$release_dir" "release directory"
  assert_outside_repo "$repo_root" "$dmg_path" "DMG output path"

  local source_app=""
  if [[ -n "$CUSTOM_APP" ]]; then
    source_app="$(normalize_abs_path "$CUSTOM_APP")"
    [[ -d "$source_app" && -f "${source_app}/Contents/Info.plist" ]] \
      || die "--app path is not a valid .app bundle: $source_app"
    python3 - "$release_dir" "$source_app" <<'PY'
import os
import sys

rel_real = os.path.realpath(sys.argv[1])
source_real = os.path.realpath(sys.argv[2])
if os.path.commonpath([rel_real, source_real]) == rel_real:
    print(
        f"error: --app path must not reside inside release directory ({rel_real})",
        file=sys.stderr,
    )
    sys.exit(1)
PY
  else
    source_app="${repo_root}/src-tauri/target/release/bundle/macos/${APP_BUNDLE_NAME}"
  fi

  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    local check_resolved_identity check_signing_identity check_signing_sha1 check_signing_name
    check_resolved_identity="$(resolve_signing_identity "$TEAM_ID" "$EXPLICIT_SIGNING_IDENTITY")"
    IFS=$'\t' read -r check_signing_identity check_signing_sha1 check_signing_name <<<"$check_resolved_identity"

    local notary_status="skipped (--skip-notarize)"
    if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
      verify_notary_profile "$NOTARY_PROFILE"
      notary_status="${NOTARY_PROFILE} (verified)"
    fi

    local updater_key_status="not configured (updater .app.tar.gz / .sig will be skipped)"
    if [[ "$SKIP_NOTARIZE" -eq 1 ]]; then
      updater_key_status="skipped (--skip-notarize; updater artifacts require notarized app)"
    elif [[ "$NO_WAIT" -eq 1 ]]; then
      updater_key_status="skipped (--no-wait; updater artifacts require stapled app)"
    elif [[ -n "$TAURI_KEY_FILE" ]]; then
      updater_key_status="key file verified (${TAURI_KEY_FILE})"
    elif [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
      updater_key_status="TAURI_SIGNING_PRIVATE_KEY set"
    fi

    printf 'PASS: BeRead release preflight checks succeeded\n'
    printf '  version:          %s (build %s)\n' "$version" "$BUILD_NUMBER"
    printf '  bundle_id:        %s\n' "$BUNDLE_ID"
    printf '  changelog:        verified (## [%s])\n' "$version"
    printf '  repo_root:        %s\n' "$repo_root"
    printf '  artifacts_root:   %s\n' "$artifacts_root"
    printf '  release_dir:      %s\n' "$release_dir"
    printf '  dmg_path:         %s\n' "$dmg_path"
    printf '  source_app:       %s\n' "$source_app"
    printf '  team_id:          %s\n' "$TEAM_ID"
    printf '  notary_profile:   %s\n' "$notary_status"
    printf '  signing_identity: %s (%s)\n' "$check_signing_name" "$check_signing_sha1"
    printf '  updater_signing:  %s\n' "$updater_key_status"
    if [[ -n "$ENTITLEMENTS_OVERRIDE" ]]; then
      printf '  entitlements:     %s (explicit)\n' "$ENTITLEMENTS_OVERRIDE"
    else
      printf '  entitlements:     preserve existing per-target entitlements\n'
    fi
    printf '  skip_build:       %s\n' "$SKIP_BUILD"
    printf '  skip_notarize:    %s\n' "$SKIP_NOTARIZE"
    printf '  no_wait:          %s\n' "$NO_WAIT"
    printf '  overwrite:        %s\n' "$OVERWRITE"
    printf '  install:          %s\n' "$INSTALL_AFTER"
    printf '  allow_dirty:      %s\n' "$ALLOW_DIRTY"
    exit 0
  fi

  if [[ "$OVERWRITE" -eq 0 && ( -e "$dmg_path" || -e "$release_dir" ) ]]; then
    die "release artifacts already exist for ${version}-${BUILD_NUMBER} (${release_dir} or ${dmg_path}); run 'python3 scripts/set_version.py build' to bump bundleVersion or pass --overwrite"
  fi

  local resolved_identity signing_identity signing_sha1 signing_name
  resolved_identity="$(resolve_signing_identity "$TEAM_ID" "$EXPLICIT_SIGNING_IDENTITY")"
  IFS=$'\t' read -r signing_identity signing_sha1 signing_name <<<"$resolved_identity"
  log "Using signing identity: ${signing_name} (${signing_sha1})"

  if [[ "$SKIP_BUILD" -eq 0 ]]; then
    log "Building ${APP_NAME} (${version}, build ${BUILD_NUMBER}) with Tauri"
    local tauri_build_args=(tauri build --bundles app)
    if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
      tauri_build_args+=(--config '{"bundle":{"createUpdaterArtifacts":false}}')
    fi
    (
      cd "$repo_root"
      BEREAD_BUILD_NUMBER="$BUILD_NUMBER" APPLE_SIGNING_IDENTITY="$signing_identity" pnpm "${tauri_build_args[@]}"
    )
  else
    log "Skipping build; reusing ${source_app}"
  fi

  log "Verifying source bundle Info.plist (${BUNDLE_ID}, ${version})"
  verify_app_info_plist "$source_app" "$BUNDLE_ID" "$version"

  tmp_work_dir="$(mktemp -d "${TMPDIR:-/tmp}/beread-release.XXXXXX")"
  rm -rf "$app_stage_dir" "$staging_dir"
  mkdir -p "$app_stage_dir"

  log "Copying ${source_app} to ${staged_app}"
  ditto "$source_app" "$staged_app"

  local expected_bundle_version=""
  if [[ "$BUILD_NUMBER" -gt 0 ]]; then
    local staged_plist="${staged_app}/Contents/Info.plist"
    log "Setting CFBundleVersion=${BUILD_NUMBER} on ${staged_plist}"
    /usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${BUILD_NUMBER}" "$staged_plist" 2>/dev/null \
      || /usr/libexec/PlistBuddy -c "Add :CFBundleVersion string ${BUILD_NUMBER}" "$staged_plist"
    expected_bundle_version="$BUILD_NUMBER"
  fi

  log "Verifying staged bundle Info.plist (${BUNDLE_ID}, ${version}, CFBundleVersion=${expected_bundle_version:-<present>})"
  verify_app_info_plist "$staged_app" "$BUNDLE_ID" "$version" "$expected_bundle_version"

  if [[ -f "${repo_root}/THIRD_PARTY_NOTICES.md" ]]; then
    mkdir -p "${staged_app}/Contents/Resources"
    cp "${repo_root}/THIRD_PARTY_NOTICES.md" "${staged_app}/Contents/Resources/THIRD_PARTY_NOTICES.md"
  fi

  nested_list="${tmp_work_dir}/nested-sign-list"
  list_nested_sign_targets "$staged_app" "$nested_list"
  while IFS= read -r -d '' nested_target; do
    log "Signing nested target (preserving entitlements): ${nested_target}"
    sign_target_preserving_entitlements "$nested_target" "$signing_identity"
  done <"$nested_list"
  rm -f "$nested_list"
  nested_list=""

  log "Re-signing ${staged_app}"
  sign_target_preserving_entitlements "$staged_app" "$signing_identity" "$ENTITLEMENTS_OVERRIDE"

  log "Verifying app signature and entitlements"
  verify_app_signature "$staged_app" "$TEAM_ID"

  build_and_sign_dmg() {
    rm -rf "$staging_dir"
    mkdir -p "$staging_dir"
    ditto "$staged_app" "${staging_dir}/${APP_BUNDLE_NAME}"
    if [[ -f "${repo_root}/LICENSE" ]]; then
      cp "${repo_root}/LICENSE" "${staging_dir}/LICENSE"
    fi
    if [[ -f "${repo_root}/THIRD_PARTY_NOTICES.md" ]]; then
      cp "${repo_root}/THIRD_PARTY_NOTICES.md" "${staging_dir}/THIRD_PARTY_NOTICES.md"
    fi
    ln -s /Applications "${staging_dir}/Applications"

    tmp_dmg="${release_dir}/.${APP_NAME}-${version}-${BUILD_NUMBER}.tmp.$$.dmg"
    rm -f "$tmp_dmg"
    log "Creating ULMO DMG at ${dmg_path}"
    diskutil image create from --format ULMO --volumeName "$VOLUME_NAME" "$staging_dir" "$tmp_dmg"
    mv -f "$tmp_dmg" "$dmg_path"
    tmp_dmg=""

    log "Signing DMG: ${dmg_path}"
    codesign --force --timestamp --sign "$signing_identity" "$dmg_path"
    verify_dmg_signature "$dmg_path" "$TEAM_ID"
  }

  local dmg_shasum_line dmg_sha256

  if [[ "$SKIP_NOTARIZE" -eq 1 ]]; then
    build_and_sign_dmg
    dmg_shasum_line="$(shasum -a 256 "$dmg_path")"
    IFS=' ' read -r dmg_sha256 _ <<<"$dmg_shasum_line"
    log "Skipping notarization, stapling, and Gatekeeper assessment (--skip-notarize)"
    printf 'DMG:         %s\n' "$dmg_path"
    printf 'SHA-256:     %s\n' "$dmg_sha256"
    printf 'Staged app:  %s\n' "$staged_app"
    printf 'Release dir: %s\n' "$release_dir"
    exit 0
  fi

  local app_receipt_path="${release_dir}/notary-app-receipt.json"
  local app_log_path="${release_dir}/notary-app-log.json"
  local dmg_receipt_path="${release_dir}/notary-dmg-receipt.json"
  local dmg_log_path="${release_dir}/notary-dmg-log.json"

  if [[ "$NO_WAIT" -eq 1 ]]; then
    local app_zip="${release_dir}/${APP_NAME}-${version}-${BUILD_NUMBER}-app-submit.zip"
    rm -f "$app_zip"
    ditto -c -k --keepParent "$staged_app" "$app_zip"

    log "Submitting app archive to Apple notary service without waiting (profile: ${NOTARY_PROFILE})"
    if ! xcrun notarytool submit "$app_zip" \
      --keychain-profile "$NOTARY_PROFILE" \
      --no-wait \
      --output-format json >"$app_receipt_path"; then
      cat "$app_receipt_path" >&2 || true
      die "notarytool submit failed (receipt path: $app_receipt_path)"
    fi

    local receipt_info sub_id sub_status sub_msg
    receipt_info="$(parse_notary_receipt "$app_receipt_path")"
    {
      IFS= read -r sub_id || true
      IFS= read -r sub_status || true
      IFS= read -r sub_msg || true
    } <<<"$receipt_info"

    printf 'Submitted app archive for notarization (no-wait).\n'
    printf '  Note:       DMG was not created yet so the final DMG will contain a stapled BeRead.app.\n'
    printf '  ID:         %s\n' "$sub_id"
    printf '  Status:     %s\n' "$sub_status"
    printf '  App zip:    %s\n' "$app_zip"
    printf '  Receipt:    %s\n' "$app_receipt_path"
    printf '  Staged app: %s\n' "$staged_app"
    print_followup_commands "$sub_id" "$NOTARY_PROFILE" "$staged_app" "$app_log_path"
    exit 0
  fi

  notarize_and_wait() {
    local target_file="$1"
    local out_receipt="$2"
    local out_log="$3"
    local label="$4"
    local rc=0
    local info id status msg

    log "Submitting ${label} to Apple notary service and waiting (profile: ${NOTARY_PROFILE})"
    xcrun notarytool submit "$target_file" \
      --keychain-profile "$NOTARY_PROFILE" \
      --wait \
      --output-format json >"$out_receipt" || rc=$?

    info="$(parse_notary_receipt "$out_receipt")"
    {
      IFS= read -r id || true
      IFS= read -r status || true
      IFS= read -r msg || true
    } <<<"$info"

    if [[ "$rc" -ne 0 || "$status" != "Accepted" ]]; then
      printf 'error: notarization did not succeed for %s (rc=%s, id=%s, status=%s)\n' \
        "$label" "$rc" "${id:-unknown}" "${status:-unknown}" >&2
      if [[ -n "$msg" ]]; then
        printf '  message: %s\n' "$msg" >&2
      fi
      printf '  receipt: %s\n' "$out_receipt" >&2
      if [[ -n "$id" ]]; then
        if xcrun notarytool log "$id" --keychain-profile "$NOTARY_PROFILE" "$out_log" >&2; then
          printf '  log:     %s\n' "$out_log" >&2
        else
          printf '  warning: failed to fetch notarization log for %s\n' "$id" >&2
        fi
      fi
      exit 1
    fi

    log "Notarization accepted for ${label} (id: ${id})"
    LAST_NOTARY_ID="$id"
  }

  local app_zip="${tmp_work_dir}/${APP_NAME}-${version}-${BUILD_NUMBER}-app-submit.zip"
  local app_notary_id="" dmg_notary_id=""
  LAST_NOTARY_ID=""

  ditto -c -k --keepParent "$staged_app" "$app_zip"
  notarize_and_wait "$app_zip" "$app_receipt_path" "$app_log_path" "app"
  app_notary_id="$LAST_NOTARY_ID"

  log "Stapling and validating staged app before DMG packaging"
  xcrun stapler staple "$staged_app"
  xcrun stapler validate "$staged_app"
  spctl -a -vvv -t exec "$staged_app"

  local updater_tar="" updater_sig="" updater_sha256="" updater_shasum_line=""
  if [[ "$has_updater_key" -eq 1 ]]; then
    updater_tar="${release_dir}/${APP_BUNDLE_NAME}.tar.gz"
    updater_sig="${updater_tar}.sig"
    rm -f "$updater_tar" "$updater_sig"
    log "Creating updater archive from notarized+stapled app: ${updater_tar}"
    # Without these, macOS tar stores xattrs (e.g. com.apple.provenance) as "._*" entries, and the
    # in-app updater fails to unpack them.
    COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "$updater_tar" -C "$app_stage_dir" "$APP_BUNDLE_NAME"
    [[ -f "$updater_tar" && -s "$updater_tar" ]] \
      || die "failed to create non-empty updater archive: ${updater_tar}"
    python3 -I - "$updater_tar" "$APP_BUNDLE_NAME" <<'PY' || die "updater archive contains entries the in-app updater cannot install: ${updater_tar}"
import sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    names = archive.getnames()
bad = [n for n in names if n.split("/")[0] != sys.argv[2] or any(p.startswith("._") for p in n.split("/"))]
if bad or not names:
    print("Unexpected entries:", bad[:5], file=sys.stderr)
    sys.exit(1)
PY

    log "Signing updater archive with Tauri signer: ${updater_sig}"
    if [[ -n "$TAURI_KEY_FILE" ]]; then
      (
        cd "$repo_root"
        env -u TAURI_SIGNING_PRIVATE_KEY pnpm tauri signer sign --private-key-path "$TAURI_KEY_FILE" "$updater_tar"
      )
    else
      (
        cd "$repo_root"
        pnpm tauri signer sign "$updater_tar"
      )
    fi
    [[ -f "$updater_sig" && -s "$updater_sig" ]] \
      || die "tauri signer did not produce a non-empty signature file: ${updater_sig}"
    updater_shasum_line="$(shasum -a 256 "$updater_tar")"
    IFS=' ' read -r updater_sha256 _ <<<"$updater_shasum_line"
  fi

  build_and_sign_dmg
  notarize_and_wait "$dmg_path" "$dmg_receipt_path" "$dmg_log_path" "dmg"
  dmg_notary_id="$LAST_NOTARY_ID"

  log "Stapling and validating DMG"
  xcrun stapler staple "$dmg_path"
  xcrun stapler validate "$dmg_path"
  spctl --assess --type open --context context:primary-signature --ignore-cache --no-cache "$dmg_path"

  dmg_shasum_line="$(shasum -a 256 "$dmg_path")"
  IFS=' ' read -r dmg_sha256 _ <<<"$dmg_shasum_line"

  if [[ "$INSTALL_AFTER" -eq 1 ]]; then
    install_app_atomically "$staged_app"
  fi

  printf '\nRelease notarization complete.\n'
  printf '  Version:     %s (build %s)\n' "$version" "$BUILD_NUMBER"
  printf '  App Notary:  %s (%s)\n' "$app_notary_id" "$app_receipt_path"
  printf '  DMG Notary:  %s (%s)\n' "$dmg_notary_id" "$dmg_receipt_path"
  printf '  DMG:         %s\n' "$dmg_path"
  printf '  SHA-256:     %s\n' "$dmg_sha256"
  printf '  Staged app:  %s\n' "$staged_app"
  printf '  Release dir: %s\n' "$release_dir"
  if [[ -n "$updater_tar" ]]; then
    local q_feed_script q_version q_updater_tar q_updater_sig
    printf -v q_feed_script '%q' "${repo_root}/scripts/generate_update_feed.py"
    printf -v q_version '%q' "$version"
    printf -v q_updater_tar '%q' "$updater_tar"
    printf -v q_updater_sig '%q' "$updater_sig"
    printf '  Updater tar: %s\n' "$updater_tar"
    printf '  Updater sig: %s\n' "$updater_sig"
    printf '  Updater SHA: %s\n' "$updater_sha256"
    if [[ "$BUILD_NUMBER" -gt 0 ]]; then
      printf '  Feed cmd:    python3 %s --version %s --build %s --artifact %s --sig %s\n' \
        "$q_feed_script" "$q_version" "$BUILD_NUMBER" "$q_updater_tar" "$q_updater_sig"
    else
      printf '  Feed cmd:    python3 %s --version %s --artifact %s --sig %s\n' \
        "$q_feed_script" "$q_version" "$q_updater_tar" "$q_updater_sig"
    fi
  fi
  if [[ "$INSTALL_AFTER" -eq 1 ]]; then
    printf '  Installed:   %s\n' "$INSTALL_TARGET"
  fi
}

main "$@"
