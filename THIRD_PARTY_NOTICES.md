# Third-Party Software Notices

BeRead incorporates third-party open-source software libraries, fonts, and Rust crates. Each third-party component remains governed by its own license terms, independent of BeRead's [LICENSE](LICENSE).

Package versions and SPDX license identifiers below are verified against `package.json`, `pnpm-lock.yaml`, `src-tauri/Cargo.toml`, and `src-tauri/Cargo.lock`. Development and test-only tooling (such as `typescript`, `vite`, `vitest`, `jsdom`, `@testing-library/react`, and `@tauri-apps/cli`) is not bundled into distributed application binaries and is omitted from the runtime tables.

---

## 1. Frontend Runtime, Editor & Rendering Libraries

### Direct Frontend Dependencies

| Package | Version | SPDX License | Author / Maintainer | Upstream Repository |
| --- | --- | --- | --- | --- |
| `react` | `19.3.1` | `MIT` | Meta Platforms, Inc. and affiliates | https://github.com/facebook/react |
| `react-dom` | `19.3.1` | `MIT` | Meta Platforms, Inc. and affiliates | https://github.com/facebook/react |
| `zustand` | `5.1.0` | `MIT` | Paul Henschel & Poimandres Contributors | https://github.com/pmndrs/zustand |
| `@codemirror/commands` | `6.11.1` | `MIT` | Marijn Haverbeke and contributors | https://code.haverbeke.berlin/codemirror/commands |
| `@codemirror/lang-markdown` | `6.5.2` | `MIT` | Marijn Haverbeke and contributors | https://code.haverbeke.berlin/codemirror/lang-markdown |
| `@codemirror/language` | `6.13.1` | `MIT` | Marijn Haverbeke and contributors | https://code.haverbeke.berlin/codemirror/language |
| `@codemirror/state` | `6.7.6` | `MIT` | Marijn Haverbeke and contributors | https://code.haverbeke.berlin/codemirror/state |
| `@codemirror/view`¹ | `6.43.15` | `MIT` | Marijn Haverbeke and contributors | https://code.haverbeke.berlin/codemirror/view |
| `markdown-it` | `14.3.3` | `MIT` | Vitaly Puzrin, Alex Kocharin | https://github.com/markdown-it/markdown-it |
| `highlight.js` | `11.12.0` | `BSD-3-Clause` | Ivan Sagalaev, Josh Goebel, and contributors | https://github.com/highlightjs/highlight.js |
| `dompurify`² | `3.4.18` | `MPL-2.0 OR Apache-2.0` | Dr.-Ing. Mario Heiderich, Cure53 | https://github.com/cure53/DOMPurify |
| `katex` | `0.19.1` | `MIT` | Khan Academy and contributors | https://github.com/KaTeX/KaTeX |
| KaTeX Fonts³ | `0.19.1` | `OFL-1.1` | KaTeX Contributors (derived from Computer Modern / AMS / BaKoMa) | https://github.com/KaTeX/katex-fonts |
| `mermaid` | `12.3.0` | `MIT` | Knut Sveidqvist and contributors | https://github.com/mermaid-js/mermaid |
| `lucide-react`⁴ | `0.487.0` | `ISC` | Lucide Contributors & Cole Bemis | https://github.com/lucide-icons/lucide |
| `parse5` | `7.3.0` | `MIT` | Ivan Nikulin | https://github.com/inikulin/parse5 |
| `yaml` | `2.9.1` | `ISC` | Eemeli Aro | https://github.com/eemeli/yaml |
| `@tauri-apps/api` | `2.12.5` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/tauri |
| `@tauri-apps/plugin-clipboard-manager` | `2.5.0` | `MIT OR Apache-2.0` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-dialog` | `2.8.4` | `MIT OR Apache-2.0` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-opener` | `2.7.3` | `MIT OR Apache-2.0` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/plugins-workspace |

