# BeRead 多渠道版本更新与日志规范

> **文档状态**：官方工程契约（Engineering Specification）  
> **适用范围**：BeRead 桌面端（Tauri 2 / Rust 后端 + macOS WKWebView TypeScript 前端）、版本同步与 Feed 生成脚本、CI/CD 发布流水线  
> **关联文档**：[AGENTS.md](../AGENTS.md)、[ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 目录

- [第一部分：多渠道版本与自动更新规范](#第一部分多渠道版本与自动更新规范)
  - [1.1 版本号与 Build 号双字段模型](#11-版本号与-build-号双字段模型)
  - [1.2 单生产 Bundle ID 与三级累积渠道](#12-单生产-bundle-id-与三级累积渠道)
  - [1.3 官方 `tauri-plugin-updater` 架构与渠道签名清单](#13-官方-tauri-plugin-updater-架构与渠道签名清单)
  - [1.4 升降级门禁、密码学验签与原子替换安装](#14-升降级门禁密码学验签与原子替换安装)
  - [1.5 更新日志（CHANGELOG / Release Notes）与发布预检门禁](#15-更新日志changelog--release-notes与发布预检门禁)
- [第二部分：日志与诊断规范](#第二部分日志与诊断规范)
  - [2.1 目录隔离与文件安全](#21-目录隔离与文件安全)
  - [2.2 写前统一脱敏红线（Pre-Write Redaction）](#22-写前统一脱敏红线pre-write-redaction)
  - [2.3 分级体系、有界轮转与异步无阻塞写入](#23-分级体系有界轮转与异步无阻塞写入)
  - [2.4 结构化追踪头与诊断导出](#24-结构化追踪头与诊断导出)
- [第三部分：基于 BeRead 现有代码的分阶段实施 Checklist](#第三部分基于-beread-现有代码的分阶段实施-checklist)

---

## 第一部分：多渠道版本与自动更新规范

### 1.1 版本号与 Build 号双字段模型

BeRead 采用**营销版本号（`version`）+ 单调递增构建号（`build`）**双字段模型，将“面向用户的语义版本”与“面向操作系统及更新器的单调构建序列”彻底解耦。

#### 1.1.1 营销版本号（`version` / `CFBundleShortVersionString`）

发布侧仅允许以下三种规范格式：

| 渠道（Channel） | 允许格式 | 示例 | 对应 macOS `CFBundleShortVersionString` |
| :--- | :--- | :--- | :--- |
| **Stable** | `X.Y.Z` | `0.2.0`、`1.4.2` | `0.2.0` |
| **Preview** | `X.Y.Z-preview.N` | `0.2.0-preview.1`、`0.2.0-preview.12` | `0.2.0-preview.1` |
| **Beta** | `X.Y.Z-beta.N` | `0.2.0-beta.1`、`0.2.0-beta.4` | `0.2.0-beta.1` |

**发布侧严格正则**：

```regex
^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:preview|beta)\.[1-9]\d*)?$
```

**发布侧硬性禁令**：
- 严禁使用 `-alpha`、`-rc`、`-nightly`、`-canary` 或任何非 `preview` / `beta` 的预发布后缀；
- 严禁携带 SemVer 构建元数据（`+metadata`，如 `0.2.0+20261207`）；
- 严禁在版本值本身携带 `v` / `V` 前缀或构建号后缀（仅 Git Tag 与 GitHub Release 标识使用唯一的 `v<version>-b<build>` 命名约定，例如 `v0.2.0-b111`、`v0.2.0-beta.1-b101`，避免 SemVer `+` 号在 URL 中的转义歧义）；
- 严禁任何数值段出现前导零（如 `01.2.0`、`0.02.0`、`0.2.0-beta.01`）；
- 预发布序号 `N` 必须满足 `N >= 1`（严禁 `0.2.0-beta.0` 或无序号的 `0.2.0-beta`）。

**版本步进（Hushwood 家族统一）**：

- 末位（`patch`）：默认档。每次把代码改动合入 `main` 就步进一次（`python3 scripts/set_version.py patch`），修 bug、小功能、优化都算；只改文档、CI 或脚本不步进。
- 中间位（`minor`）：积累的变化足够多，或有很明显的新功能、大改动时步进。首位（`major`）：框架逻辑或外观明显重做，或加入非常重磅的功能。这两档由维护者决定，Agent 只建议，不自行步进。
- 发版直接用 `main` 当前版本号，已发布的版本号不复用。**不能只升 build 就发版**：`build` 随版本自动递增，单独升 `build` 只用于代码没变、因打包或公证失败而重打同一个未发布版本，或同一目标版本的下一个预发布包。

#### 1.1.2 单调递增 Build 号（`build` / `CFBundleVersion`）

- **类型与语义**：`build` 为全局单调递增的正整数（`u64`，`build >= 1`，无前导零），直接映射至 macOS 应用包 `Info.plist` 的 `CFBundleVersion`，作为每次构建的唯一发布身份编码进不可变 Git Tag `v<version>-b<build>`，并同步记录于发布元数据与更新源中。
- **跨分支与跨渠道单调性不变量**：
  - 每次对外发布的构建（无论属于 `Beta`、`Preview` 还是 `Stable`）都必须使用尚未发布过的 `version`，并分配一个新的 `build` 与新的不可变 Tag `v<version>-b<build>`；
  - **跨分支切回 Stable 时**：新发布的 `build` **必须严格大于仓库历史所有 Git Tag 中记录的最高 `build`**（历史遗留无 `-b<build>` 后缀的旧 `v<version>` Tag 按 `build = 0` 参与扫描），即：
    $$\text{build}_{\text{new}} > \max_{t \in \text{AllTags}} \text{build}(t)$$
  - 例如：若预发布序列已发布 `0.2.0-beta.3 (build=108)` 与 `0.2.0-preview.2 (build=110)`，随后切回主干发布 `0.2.0` Stable 或维护分支热修 `0.1.5`，新发布的 `build` 必须至少为 `111`，严禁复用或回退至更小的 `CFBundleVersion`，避免 macOS LaunchServices 缓存错乱及更新器去重冲突。
- **构建产物单一真源**：`scripts/set_version.py` 统一管理营销版本与 `build` 的写入和校验，同步更新 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`（含 `bundle.macOS` / `Info.plist` `CFBundleVersion` 或编译期常量注入点），并在构建时通过 `BEREAD_BUILD_NUMBER` 或构建元数据文件确保 Rust 后端读取到的 `current_build` 与 `Info.plist` 中 `CFBundleVersion` 完全一致。

#### 1.1.3 全序比较规则（Total Ordering）

任意两个版本实体 `V = (marketing, channel_rank, prerelease_num, build)` 的比较严格遵循以下 4 阶字典序：

1. **营销主版本段（`marketing`）**：依次按数值比较 `(major, minor, patch)`（兼容历史 4 段版本号时见 1.1.4）；
2. **渠道稳定性等级（`channel_rank`）**：严格满足
   $$\text{beta}\ (0) < \text{preview}\ (1) < \text{stable}\ (2)$$
3. **预发布序号（`prerelease_num`）**：当两者同为 `beta` 或同为 `preview` 时，按数值比较 `N`（Stable 视为 `None` / 无序号）；
4. **构建号（`build`）**：当 `marketing`、渠道等级与预发布序号完全相同时，按数值比较 `build`（仅为客户端兼容比较保留，发布侧不得用同一 `version` 再次发布；当清单或本地构建未提供 `build` 时视为 `0` 仅作兼容比较）。

**排序示例（严格递增）**：

| 序号 | `version` | `build` | 比较元组 `(major, minor, patch, extra4, rank, pre_num, build)` |
| :--- | :--- | :--- | :--- |
| 1 | `0.2.0-beta.1` | `101` | `(0, 2, 0, 0, 0, 1, 101)` |
| 2 | `0.2.0-beta.2` | `102` | `(0, 2, 0, 0, 0, 2, 102)` |
| 3 | `0.2.0-preview.1` | `103` | `(0, 2, 0, 0, 1, 1, 103)` |
| 4 | `0.2.0` | `104` | `(0, 2, 0, 0, 2, 0, 104)` |
| 5 | `0.2.0`（仅供客户端比较） | `105` | `(0, 2, 0, 0, 2, 0, 105)` |
| 6 | `0.2.1-beta.1` | `106` | `(0, 2, 1, 0, 0, 1, 106)` |

#### 1.1.4 客户端宽容解析（Lenient Parsing）

发布侧必须执行 1.1.1 严格校验；但客户端在读取本地历史 `updater_state.json`、旧版 `CHANGELOG.md`、历史 GitHub Tags 或旧 `Info.plist` 时，需启用宽容解析器，避免历史数据导致启动崩溃或误判：
- 自动去除前后空白及可选前缀 `v` / `V`；
- 忽略历史遗留的 `+buildmeta` 后缀；
- **兼容 2 段旧版本号**：`X.Y` 解析为 `(X, Y, 0, extra4=0)`；
- **兼容 4 段旧版本号**：`X.Y.Z.W` 解析为 `(X, Y, Z, extra4=W)`（默认 3 段版本 `extra4=0`），确保 `0.1.0 < 0.1.0.1 < 0.1.1` 的确定性顺序；
- **兼容历史遗留预发布标签**（仅用于解析已安装的旧版本或忽略非规范远端候选）：遇到不在 `{beta, preview}` 内的远端预发布后缀（如旧 `-rc.1`、`-alpha.1`）时，远端候选检查管线必须直接丢弃该候选，不向用户推送。

---

### 1.2 单生产 Bundle ID 与三级累积渠道

#### 1.2.1 Bundle ID 与运行环境隔离

| 构建类型 | Bundle ID | 应用包名 | macOS 配置目录 | macOS 日志目录 | 默认自动更新 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **生产三渠道**（Stable / Preview / Beta） | `app.beread.desktop` | `BeRead.app` | `~/Library/Application Support/BeRead/` | `~/Library/Logs/BeRead/` | **启用**（可由用户关闭自动更新） |
| **本地开发构建**（`debug_assertions` / Dev） | `app.beread.desktop.dev` | `BeRead Dev.app` | `~/Library/Application Support/BeRead Dev/` | `~/Library/Logs/BeRead Dev/` | **默认禁用**（仅在显式注入调试环境变量如 `BEREAD_PREVIEW_UPDATE` 时解锁模拟测试） |

**单生产 Bundle ID 设计原则**：
- `Stable`、`Preview`、`Beta` 三个生产渠道共用唯一的生产 Bundle ID `app.beread.desktop`，用户在三渠道之间切换或升级时，macOS TCC 隐私授权（文件夹访问、iCloud Drive、自动化权限等）、钥匙串条目、Vault 配置、主题偏好与窗口几何状态**全部无缝保留**，无需重新授权或重复安装多份应用；
- 本地开发构建使用独立的 `app.beread.desktop.dev` 与 `BeRead Dev` 目录，确保开发调试永远不会污染生产用户的更新状态、暂存包与日志文件，且默认关闭后台自动更新轮询与退出安装逻辑。

#### 1.2.2 三级累积订阅集合（Cumulative Channel Sets）

用户订阅的更新渠道决定客户端允许接受哪些渠道的候选版本，严格采用**累积订阅集合**：

$$\begin{aligned}
\text{Allowed}(\text{stable}) &= \{\text{stable}\} \\
\text{Allowed}(\text{preview}) &= \{\text{stable},\ \text{preview}\} \\
\text{Allowed}(\text{beta}) &= \{\text{stable},\ \text{preview},\ \text{beta}\}
\end{aligned}$$

**语义说明**：
- 订阅 `beta` 的用户既能收到最新的 Beta，也能在更高版本的 `preview` 或 `stable` 发布时自动向更稳定版本收敛（例如从 `0.2.0-beta.2` 升级至 `0.2.0-preview.1` 或 `0.2.0`）；
- 订阅 `preview` 的用户永远不会收到 `beta` 构建，但会在 `stable` 高于当前 `preview` 时自动收敛至 `stable`；
- 订阅 `stable` 的用户仅接受 `stable` 正式版。

#### 1.2.3 渠道偏好隐私边界

- 用户选择的渠道（`updateChannel: "stable" | "preview" | "beta"`）**仅持久化于本地** `~/Library/Application Support/BeRead/updater_state.json`（默认首次安装根据当前包版本推导：Stable 包默认 `stable`，Preview 包默认 `preview`，Beta 包默认 `beta`）。
- **零外发红线**：严禁将用户订阅的 `updateChannel`、机器标识或会话 ID 附加到 HTTP `User-Agent`、URL 查询参数（Query String）或任何自定义 HTTP 请求头中对外发送。所有更新请求必须保持静态、无追踪语义（`User-Agent` 固定为 `BeRead/<version>`，不携带渠道偏好字段）。

---

### 1.3 官方 `tauri-plugin-updater` 架构与渠道签名清单

BeRead 放弃自研 DMG 挂载与独立 Shell 交接脚本方案，统一采用 Tauri 2 官方 **`tauri-plugin-updater`** 作为更新检查、签名校验与原子包替换内核，通过按渠道拆分的静态签名清单实现零限流、离线可验证的多渠道分发。

```mermaid
flowchart TD
    Check["触发更新检查 (user_channel)"] --> Endpoints["按累积订阅集合解析静态清单端点<br/>stable: latest.json<br/>preview: latest.json + latest-preview.json<br/>beta: latest.json + latest-preview.json + latest-beta.json"]
    Endpoints --> Fetch["tauri-plugin-updater 拉取静态签名清单<br/>(主源 GitHub Pages + 镜像回退, 支持 BEREAD_UPDATE_FEED_URL)"]
    Fetch --> Parse["解析标准字段 + Update.raw_json 扩展元数据<br/>(build / channel / tag_name / minimum_system_version)"]
    Parse --> Gate["门禁裁决: candidate > current<br/>&& channel ∈ Allowed(user_channel) && macOS >= min_os"]
    Gate -- "无更高候选" --> UpToDate["UpToDate"]
    Gate -- "命中最高候选" --> Download["HTTPS 下载目标架构 .app.tar.gz<br/>(流式进度上报前端)"]
    Download --> Verify["Minisign 密码学验签<br/>(内嵌 pubkey 校验 .sig)"]
    Verify -- "验签失败 (Fail-Closed)" --> Abort["阻断安装并上报 signatureInvalid"]
    Verify -- "验签通过" --> Replace["tauri-plugin-updater 解压并原子替换 BeRead.app<br/>用户确认后安全重启生效"]
```

#### 1.3.1 构建签名配置与密钥管理

- **`src-tauri/tauri.conf.json` 配置契约**：
  - `bundle.createUpdaterArtifacts: true`：启用后，`tauri build` 在打包 macOS 应用的同时自动产出更新归档 `BeRead.app.tar.gz`（或按架构命名的 `.app.tar.gz`）及其配套 Minisign 签名文件 `*.app.tar.gz.sig`；
  - `plugins.updater.pubkey`：在配置中内嵌官方 Minisign 公钥（Base64 编码字符串），供 `tauri-plugin-updater` 在客户端运行时对所有远端更新包执行强密码学验签；
  - `plugins.updater.endpoints`：配置默认静态更新清单端点（按渠道指向静态托管的 `latest.json`、`latest-preview.json`、`latest-beta.json`，支持通过环境变量 `BEREAD_UPDATE_FEED_URL` 进行本地或私有镜像覆盖）。
- **本地与 CI 私钥注入（`TAURI_SIGNING_PRIVATE_KEY`）**：
  - 执行 `tauri build` 生成正式更新产物时，通过环境变量 `TAURI_SIGNING_PRIVATE_KEY`（及带口令保护时的 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）向 Tauri CLI 注入 Minisign 私钥；
  - Minisign 私钥**严禁**提交至 Git 仓库或写入任何跟踪文件，仅保存在 CI Encrypted Secrets 或开发者本机受保护路径（权限 `0600`）；
  - 缺少私钥或 `.sig` 签名产出为空时，发布流水线必须立即失败并阻断清单生成。

#### 1.3.2 按渠道拆分的静态签名清单与 `scripts/generate_update_feed.py`

三渠道均使用标准 Tauri v2 静态更新清单格式，并由 `scripts/generate_update_feed.py` 统一生成与合并：

| 渠道（Channel） | 规范版本后缀 | 默认静态清单文件名 | 托管说明 |
| :--- | :--- | :--- | :--- |
| **Stable** | `X.Y.Z` | `latest.json` | 仅承载正式版，严禁写入预发布版本 |
| **Preview** | `X.Y.Z-preview.N` | `latest-preview.json` | 仅承载 Preview 版本 |
| **Beta** | `X.Y.Z-beta.N` | `latest-beta.json` | 仅承载 Beta 版本 |

**标准清单 Schema（Tauri v2 标准字段 + BeRead `Update.raw_json` 扩展元数据）**：

```json
{
  "version": "0.2.0",
  "notes": "### English\n...",
  "pub_date": "2026-12-09T05:39:00Z",
  "platforms": {
    "darwin-aarch64": {
      "signature": "<contents of .app.tar.gz.sig>",
      "url": "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_aarch64.app.tar.gz",
      "size": 12582912
    },
    "darwin-x86_64": {
      "signature": "<contents of .app.tar.gz.sig>",
      "url": "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_x64.app.tar.gz",
      "size": 13107200
    }
  },
  "build": 111,
  "channel": "stable",
  "tag_name": "v0.2.0-b111",
  "release_url": "https://github.com/elijah7x/beread/releases/tag/v0.2.0-b111",
  "minimum_system_version": "13.0"
}
```

- **`scripts/generate_update_feed.py` 行为契约**：
  - 严格校验 `--version` 符合 1.1.1 规范 SemVer；若显式传入 `--channel`，必须与版本后缀严格一致，杜绝跨渠道误发；
  - 校验 `--artifact`（`.app.tar.gz`）及对应 `--sig`（默认 `<artifact>.sig`）存在且签名内容非空，仅允许 HTTPS 下载与发布链接；
  - 自动从产物文件名或宿主 `platform.machine()` 识别架构（也可经 `--arch aarch64|x86_64` 显式指定），在 `platforms["darwin-<arch>"]` 内分别记录该架构独立的 `signature`、`url` 与 `size`（字节数）；
  - 默认读取 `src-tauri/tauri.conf.json` 中的 `bundle.macOS.minimumSystemVersion` 填充 `minimum_system_version`，并写入 `build`（来自 `--build` / `BEREAD_BUILD_NUMBER` / `--tag v<version>-b<build>`）、`channel`、`tag_name`、`release_url` 供客户端经 `tauri_plugin_updater::Update.raw_json` 读取；
  - **多架构并发串行锁与原子写入**：通过同目录排他文件锁（`flock`）串行化整个「读取 → 合并 `platforms` → 临时文件 `fsync` + `os.replace`」临界区，防止多架构并发任务互相覆盖。
- **客户端多渠道累积裁决**：
  - 客户端依据 1.2.2 累积订阅集合并发查询允许的渠道清单，借助 `Update.raw_json` 补齐 `build`、`channel`、`tag_name`、`release_url`、`minimum_system_version` 与 `asset_size`，按 1.1.3 四阶全序选出唯一最高有效候选；
  - 静态清单可由 GitHub Pages 及 `raw.githubusercontent.com` 镜像直出，彻底消除 GitHub Releases API 匿名限流与异步 `asset.digest` 竞态问题。

---

### 1.4 升降级门禁、密码学验签与原子替换安装

#### 1.4.1 严禁自动降级门禁

自动检查与手动检查均执行统一的铁律判定：

$$\text{Eligible}(c) \iff (c > \text{current}) \land \big(c.\text{channel} \in \text{Allowed}(\text{user\_channel})\big) \land \big(\text{os\_version} \ge c.\text{minimum\_system\_version}\big)$$

- **绝不自动降级**：当用户当前运行 `0.2.0-beta.2 (build=102)` 并切换订阅渠道至 `stable`（当前最新 Stable 为 `0.1.9 (build=95)`）时，因为 `0.1.9 < 0.2.0-beta.2`，更新器返回 `UpToDate`（无更高版本可升），并在设置页展示清晰的状态说明：「当前运行的版本高于 Stable 渠道最新版本；后续将在更高版本的 Stable 发布时自动切换回正式版」。
- 若用户确需手动回退旧版，仅可通过显式外链前往 GitHub Release 页面手动下载安装，客户端不提供自动化降级通道。

#### 1.4.2 切往更稳定渠道时的状态清理与复检

当用户执行渠道降级切换（`beta -> preview`、`beta -> stable` 或 `preview -> stable`）时，`set_update_channel` 命令必须按以下顺序执行：

1. **持久化新渠道**：原子更新 `updater_state.json` 中的 `updateChannel`；
2. **清理不兼容的待装状态与缓存**：若当前缓存的 `available_update` 或内存中的待安装更新对象不属于 `Allowed(new_channel)`，立即丢弃该候选、中止或复位在途下载状态（标记为 `Idle`），清空不兼容的 `persisted.cached_update`；
3. **立即复检**：广播最新快照后，立即发起一次非阻塞更新检查，将界面刷新为新渠道下的真实可用状态。

#### 1.4.3 `.app.tar.gz` + `.sig` 密码学验签与原子包替换

BeRead 更新下载与安装全流程由官方 `tauri-plugin-updater` 托管，形成端到端双层信任链：

1. **HTTPS 流式下载与进度上报**：`tauri-plugin-updater` 依据当前架构选择清单中 `platforms["darwin-<arch>"].url` 指向的 `.app.tar.gz` 归档，并通过 `download` / `download_and_install` 回调向前端推送字节级进度；
2. **Minisign 密码学验签（Fail-Closed）**：下载完成后，插件强制使用编译期内嵌于 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，对归档字节流与清单中对应的 `signature`（源自 `.app.tar.gz.sig`）执行 Minisign 签名校验。任何字节篡改、签名缺失或密钥不匹配都会立即中止安装并返回验签失败错误，绝不解压或触碰现有应用包；
3. **原子应用包替换（Atomic Bundle Replacement）**：验签通过后，由 `tauri-plugin-updater` 负责在 macOS 上安全解压 `.app.tar.gz` 并以原子方式替换当前运行中的 `BeRead.app`，同时保留既有 Bundle ID（`app.beread.desktop`）对应的 macOS TCC 权限与用户配置；
4. **Apple 代码签名与公证协同**：正式对外分发的 `.app.tar.gz` 内应用包须经 Apple Developer ID Application 签名并通过 Apple Notarization 公证，确保替换后启动通过 macOS Gatekeeper 评估；
5. **安装前用户态门禁**：在触发 `install` / 重启应用前，客户端必须检查本地状态——若存在未保存的 Markdown / HTML 块编辑或进行中的 AI Agent 流式 Turn，阻止立即重启并提示用户保存或等待完成；开发构建（`app.beread.desktop.dev`）默认禁用自动更新。

#### 1.4.4 前后端错误状态契约

后端在更新快照与命令错误中提供明确、结构化的失败状态供前端本地化展示，核心阻断与恢复场景如下：

| 场景类别 | 触发条件 | 用户侧建议动作 |
| :--- | :--- | :--- |
| **开发版禁更** | 本地开发构建（`app.beread.desktop.dev`）触发更新 | 提示开发版已禁用自动更新 |
| **网络与源不可达** | DNS、TLS、连接超时或所有静态清单端点不可达 | 检查网络后重试 |
| **Minisign 验签失败** | `.app.tar.gz` 与 `.sig` 校验不通过或清单缺少平台签名 | Fail-Closed 阻断安装，提示重试或前往发布页核验 |
| **系统版本不满足** | 当前 macOS 低于清单声明的 `minimum_system_version` | 提示升级 macOS 或维持当前版本 |
| **目标路径不可写 / 移位运行** | 当前应用位于只读 `/Volumes/`、`/AppTranslocation/` 或无写权限目录 | 拖入「应用程序」文件夹后重启 |
| **安装前用户态拦截** | 存在未保存文档编辑或活跃 AI Agent Turn | 保存文档或等待 AI 完成后再重启更新 |
| **渠道切换取消** | 切往更稳定渠道自动清理不兼容候选或取消在途下载 | 信息态提示，不显示错误红框 |

---

### 1.5 更新日志（CHANGELOG / Release Notes）与发布预检门禁

#### 1.5.1 双语结构与固定三分类规范

所有正式发布的 `CHANGELOG.md` 版本节与 GitHub Release Notes 必须采用统一的双语、固定三分类 Markdown 结构，确保应用内 What's New、版本详情卡片及外部发布页解析 100% 确定性。

- **语言分区（三级标题 `###`，固定顺序）**：
  1. `### English`
  2. `### 简体中文`
- **内容分类（四级标题 `####`，固定三分类，空分类可省略，但每个语言分区至少保留一个非空分类）**：

| 语义分类 | English 标题（固定） | 简体中文标题（固定） | 前端 `ReleaseNotesDigest` 映射键 |
| :--- | :--- | :--- | :--- |
| 新功能 | `#### New features` | `#### 新功能` | `features` |
| 优化改进 | `#### Refinements` | `#### 优化改进` | `improvements` |
| 问题修复 | `#### Bug fixes` | `#### 问题修复` | `fixes` |

- **标准模板**：

```markdown
## 0.2.0 - 2026-12-07

### English

#### New features
- Added Stable, Preview, and Beta update channel switching with unified macOS permissions.

#### Refinements
- Switched rolling log persistence to a bounded asynchronous writer with pre-write redaction.

#### Bug fixes
- Fixed stale update cache entries not being cleared when switching to a more stable channel.

### 简体中文

#### 新功能
- 新增 Stable / Preview / Beta 多渠道更新切换，切换渠道无需重新授予 macOS 系统权限。

#### 优化改进
- 日志系统升级为有界异步写队列，并在落盘前统一执行敏感信息脱敏。

#### 问题修复
- 修复切换至更稳定渠道时未及时清理旧暂存包的问题。
```

> **实现注意**：前端 `src/utils/releaseNotes.ts` 须在 `IMPROVEMENTS_HEADING_RE` 中显式纳入 `refinements?`，确保 `#### Refinements` 与历史 `#### Improvements` 均可精准归入 `improvements` 分组。

#### 1.5.2 发布前自动化 `--check` 门禁清单

任何渠道的对外发版（本地发布脚本或 CI Release Workflow）在创建 Tag 或推送产物前，**必须**通过自动化预检命令（扩展 `scripts/set_version.py --check` 及发布预检器），任一项失败即返回非零退出码并硬阻断发布：

| # | 门禁检查项 | 通过条件 | 失败处理 |
| :--- | :--- | :--- | :--- |
| 1 | **清洁工作树校验** | `git status --porcelain` 输出为空，无未提交改动与未跟踪构建脏文件 | 阻断发布 |
| 2 | **版本号格式与三文件同步** | 目标 `version` 严格匹配 1.1.1 正则；`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 完全一致 | 阻断发布 |
| 3 | **唯一构建 Tag 与 Build 单调性** | 唯一构建 Tag `v<version>-b<build>` 尚不存在；目标 `build` 为正整数且**严格大于**所有历史 Tag 中的最高 `build`；若历史已存在同 `<version>` 的 Tag（`v<version>` 或 `v<version>-b<prev>`），一律拒绝，须先步进版本号；与 `Info.plist` `CFBundleVersion` 完全一致 | 阻断发布 |
| 4 | **双语 CHANGELOG 非空校验** | `CHANGELOG.md` 存在 `## <version> - YYYY-MM-DD`；同时存在非空的 `### English` 与 `### 简体中文`；两区均仅使用固定三分类标题且至少含 1 条有效条目 | 阻断发布 |
| 5 | **更新归档与签名校验** | `bundle.createUpdaterArtifacts: true` 与 `TAURI_SIGNING_PRIVATE_KEY` 正常产出非空的 `.app.tar.gz` 与 `.app.tar.gz.sig`；`Info.plist` 的 `CFBundleIdentifier` / `CFBundleShortVersionString` / `CFBundleVersion` 匹配；生产包通过 Apple Developer ID 签名与公证评估 | 阻断发布 |
| 6 | **渠道清单生成与匹配校验** | `scripts/generate_update_feed.py` 按渠道输出对应静态清单（`latest.json` / `latest-preview.json` / `latest-beta.json`），`--channel` 与版本后缀一致、`platforms["darwin-<arch>"]` 含有效 Minisign 签名与 HTTPS 下载地址、同 `(version, build)` 多架构合并完整 | 阻断发布 |

---

## 第二部分：日志与诊断规范

### 2.1 目录隔离与文件安全

#### 2.1.1 标准落盘路径

| 环境 | macOS 标准日志目录 | 非 macOS 平台回退目录 | 核心文件 |
| :--- | :--- | :--- | :--- |
| **生产三渠道**（Stable / Preview / Beta） | `~/Library/Logs/BeRead/` | `$HOME/.local/share/BeRead/logs/` | `beread.log`、`beread.log.1` |
| **本地开发构建**（`debug_assertions` / Dev） | `~/Library/Logs/BeRead Dev/` | `$HOME/.local/share/BeRead Dev/logs/` | `beread.log`、`beread.log.1` |

- 配置文件 `logging.json` 继续存放在对应的应用支持目录（`~/Library/Application Support/<BeRead|BeRead Dev>/logging.json`），与日志目录保持同等隔离与安全权限。

#### 2.1.2 权限与符号链接防御

- **目录权限**：日志目录及其应用私有父目录强制设置为 **`0700`**（仅当前用户可读写遍历）；
- **文件权限**：所有日志文件（活跃日志 `beread.log` 与轮转备份 `beread.log.1`）及 `logging.json` 强制设置为 **`0600`**（仅当前用户可读写）；
- **`O_NOFOLLOW` 拒绝符号链接**：
  - Rust 打开、写入、轮转、读取或删除任何日志/配置文件前，必须校验 `symlink_metadata` 非符号链接，并在 Unix 平台 `OpenOptionsExt::custom_flags(libc::O_NOFOLLOW)` 强制拒绝跟随符号链接；
  - 若检测到日志目录本身被替换为符号链接，直接拒绝写入并向上返回 `UNSAFE_LOG_PATH`，防止本地权限提升或任意文件覆写攻击。

#### 2.1.3 更新日志收敛与旧交接日志淘汰

- **废弃旧路径**：随官方 `tauri-plugin-updater` 接管验签与原子替换，淘汰早期将独立 Shell 交接安装脚本日志无上限追加至 `~/Library/Application Support/<BeRead|BeRead Dev>/Updates/install.log` 的做法；
- **统一配额纳管**：更新检查、下载、验签与安装状态统一通过 Rust `beread::updater` 目标写入标准滚动日志 `~/Library/Logs/<BeRead|BeRead Dev>/beread.log`（及单份轮转备份 `beread.log.1`），严格服从 `logging.rs` 的 `0700`/`0600` + `O_NOFOLLOW` 安全约束与 `1 MB × 2`（`<= 2 MiB`）磁盘总上限，并在诊断设置页与日志清理命令中统一可见与可清理。

---

### 2.2 写前统一脱敏红线（Pre-Write Redaction）

#### 2.2.1 架构铁律：落盘前脱敏（Pre-Write），而非仅导出时脱敏

任何日志信息在写入磁盘文件（`beread.log`）或镜像至系统日志之前，**必须**经过唯一的写前脱敏管线 `redact_log_message()`：
1. **Rust 后端唯一防线**：在异步日志写线程落盘前、前端 IPC 入口 `log_frontend_event`、以及 `panic` 崩溃钩子中全部强制调用 `redact_log_message()`；
2. **前端桥接前置保护**：`src/services/logger.ts` 在通过 IPC 发送日志前先执行长度截断（单条上限 `4096` 字节）与轻度敏感模式清洗，减少敏感数据跨 IPC 边界暴露的风险；
3. **诊断导出二次兜底**：`get_diagnostics_summary` 输出前保留幂等脱敏校验，确保历史遗留旧日志也不会在复制诊断摘要时泄露隐私。

#### 2.2.2 强制脱敏规则表

| 类别 | 匹配特征 / 规则 | 脱敏替换结果 |
| :--- | :--- | :--- |
| **HTTP 认证与会话头** | `(?i)Authorization\s*[:=]\s*[^\r\n]+`、`(?i)Bearer\s+[A-Za-z0-9._~+/-]+=*`、`(?i)(?:Set-)?Cookie\s*[:=]\s*[^\r\n]+`、`(?i)X-API-Key\s*[:=]\s*\S+` | `Authorization: [REDACTED_AUTH]`、`Bearer [REDACTED]`、`Cookie: [REDACTED_COOKIE]` / `Set-Cookie: [REDACTED_COOKIE]`（整行含分号分隔的全部 Cookie 键值对与属性一并抹除） |
| **JSON / KV 敏感键名** | 不区分大小写匹配键名 `api_key`、`apikey`、`access_token`、`refresh_token`、`id_token`、`token`、`secret`、`client_secret`、`password`、`passwd`、`private_key` 及其 JSON（`"key": "..."`）或 KV（`key=value`）值 | 保留键名，值替换为 `"[REDACTED]"` / `[REDACTED]` |
| **JWT 令牌** | 三段 Base64URL：`eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}` | `[REDACTED_JWT]` |
| **常见密钥前缀** | `sk-(?:proj-)?[A-Za-z0-9_-]{16,}`、`sk-ant-[A-Za-z0-9_-]{16,}`、`ya29\.[A-Za-z0-9._-]{16,}`、`GOCSPX-[A-Za-z0-9_-]{12,}`、`(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}`、`github_pat_[A-Za-z0-9_]{20,}`、`AIza[0-9A-Za-z_-]{20,}` | `[REDACTED_KEY]`（可保留最小识别前缀如 `sk-[REDACTED]`，禁止保留尾部字符） |
| **邮箱地址** | `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}` | `[REDACTED_EMAIL]` |
| **用户主目录绝对路径** | 当前运行时 `$HOME` / `USERPROFILE` 绝对路径前缀，以及常见类 Unix 用户主目录段模式（macOS 默认用户根目录前缀与 `/home/<user>`） | 统一折叠为 `~`（例如 `~/Library/Logs/BeRead`） |

#### 2.2.3 严禁记录内容红线（Never-Log Policy）

**在任何日志级别（包括 `debug` 与 `trace`）下，绝对禁止记录以下用户数据**：
1. **用户 Markdown 笔记正文与片段**：包括文档全文、段落文本、标题原文、YAML Frontmatter 值、嵌入式 HTML 块源码/正文以及块级 Diff 具体内容；
2. **系统剪贴板内容**：复制/粘贴操作仅允许记录操作结果与字节长度，禁止打印剪贴板文本；
3. **完整 AI 对话原文**：禁止记录用户输入的 Prompt、模型返回的流式或完整回复文本、以及工具调用参数中携带的用户文档正文。

**允许记录的安全元数据**：文件字节数、UTF-8 起止偏移量（`start..end`）、内容 SHA-256 前 8 位、脱敏后的相对路径或目录层级计数、状态机转换名、错误码与耗时（毫秒）。

---

### 2.3 分级体系、有界轮转与异步无阻塞写入

#### 2.3.1 五级日志体系与冷启动即时同步

- **统一五级**：`error` > `warn` > `info` > `debug` > `trace`（所有前后端过滤、配置持久化与 UI 选择器统一对齐五级模型）；
- **默认值与优先级**（高优先级覆盖低优先级）：
  1. 环境变量 `BEREAD_LOG`（最高优先级，支持 `error|warn|info|debug|trace`，不区分大小写，覆盖当次会话且不覆写磁盘配置）；
  2. 持久化配置 `logging.json` 中的 `level`；
  3. 编译期默认值：**生产 Release 默认 `info`**，**本地开发 Debug 默认 `debug`**。
- **前端冷启动即刻同步**：
  - 现状缺陷：`src/services/logger.ts` 启动时将 `cachedFrontendLogLevel` 硬编码为 `'info'`，仅当用户手动打开「日志与诊断」设置页时才通过 `DiagnosticsSettingsTab` 同步后端真实级别；
  - 规范要求：`src/stores/appMetaStore.ts` 的 `initAppMeta()` 在应用冷启动初始化阶段**必须立即并行获取 `getLogInfo()`**（或从统一启动元数据接口获取 `logLevel`）并调用 `setCachedFrontendLogLevel()`，保证冷启动首秒内前后端日志级别一致。

#### 2.3.2 有界轮转与保留配额（`1 MB × 2`）

将日志磁盘占用收敛为紧凑、可预测的双文件有界模型（对应 `src-tauri/src/logging.rs` 实现）：

| 参数 | 规范值 | 说明 |
| :--- | :--- | :--- |
| **单文件上限** | **`1 MB`（`1 MiB` / `1_048_576` B）** | `MAX_LOG_FILE_BYTES = 1_048_576`；写入新行前若 `beread.log` 已达到或将超过上限，立即原子重命名轮转为 `beread.log.1` |
| **最多轮转备份数** | **`1` 份**（共 **2** 个日志文件） | 磁盘最多保留活跃日志 `beread.log` 与单份备份 `beread.log.1`；启动或维护时自动将遗留 `beread-current.log` 迁移至 `beread.log` 并清理其余历史 `beread-*.log` |
| **目录总配额上限** | **`2 MB`（`2 MiB` / `1 MB × 2`）** | `MAX_TOTAL_LOG_BYTES = 2 * MAX_LOG_FILE_BYTES`（`2_097_152` B）；若活跃文件与备份合计超出上限则自动移除备份文件，绝不删除当前活跃日志与任何符号链接 |
| **内存环形缓冲** | **`256` 条** | `MEMORY_RING_CAPACITY = 256`；在内存中保留最近 256 条已脱敏日志（含 Release 构建下的应用级 `debug` 事件）供诊断面板与摘要导出读取 |

#### 2.3.3 有界异步无阻塞写入架构

```mermaid
flowchart LR
    Callers["Rust 模块 / Tauri IPC / 前端桥接"] --> Filter["无锁级别过滤<br/>(level <= max_level)"]
    Filter --> Enqueue["有界 MPSC 队列 try_send<br/>(容量 2048 条, 零阻塞)"]
    Enqueue -- "队列满" --> Drop["按级别背压丢弃 (优先 trace/debug)<br/>原子递增 dropped_count"]
    Enqueue --> Worker["专用后台写线程 beread-log-writer"]
    Worker --> Redact["写前脱敏 redact_log_message()"]
    Redact --> Format["拼装结构化追踪头"]
    Format --> Write["BufWriter 写入 + 1 MB × 2 轮转裁剪"]
    Write --> Flush{"ERROR/WARN 或退出信号?"}
    Flush -- "是" --> Fsync["立即 flush 落盘"]
```

- **消除主线程与 IPC 线程抖动**：业务线程仅完成级别判断与消息结构入队（`try_send`），所有正则脱敏、文件写入、原子轮转与目录裁剪全部收敛到独立后台线程 `beread-log-writer`；
- **背压与丢弃可观测**：有界队列容量建议为 `2048` 条；当极端日志风暴导致队列满时，严禁阻塞调用线程或无限膨胀内存，改为直接丢弃新日志（可保留极少量高危通道或优先丢弃 `trace`/`debug`），同时递增原子计数器 `dropped_count`；队列恢复空位后，写线程自动追加一条汇总告警 `WARN [beread::logging] dropped <N> log entries due to backpressure`；
- **退出前可靠刷盘**：`src-tauri/src/lib.rs` 在 `RunEvent::Exit` 中向写线程发送 `LogCommand::FlushAndShutdown`，同步阻塞等待最多 `2000ms` 确认缓冲区全部 flush 落盘后再结束进程；
- **Panic Hook 降级直写**：进程发生 `panic` 时，除尝试向异步队列发送外，还需具备限时直写降级通道（`try_lock` 失败则写 `stderr`），确保崩溃栈不因后台线程已停止而丢失。

---

### 2.4 结构化追踪头与诊断导出

#### 2.4.1 统一单行日志格式

所有写入 `beread.log` 的日志行必须严格遵守以下结构化单行格式：

```text
ISO8601Z [LEVEL] [ch=<channel> b=<build> sid=<sessionId>] [target] message
```

当存在跨 IPC 或异步任务链路追踪 ID（可选 `traceId`）时，在追踪头括号内追加 `tid=<traceId>`：

```text
ISO8601Z [LEVEL] [ch=<channel> b=<build> sid=<sessionId> tid=<traceId>] [target] message
```

**字段契约**：

| 字段 | 格式与约束 | 示例 |
| :--- | :--- | :--- |
| `ISO8601Z` | UTC 毫秒精度 ISO-8601 时间戳 | `2026-12-07T12:26:27.412Z` |
| `[LEVEL]` | 5 级大写固定标签 | `[ERROR]`、`[WARN]`、`[INFO]`、`[DEBUG]`、`[TRACE]` |
| `ch=<channel>` | 当前更新渠道或运行态：`stable` / `preview` / `beta` / `dev`（用户切换渠道时内存原子刷新） | `ch=preview` |
| `b=<build>` | 当前应用 `build` 正整数（开发构建无构建号时为 `0`） | `b=111` |
| `sid=<sessionId>` | 本次进程冷启动时生成的 8 位随机小写十六进制会话 ID（仅进程生命周期有效，不持久化，无追踪属性） | `sid=a3f9c012` |
| `tid=<traceId>` | 可选，8–12 位字母数字短 ID，用于串联单次前端操作 → Tauri IPC → 后端异步任务（如更新检查、AI Turn、文件回写） | `tid=9f4e21ab` |
| `[target]` | 净化后的模块路径（禁止控制字符、空格与方括号；前端日志自动冠以 `frontend::` 前缀） | `[beread::updater]`、`[frontend::editor]` |
| `message` | 经 2.2 写前脱敏且去除原始换行（`\r`/`\n` 转义或单行压平）的正文 | `staged verified update 0.2.0 (build=111)` |

**完整日志样例**：

```text
2026-12-07T12:26:27.412Z [INFO] [ch=stable b=111 sid=a3f9c012] [beread::logging] Logging initialized (level=info, source=default, redaction=enabled)
2026-12-07T12:26:35.890Z [INFO] [ch=preview b=111 sid=a3f9c012 tid=7c1d4402] [beread::updater] Check completed (status=updateAvailable, target=0.2.0-preview.1, build=112, urls=2)
2026-12-07T12:26:36.014Z [WARN] [ch=preview b=111 sid=a3f9c012 tid=7c1d4402] [frontend::updater] Update action deferred (code=blockedByUnsavedEdits)
```

> **解析向后兼容**：`logging.rs` 中的 `parse_log_line()` 需同时兼容新格式（含 `[ch=... b=... sid=...]` 追踪头）与历史旧格式（`ISO8601Z [LEVEL] [target] message`），确保升级后在诊断页仍可正常浏览历史轮转日志。

#### 2.4.2 跨 IPC `traceId` 与 macOS `os_log` 私有参数桥接

- **跨 IPC `traceId` 传播**：
  - `log_frontend_event` 新增可选参数 `trace_id: Option<String>`（经字符白名单 `[A-Za-z0-9_-]{1,32}` 净化）；
  - 前端 `src/services/logger.ts` 提供可选 `traceId` 重载或上下文 helper，关键链路（如检查更新、安装更新、文件保存冲突、AI Turn 启动）生成 `traceId` 传入 IPC 与前端日志，便于事后按 `tid=` 一键关联全链路事件。
- **macOS `os_log` 桥接（Unified Logging）**：
  - 在 macOS 平台，对于 `ERROR` / `WARN` 级及关键生命周期事件（启动、退出、更新交接、崩溃钩子），可桥接镜像至 Apple Unified Logging（`os_log`）：
    - `subsystem` 严格对应当前 Bundle ID（`app.beread.desktop` 或 `app.beread.desktop.dev`）；
    - `category` 映射为规范化后的模块大类（如 `updater`、`logging`、`fs`、`watcher`、`agent`）；
    - **强制私有参数约束**：除静态常量字面量与枚举状态码（如 `%{public}s` 仅允许用于 `target`、`channel`、`error_code`）外，**所有动态文本消息体必须以 `%{private}s` / `%{private}@` 传入 `os_log`**，且入参本身仍须先经过 2.2 写前脱敏，确保即使在系统级 Console.app 或未授权 `sysdiagnose` 中也不会以明文暴露动态诊断内容。

#### 2.4.3 诊断摘要导出规范（`get_diagnostics_summary`）

「复制诊断摘要」功能生成的纯文本报告必须结构清晰、可直接粘贴到 Issue 或排查工单，且强制包含以下全部字段：

```text
=== BeRead Diagnostics ===
Version: 0.2.0 (build 111, release)
Bundle ID: app.beread.desktop
Update Channel: preview (autoUpdate=true)
Platform: macos / aarch64
Session ID: a3f9c012
Log Directory: ~/Library/Logs/BeRead
Log Level: info (source=config)
Redaction: enabled (pre-write v1)
Log Queue: capacity=2048, dropped=0
Log Storage: total=412890 bytes (2 files, quota=2 MiB), cleanable=184320 bytes (1 file)

--- Recent Logs (last 80) ---
<最近 80 条已脱敏日志，包含追踪头>
```

---

## 第三部分：基于 BeRead 现有代码的分阶段实施 Checklist

本清单按依赖顺序将上述规范拆解到 BeRead 现有源码模块，供后续分 PR 渐进落地与逐项核验。

### Phase 1：版本双字段、官方签名更新配置与发布工具链

- [ ] **`scripts/set_version.py`**
  - [ ] 收紧 `SEMVER_RE` 至 1.1.1 发布侧严格正则（拒绝 `-alpha`/`-rc`/`+metadata`/`v` 前缀/前导零/`N=0`）
  - [ ] 新增 `--build <int>` 参数与 `build` 字段读写同步（写入 `src-tauri/tauri.conf.json` 的 `bundle.macOS` / `CFBundleVersion` 源及 Rust 构建元数据源）
  - [ ] 扩展 `--check` 门禁：清洁工作树检查、三文件版本与 `build` 一致性、唯一构建 Tag `v<version>-b<build>` 未占用校验（同版本已发布则拒绝）、历史 Git Tag 最高 `build` 严格单调性校验、双语 `CHANGELOG.md`（`### English` + `### 简体中文` + 固定三分类）非空校验
- [ ] **`scripts/generate_update_feed.py`**
  - [ ] 生成 Tauri v2 官方静态签名清单（按渠道默认输出 `latest.json` / `latest-preview.json` / `latest-beta.json`），校验规范 SemVer 与 `--channel` 一致性
  - [ ] 读取 `.app.tar.gz` 与非空 Minisign `.sig` 文件，写入 `platforms["darwin-<arch>"]` 及供 `Update.raw_json` 消费的 `build`、`channel`、`tag_name`、`release_url`、`minimum_system_version`、`asset_size`
  - [ ] 支持同 `(version, build)` 多架构 `platforms` 合并与 `tempfile` + `os.replace` 原子落盘
- [ ] **`src-tauri/tauri.conf.json` 与本地 / CI 签名配置**
  - [ ] 开启 `bundle.createUpdaterArtifacts: true`，配置 `plugins.updater.pubkey`（Minisign 公钥）与渠道清单 `endpoints`
  - [ ] 本地与 CI 构建通过环境变量 `TAURI_SIGNING_PRIVATE_KEY`（及可选 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）注入 Minisign 私钥产出 `.app.tar.gz` + `.sig`
  - [ ] 配置本地开发构建使用独立 Bundle ID `app.beread.desktop.dev`，与生产 `app.beread.desktop` 严格隔离
- [ ] **`CHANGELOG.md`**
  - [ ] 后续所有版本节按 `### English` + `### 简体中文` 及固定三分类（`New features / Refinements / Bug fixes` 对应 `新功能 / 优化改进 / 问题修复`）撰写

### Phase 2：Rust 日志系统重构与写前脱敏（`src-tauri/src/logging.rs` & `lib.rs`）

- [ ] **`src-tauri/src/logging.rs`**
  - [ ] 调整轮转与配额常量：`MAX_LOG_FILE_BYTES = 1_048_576`（`1 MiB`）、单备份 `BACKUP_LOG_FILENAME = "beread.log.1"`、`MAX_TOTAL_LOG_BYTES = 2 * MAX_LOG_FILE_BYTES`（`1 MB × 2` / `<= 2 MiB`）
  - [ ] 扩展 `parse_configurable_level()` 支持完整五级（补齐 `trace`）并记录生效来源（`env` / `config` / `default`）
  - [ ] 实现统一写前脱敏器 `redact_log_message()`（覆盖 `Authorization`/`Bearer`/`Cookie`、JSON/KV 敏感键、JWT、常见密钥前缀、邮箱、`$HOME` 及通用主目录绝对路径）
  - [ ] 将 `BeReadLogger` 同步 `Mutex<LogWriter>` 改造为有界 MPSC 异步写队列（容量 `2048`）+ 专用后台线程 `beread-log-writer` + 背压丢弃计数 `dropped_count` + 退出前 `flush_and_shutdown()`
  - [ ] 生成进程级 `session_id`（8 位随机 hex）并支持动态更新 `channel` 与读取 `build`，落盘统一采用 `ISO8601Z [LEVEL] [ch=<channel> b=<build> sid=<sessionId>] [target] message`（及可选 `tid=<traceId>`）
  - [ ] 更新 `parse_log_line()` 兼容新旧两种日志行格式，在 `LogEntry` 中可选暴露 `channel` / `build` / `sessionId` / `traceId`
  - [ ] 统一纳管更新器日志写入 `beread.log` / `beread.log.1`（`0700`/`0600`/`O_NOFOLLOW`、`1 MB × 2` 轮转、配额统计与 `clear_old_logs` 清理）
  - [ ] 补齐 macOS `os_log` 关键事件镜像（强制动态参数使用 `%{private}s`）
  - [ ] 扩展 `log_frontend_event` 接受可选 `trace_id: Option<String>`，并在入口执行写前脱敏
  - [ ] 扩展 `build_diagnostics_summary` 输出 `build`、Bundle ID、`channel`、`sessionId`、脱敏状态、队列丢弃计数及最近脱敏日志摘要
- [ ] **`src-tauri/src/lib.rs`**
  - [ ] 在 `RunEvent::Exit` 中调用 `log_state.flush_and_shutdown()` 限时刷盘，确保退出前异步日志队列安全落盘
  - [ ] 注册更新与渠道切换等 Tauri IPC 命令及 `tauri_plugin_updater` 插件

### Phase 3：基于 `tauri-plugin-updater` 的多渠道更新引擎（`src-tauri/src/updater.rs` & `lib.rs`）

- [ ] **插件注册与模型对齐**
  - [ ] 在 `src-tauri/src/lib.rs` 注册 `tauri_plugin_updater::Builder::new().build()`，移除自研 DMG 挂载与 Shell 交接脚本代码
  - [ ] 保留 `AppVersion` 4 阶全序比较（含 `build` 与 `beta < preview < stable`）及 1.1.4 本地宽容解析
  - [ ] 维护 `UpdateChannel`（`Stable` / `Preview` / `Beta`）累积订阅集合并持久化于 `PersistedUpdaterState`；保持开发构建（`app.beread.desktop.dev`）默认 `allows_app_updates = false`
- [ ] **渠道签名清单检查与 `Update.raw_json` 扩展元数据**
  - [ ] 按用户订阅渠道动态组装 `tauri-plugin-updater` 端点（`latest.json`、`latest-preview.json`、`latest-beta.json`，支持 `BEREAD_UPDATE_FEED_URL` 覆盖）
  - [ ] 从 `Update.raw_json` 提取 `build`、`channel`、`tag_name`、`release_url`、`minimum_system_version`、`asset_size`，按 1.1.3 全序择优并强制执行 `candidate > current`（禁止自动降级）
- [ ] **验签下载、原子包替换与渠道切换**
  - [ ] 通过 `tauri-plugin-updater` 执行 `.app.tar.gz` 流式下载（上报字节进度）、Minisign `pubkey` + `.sig` 密码学验签与 macOS 原子包替换
  - [ ] 在重启安装前执行未保存编辑与活跃 AI Agent Turn 门禁检查
  - [ ] `set_update_channel` 切往更稳定渠道时立即清理不兼容缓存与待装状态并触发复检

### Phase 4：前端状态、工具与设置页面改造

- [ ] **`src/types.ts` & `src/services/bridge.ts`**
  - [ ] 对齐后端字段与类型：`UpdateChannel`、`LogLevel`（补齐 `'trace'`）、`currentBuild`、`traceId` 及结构化更新错误状态
  - [ ] 维护 `setUpdateChannel(channel)` 与 `logFrontendEvent(level, target, message, traceId?)` IPC 封装
- [ ] **`src/services/logger.ts` & `src/stores/appMetaStore.ts`**
  - [ ] `logger.ts` 补齐 `trace` 级别、可选 `traceId` 与轻度前置敏感清洗
  - [ ] `appMetaStore.ts` 在 `initAppMeta()` 冷启动阶段即刻调用 `getLogInfo()` 同步 `setCachedFrontendLogLevel()`，消除冷启动日志级别漂移
  - [ ] `appMetaStore.ts` 维护 `setUpdateChannel()` Action 及渠道切换状态更新
- [ ] **`src/utils/updateError.ts` & `src/utils/releaseNotes.ts`**
  - [ ] `updateError.ts` 适配 `tauri-plugin-updater` 验签、网络、权限与用户态门禁错误文案映射
  - [ ] `releaseNotes.ts` 在 `IMPROVEMENTS_HEADING_RE` 补充 `refinements?`，确保严格识别 `#### Refinements` 与双语结构
- [ ] **`src/components/VersionSettingsTab.tsx`**
  - [ ] 展示规范版本号与构建号（`vX.Y.Z (build N)`）及开发版禁更标识
  - [ ] 提供更新渠道选择器（`Stable` / `Preview` / `Beta`），切往更稳定渠道且当前版本更高时展示“无自动降级、待高版本自动收敛”提示
- [ ] **`src/components/DiagnosticsSettingsTab.tsx`**
  - [ ] 日志级别选择器与过滤器补齐 `TRACE` 级别，展示当前 `sessionId`、脱敏开启状态及 `beread.log` / `beread.log.1` 存储占用
  - [ ] 支持按 `tid=` / 追踪头信息筛选与浏览新格式日志，更新「复制诊断摘要」预览说明

### Phase 5：自动化测试与验收矩阵

- [ ] **Rust 单元测试**（`src-tauri/src/updater.rs` & `logging.rs`）：
  - [ ] 版本严格校验、2/4 段宽容解析、`beta < preview < stable` 及 `build` 全序排序矩阵
  - [ ] 累积渠道端点解析、`Update.raw_json` 扩展元数据提取、渠道切换缓存清理与禁止自动降级断言
  - [ ] 写前脱敏器全规则覆盖（Auth/Bearer/Cookie/KV/JWT/密钥前缀/邮箱/主目录路径）及 Never-Log 回归用例
  - [ ] `1 MB × 2`（`beread.log` + `beread.log.1`，总上限 `2 MiB`）轮转裁剪、`O_NOFOLLOW` 拒软链与有界异步队列背压丢弃统计
- [ ] **前端单元测试**（`src/utils/updateError.test.ts`、`src/utils/releaseNotes.test.ts`、`src/components/SettingsView.test.tsx`）：
  - [ ] 更新错误文案映射覆盖、`### English` + `### 简体中文` + `#### Refinements` 解析覆盖、`initAppMeta()` 冷启动日志级别同步验证
- [ ] **Python 脚本测试**（`scripts/set_version.py` & `scripts/generate_update_feed.py`）：
  - [ ] `set_version.py --check` 门禁正反用例（非规范后缀、前导零、`build` 倒退、缺双语节均须拦截）
  - [ ] `generate_update_feed.py` 正反用例（三渠道默认清单名、渠道与版本后缀校验、`.sig` 缺失/空文件拒收、同 `(version, build)` 多架构 `platforms` 合并、跨版本整份替换与原子写入）
