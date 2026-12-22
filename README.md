# BeRead

> **A reader for the AI era: agents create, you focus on reading**

[English](README.md) · [简体中文](README.zh-CN.md)

BeRead is a serene, local-first Markdown reading, reviewing, and lightweight editing workspace for macOS. Built on **Tauri 2 + Rust + system WebKit (`WKWebView`)**, it turns plain local `.md` folders into a calm environment for reading what your AI agents draft, reviewing changes, and refining text in place without fighting raw syntax.

---

## Why BeRead

In AI-assisted workflows, how we work with knowledge files has inverted:

- **Agents write and structure more** — drafting research briefs, synthesizing notes, reorganizing folders, and embedding rich HTML visual blocks (summary cards, comparison tables, callouts, diagrams) directly inside Markdown files.
- **Humans read, direct, review, and refine** — scanning long-form documents calmly, sending targeted instructions to agents, inspecting block-level diffs, and making quick wording tweaks right on the page.

BeRead is built for the human half of that loop: quiet reading typography, provider-neutral collaboration with local or cloud AI agents, and byte-preserving surgical edits that keep your `.md` files clean for every external editor and CLI tool.

---

## Key Features

### 1. Local-First Plain `.md` Workspace
- **Plain files on disk**: Your vault is always an ordinary folder of `.md` files and media assets—no proprietary database, no account requirement, and zero vendor lock-in.
- **Four document views**: Switch fluidly between **Read** (`⌘1`), **Live Preview** (`⌘2`), **Source** (`⌘3`), and **Split** (`⌘⇧E`, side-by-side Source + Read), plus **Focus Mode** (`⌘⇧Enter`).
- **Low-noise navigation**: Cover-unless-pinned tabs (like a calm single-slot reader until you pin or `⌘`-click), folder tree, Quick Switcher (`⌘P`), document outline, in-page find & replace (`⌘F` / `⌘⌥F`), full-vault search (`⌘⇧F`), rich-text copy for Feishu / Notion (`⌘⇧C`), and PDF / standalone HTML export.

### 2. Shadow DOM–Isolated HTML Blocks & Byte-Preserving Surgical Edits
- **Isolated visual blocks**: AI-generated HTML blocks render inside open Shadow DOM roots with strict DOMPurify sanitization, CSP boundaries, and `--beread-*` theme tokens so card styles never leak into app chrome or surrounding prose.
- **Tag-free inline editing**: Press `⌘2` (**Live Preview**) and click text or checkboxes inside rendered HTML cards or tables to edit wording directly—without collapsing the layout into raw `<div>` tags.
- **Surgical UTF-8 writeback**: In-place edits replace **only** the targeted byte span. Untouched Markdown paragraphs, YAML frontmatter, blank lines, list markers, and HTML comments remain byte-for-byte identical.
- **Concurrent external-write safety**: Real-time filesystem watching with self-write suppression, SHA-256 optimistic concurrency checks before every write, dirty-buffer conflict banners when external tools edit the active file, and automatic pre-turn snapshots.

### 3. Three-Tier Provider-Neutral AI Sidebar
Collaborate from the persistent AI sidebar (`⌘J`) or the reading-canvas Spotlight Capsule (`⌘L`) over a unified Rust event protocol—with **default Vault-only safety** (`vault_only` scope by default) and undo-first diff review (**Undo Turn** / per-block **Undo**):

1. **Zero-setup built-in tier — BeRead Built-in Assistant**
   A Rust-native streaming HTTPS micro-kernel equipped with 4 Vault-sandboxed document scalpel tools (`read_doc`, `search_vault`, `surgical_edit`, `upsert_html_block`) and zero shell execution. Supports **OpenRouter OAuth PKCE** one-click sign-in, standard **BYOK API keys** (OpenRouter, OpenAI, Anthropic, Gemini, DeepSeek, or custom OpenAI-compatible HTTPS endpoints), and local **Ollama**.
2. **Local CLI / App bridge tier**
   Auto-discovers and streams with `Claude Code (CLI)`, `Codex (CLI)`, `Agy (CLI)`, `pi (CLI)`, `DSH (CLI)`, and `Tivano`.
3. **Open long-tail extension tier — Custom ACP Assistant**
   Connect any local agent executable speaking Agent Client Protocol (ACP) JSON-RPC over `stdio`.

### 4. Progressive User-Owned Sync
Use no cloud at all, or layer sync progressively using storage you control:
- **iCloud Drive**: Detects `.icloud` placeholders and coordinates on-demand local downloads.
- **Git Sync**: One-click repository status and non-interactive background commit / pull / push sync using your local Git setup.
- **S3 / Cloudflare R2 Sync with Client-Side E2EE**: Pure-Rust lock-free sync supporting standard S3-compatible object storage and optional zero-knowledge **End-to-End Encryption (E2EE v2)** (Argon2id passphrase + `BRK2-` recovery key envelopes, HKDF-SHA256 subkeys, chunked ChaCha20-Poly1305 encrypted blobs, padded XChaCha20-Poly1305 device manifests, `bereadsync1:` / `bereadsync2:` quick pairing keys, and non-destructive `.conflict-*` file preservation).