¹ **`@codemirror/view`**: Bundled with a targeted local patch (`patches/@codemirror__view@6.43.15.patch`) improving WebKit scroll-anchoring stability during live-preview height measurements; copyright and MIT license remain with the upstream authors.  
² **`dompurify`**: Dual-licensed under `MPL-2.0 OR Apache-2.0`; BeRead uses and redistributes DOMPurify under the `Apache-2.0` license.  
³ **KaTeX Fonts**: The math font files (`KaTeX_*.woff2`, `.woff`, `.ttf`) distributed within `katex@0.19.1` are licensed under the SIL Open Font License 1.1 (`OFL-1.1`).  
⁴ **`lucide-react`**: Licensed under `ISC`; portions derived from Feather Icons are Copyright (c) 2013–2022 Cole Bemis (`MIT`).

### Notable Transitive Frontend Dependencies

The frontend runtime dependency tree (resolved in `pnpm-lock.yaml`) also includes transitive packages primarily under `MIT` and `ISC`, as well as the following notable components with distinct licenses or core rendering roles:

| Package(s) | Version(s) | SPDX License | Author / Maintainer | Upstream Repository |
| --- | --- | --- | --- | --- |
| `@lezer/common`, `@lezer/highlight`, `@lezer/markdown`, `@codemirror/autocomplete`, `@codemirror/lint`, `style-mod`, `crelt`, `w3c-keyname` | `1.5.6`, `1.2.5`, `1.8.1`, `6.20.4`, `6.9.8`, `4.1.5`, `1.0.7`, `2.2.8` | `MIT` | Marijn Haverbeke and contributors | https://code.haverbeke.berlin/lezer |
| `linkify-it`, `mdurl`, `uc.micro`, `punycode.js` | `5.0.2`, `2.1.0`, `2.1.0`, `2.3.1` | `MIT` | Vitaly Puzrin, Alex Kocharin, Mathias Bynens | https://github.com/markdown-it |
| `d3` | `7.9.2` | `ISC` | Mike Bostock | https://github.com/d3/d3 |
| `d3-array`, `d3-ease`, `d3-path`, `d3-sankey`, `d3-shape`, `rw` | `2.12.1`, `3.0.2`, `1.0.9`, `0.12.3`, `1.3.7`, `1.3.3` | `BSD-3-Clause` | Mike Bostock | https://github.com/d3 |
| `chevrotain`, `@chevrotain/*` | `13.2.0` | `Apache-2.0` | Shahar Soel | https://github.com/Chevrotain/chevrotain |
| `cytoscape` | `3.35.0` | `MIT` | The Cytoscape Consortium | https://github.com/cytoscape/cytoscape.js |
| `elkjs` (via `mermaid`) | `0.12.1` | `EPL-2.0 OR GPL-3.0-or-later` | Ulf Rüegg / KIELER | https://github.com/kieler/elkjs |
| `entities` | `4.5.0`, `6.0.1` | `BSD-2-Clause` | Felix Böhm | https://github.com/fb55/entities |
| `khroma` (via `mermaid`) | `2.1.0` | `MIT` | Fabio Spampinato, Andrew Maney | https://github.com/fabiospampinato/khroma |
| `robust-predicates` | `3.0.3` | `Unlicense` | Vladimir Agafonkin | https://github.com/mourner/robust-predicates |
| `argparse` (CLI dependency of `markdown-it`, not imported at browser runtime) | `2.0.1` | `Python-2.0` | Nodeca Contributors | https://github.com/nodeca/argparse |

---

## 2. Rust & Tauri Backend Crates

### Direct Rust Dependencies

