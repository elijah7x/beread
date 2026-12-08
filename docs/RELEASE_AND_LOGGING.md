# BeRead 多渠道版本更新与日志规范

> **文档状态**：官方工程契约（Engineering Specification）  
> **适用范围**：BeRead 桌面端（Tauri 2 / Rust 后端 + macOS WKWebView TypeScript 前端）、版本同步与 Feed 生成脚本、CI/CD 发布流水线  
> **关联文档**：[AGENTS.md](../AGENTS.md)、[ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 目录

- [第一部分：多渠道版本与自动更新规范](#第一部分多渠道版本与自动更新规范)
  - [1.1 版本号与 Build 号双字段模型](#11-版本号与-build-号双字段模型)
  - [1.2 单生产 Bundle ID 与三级累积渠道](#12-单生产-bundle-id-与三级累积渠道)
  - [1.3 双源协同与对称校验契约](#13-双源协同与对称校验契约)
  - [1.4 升降级门禁、安全暂存与安装交接](#14-升降级门禁安全暂存与安装交接)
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

#### 1.1.2 单调递增 Build 号（`build` / `CFBundleVersion`）

- **类型与语义**：`build` 为全局单调递增的正整数（`u64`，`build >= 1`，无前导零），直接映射至 macOS 应用包 `Info.plist` 的 `CFBundleVersion`，作为每次构建的唯一发布身份编码进不可变 Git Tag `v<version>-b<build>`，并同步记录于发布元数据与更新源中。
- **跨分支与跨渠道单调性不变量**：
  - 每次对外发布的构建（无论属于 `Beta`、`Preview`、`Stable`，还是同一营销版本下的紧急重签名/重打包）都必须分配一个新的 `build` 与新的不可变 Tag `v<version>-b<build>`；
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
4. **构建号（`build`）**：当 `marketing`、渠道等级与预发布序号完全相同时，按数值比较 `build`（支持同一营销版本下的紧急重签名/热修重打包升级；对接缺少 `build` 字段的历史 `beread-v1` 源时，缺失的 `build` 视为 `0` 仅作兼容比较）。

**排序示例（严格递增）**：

| 序号 | `version` | `build` | 比较元组 `(major, minor, patch, extra4, rank, pre_num, build)` |
| :--- | :--- | :--- | :--- |
| 1 | `0.2.0-beta.1` | `101` | `(0, 2, 0, 0, 0, 1, 101)` |
| 2 | `0.2.0-beta.2` | `102` | `(0, 2, 0, 0, 0, 2, 102)` |
| 3 | `0.2.0-preview.1` | `103` | `(0, 2, 0, 0, 1, 1, 103)` |
| 4 | `0.2.0` | `104` | `(0, 2, 0, 0, 2, 0, 104)` |
| 5 | `0.2.0`（同版本重打包） | `105` | `(0, 2, 0, 0, 2, 0, 105)` |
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

### 1.3 双源协同与对称校验契约

```mermaid
flowchart TD
    Check["触发更新检查 (user_channel)"] --> IsStable{"user_channel == stable?"}

    IsStable -- "是" --> Static["并发拉取静态 updates-v2.json<br/>(主源 + 镜像, 404 时回退 updates.json, 仅允许 Stable)"]
    Static --> StaticOk{"至少 1 个静态源可用?"}
    StaticOk -- "是" --> Reconcile["跨源候选归并 & 冲突校验"]
    StaticOk -- "否 (受控回退)" --> GHStable["GitHub Releases API<br/>(per_page=50, 仅采纳 stable)"]
    GHStable --> Reconcile

    IsStable -- "否 (preview / beta)" --> Both["并发拉取:<br/>1) 静态 updates-v2.json (404 回退 updates.json)<br/>2) GitHub Releases API (per_page=50)"]
    Both --> SymCheck["过滤 draft==true<br/>+ prerelease 与版本后缀双向对称校验"]
    SymCheck --> Reconcile

    Reconcile --> Conflict{"同 (version, build)<br/>sha256 或 size 冲突?"}
    Conflict -- "是" --> FailClosed["Fail-Closed 整组丢弃<br/>返回 MetadataConflict"]
    Conflict -- "否" --> DigestCheck{"最高候选 > current<br/>但缺少有效 sha256?"}
    DigestCheck -- "是" --> Pending["返回 PendingDigest 状态<br/>(禁止误报 UpToDate)"]
    DigestCheck -- "否" --> Filter["合并去重 downloadUrls[]<br/>门禁: candidate > current && channel.includes"]
    Filter --> Result["输出 UpdateAvailable / UpToDate"]
```

#### 1.3.1 静态更新源（`updates-v2.json` / `updates.json`）与 `beread-v1` → `schema_version: 2` 过渡策略

- **职责边界**：静态更新清单（托管于 GitHub Pages 及 `raw.githubusercontent.com` 镜像，客户端并发探测、单源超时 `2s`）**严格仅承载 `Stable` 版本**。
  - `scripts/generate_update_feed.py` 必须拒绝向静态清单写入任何 `preview` / `beta` 预发布版本；
  - 客户端在解析静态清单时，若发现任何 `prerelease == true` 或带预发布后缀的条目，必须直接丢弃并记录 `WARN` 日志。
- **从 `beread-v1`（当前 `schema_version: 1`）到 `schema_version: 2` 的兼容过渡**：
  - **现状（`beread-v1`）**：当前 `src-tauri/src/updater.rs` 与 `scripts/generate_update_feed.py` 使用 `schema_version: 1`，缺少 `build`、`channel` 与多下载源数组 `download_urls[]`。
  - **目标 Schema（`schema_version: 2`）**：

```json
{
  "schema_version": 2,
  "format": "beread-v2",
  "channel": "stable",
  "generated_at": "2026-12-07T12:00:00Z",
  "latest": {
    "version": "0.2.0",
    "build": 111,
    "channel": "stable",
    "tag_name": "v0.2.0-b111",
    "name": "BeRead 0.2.0 (Build 111)",
    "body": "### English\n...",
    "published_at": "2026-12-07T12:00:00Z",
    "release_url": "https://github.com/elijah7x/beread/releases/tag/v0.2.0-b111",
    "prerelease": false,
    "assets": [
      {
        "name": "BeRead_0.2.0_aarch64.dmg",
        "platform": "macos",
        "arch": "aarch64",
        "size": 12582912,
        "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "download_url": "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_aarch64.dmg",
        "download_urls": [
          "https://github.com/elijah7x/beread/releases/download/v0.2.0-b111/BeRead_0.2.0_aarch64.dmg"
        ]
      }
    ]
  },
  "releases": []
}
```

  - **两阶段平滑迁移与客户端探测归并契约**：
    1. **双写发布与 v2 优先探测（Phase A — 过渡期）**：
       - **发布侧双写**：每次发布 Stable 构建（含同版本更高 `build` 重打包）时，`generate_update_feed.py` 在同一原子提交中同时生成 `updates-v2.json`（`schema_version: 2`，携带完整 `build` 与 `tag_name: "v<version>-b<build>"`）与供旧客户端兼容的 `updates.json`（`schema_version: 1`，指向同一最新构建产物）。
       - **客户端 v2 优先拉取**：新版客户端在每个静态源（GitHub Pages 主源与 `raw.githubusercontent.com` 镜像）**优先请求 `updates-v2.json`**；仅当该源返回 `HTTP 404`（即服务端尚未首次部署 `updates-v2.json`）时，才在该源受控回退请求 `updates.json`。严禁新版客户端在 `updates-v2.json` 已上线时只读 `updates.json`，否则会因 v1 默认 `build = 0` 而漏掉同营销版本的 `build` 热修升级。
       - **双 Schema 解析器**：新版客户端同时支持解析 `schema_version: 1` 与 `schema_version: 2`。读取回退的 `schema_version: 1` 时：`build` 若可从 `tag_name` / 下载 URL 的 `v<version>-b<build>` 段无歧义提取则采用该正整数，仅历史纯 `v<version>` Tag 回退为 `0`；`channel` 仅接受 `prerelease == false` 的 Stable 条目；遇到 `schema_version > 2` 或非正整数版本时返回 `UpdateErrorCode::FeedSchemaUnsupported`。
    2. **收口合并期（Phase B — 旧客户端退场后）**：待低于过渡版本的旧客户端淘汰后，`generate_update_feed.py` 可将 `updates.json` 直接升级为 `schema_version: 2`（与 `updates-v2.json` 同构并保留单数 `download_url` 冗余字段）；客户端保留 `updates-v2.json` → `updates.json` 探测链，实现零中断收口。

#### 1.3.2 动态源（GitHub Releases API）与双向对称校验

- **端点与分页**：`Preview` 与 `Beta` 版本**仅**通过 GitHub Releases API 拉取，分页参数从当前 `per_page=20` 提升至 **`per_page=50`**（`https://api.github.com/repos/elijah7x/beread/releases?per_page=50`），防止高频预发布或草稿占用前页导致有效版本被截断。
- **草稿硬性过滤**：任何 `draft == true` 的 Release 必须在解析第一阶段直接丢弃。
- **双向对称校验（Bidirectional Symmetry Validation）**：
  - 废除现行 `updater.rs` 中 `rel.prerelease || parsed_ver.is_prerelease()` 的宽松合并规则；
  - 强制验证 GitHub Release 的 `prerelease` 布尔位与规范版本号后缀**双向严格一致**：

| `release.prerelease` | 解析后的版本渠道 | 校验结果 | 处理方式 |
| :--- | :--- | :--- | :--- |
| `false` | `stable`（`X.Y.Z`） | **合法** | 进入候选池 |
| `false` | `preview` / `beta` | **对称校验失败** | 丢弃该 Release，记 `WARN` 审计日志 |
| `true` | `preview` / `beta` | **合法** | 进入候选池 |
| `true` | `stable`（无后缀 `X.Y.Z`） | **对称校验失败** | 丢弃该 Release，记 `WARN` 审计日志 |
| 任意 | 非规范后缀（`-rc`/`-alpha` 等） | **格式非法** | 丢弃该 Release，记 `DEBUG`/`WARN` 日志 |

- **Tag 解析、Build 号提取与一致性核对**：
  - GitHub Release 的 `tag_name` 按规范解析 `^v(?P<version>(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:preview|beta)\.[1-9]\d*)?)(?:-b(?P<build>[1-9]\d*))?$`：其中 `<version>` 参与上表双向对称校验，`<build>` 作为该 Release 的权威构建身份（同一 `<version>` 存在多次紧急重打包如 `v0.2.0-b104` 与 `v0.2.0-b105` 时，在 GitHub Releases 列表中自然并存且按 `(version, build)` 全序择优）；
  - Release 正文或伴随资产（如受控注释头 `<!-- beread-meta: {"build": 111} -->` 或 `release-meta.json`）若同时声明了 `build`，客户端必须核对其与 Tag 中的 `-b<build>` 完全一致，不一致则视为元数据损坏直接丢弃该 Release 并记录 `WARN`；仅无 `-b<build>` 的历史遗留 `v<version>` Tag 允许回退读取元数据或按 `build = 0` 兼容；
  - 进入暂存校验阶段后，客户端必须进一步核对安装包 `Info.plist` 中的 `CFBundleVersion` 与候选 `build` 一致（当 `candidate.build > 0` 时）。

#### 1.3.3 跨源归并、多地址回退与 Fail-Closed 冲突丢弃

当客户端同时从主静态源、镜像静态源与 GitHub Releases API 获取到多个匹配当前 `(platform, arch)` 的候选条目时（注：若某回退 v1 源因历史 Tag 未携带 `-b<build>` 而解析出 `build == 0`，且候选池中存在同营销 `version` 的显式 `build > 0` 候选，则仅在其 `(sha256, size)` 与最高 `(version, build > 0)` 候选完全一致时才将其下载地址并入该候选，若不一致且该 v1 源并非历史旧 Tag 而是当前静态主清单，则同样按冲突处理；不同显式 `(version, build)` 如 `b104` 与 `b105` 属于不同构建实体，互不冲突，按 1.1.3 全序比较择优），针对指向同一个 `(version, build)` 键的多个源条目：

1. **一致性核对**：逐字段比对规范化后的 `sha256`（64 位小写十六进制）与 `size`（正整数字节数）；
2. **一致合并**：若所有源的 `(sha256, size)` 完全一致，将各源通过 HTTPS 白名单校验的下载地址去重合并为有序数组 **`downloadUrls[]`**（按响应延迟与源优先级排序）。下载阶段依次尝试 `downloadUrls[0]`, `downloadUrls[1]`, …，单源失败（网络超时/5xx）时自动切换下一个镜像地址；
3. **Fail-Closed 冲突丢弃**：若同一 `(version, build)` 在任意两个源之间出现 `sha256` 不一致或 `size` 不一致，**严禁择优猜测或静默采信单一源**。更新器必须：
   - 立即将整个 `(version, build)` 候选组**整组丢弃**；
   - 写入脱敏 `ERROR` 审计日志（记录冲突源标识、版本号、build、双方截断摘要前 8 位与字节数）；
   - 当冲突组为唯一或最高有效候选时，返回错误码 `UpdateErrorCode::MetadataConflict`，阻止任何下载与安装流程。

#### 1.3.4 GitHub 资产 `digest` 未就绪处理（`pendingDigest`）

GitHub Releases 在上传二进制资产后，API 返回的原生 `asset.digest`（格式 `sha256:<64-hex>`）存在短暂异步生成窗口。若满足以下全部条件：
- 发现符合当前渠道集合且 `candidate > current` 的最高候选版本；
- 该候选仅来自 GitHub Releases API（或静态源尚未覆盖该预发布）；
- 目标资产的 `asset.digest` 尚未生成（`null`/空）且不存在可信的同源伴随校验和文件（如 `SHA256SUMS`）；

此时客户端**严禁**丢弃该候选并误报 `UpdateCheckStatus::UpToDate`，也**严禁**降级为无 SHA-256 校验的裸下载，而必须返回专属检查状态：
- `checkStatus: "pendingDigest"`（`UpdateCheckStatus::PendingDigest`）
- `errorCode: "pendingDigest"`（`UpdateErrorCode::PendingDigest`）
- 保留目标版本预览信息（不含可执行自动安装的下载动作），并在 UI 提示「新版本正在完成完整性校验信息同步，请数分钟后重试」，同时允许后台按指数退避复检（如 60s → 180s → 600s，上限 3 次）。

---

### 1.4 升降级门禁、安全暂存与安装交接

#### 1.4.1 严禁自动降级门禁

自动检查与手动检查均执行统一的铁律判定：

$$\text{Eligible}(c) \iff (c > \text{current}) \land \big(c.\text{channel} \in \text{Allowed}(\text{user\_channel})\big)$$

- **绝不自动降级**：当用户当前运行 `0.2.0-beta.2 (build=102)` 并切换订阅渠道至 `stable`（当前最新 Stable 为 `0.1.9 (build=95)`）时，因为 `0.1.9 < 0.2.0-beta.2`，更新器返回 `UpToDate`（无更高版本可升），并在设置页展示清晰的状态说明：「当前运行的版本高于 Stable 渠道最新版本；后续将在更高版本的 Stable 发布时自动切换回正式版」。
- 若用户确需手动回退旧版，仅可通过显式外链前往 GitHub Release 页面手动下载安装，客户端不提供自动化降级通道。

#### 1.4.2 切往更稳定渠道时的即时取消、清理与复检

当用户执行渠道降级切换（`beta -> preview`、`beta -> stable` 或 `preview -> stable`）时，`set_update_channel` 命令必须按以下原子序执行：

1. **持久化新渠道**：原子更新 `updater_state.json` 中的 `updateChannel`；
2. **立即取消在途不兼容任务**：若当前存在下载/校验/暂存任务且其目标版本渠道不在 `Allowed(new_channel)` 内，立即触发 `CancellationToken::cancel()` 中止网络流与子进程，状态复位至 `Idle`（若曾触发前端错误提示，标记为 `UpdateErrorCode::CancelledByChannelSwitch` 而非失败告警）；
3. **清理不兼容缓存与暂存目录**：
   - 若 `staged_version` / `staged_build` 不属于 `Allowed(new_channel)`，立即删除对应的 `Updates/<version>-<build>/` 目录；
   - 清理 `Updates/` 下残留的 `.tmp-*` 与 `.stage-*` 目录；
   - 清空不兼容的 `persisted.cached_update`；
4. **立即复检**：广播最新快照后，立即发起一次非阻塞 `check_for_updates(false)`，将界面刷新为新渠道下的真实可用状态。

#### 1.4.3 安全暂存目录与 `install.complete` 原子标记

- **目录布局与权限**：
  - 根目录：`~/Library/Application Support/<BeRead|BeRead Dev>/Updates/`，强制目录权限 `0700`，创建与访问前均核验路径及父级目录非符号链接；
  - 临时解压校验目录：`Updates/.stage-<version>-<build>-<uuid>/`（权限 `0700`）；
  - 最终就绪暂存目录：**`Updates/<version>-<build>/`**（权限 `0700`，取代旧版仅按 `<version>` 命名的方案，避免同营销版本不同 `build` 相互覆盖）。
- **原子提交协议（`install.complete`）**：
  1. 下载流经 SHA-256 与字节数双校验后，解压 `.app` 至临时目录 `.stage-<version>-<build>-<uuid>/BeRead.app` 并立即删除临时 DMG/归档文件；
  2. 对临时目录内的 `BeRead.app` 完成全套 `Info.plist` + `codesign` + `TeamIdentifier` + `spctl` 校验；
  3. 写入原子完成标记文件 `.stage-<version>-<build>-<uuid>/install.complete`（权限 `0600`，`fsync` 后重命名），内容为 JSON 清单：
     ```json
     {
       "schemaVersion": 1,
       "version": "0.2.0",
       "build": 111,
       "channel": "stable",
       "sha256": "<64-hex>",
       "bundleId": "app.beread.desktop",
       "teamId": "<10-char-apple-team-id>",
       "stagedAt": "2026-12-07T12:05:00Z"
     }
     ```
  4. 将临时目录原子 `rename` 至 `Updates/<version>-<build>/`；
  5. **恢复与清理规则**：启动恢复与退出安装时，**仅**承认目录内同时存在 `BeRead.app` 且 `install.complete` 校验合法（版本、build、Bundle ID 匹配）的暂存目录；任何缺少 `install.complete` 的残缺目录视为中断半成品，在启动或下次检查时自动安全删除。

#### 1.4.4 外部系统命令显式超时与强制签名校验

**1. 外部系统命令显式超时矩阵**

Rust 端严禁无超时地 `.output().await` 调用外部系统二进制。必须封装统一执行器 `run_cmd_with_timeout()`（基于 `tokio::time::timeout` + `Command::kill_on_drop(true)`），超时立即终止子进程并返回 `UpdateErrorCode::CommandTimeout`：

| 外部命令 | 用途 | 显式超时上限 |
| :--- | :--- | :--- |
| `/usr/bin/hdiutil attach` | 无挂载点只读挂载 DMG | **30 s** |
| `/usr/bin/hdiutil detach` | 卸载 DMG（含 `-force` 回退） | **15 s** |
| `/usr/bin/ditto` | 保留扩展属性与签名复制 `.app` | **60 s** |
| `/usr/bin/plutil` | 读取 `Info.plist` JSON | **10 s** |
| `/usr/bin/codesign` | `--verify --deep --strict` 及 `-dv` 证书元数据读取 | **20 s** |
| `/usr/sbin/spctl` | `--assess --type execute -vv` Gatekeeper 公证评估 | **20 s** |

**2. 强制 Developer ID 与固定 Team ID 校验**

生产 Release 构建严禁依赖“仅当当前运行包具备 Developer ID 时才校验证书”的条件分支，防止被未签名或自签名包绕过。发布构建必须编译期注入官方固定 10 位 Apple Developer Team ID（常量 `EXPECTED_TEAM_ID`，CI 缺失时生产打包直接失败）：
- 候选 `BeRead.app` 必须同时满足：
  1. `Info.plist`：`CFBundleIdentifier == "app.beread.desktop"`、`CFBundleShortVersionString == candidate.version`、`CFBundleVersion == candidate.build`（当 `candidate.build > 0`）；
  2. `/usr/bin/codesign --verify --deep --strict` 退出码 `0`；
  3. `/usr/bin/codesign -dv --verbose=4` 中 `Authority` 链包含 `Developer ID Application:` 且 `TeamIdentifier == EXPECTED_TEAM_ID`；
  4. `/usr/sbin/spctl --assess --type execute -vv` 通过 macOS 公证/Gatekeeper 评估；
- 独立交接脚本在替换 `/Applications/BeRead.app` 前再次执行 `codesign --verify --deep --strict`、`TeamIdentifier == EXPECTED_TEAM_ID` 与 `spctl --assess`，防御暂存期至安装期之间的 TOCTOU 篡改。

#### 1.4.5 前后端强类型 `UpdateErrorCode` 契约

废弃前端通过正则表达式猜测后端报错文案的脆弱设计。后端在 `AppUpdateSnapshot`、`UpdateInstallProgressInfo` 与 `CommandError` 中输出强类型 `errorCode: UpdateErrorCode | null`（`serde(rename_all = "camelCase")`），前端按 `errorCode` 做确定性本地化文案映射（仅当兼容极端未知错误时回退兜底文案）：

| `UpdateErrorCode`（JSON `camelCase`） | 触发场景 | 用户侧建议动作 |
| :--- | :--- | :--- |
| `notAllowedInDev` | 本地开发构建（`app.beread.desktop.dev`）触发更新 | 提示开发版已禁用自动更新 |
| `networkUnavailable` | DNS、TLS、连接超时或所有源不可达 | 检查网络后重试 |
| `rateLimited` | GitHub API 返回 HTTP 429 / 403 限流 | 提示稍后再试并展示退避提示 |
| `feedSchemaUnsupported` | 静态 Feed `schema_version` 不受支持 | 前往发布页手动更新 |
| `metadataConflict` | 跨源同 `(version, build)` 的 `sha256` 或 `size` 冲突 | Fail-Closed 阻断，提示稍后重试或手动核验 |
| `pendingDigest` | GitHub Release 资产 `digest` 尚未生成 | 提示等待校验信息同步后重试 |
| `checksumMismatch` | 下载流字节数或 SHA-256 校验不通过 | 重试或手动下载 |
| `archiveExtractFailed` | DMG 挂载、`ditto` 或归档解压失败 | 重试或检查磁盘空间 |
| `bundleMetadataInvalid` | `Info.plist` Bundle ID / 版本 / Build 不匹配 | 阻断安装并提示手动下载 |
| `signatureInvalid` | `codesign --verify --deep --strict` 失败 | 阻断安装 |
| `teamIdMismatch` | `Authority` 非 Developer ID 或 `TeamIdentifier` 不匹配固定值 | 阻断安装 |
| `gatekeeperRejected` | `spctl --assess` 公证评估未通过 | 阻断安装 |
| `commandTimeout` | 外部系统命令执行超过显式超时上限 | 清理临时状态并允许重试 |
| `targetNotWritable` | `/Applications` 或当前应用目录无写权限 | 移至「应用程序」目录或授权后重试 |
| `appTranslocated` | 运行在 `/AppTranslocation/` 或只读 `/Volumes/` 映像内 | 拖入「应用程序」文件夹后重启 |
| `cacheWriteFailed` | `Updates/` 目录权限异常、软链拒绝或磁盘空间不足 | 检查权限/空间后重试 |
| `blockedByUnsavedEdits` | 存在未保存的 Markdown 或 HTML 块编辑 | 保存文档后再更新 |
| `blockedByActiveAgent` | AI 侧边栏存在进行中的流式 Turn | 等待 AI 完成后再更新 |
| `cancelledByChannelSwitch` | 切往更稳定渠道自动取消在途下载 | 信息态提示，不显示错误红框 |
| `handoffTimeout` | 退出等待超时或 25s 重启存活看门狗超时 | 已自动回滚，提示查看日志或手动下载 |
| `rollbackOccurred` | 替换应用或重启失败并已恢复原版本 | 提示已恢复原版，建议检查诊断日志 |
| `unknown` | 未归类的底层异常 | 通用重试提示 + 复制诊断摘要入口 |

#### 1.4.6 退出安装关机抑制与 25s 重启交接看门狗

**1. 退出安装关机抑制（Shutdown / Logout Inhibition）**
- 静默退出安装（`install_staged_on_quit`，`RELAUNCH=0`）仅允许在**用户正常主动退出应用**时触发；
- 满足以下任一条件时必须**抑制**退出安装，保留已验证的暂存目录供下次运行使用：
  1. 检测到 macOS 系统关机、重启或用户注销信号（监听 `NSWorkspaceWillPowerOffNotification` 并设置原子标志 `system_powering_off`）；
  2. 应用已存在未保存编辑（`has_unsaved_edits`）或进行中的 AI Agent Turn（`has_active_agent_turn`）；
  3. 已经由“立即重启更新”启动过前台交接脚本（`handoff_launched == true`）；
  4. 当前应用不处于可写标准路径或 `auto_update_enabled == false`；
  5. 暂存目录缺少合法 `install.complete` 或当前版本不低于暂存版本。

**2. 25 秒重启交接看门狗（25s Relaunch Handoff Watchdog）**
- 当用户点击“立即重启更新”（`RELAUNCH=1`）时：
  1. **客户端退出侧**：Rust 后端记录 `pending_relaunch_version` 与 `pending_relaunch_build`，拉起 `setsid()` 分离的交接脚本，随即调用 `app.exit(0)`；同时在主进程侧挂起一个 25 秒保险看门狗（若退出流程被意外弹窗/未释放锁卡死超过 25s，自动复位 `handoff_launched` 并向前端上报 `UpdateErrorCode::HandoffTimeout`）；
  2. **交接脚本替换侧**：
     - 等待原进程退出（上限 60s）→ 复验 `codesign` / 固定 `EXPECTED_TEAM_ID` / `spctl` → `ditto` 复制到同目录唯一临时路径 `INCOMING_APP` → `mv "$TARGET_APP" "$BACKUP_APP"` → `mv "$INCOMING_APP" "$TARGET_APP"` → 清除隔离属性 `com.apple.quarantine`；
     - **延迟删除备份**：此时**暂不删除** `BACKUP_APP`，先执行 `/usr/bin/open -n "$TARGET_APP"` 拉起新版；
     - **25 秒存活看门狗**：脚本启动 25 秒轮询循环（每 0.5s 检查一次，共 50 次），验证新版进程已实际启动并保持存活（检测新进程 PID 存活且未立即崩溃，或新进程启动后清除了 `pending_relaunch` 握手文件并写入存活确认）：
       - **看门狗通过**：安全删除 `BACKUP_APP`、清理 `STAGE_DIR` 与 `LAST_ERROR_FILE`，记录成功日志并退出 `0`；
       - **25s 内未拉起或拉起后闪退（看门狗超时）**：立即触发自动回滚——移除故障的 `TARGET_APP`，将 `BACKUP_APP` 原子 `mv` 回 `TARGET_APP`，写入结构化错误原因（`handoffTimeout` / `rollbackOccurred`）至 `last_install_error.txt`，再尝试 `/usr/bin/open -n "$TARGET_APP"` 恢复旧版并告知用户。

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
| 3 | **唯一构建 Tag 与 Build 单调性** | 唯一构建 Tag `v<version>-b<build>` 尚不存在；目标 `build` 为正整数且**严格大于**所有历史 Tag 中的最高 `build`；若历史已存在同 `<version>` 的 Tag（`v<version>` 或 `v<version>-b<prev>`），必须显式传入 `--repackage` 授权同版本重打包且满足 `build > prev`；与 `Info.plist` `CFBundleVersion` 完全一致 | 阻断发布 |
| 4 | **双语 CHANGELOG 非空校验** | `CHANGELOG.md` 存在 `## <version> - YYYY-MM-DD`（或同版本重打包节 `## <version> (build <build>) - YYYY-MM-DD`）；同时存在非空的 `### English` 与 `### 简体中文`；两区均仅使用固定三分类标题且至少含 1 条有效条目 | 阻断发布 |
| 5 | **产物完整性与签名校验** | 打包产出 `.dmg` / `.app` 实测 SHA-256 与字节数与发布清单一致；`Info.plist` 的 `CFBundleIdentifier` / `CFBundleShortVersionString` / `CFBundleVersion` 匹配；`codesign --verify --deep --strict`、固定 `EXPECTED_TEAM_ID` 与 `spctl --assess` 全部通过 | 阻断发布 |
| 6 | **源职责与对称校验** | 仅当 `channel == stable` 时允许更新静态 `updates-v2.json`（`schema_version: 2`）与过渡期兼容 `updates.json`（`schema_version: 1`）；GitHub Release Tag 为 `v<version>-b<build>` 且 `prerelease` 布尔位与版本后缀完全对称 | 阻断发布 |

---

## 第二部分：日志与诊断规范

### 2.1 目录隔离与文件安全

#### 2.1.1 标准落盘路径

| 环境 | macOS 标准日志目录 | 非 macOS 平台回退目录 | 核心文件 |
| :--- | :--- | :--- | :--- |
| **生产三渠道**（Stable / Preview / Beta） | `~/Library/Logs/BeRead/` | `$HOME/.local/share/BeRead/logs/` | `beread-current.log`、`beread-<UTC>.log`、`beread-updater.log` |
| **本地开发构建**（`debug_assertions` / Dev） | `~/Library/Logs/BeRead Dev/` | `$HOME/.local/share/BeRead Dev/logs/` | `beread-current.log`、`beread-<UTC>.log`、`beread-updater.log` |

- 配置文件 `logging.json` 继续存放在对应的应用支持目录（`~/Library/Application Support/<BeRead|BeRead Dev>/logging.json`），与日志目录保持同等隔离与安全权限。

#### 2.1.2 权限与符号链接防御

- **目录权限**：日志目录及其应用私有父目录强制设置为 **`0700`**（仅当前用户可读写遍历）；
- **文件权限**：所有日志文件（含活跃日志、轮转日志、`beread-updater.log`）及 `logging.json` 强制设置为 **`0600`**（仅当前用户可读写）；
- **`O_NOFOLLOW` 拒绝符号链接**：
  - Rust 打开、写入、轮转、读取或删除任何日志/配置文件前，必须校验 `symlink_metadata` 非符号链接，并在 Unix 平台 `OpenOptionsExt::custom_flags(libc::O_NOFOLLOW)` 强制拒绝跟随符号链接；
  - 若检测到日志目录本身被替换为符号链接，直接拒绝写入并向上返回 `UNSAFE_LOG_PATH`，防止本地权限提升或任意文件覆写攻击。

#### 2.1.3 统一纳管更新器日志 `beread-updater.log`

- **废弃旧路径**：淘汰当前 `src-tauri/src/updater.rs` 中将交接安装脚本日志无上限追加至 `~/Library/Application Support/<BeRead|BeRead Dev>/Updates/install.log` 的做法；
- **统一纳管方案**：
  - 独立交接脚本输出统一写入标准日志目录下的 **`~/Library/Logs/<BeRead|BeRead Dev>/beread-updater.log`**；
  - 启动交接脚本前由 Rust 侧按 `0700`/`0600` + `O_NOFOLLOW` 安全初始化该文件，脚本内首行执行 `umask 077` 且先校验 `[ ! -L "$LOG_FILE" ]` 再追加；
  - `beread-updater.log` 纳入 `logging.rs` 的统一配额与生命周期管理：应用启动后台维护及日志写入前检查其大小，超过单文件上限 `2 MiB` 时按相同机制轮转至 `beread-updater-<UTC>.log`，计入总配额 `10 MiB` 与 `30` 天清理窗口，且在诊断设置页与 `clear_old_logs` 中统一可见与可清理。

---

### 2.2 写前统一脱敏红线（Pre-Write Redaction）

#### 2.2.1 架构铁律：落盘前脱敏（Pre-Write），而非仅导出时脱敏

任何日志信息在写入磁盘文件（`beread-current.log`、`beread-updater.log`）或镜像至系统日志之前，**必须**经过唯一的写前脱敏管线 `redact_log_message()`：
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

#### 2.3.2 有界轮转与保留配额

将日志磁盘占用收敛为紧凑、可预测的有界模型（取代当前 `5 MiB / 10 份 / 20 MiB` 的宽松配置）：

| 参数 | 规范值 | 说明 |
| :--- | :--- | :--- |
| **单文件上限** | **`2 MiB`**（`2 * 1024 * 1024` B） | 写入新行前预判超过 `2 MiB` 即原子重命名轮转为 `beread-<YYYY-MM-DDTHH-MM-SSZ>.log`（同秒冲突加 `-N` 后缀） |
| **最多轮转份数** | **`5` 份** | 历史轮转文件超过 5 份时，按修改时间从旧到新裁剪 |
| **目录总配额上限** | **`10 MiB`**（`10 * 1024 * 1024` B） | 统计范围覆盖整个日志目录（活跃日志 + 历史轮转日志 + `beread-updater.log` 及其轮转文件） |
| **最长保留周期** | **`30` 天**（`2,592,000` s） | 超过 30 天的历史轮转文件自动清理；绝不删除当前活跃日志与任何符号链接 |

#### 2.3.3 有界异步无阻塞写入架构

```mermaid
flowchart LR
    Callers["Rust 模块 / Tauri IPC / 前端桥接"] --> Filter["无锁级别过滤<br/>(level <= max_level)"]
    Filter --> Enqueue["有界 MPSC 队列 try_send<br/>(容量 2048 条, 零阻塞)"]
    Enqueue -- "队列满" --> Drop["按级别背压丢弃 (优先 trace/debug)<br/>原子递增 dropped_count"]
    Enqueue --> Worker["专用后台写线程 beread-log-writer"]
    Worker --> Redact["写前脱敏 redact_log_message()"]
    Redact --> Format["拼装结构化追踪头"]
    Format --> Write["BufWriter 写入 + 2 MiB 轮转 + 10 MiB/30d 裁剪"]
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

所有写入 `beread-current.log` 的日志行必须严格遵守以下结构化单行格式：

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
Log Storage: total=412890 bytes (3 files, quota=10 MiB), cleanable=184320 bytes (2 files)
Updater Log: ~/Library/Logs/BeRead/beread-updater.log (4096 bytes)

--- Recent Logs (last 80) ---
<最近 80 条已脱敏日志，包含追踪头>

--- Last Updater Handoff (last 20) ---
<若 beread-updater.log 存在，附带最近 20 条已脱敏交接记录>
```

---

## 第三部分：基于 BeRead 现有代码的分阶段实施 Checklist

本清单按依赖顺序将上述规范拆解到 BeRead 现有源码模块，供后续分 PR 渐进落地与逐项核验。

### Phase 1：版本双字段、Bundle ID 隔离与发布预检工具链

- [ ] **`scripts/set_version.py`**
  - [ ] 收紧 `SEMVER_RE` 至 1.1.1 发布侧严格正则（拒绝 `-alpha`/`-rc`/`+metadata`/`v` 前缀/前导零/`N=0`）
  - [ ] 新增 `--build <int>` 参数与 `build` 字段读写同步（写入 `src-tauri/tauri.conf.json` 的 `bundle.macOS` / `CFBundleVersion` 源及 Rust 构建元数据源）
  - [ ] 扩展 `--check` 门禁：清洁工作树检查、三文件版本与 `build` 一致性、唯一构建 Tag `v<version>-b<build>` 未占用校验（同版本重打包需显式 `--repackage`）、历史 Git Tag 最高 `build` 严格单调性校验、双语 `CHANGELOG.md`（`### English` + `### 简体中文` + 固定三分类）非空校验
- [ ] **`scripts/generate_update_feed.py`**
  - [ ] 强制仅允许生成 `Stable` 版本静态 Feed（传入预发布版本直接报错退出）
  - [ ] 升级支持输出 `updates-v2.json`（`schema_version: 2`，包含 `format: "beread-v2"`、`channel: "stable"`、`build`、`tag_name: "v<version>-b<build>"`、`assets[].download_urls[]` 并保留 `download_url` 兼容字段），并在过渡期同步产出兼容旧客户端的 `updates.json`（`schema_version: 1`）
  - [ ] 增加 `--check` 校验模式，核对产物实测 SHA-256、字节数与 `Info.plist` 元数据一致性
- [ ] **`src-tauri/tauri.conf.json` 与构建配置**
  - [ ] 配置本地开发构建使用独立 Bundle ID `app.beread.desktop.dev`（例如通过 `tauri.dev.conf.json` 或 dev 覆写配置），与生产 `app.beread.desktop` 严格隔离
  - [ ] 配置生产打包强制注入 `CFBundleVersion`（来自 `build`）与固定 `EXPECTED_TEAM_ID` 编译期校验
- [ ] **`CHANGELOG.md`**
  - [ ] 后续所有版本节按 `### English` + `### 简体中文` 及固定三分类（`New features / Refinements / Bug fixes` 对应 `新功能 / 优化改进 / 问题修复`）撰写

### Phase 2：Rust 日志系统重构与写前脱敏（`src-tauri/src/logging.rs` & `lib.rs`）

- [ ] **`src-tauri/src/logging.rs`**
  - [ ] 调整轮转与配额常量：`MAX_LOG_FILE_BYTES = 2 * 1024 * 1024`、`MAX_ROTATED_FILES = 5`、`MAX_TOTAL_LOG_BYTES = 10 * 1024 * 1024`、`MAX_LOG_AGE_SECS = 30 * 24 * 3600`
  - [ ] 扩展 `parse_configurable_level()` 支持完整五级（补齐 `trace`）并记录生效来源（`env` / `config` / `default`）
  - [ ] 实现统一写前脱敏器 `redact_log_message()`（覆盖 `Authorization`/`Bearer`/`Cookie`、JSON/KV 敏感键、JWT、常见密钥前缀、邮箱、`$HOME` 及通用主目录绝对路径）
  - [ ] 将 `BeReadLogger` 同步 `Mutex<LogWriter>` 改造为有界 MPSC 异步写队列（容量 `2048`）+ 专用后台线程 `beread-log-writer` + 背压丢弃计数 `dropped_count` + 退出前 `flush_and_shutdown()`
  - [ ] 生成进程级 `session_id`（8 位随机 hex）并支持动态更新 `channel` 与读取 `build`，落盘统一采用 `ISO8601Z [LEVEL] [ch=<channel> b=<build> sid=<sessionId>] [target] message`（及可选 `tid=<traceId>`）
  - [ ] 更新 `parse_log_line()` 兼容新旧两种日志行格式，在 `LogEntry` 中可选暴露 `channel` / `build` / `sessionId` / `traceId`
  - [ ] 统一纳管 `beread-updater.log`（`0700`/`0600`/`O_NOFOLLOW`、轮转、配额统计与 `clear_old_logs` 清理）
  - [ ] 补齐 macOS `os_log` 关键事件镜像（强制动态参数使用 `%{private}s`）
  - [ ] 扩展 `log_frontend_event` 接受可选 `trace_id: Option<String>`，并在入口执行写前脱敏
  - [ ] 扩展 `build_diagnostics_summary` 输出 `build`、Bundle ID、`channel`、`sessionId`、脱敏状态、队列丢弃计数及 `beread-updater.log` 尾部摘要
- [ ] **`src-tauri/src/lib.rs`**
  - [ ] 在 `RunEvent::Exit` 中先完成 `updater::install_staged_on_quit` 决策，再调用 `log_state.flush_and_shutdown()` 限时刷盘
  - [ ] 注册新增的渠道切换等 Tauri IPC 命令，并在应用退出时监听 macOS `NSWorkspaceWillPowerOffNotification` 写入关机抑制标记

### Phase 3：Rust 多渠道更新引擎与安全交接升级（`src-tauri/src/updater.rs`）

- [ ] **版本与模型升级**
  - [ ] 重构 `AppVersion` / 新增 `ReleaseVersion`（含 `build: u64` 与 `channel: UpdateChannel`），实现 1.1.3 全序比较及 1.1.4 历史 2/4 段宽容解析
  - [ ] 新增 `UpdateChannel`（`Stable` / `Preview` / `Beta`）及累积匹配方法 `includes(&self, candidate: UpdateChannel) -> bool`，持久化于 `PersistedUpdaterState`；移除请求头/URL 中的任何渠道外发可能
  - [ ] 新增 `UpdateCheckStatus::PendingDigest` 与强类型 `UpdateErrorCode` 枚举，并在 `AppUpdateSnapshot`、`UpdateInstallProgressInfo`、`AvailableUpdateInfo` 中新增 `currentBuild`、`channel`、`build`、`downloadUrls`、`errorCode` 字段
  - [ ] 确认开发构建（`app.beread.desktop.dev`）默认 `allows_app_updates = false`
- [ ] **双源协同与对称校验**
  - [ ] 静态源 `fetch_static_feeds` 在主源与镜像优先探测 `updates-v2.json`（仅 `HTTP 404` 时回退 `updates.json`），兼容解析 `schema_version: 2` 与回退 `schema_version: 1`（支持从 `v<version>-b<build>` 提取 `build`），严格拒收静态源中的非 Stable 条目
  - [ ] GitHub Releases API 端点升级为 `per_page=50`，过滤 `draft == true`，按 `v<version>-b<build>`（及历史 `v<version>` 兼容）解析版本与构建身份，实现 `prerelease` 布尔位与版本后缀的**双向对称校验**
  - [ ] 实现跨源同 `(version, build)` 候选归并：`sha256` 与 `size` 一致则合并去重 `downloadUrls[]` 顺序回退下载；不一致则 **Fail-Closed 整组丢弃**并返回 `UpdateErrorCode::MetadataConflict`
  - [ ] 实现 `PendingDigest` 分支：最高有效候选缺少可信 SHA-256 摘要时返回 `PendingDigest` 而非误报 `UpToDate`
- [ ] **渠道切换、安全暂存与交接加固**
  - [ ] 新增 `set_update_channel` 命令：切往更稳定渠道时通过 `CancellationToken` 立即取消不兼容下载、清理不兼容暂存目录与缓存、立即触发复检；全程严禁自动降级
  - [ ] 升级暂存目录为 `0700` 权限的 `Updates/<version>-<build>/` + 原子写入 `install.complete` 清单文件
  - [ ] 为 `hdiutil`、`ditto`、`plutil`、`codesign`、`spctl` 统一套用显式超时封装器（`kill_on_drop(true)`），生产构建强制校验 `Developer ID Application` + 编译期固定 `EXPECTED_TEAM_ID` + `CFBundleVersion` + `spctl`
  - [ ] 交接安装脚本日志迁移至 `~/Library/Logs/<BeRead|BeRead Dev>/beread-updater.log`（`umask 077` + 拒软链）
  - [ ] 补齐 `install_staged_on_quit` 的系统关机抑制逻辑（检测 `NSWorkspaceWillPowerOffNotification`）与 `RELAUNCH=1` 交接脚本的 **25s 重启存活看门狗 + 延迟删备份自动回滚机制**

### Phase 4：前端状态、工具与设置页面改造

- [ ] **`src/types.ts` & `src/services/bridge.ts`**
  - [ ] 对齐后端新增字段与类型：`UpdateChannel`、`UpdateErrorCode`、`UpdateCheckStatus`（新增 `'pendingDigest'`）、`LogLevel`（补齐 `'trace'`）、`currentBuild`、`downloadUrls`、`traceId`
  - [ ] 新增 `setUpdateChannel(channel)` IPC 封装，更新 `logFrontendEvent(level, target, message, traceId?)`
- [ ] **`src/services/logger.ts` & `src/stores/appMetaStore.ts`**
  - [ ] `logger.ts` 补齐 `trace` 级别、可选 `traceId` 与轻度前置敏感清洗
  - [ ] `appMetaStore.ts` 在 `initAppMeta()` 冷启动阶段即刻调用 `getLogInfo()` 同步 `setCachedFrontendLogLevel()`，消除冷启动日志级别漂移
  - [ ] `appMetaStore.ts` 新增 `setUpdateChannel()` Action 及渠道切换状态更新
- [ ] **`src/utils/updateError.ts` & `src/utils/releaseNotes.ts`**
  - [ ] `updateError.ts` 改为优先基于强类型 `UpdateErrorCode` 查表映射用户提示文案，逐步淘汰脆弱正则匹配
  - [ ] `releaseNotes.ts` 在 `IMPROVEMENTS_HEADING_RE` 补充 `refinements?`，确保严格识别 `#### Refinements` 与双语结构
- [ ] **`src/components/VersionSettingsTab.tsx`**
  - [ ] 展示规范版本号与构建号（`vX.Y.Z (build N)`）及开发版禁更标识
  - [ ] 增加更新渠道选择器（`Stable` / `Preview` / `Beta`），切往更稳定渠道且当前版本更高时展示“无自动降级、待高版本自动收敛”提示
  - [ ] 适配 `pendingDigest` 检查态与强类型 `UpdateErrorCode` 提示卡片
- [ ] **`src/components/DiagnosticsSettingsTab.tsx`**
  - [ ] 日志级别选择器与过滤器补齐 `TRACE` 级别，展示当前 `sessionId`、脱敏开启状态及 `beread-updater.log` 存储占用
  - [ ] 支持按 `tid=` / 追踪头信息筛选与浏览新格式日志，更新「复制诊断摘要」预览说明

### Phase 5：自动化测试与验收矩阵

- [ ] **Rust 单元测试**（`src-tauri/src/updater.rs` & `logging.rs`）：
  - [ ] 版本严格校验、2/4 段宽容解析、`beta < preview < stable` 及 `build` 全序排序矩阵
  - [ ] 静态源拒收预发布、GitHub Releases 双向对称校验、跨源 `sha256`/`size` 冲突 Fail-Closed 整组丢弃、`pendingDigest` 状态输出
  - [ ] 渠道切往更稳定时的下载取消、暂存清理与禁止自动降级断言
  - [ ] 写前脱敏器全规则覆盖（Auth/Bearer/Cookie/KV/JWT/密钥前缀/邮箱/主目录路径）及 Never-Log 回归用例
  - [ ] `2 MiB` 轮转、`5` 份上限、`10 MiB` 总配额、`O_NOFOLLOW` 拒软链与有界异步队列背压丢弃统计
- [ ] **前端单元测试**（`src/utils/updateError.test.ts`、`src/utils/releaseNotes.test.ts`、`src/components/SettingsView.test.tsx`）：
  - [ ] `UpdateErrorCode` 全量映射覆盖、`### English` + `### 简体中文` + `#### Refinements` 解析覆盖、`initAppMeta()` 冷启动日志级别同步验证
- [ ] **Python 脚本测试**（`scripts/set_version.py` & `scripts/generate_update_feed.py`）：
  - [ ] `--check` 门禁正反用例（非规范后缀、前导零、`build` 倒退、缺双语节、预发布写入静态 Feed 均须拦截）