### 5. Calm Typography & Bilingual Interface
- Inspired by [quiet-md](https://github.com/s1dashu/quiet-md): balanced measure, light and dark appearances, adjustable panel opacity, and customizable keyboard shortcuts.
- Full bilingual **English** and **Simplified Chinese (`简体中文`)** UI—follows your macOS language automatically or switches instantly in Settings.

---

## System Requirements

- **Operating System**: macOS 13.0 (Ventura) or later
- **Architecture**: Apple Silicon (M-series / `arm64`)

---

## Download & Install

1. Download the latest notarized `.dmg` from [**GitHub Releases**](https://github.com/elijah7x/beread/releases).
2. Open the disk image and drag **BeRead.app** into `/Applications`.
3. Launch **BeRead** and open an existing Markdown folder, open a standalone `.md` file, or explore the temporary sample vault.

Signed builds support in-app updates across **Stable**, **Preview**, and **Beta** channels, verified with embedded Minisign public keys before atomic app-bundle replacement.

---

## Building from Source

### Prerequisites
- macOS 13.0+ on Apple Silicon (`arm64`) with Xcode Command Line Tools
- [Node.js](https://nodejs.org/) 20+ and [`pnpm`](https://pnpm.io/)
- [Rust](https://www.rust-lang.org/) 1.77+ (`rustup` / `cargo`)

### Install & Run

```bash
# Install frontend dependencies
pnpm install

# Start the Vite frontend dev server (browser preview with DemoVault)
pnpm dev

# Or launch the full native Tauri + WKWebView desktop dev app
pnpm tauri dev
```

### Build a Desktop `.app` Bundle

Official release builds enable signed updater artifacts (`bundle.createUpdaterArtifacts: true`), which require a Minisign private key. When building locally from source without an updater signing key, disable updater artifact generation via `--config` so the bundle succeeds cleanly:

```bash
pnpm tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

The compiled application bundle will be output to `src-tauri/target/release/bundle/macos/BeRead.app`.

### Verification

```bash
pnpm typecheck
pnpm test
pnpm build
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## Privacy & Security Summary

- **Plain local `.md` ownership**: Your notes stay as plain Markdown files on your local filesystem. BeRead never locks content inside an opaque database.
- **Local `0600` credentials outside your Vault**: API keys, OpenRouter PKCE tokens, S3 credentials, and cached E2EE keys are stored exclusively in your macOS Application Support directory with `0700` directory / `0600` file permissions and `O_NOFOLLOW` symlink checks—never inside your Vault folder.
- **Vault-sandboxed edits & pre-write log redaction**: File operations validate canonical paths within the active Vault, the built-in assistant exposes no shell tool, CLI/ACP agents default to `vault_only` scope unless explicitly granted full access, and rolling local logs (`1 MB × 2` cap under `~/Library/Logs/BeRead/`) redact tokens, keys, emails, and home paths before writing while never logging note prose, clipboard contents, or AI conversation text.
- **Zero telemetry & explicit network opt-in**: BeRead sends no analytics or tracking telemetry. Outbound network requests happen only for features you explicitly configure or invoke (AI model endpoints, Git remotes, S3/R2 buckets, or static release-manifest update checks).

---

## Documentation

- [Product Requirements & Roadmap (中文)](docs/PRODUCT.md)
- [System Architecture](docs/ARCHITECTURE.md)
- [Release Channels, Auto-Update & Logging Specification](docs/RELEASE_AND_LOGGING.md)
- [Tivano Bridge Protocol](docs/TIVANO_BRIDGE.md)
- Design Documents:
  - [HTML Block Editing & Surgical Writeback](docs/design/HTML_BLOCK_EDITING.md)
  - [AI Agent Sidebar & ACP Bridge](docs/design/AI_SIDEBAR.md)
  - [Visual System & Reading Ergonomics](docs/design/VISUAL_SYSTEM.md)
  - [Local-First Storage & Sync](docs/design/SYNC.md)
- [Changelog](CHANGELOG.md)
- [Agent Engineering Rules](AGENTS.md)

---

## License

BeRead is source-available under the **MIT + NO CLAUDE License 1.0 (`MITNC-1.0`)**. See [LICENSE](LICENSE) and [https://github.com/the-shop/mitnc](https://github.com/the-shop/mitnc) for full terms.

Third-party open-source dependency notices and licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