| Crate | Version | SPDX License | Author / Maintainer | Upstream Repository |
| --- | --- | --- | --- | --- |
| `tauri` | `2.12.7` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/tauri |
| `tauri-build` (build-time) | `2.7.6` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/tauri |
| `tauri-plugin-clipboard-manager` | `2.5.0` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-dialog` | `2.8.4` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-opener` | `2.7.3` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-updater` | `2.14.1` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/plugins-workspace |
| `tokio` | `1.54.1` | `MIT` | Tokio Contributors | https://github.com/tokio-rs/tokio |
| `reqwest` | `0.12.28` (`0.13.5` via updater) | `MIT OR Apache-2.0` | Sean McArthur | https://github.com/seanmonstar/reqwest |
| `serde` | `1.0.229` | `MIT OR Apache-2.0` | Erick Tryzelaar, David Tolnay | https://github.com/serde-rs/serde |
| `serde_json` | `1.0.154` | `MIT OR Apache-2.0` | Serde Contributors | https://github.com/serde-rs/json |
| `argon2` | `0.5.3` | `MIT OR Apache-2.0` | RustCrypto Developers | https://github.com/RustCrypto/password-hashes |
| `chacha20poly1305` | `0.10.1` | `Apache-2.0 OR MIT` | RustCrypto Developers | https://github.com/RustCrypto/AEADs |
| `hkdf` | `0.12.4` | `MIT OR Apache-2.0` | RustCrypto Developers | https://github.com/RustCrypto/KDFs |
| `sha2` | `0.10.9` | `MIT OR Apache-2.0` | RustCrypto Developers | https://github.com/RustCrypto/hashes |
| `zeroize` | `1.9.2` | `Apache-2.0 OR MIT` | RustCrypto Developers | https://github.com/RustCrypto/utils |
| `getrandom` | `0.2.17` | `MIT OR Apache-2.0` | The Rand Project Developers | https://github.com/rust-random/getrandom |
| `notify` | `8.2.2` | `CC0-1.0` | Félix Saparelli, Daniel Faust, Aron Heinecke | https://github.com/notify-rs/notify |
| `regex` | `1.13.2` | `MIT OR Apache-2.0` | The Rust Project Developers, Andrew Gallant | https://github.com/rust-lang/regex |
| `memchr` | `2.8.3` | `Unlicense OR MIT` | Andrew Gallant, bluss | https://github.com/BurntSushi/memchr |
| `trash` | `5.4.0` | `MIT` | Artur Kovacs | https://github.com/ArturKovacs/trash |
| `rfd` | `0.17.2` | `MIT` | Poly (PolyMeilex) | https://github.com/PolyMeilex/rfd |
| `tempfile` | `3.27.0` | `MIT OR Apache-2.0` | Steven Allen and contributors | https://github.com/Stebalien/tempfile |
| `ipnet` | `2.12.2` | `MIT OR Apache-2.0` | Kris Price | https://github.com/krisprice/ipnet |
| `base64` | `0.22.1` | `MIT OR Apache-2.0` | Marshall Pierce | https://github.com/marshallpierce/rust-base64 |
| `uuid` | `1.29.3` | `Apache-2.0 OR MIT` | uuid-rs Contributors | https://github.com/uuid-rs/uuid |
| `thiserror` | `2.0.21` | `MIT OR Apache-2.0` | David Tolnay | https://github.com/dtolnay/thiserror |
| `async-trait` | `0.1.92` | `MIT OR Apache-2.0` | David Tolnay | https://github.com/dtolnay/async-trait |
| `futures-util` | `0.3.34` | `MIT OR Apache-2.0` | Rust Futures Contributors | https://github.com/rust-lang/futures-rs |
| `log` | `0.4.35` | `MIT OR Apache-2.0` | The Rust Project Developers | https://github.com/rust-lang/log |
| `libc` | `0.2.191` | `MIT OR Apache-2.0` | The Rust Project Developers | https://github.com/rust-lang/libc |
| `system-configuration` (macOS) | `0.7.0` | `MIT OR Apache-2.0` | Mullvad VPN | https://github.com/mullvad/system-configuration-rs |
| `objc2` (macOS) | `0.6.5` | `MIT` | Mads Marquart | https://github.com/madsmtm/objc2 |
| `objc2-app-kit` (macOS) | `0.3.2` | `Zlib OR Apache-2.0 OR MIT` | Mads Marquart & objc2 Contributors | https://github.com/madsmtm/objc2 |
| `objc2-foundation` (macOS) | `0.3.2` | `MIT` | Mads Marquart & objc2 Contributors | https://github.com/madsmtm/objc2 |
| `block2` (macOS) | `0.6.2` | `MIT` | Mads Marquart | https://github.com/madsmtm/objc2 |

### Notable Transitive Rust Crates

In addition to `MIT` / `Apache-2.0` transitive crates pinned in `src-tauri/Cargo.lock`, the compiled backend links the following key runtime, cryptographic, TLS, compression, WebView, and non-MIT/Apache-licensed crates:

| Crate(s) | Version(s) | SPDX License | Author / Maintainer | Upstream Repository |
| --- | --- | --- | --- | --- |
| `wry` | `0.57.3` | `Apache-2.0 OR MIT` | The Tauri Programme within The Commons Conservancy | https://github.com/tauri-apps/wry |
| `tao` | `0.37.3` | `Apache-2.0` | The Tauri Programme within The Commons Conservancy, The winit contributors | https://github.com/tauri-apps/tao |
| `rustls` | `0.23.46` | `Apache-2.0 OR ISC OR MIT` | Rustls Contributors | https://github.com/rustls/rustls |
| `rustls-webpki` | `0.103.17` | `ISC` | Rustls Contributors | https://github.com/rustls/webpki |
| `ring`⁵ | `0.17.14` | `Apache-2.0 AND ISC` | Brian Smith and contributors | https://github.com/briansmith/ring |
| `webpki-roots` | `1.0.12` | `CDLA-Permissive-2.0` | Rustls Contributors (Mozilla CA root certificates) | https://github.com/rustls/webpki-roots |
| `hyper` | `1.12.0` | `MIT` | Sean McArthur & Hyperium Contributors | https://github.com/hyperium/hyper |
| `hmac` (via `hkdf`) | `0.12.1` | `MIT OR Apache-2.0` | RustCrypto Developers | https://github.com/RustCrypto/MACs |
| `blake2` (via `argon2`) | `0.10.6` | `MIT OR Apache-2.0` | RustCrypto Developers | https://github.com/RustCrypto/hashes |
| `subtle` | `2.6.1` | `BSD-3-Clause` | Isis Lovecruft, Henry de Valence | https://github.com/dalek-cryptography/subtle |
| `arboard` | `3.7.0` | `MIT OR Apache-2.0` | 1Password & Arboard Contributors | https://github.com/1Password/arboard |
| `minisign-verify` | `0.3.0` | `MIT` | Frank Denis | https://github.com/jedisct1/rust-minisign-verify |
| `flate2` | `1.1.11` | `MIT OR Apache-2.0` | Alex Crichton, Josh Triplett | https://github.com/rust-lang/flate2-rs |
| `tar` | `0.4.46` | `MIT OR Apache-2.0` | Alex Crichton & composefs Contributors | https://github.com/composefs/tar-rs |
| `brotli`, `brotli-decompressor` | `9.1.3`, `6.3.2` | `BSD-3-Clause AND MIT` / `BSD-3-Clause OR MIT` | Daniel Reiter Horn & The Brotli Authors | https://github.com/dropbox/rust-brotli |
| `zlib-rs` | `0.6.8` | `Zlib` | Trifecta Tech Foundation | https://github.com/trifectatechfoundation/zlib-rs |
| `foldhash` | `0.2.0` | `Zlib` | Orson Peters | https://github.com/orlp/foldhash |
| `moxcms` | `0.8.1` | `BSD-3-Clause OR Apache-2.0` | Radzivon Bartoshyk | https://github.com/awxkee/moxcms |
| `icu_collections`, `icu_locale_core`, `icu_normalizer`, `icu_properties`, `icu_provider`, `litemap`, `potential_utf`, `tinystr`, `writeable`, `yoke`, `zerofrom`, `zerotrie`, `zerovec` | ICU4X crates (see `Cargo.lock`) | `Unicode-3.0` | The ICU4X Project Developers | https://github.com/unicode-org/icu4x |
| `cssparser`, `selectors`, `dtoa-short`, `option-ext` | `0.37.0`, `0.38.0`, `0.3.5`, `0.2.0` | `MPL-2.0` | Simon Sapin, The Servo Project Developers, Xidorn Quan, Simon Ochsenreither | https://github.com/servo/rust-cssparser · https://github.com/servo/stylo · https://github.com/upsuper/dtoa-short · https://github.com/soc/option-ext |
| `core-foundation` (macOS) | `0.9.4`, `0.10.1` | `MIT OR Apache-2.0` | The Servo Project Developers | https://github.com/servo/core-foundation-rs |
| `security-framework` (macOS) | `3.7.0` | `MIT OR Apache-2.0` | Steven Fackler, Kornel | https://github.com/kornelski/rust-security-framework |

⁵ **`ring`**: Combines ISC-style licensed Rust/assembly code with BoringSSL/OpenSSL-derived cryptographic routines under their respective licenses; see `LICENSE` in the upstream `ring` repository for full attribution terms.

---

## 3. Design & Community Acknowledgements

BeRead gratefully acknowledges the following open-source projects for their product and design inspiration:

| Project | SPDX License | Upstream Repository | Contribution to BeRead |
| --- | --- | --- | --- |
| `quiet-md` | `MIT` | https://github.com/s1dashu/quiet-md | Reading-first minimalism, generous whitespace, balanced typography hierarchy, and low-noise visual restraint that inspired BeRead's reading surface and visual tokens. |
| `claudian` | `MIT` | https://github.com/YishenTu/claudian | Vault-as-working-directory AI agent sidebar paradigm that inspired BeRead's persistent, context-aware AI Assistant sidebar. |

---

## 4. License Compliance & Full License Texts

- **License Election for Dual-Licensed Components**: Where a dependency offers multiple license choices (such as `MIT OR Apache-2.0`, `MPL-2.0 OR Apache-2.0`, `Zlib OR Apache-2.0 OR MIT`, `Unlicense OR MIT`, `BSD-3-Clause OR Apache-2.0`, or `EPL-2.0 OR GPL-3.0-or-later`), BeRead elects the permissive or weak-copyleft option (e.g., `Apache-2.0` for `dompurify`, `MIT` or `Apache-2.0` for Rust/Tauri crates, and `EPL-2.0` for `elkjs` if included by Mermaid).
- **Weak-Copyleft Notice (`MPL-2.0`, `EPL-2.0`)**: Unmodified upstream crates (`cssparser`, `selectors`, `dtoa-short`, `option-ext`) and transitive packages (`elkjs`) are used without source modification. Their complete source code, version tags, and license texts are publicly available from the upstream repositories listed above and pinned in `src-tauri/Cargo.lock` and `pnpm-lock.yaml`.
- **Full Copyright & License Texts**: Complete copyright headers, `NOTICE` files, and verbatim license texts for every pinned dependency are distributed in each package's upstream release archive (npm registry / crates.io / upstream Git repository) at the exact versions recorded in `pnpm-lock.yaml` and `src-tauri/Cargo.lock`.
- **Canonical SPDX License Texts**:
  - `MIT`: https://spdx.org/licenses/MIT.html
  - `ISC`: https://spdx.org/licenses/ISC.html
  - `BSD-2-Clause`: https://spdx.org/licenses/BSD-2-Clause.html
  - `BSD-3-Clause`: https://spdx.org/licenses/BSD-3-Clause.html
  - `Apache-2.0`: https://spdx.org/licenses/Apache-2.0.html
  - `MPL-2.0`: https://spdx.org/licenses/MPL-2.0.html
  - `EPL-2.0`: https://spdx.org/licenses/EPL-2.0.html
  - `OFL-1.1`: https://spdx.org/licenses/OFL-1.1.html
  - `Zlib`: https://spdx.org/licenses/Zlib.html
  - `CC0-1.0`: https://spdx.org/licenses/CC0-1.0.html
  - `Unlicense`: https://spdx.org/licenses/Unlicense.html
  - `CDLA-Permissive-2.0`: https://spdx.org/licenses/CDLA-Permissive-2.0.html
  - `Unicode-3.0`: https://spdx.org/licenses/Unicode-3.0.html
  - `Python-2.0`: https://spdx.org/licenses/Python-2.0.html
