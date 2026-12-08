# BeRead

> **Written by AI, made to BeRead.**

[English](README.md) · [简体中文](README.zh-CN.md)

BeRead is a serene, native-feeling Markdown reading, reviewing, and lightweight editing workspace built for the AI era. Designed macOS-first on **Tauri 2 + Rust + system WebKit**, it turns plain local `.md` files into an effortless environment for reviewing what your AI agents write—and shaping it without fighting raw syntax.

---

## Core Thesis

In the AI era, the primary workflow around knowledge files has inverted:

- **AI writes and organizes more** — drafting reports, synthesizing research, restructuring notes, and generating rich visual layouts.
- **Humans read, review, direct, and refine** — scanning for signal, issuing high-level directives to agents, reviewing diffs, and making fast visual or wording tweaks directly on the page.

BeRead is built for that second half of the loop: calm typography for reading, zero-friction collaboration with local AI agents, and surgical in-place editing that never breaks your underlying Markdown.

## Four Key Pillars

1. **Beautiful Markdown + Tag-Free HTML Block Editing**
   Rich Markdown rendering paired with Shadow DOM–isolated embedded HTML blocks (comparison cards, callouts, structured briefs) where clicking text lets you edit wording in place—without collapsing the card into raw HTML tags.
2. **Claudian-Inspired AI Agent Sidebar**
   A persistent, context-aware sidecar sidebar bridging local CLI and ACP-compatible coding/writing agents (such as Claude Code, Codex, and OpenCode) directly into your workspace via a provider-neutral protocol.
3. **Visual Restraint & Reading Ergonomics**
   Inspired by [quiet-md](https://github.com/s1dashu/quiet-md) (reading-first minimalism): generous whitespace, balanced line measure, crisp hierarchy, and an interface that recedes so the document stands forward.
4. **Local-First Plain `.md` & Progressive User-Owned Sync**
   Your library is always a folder of plain `.md` files on disk—no proprietary database, no vendor lock-in. Sync progresses cleanly from **iCloud Drive**, to built-in **Rust Git sync**, to future **client-side E2EE S3/R2**.

## Project Status

**Early foundation & architecture phase.**
The repository currently establishes the product specification, system architecture, and technical design documents prior to Phase 0 proof-of-concept implementation.

## Documentation

- [Product Requirements & Roadmap (中文)](docs/PRODUCT.md)
- [System Architecture](docs/ARCHITECTURE.md)
- Design Documents:
  - [HTML Block Editing & Surgical Writeback](docs/design/HTML_BLOCK_EDITING.md)
  - [AI Agent Sidebar & ACP Bridge](docs/design/AI_SIDEBAR.md)
  - [Visual System & Reading Ergonomics](docs/design/VISUAL_SYSTEM.md)
  - [Local-First Storage & Sync](docs/design/SYNC.md)
- [Agent Engineering Rules](AGENTS.md)
