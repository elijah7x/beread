# 渐进式本地优先同步设计（Progressive Local-First Sync）

> **关联文档**：[ARCHITECTURE.md](../ARCHITECTURE.md)  
> **核心铁律**：**本地文件夹中的纯 `.md` 与静态资源文件永远是唯一真实来源（Single Source of Truth）。** 同步层只是围绕纯文本文件工作的传输与版本机制，绝不允许引入专有二进制数据库格式，确保 Claude Code (CLI)、Codex (CLI)、Agy (CLI)、pi (CLI)、DSH (CLI)、Tivano 及任何外部脚本随时可直接读写 Vault。

---

## 1. 演进路线总览

| 阶段 | 同步方案 | 目标场景与核心诉求 | 本地文件形态 |
| :--- | :--- | :--- | :--- |
| **V1** | **iCloud Drive 目录直连** | macOS（及未来 Apple 生态）零配置跨机同步 | 原生 `.md` 直存于 iCloud Drive 文件夹 |
| **V2** | **Rust 后台 Git 同步** | 开发者/团队协作、完整版本历史、多平台代码级同步 | 原生 `.md` + `.git/` 仓库 |
| **V3** | **S3 兼容对象存储同步（Protocol v1 / v2 已实现）** | 摆脱 iCloud 限速与平台锁定、面向 macOS 与未来 iOS 的跨端增量同步；支持**标准同步（Protocol v1，明文落桶）**与**端到端加密（Protocol v2，客户端零知识加密落桶）**可选双轨 | 本地始终为**明文 `.md` 与静态资源**（供 AI 直接读写且忘密零丢稿），云端采用无锁内容寻址 + 按设备清单（v1 明文 / v2 零知识密文） |

---

## 2. V1：iCloud Drive 目录直连与安全协调

用户只需把 Vault 建在 `~/Library/Mobile Documents/com~apple~CloudDocs/BeRead/` 下，即可获得 iCloud Drive 自动同步。但直接用常规 POSIX `std::fs` 读写 iCloud 目录在 macOS 上存在两大典型隐患：**占位符文件未下载** 与 **`bird` 守护进程并发覆盖**。

### 2.1 `NSFileCoordinator` 协同读写
- Rust 后端 `fs::coordinator` 通过 macOS Foundation FFI（`objc2` / `NSFileCoordinator`）包裹 iCloud 路径上的读取与写入请求（`coordinateReadingItemAtURL` / `coordinateWritingItemAtURL`）。
- 这样在写入发生时，`bird`（iCloud 同步守护进程）会等待文件协调锁释放后再执行上传，避免上传半截临时状态或引发静默覆盖。

### 2.2 `.icloud` 占位符（Evicted Files）识别与按需拉取
- 当 macOS 开启「优化 Mac 存储空间」时，未下载的云端文件在磁盘上表现为隐藏占位文件 `.<filename>.icloud`。
- `fs::vault` 扫描目录树时自动识别 `.* .icloud` 还原逻辑文件名并在侧边栏标为轻量「云端待下载」状态。
- 用户点击打开或 AI 需要读取时，Rust 调用 `NSFileManager::startDownloadingUbiquitousItemAtURL` 触发拉取并等待落盘完成，**绝不**把 `.icloud` 的 plist 二进制内容误当成 Markdown 正文解析。

### 2.3 去抖与外部冲突副本保护
- iCloud 网络同步回写通常伴随多次元数据变更，由 `watcher::debouncer`（180–250ms）收敛。
- 若远端设备修改同步到达时，前端状态机处于 `USER_DIRTY`（详见 [ARCHITECTURE.md](../ARCHITECTURE.md) 第 5 节）：
  1. 绝不覆盖当前编辑中的内存缓冲区。
  2. 将远端落盘版本或本地未保存版本自动备份为安全冲突副本：`<name>.conflict-<YYYYMMDD-HHMMSS>-<hostname>.md`。
  3. 界面顶部提示「检测到 iCloud 外部更新，已安全保留冲突副本」，提供块级对比合并按钮。

---

## 3. V2：Rust 后台 Git 同步

针对习惯 Git 工作流的用户，V2 在 `src-tauri/src/sync/git_sync.rs` 内嵌 Rust 原生 Git 引擎（基于 `git2` 或纯 Rust `gix` / `gitoxide`，无需强制依赖用户外部 shell 环境配置，但复用 `~/.ssh` / macOS Keychain 凭证）。

### 3.1 自动提交策略（Auto-Commit Policy）
- **空闲去抖提交**：用户手动编辑或外科手术回写停止 **60 秒**后，若工作区有变动，自动执行 `stage` + `commit`，提交信息格式：`chore(beread): auto-save <file-count> file(s)`。
- **AI Turn 边界提交**：每次 AI 侧边栏 Turn 完成且用户点击 Accept（或开启自动接受）后，单独生成一条语义更清晰的提交：`ai(<provider>): <turn-summary-or-first-prompt-line>`，天然形成「人类微调」与「AI 大改」分离的清晰 Git 历史。

### 3.2 Pull / Rebase 安全流程
后台定时（如每 5 分钟）及手动触发同步严格遵循以下安全状态机，避免拉取远端时直接炸毁本地未提交编辑：

```text
1. git fetch origin <branch>
2. 检查本地与远端分歧：
   ├─ 仅远端领先 & 本地无脏缓冲 -> fast-forward merge（通知 watcher 抑制，随后热重载打开的干净文档）
   ├─ 仅本地领先 -> push origin <branch>
   └─ 双方分歧 (Diverged):
        a. 暂停 watcher 重载闪烁（进入 SYNC_IN_PROGRESS）
        b. 将本地已落盘但未提交更改创建临时安全提交或 stash
        c. 执行 git rebase origin/<branch>
        d. 若 rebase 成功 -> 恢复临时态并 push
        e. 若 rebase 发生冲突 -> 见 3.3 视觉冲突降级处理
```

### 3.3 视觉冲突降级（Visual Conflict Fallback）
- 一旦 `rebase` 在某个 `.md` 命中冲突，**绝不**把包含 `<<<<<<< HEAD` / `=======` / `>>>>>>>` 的残缺文本直接丢进 HTML 块渲染器导致 DOM 解析崩溃。
- Git 引擎检测到冲突状态后：
  1. 保留标准 Git 冲突状态或解析出三方切片（Base / Ours / Theirs），在主画布呈现 BeRead 的**块级冲突解决视图**（针对 HTML 块直接渲染「我的版本卡片」vs「远端版本卡片」视觉对比）。
  2. 用户逐块点击 **「保留我的」/「采用远端」/「两者都留」** 后，写入干净 `.md` 并自动完成 `git rebase --continue` 与推送。

---

## 4. V3：S3 兼容对象存储同步（S3 Vault Sync Protocol v1 & v2）

V3 面向多设备跨平台同步（macOS 与未来 iOS），支持 Cloudflare R2、阿里云 OSS、腾讯云 COS、AWS S3、Backblaze B2 及任意自建 S3 兼容服务（如 MinIO / RustFS）。同步引擎与纯 Rust SigV4 传输层位于 `src-tauri/src/s3_sync.rs`，客户端零知识端到端加密原语位于 `src-tauri/src/s3_crypto.rs`，全程采用纯 Rust 实现而不引入云厂商重型 SDK。

### 4.1 关键设计原则
- **本地永远明文**：无论启用标准同步（v1）还是端到端加密（v2），Vault 目录下的所有 `.md` 与媒体资源始终以原生明文文件落盘，确保外部编辑器、CLI 与 AI Agent 无任何访问障碍，并在极端忘密场景下保持本地文稿零丢失。
- **无锁、无 `If-Match` 条件写依赖**：不同对象存储厂商对 `If-Match` / 条件写语义的支持参差不齐；v1 与 v2 协议均通过「不可变内容寻址 Blob + 按设备独立 Manifest」实现彻底无锁并发同步。
- **标准同步（v1）与端到端加密（v2）可选双轨**：
  - **标准同步（Protocol v1，明文落桶）**：经 HTTPS（或受控私网 HTTP）传输，存储桶内对象与清单按明文存储，便于云控制台直接浏览与外部流水线联动，同时向用户透明披露明文落桶属性，绝不虚假包装为端到端加密。
  - **端到端加密（Protocol v2，客户端零知识加密落桶）**：笔记内容、附件、目录路径、库名与设备清单在离开本机前全部于客户端 Rust 内存中完成认证加密与 Keyed 内容寻址混淆，对象存储服务端仅保存密文；依托双信封密钥层级与 `BRB2` 64 KiB 分块流式 AEAD，兼顾零知识隐私边界、`O(1)` 改密免重传与低延迟增量同步（完整技术规范见第 4.8 节）。
- **极简配置与自愈能力**：
  - **Smart Endpoint 归一化**：支持直接粘贴 32 位十六进制 Cloudflare Account ID 自动展开为 `https://<id>.r2.cloudflarestorage.com`；自动剥离从云控制台误复制的重复 `<bucket>.` 主机前缀或 `/<bucket>` 路径后缀；按域名自动推断厂商与 `region`（R2 默认 `auto`，OSS/COS/AWS/B2 自动提取区域）。
  - **自动自愈重试**：遇到 `403 RequestTimeTooSkewed`（或服务端 `Date` / `<ServerTime>` 偏差超过 240s）时自动计算时钟偏移并重试；遇到 `301` / `307` / `400` 区域或寻址风格不匹配（`x-amz-bucket-region` 或 `<Region>`）时，在 `auto` 模式下自动修正区域或切换 Path ↔ Virtual-Hosted 寻址并重试。
  - **自动唯一前缀与已有库连接确认**：每个本地 Vault 生成持久唯一 `vaultId`，前缀留空时自动派生 `beread/<vault-slug>-<short-vault-id>/`，确保不同设备或不同目录下的同名 Vault 绝不意外共用同一前缀；当用户手动指向或连接已存在同步数据的远端前缀时，要求显式确认（`EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED`）后才绑定并合并。

### 4.2 Bucket 对象布局（Protocol v1 标准模式基线）
所有对象统一存放在 `<prefix>` 下（保证以 `/` 结尾）：

```text
<prefix>
├── beread-vault.json                 # Vault 元信息（schemaVersion, vaultName, createdAtMs, updatedAtMs, lastWriterDeviceId）
├── blobs/
│   └── <2hex>/<sha256>               # 不可变内容寻址对象（携带准确 Content-Type；上传前 HEAD 去重，下载后强校验 SHA-256）
└── devices/
    └── <device_id>.json              # 每台设备独立拥有的状态清单（schemaVersion: 1）
```

单设备清单 `devices/<device_id>.json` 结构：

```json
{
  "schemaVersion": 1,
  "deviceId": "550e8400-e29b-41d4-a716-446655440000",
  "deviceName": "Workstation",
  "platform": "macos",
  "updatedAtMs": 1765180000000,
  "entries": {
    "notes/q3-report.md": {
      "sha256": "b7f9...e2",
      "size": 18432,
      "modifiedMs": 1765179995000,
      "deleted": false,
      "revMs": 1765180000000,
      "writerDeviceId": "550e8400-e29b-41d4-a716-446655440000",
      "clock": {
        "550e8400-e29b-41d4-a716-446655440000": 3
      }
    }
  }
}
```

### 4.3 ETag 缓存读取、高速传输与零 PUT 空闲优化
1. **进程级持久 Keep-Alive 连接池与瞬断自愈**：全局复用单例 `OnceLock<reqwest::Client>`（启用 `rustls-tls`、`tcp_nodelay(true)`、`pool_idle_timeout = 90s`、`pool_max_idle_per_host = 16`），跨次同步复用已预热的 TLS 连接，消除重复冷握手；`S3Client` 通过 `Arc` 共享可变区域/寻址风格/时钟偏移状态，支持廉价克隆并在 `send_signed()` 中对连接断开、超时、请求及响应体瞬时传输错误执行 150ms / 300ms 退避重试（最多 3 次）。
2. **ETag 缓存清单与 8 路有界并发传输（`MAX_CONCURRENT_TRANSFERS = 8`）**：
   - 同步开始时执行 `ListObjectsV2` 列出 `<prefix>devices/`（支持 `ContinuationToken` 全量分页），仅对 **ETag 发生变化** 的远端设备清单通过 `Arc<tokio::sync::Semaphore>` 并发拉取（上限 8 路），其余直接复用本地缓存于 `<app_support_dir>/s3-sync/state/<vault_hash>.json` 的清单；若任何远端设备清单损坏、在同步期间丢失或使用不受支持的 `schemaVersion`，立即失败中止（Fail-Closed），绝不基于不完整远端视图删除本地文件。
   - 进入本地落盘阶段前，先对所有需要拉取的远端 Blob 按 SHA-256 去重并执行 8 路并发下载与强校验（相同内容的多路径仅下载一次），确保逐路径 TOCTOU 复核 + 快照备份 + 原子写盘保持完全同步、零 `.await` 窗口；所有待推送的新增/修改 Blob 同样在发布 `devices/<device_id>.json` 前完成去重与 8 路并发批量上传。
3. **小文件直传快路径（`<= 64 KiB` Direct-PUT）与单笔记 3 RTT 推送**：对于 `<= 64 KiB`（`DIRECT_PUT_MAX_BYTES = 65_536`）且不在已知远端集合中的不可变内容寻址 Blob，跳过前置 `HEAD` 往返直接 `PUT`；超过 64 KiB 的大体积图片/附件继续保留 `HEAD`-before-`PUT` 去重以节省带宽。当本地状态已绑定远端 `vaultId` 且已发布过设备清单时，跳过每次发布前的 `HEAD <prefix>beread-vault.json` 校验，使单篇常规笔记增量推送仅需 **3 次 HTTP 请求**（1 次 `ListObjectsV2` + 1 次 Blob `PUT` + 1 次设备清单 `PUT`，0 次 `HEAD`）。
4. **本地 `(size, modifiedMs) -> sha256` Stat 缓存（2 秒 Racily-Clean 防护）**：`LocalSyncState` 持久化每个已追踪文件的 `statCache`；扫描本地 Vault 时若文件 `(size, modifiedMs)` 命中缓存、SHA-256 合法且 `scan_started_ms - modifiedMs >= 2000ms`（2 秒 racily-clean 护栏，防止同秒内修改漏检），直接复用缓存摘要而不读取文件内容；每次远端下载或冲突副本落盘后立即回写新文件的 `(size, modifiedMs, sha256)`，确保下一次同步直接命中缓存。
5. **因果前沿归并与零 PUT 空闲优化（Zero-PUT Idle / Pure-Pull）**：将所有设备清单按条目级版本向量（`clock: Record<deviceId, counter>`）归并出因果前沿（Maximal Causal Frontier），严格被支配的旧版本直接淘汰，互不支配的并发分歧版本全部保留进入冲突裁决；若本次同步无本地新增/修改/删除/冲突且本机已发布过清单，则**不执行任何 `PUT`**；已删除条目的墓碑（tombstone）保留 **90 天**以防止离线设备复活已删文件。

### 4.4 三方合并与冲突零丢失安全机制
针对每个通过安全校验的 POSIX 相对路径，对比 `Base`（上次同步基线）、`LocalDisk`（当前磁盘扫描）与 `MergedRemote`（归并远端）：

1. **Local == Remote**：已同步，零传输。
2. **仅 Remote 变化（Remote 因果支配 Base 且无并发兄弟，Local == Base）**：
   - **远端删除**：删除前同步执行 TOCTOU 复核，确认磁盘文件在同步期间未被用户新编辑（若已被编辑则转为「修改胜于删除」并上传）；在删除前先将原文件完整备份至 Vault 之外的应用数据目录 `<app_support_dir>/s3-sync-snapshots/<vault_hash_16>/s3-sync-<timestamp>-<id>/<rel_path>`（macOS 正式版位于 `~/Library/Application Support/BeRead/s3-sync-snapshots/`，开发构建为 `BeRead Dev`，避免明文恢复副本落入 Vault 或 Git 工作区），随后移除文件并清理变空的父级子目录。
   - **远端新增/更新**：先完成网络下载与 **SHA-256 强制校验**，再在无异步间隔的同步阶段复核本地文件当前字节；若本地存在旧版本，先写入上述 `<app_support_dir>/s3-sync-snapshots/<vault_hash_16>/s3-sync-<timestamp>-<id>/<rel_path>` 可恢复快照再通过 `atomic_write_bytes` 原子替换；若检测到同步等待期间用户又产生了新编辑，立即保留最新本地编辑与远端版本为旁路冲突副本。
   - **如何定位对应 Vault 的恢复快照**：`<vault_hash_16>` 为该 Vault 规范化绝对路径（`canonicalize` 后字符串）的 SHA-256 十六进制小写前 16 位，可通过 `printf '%s' '/path/to/vault' | shasum -a 256 | cut -c1-16` 计算，或直接对照 `<app_support_dir>/s3-sync/state/<vault_hash>.json` 文件名的前 16 位定位对应子目录；快照按最多 20 次会话、7 天与 100 MiB 上限自动轮转清理。
3. **仅 Local 变化（Remote == Base）**：
   - **本地新增/更新**：先 `HEAD` / `PUT` 缺失的 `blobs/<2hex>/<sha256>`，确认所有内容块就绪后才发布更新后的 `devices/<device_id>.json`。
   - **本地删除**：写入更高 `revMs` 的删除墓碑。
4. **双方并发分歧（Local != Base && Remote != Base && Local != Remote）**：
   - **Modify 永远胜于 Delete**：一端修改、另一端删除时，始终保留有内容的一端并推进 `revMs`。
   - **Modify vs Modify 绝不写入冲突标记**：绝不向 Markdown 或嵌入式 HTML 块注入 `<<<<<<<` / `=======` / `>>>>>>>`；按 `(revMs, writerDeviceId)` 较高者写入原路径 `<name>.<ext>`，另一版本以 `<stem>.conflict-<YYYYMMDD-HHMMSS>-<shortDevice>.<ext>` 旁路落盘，并将两个版本的 Blob 同时上传，确保**零字节丢失**。
5. **扫描完整性、路径与并发安全**：
   - 本地扫描采用 Fail-Closed 策略：遇到目录或已追踪文件的权限/I/O 读取错误时立即中止同步，绝不把暂时不可读文件误判为本地删除；超出 256 MiB 上限的文件、符号链接及 macOS iCloud 逐出占位符（`.*.icloud`）记入跳过集并保留原基线，不触发远端删除或覆盖。
   - 严格跳过 `.git`、`.beread`、`node_modules`、`target`、`.Trash`、所有 dotfile、`*.icloud` 占位符与符号链接，并拒绝任何包含 `..`、前导 `/`、`\`、NUL 控制字符或排除段的远端路径。
   - `S3SyncManager` 为每个 Vault 维护独立异步互斥锁，串行化同一 Vault 的并发同步请求。

### 4.5 面向未来 iOS 端的按需资源兼容（iOS Lazy-Asset Compatibility）
Protocol v1 在设计之初即面向未来 iOS 客户端：
- **纯清单即可秒开目录树**：iOS 端冷启动只需拉取体积极小的 `devices/*.json` 即可渲染完整笔记目录、修改时间与附件体积，无需全量下载大体积图片/PDF/视频。
- **按需拉取媒体 Blob**：Markdown 文本体积极小可优先全量同步离线阅读；图片与附件由于采用 `blobs/<2hex>/<sha256>` 独立内容寻址且携带标准 `Content-Type`，iOS 端可仅在打开某篇文档或视口滚动到该媒体时按需 `GET` 对应 Blob 并写入本地 LRU 缓存，既节省手机存储与蜂窝流量，又能与 macOS 端无缝共享同一同步协议。
- **后台同步友好**：ETag 缓存 + 零 PUT 空闲探测使 iOS `BGAppRefreshTask` 在极短后台窗口内即可完成检查。

### 4.6 一键配对规范（`bereadsync1:` Sync Key & Smart Paste）
为极大降低多设备（尤其是 macOS → iOS 扫码）配置成本，BeRead 定义了紧凑、可编码为二维码的同步配对密钥格式：

- **编码格式**：`bereadsync1:<base64url-no-pad(compact-json)>`（同时支持深链形态 `beread://sync?key=bereadsync1:...`）。
- **JSON 载荷（version 1）**：
  ```json
  {
    "version": 1,
    "provider": "cloudflare-r2",
    "endpoint": "https://<account-id>.r2.cloudflarestorage.com",
    "region": "auto",
    "bucket": "my-notes",
    "prefix": "beread/my-vault/",
    "addressingStyle": "auto",
    "accessKeyId": "...",
    "secretAccessKey": "...",
    "autoSyncEnabled": true
  }
  ```
- **Smart Paste（`s3_parse_smart_paste`）**：除 `bereadsync1:` 与 `beread://sync?key=...` 外，还支持直接粘贴 `.env` / shell `export` 片段、云控制台键值片段或纯桶 URL（自动识别 R2/OSS/COS/AWS/B2 厂商、区域、桶名与前缀）。

### 4.7 凭证安全、SSRF 防护与日志脱敏
- **本地私有存储**：凭证存储于 `<app_support_dir>/s3-sync/credentials.json`（目录 `0o700`，文件 `0o600`，Unix 下强制 `O_NOFOLLOW` 拒绝符号链接，原子写盘）；`S3VaultConfigView` 永不向前端序列化 `secretAccessKey`。
- **传输安全**：除 `localhost`、`127.0.0.0/8`、`::1`、RFC 1918 私网、Tailscale `100.64.0.0/10` 及 `.local` / `.lan` 外，强制要求 `https://`。
- **防凭证外泄护栏（SSRF Guard）**：当请求携带 `useExistingSecret: true` 时，仅在归一化后的目标主机/端口与 `accessKeyId` 同本地已保存配置完全一致时才复用已有密钥；否则返回验证错误并要求用户重新输入 Secret Access Key。
- **全链路日志脱敏**：`logging.rs` 自动脱敏所有 S3/AWS 密钥字段（`secret_access_key`、`access_key_id`、`session_token`、`x-amz-security-token` 等）、`X-Amz-Security-Token:` 请求头、预签名 URL 查询参数（`X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` / `AWSAccessKeyId` / `Signature`）、AWS IAM Key ID（`AKIA`/`ASIA`/`ABIA`/`ACCA`）、`bereadsync1:` / `bereadsync2:` 配对密钥，以及端到端加密口令与 `BRK2-` 恢复密钥等敏感字段。

### 4.8 S3 零知识端到端加密协议（Protocol v2）

Protocol v2（`schemaVersion: 2`）在完整复用第 4.3–4.5 节无锁因果前沿归并、ETag 缓存、8 路有界并发与冲突零丢失合并内核的基础上，为远端对象存储引入**客户端零知识端到端加密（Client-Side Zero-Knowledge E2EE）**。密码学原语独立封装于 `src-tauri/src/s3_crypto.rs`，所有加解密、密钥派生与完整性认证均在本地 Rust 进程内完成。

#### 4.8.1 加密桶对象布局（Bucket Object Layout）

在加密前缀 `<prefix>` 下，所有对象遵循如下结构：

```text
<prefix>
├── beread-vault.json                 # schemaVersion: 2，含加密库名密文与防降级 headerMac 头认证
├── keys/
│   ├── passphrase.json               # Argon2id 主密码派生密钥包裹的 32B VMK 信封
│   └── recovery.json                 # 256-bit BRK2- 恢复密钥包裹的 32B VMK 信封
├── blobs/
│   └── <2hex>/<hmac_sha256>          # Keyed 内容寻址密文对象（BRB2 格式，统一 application/octet-stream）
└── devices/
    └── <device_id>.json              # 薄 JSON 外壳（schemaVersion: 2）+ 4096B 对齐填充的清单密文
```

各对象的职责与安全语义如下：

1. **`beread-vault.json`（头认证与库名加密）**：标记 `schemaVersion: 2` 与库唯一标识 `vaultId`。不同于 v1 明文记录 `vaultName`，v2 将库名经 AEAD 加密后存入头部，避免从桶元数据直接暴露知识库主题；同时写入由 `k_vault_mac` 计算的头部认证标签 `headerMac`，对协议版本与核心头部字段进行完整性绑定。
2. **`keys/passphrase.json` 与 `keys/recovery.json`（双密钥信封）**：两份独立的密钥包裹信封（Key Envelopes），各自携带独立的盐值/KDF 参数与 AEAD 认证密文，分别包裹同一把 32 字节随机主密钥（Vault Master Key，`VMK`）。
3. **`devices/<device_id>.json`（薄 JSON 外壳与旧版 v1 客户端 Fail-Closed 兼容）**：外层保留合法的轻量 JSON 信封（显式声明 `schemaVersion: 2`、`deviceId` 等最小调度壳信息及密文载荷），而完整的文件相对路径树、明文摘要、修改时间、版本向量 `clock` 与删除墓碑全部加密封装于内层载荷中。仅支持 `schemaVersion: 1` 的旧版客户端若误连 v2 前缀，解析该薄 JSON 外壳后会立即识别出不受支持的 `schemaVersion: 2` 并按 Fail-Closed 规则中止同步，绝不会误判为空清单或误删本地文件。
4. **`blobs/<2hex>/<HMAC-SHA256>`（Keyed 内容寻址与统一 MIME）**：
   - **Keyed 内容寻址**：放弃直接使用明文 `SHA-256` 作为对象路径（阻断不可信存储端通过公开文件哈希字典执行已知明文指纹探测），改用 `HMAC-SHA256(k_blob_id, plaintext_sha256)` 生成 64 位十六进制对象键（取前 2 位作分片目录）。同一 Vault 内不同设备面对相同明文内容仍计算出完全一致的对象键，从而无损保留跨设备内容去重能力，同时实现跨 Vault 哈希空间完全隔离。
   - **统一 MIME 伪装**：所有加密 Blob 上传时一律声明 `Content-Type: application/octet-stream`，彻底抹除 `.md`、`.png`、`.pdf` 等真实文件类型特征。

#### 4.8.2 密钥派生层级与双信封机制（Key Hierarchy & Dual Envelopes）

Protocol v2 采用「随机主密钥（`VMK`）+ 双独立包裹信封 + HKDF 域分离派生」的三层密钥架构：

```text
[用户主密码] ──► Argon2id (64 MiB, t=3, p=4, salt) ──► KEK_pass ──┐
                                                                 ├──► AEAD 解封 32B 随机 VMK
[256-bit BRK2- 恢复密钥] ─────────► KDF ──────────► KEK_rec  ──┘
                                                                          │
                                                HKDF-SHA256 (绑定 vaultId 域分离上下文)
                                         ┌────────────────┬───────────────┼───────────────┐
                                         ▼                ▼               ▼               ▼
                                     k_blob_id       k_blob_enc      k_manifest      k_vault_mac
```

1. **双信封独立包裹 32B 随机 `VMK`**：
   - 初始化加密库时，由 CSPRNG 随机生成 **32 字节（256-bit）`VMK`**。
   - **主密码信封（`keys/passphrase.json`）**：对用户输入的主密码结合随机盐运行 **Argon2id**（固定高抗暴力破解参数：内存成本 **`64 MiB`**、迭代次数 **`t = 3`**、并行度 **`p = 4`**）派生口令包裹密钥，以 AEAD 独立加密包裹 `VMK`。
   - **恢复密钥信封（`keys/recovery.json`）**：系统同步生成 **256-bit 高熵随机恢复密钥**（编码为带 `BRK2-` 前缀的分组可读恢复码，供用户离线备份），派生恢复包裹密钥并以 AEAD 独立包裹同一把 `VMK`。
   - **`O(1)` 改密免重传与恢复码长效性**：由于所有文件与清单均由 `VMK` 派生的子密钥加密，用户修改主密码时**无需重新加密或重传任何历史 Blob 与设备清单**——仅需使用新主密码重新包裹既有 `VMK` 并覆盖上传 `keys/passphrase.json`（`O(1)` 单对象更新），且**原有的 `BRK2-` 恢复码无需作废、继续有效**；遗忘主密码时，凭 `BRK2-` 恢复码即可解封 `VMK` 并重设 `keys/passphrase.json`。
2. **HKDF-SHA256 按 `vaultId` 域分离派生子密钥**：
   解封获得 `VMK` 后，通过 **HKDF-SHA256** 将 `vaultId` 与显式用途标签绑定为上下文信息（Domain Separation），派生四把专职子密钥，杜绝跨用途密钥混用：
   - **`k_blob_id`**：专用于计算 `blobs/<2hex>/<HMAC-SHA256>` 的 Keyed 内容寻址标识；
   - **`k_blob_enc`**：专用于 `blobs/` 对象的 `BRB2` 分块流式 AEAD 加解密；
   - **`k_manifest`**：专用于设备清单内层载荷与 `beread-vault.json` 加密库名的 AEAD 加解密；
   - **`k_vault_mac`**：专用于计算和验证 `beread-vault.json` 的防降级认证标签 `headerMac`。

#### 4.8.3 `BRB2` 64 KiB STREAM 分块流式 AEAD 构造

所有 `blobs/<2hex>/<HMAC-SHA256>` 对象统一采用 **`BRB2` 分块流式 AEAD（STREAM）** 封装格式，兼顾大文件恒定低内存开销与端到端完整性保证：

1. **二进制帧构造**：
   - **24 字节头部（24B Header）**：起始携带 `BRB2` 魔数/格式头与每对象独立随机头部参数，确保每次对象封装拥有独立的密码学随机基值。
   - **64 KiB 明文分块序列**：原始文件按最大 **`64 KiB`（65,536 字节）** 顺序切块（块序号从 `0` 开始递增；0 字节空文件同样编码为 1 个带末块标志的认证块）。
   - **STREAM 块 Nonce（`11B 块序号 || 1B 末块标志`）**：每个分块的 AEAD Nonce 由 **11 字节递增块序号**拼接 **1 字节末块标志**组成——非末尾分块标志字节为 `0x00`，最末分块标志字节强制置为 **`0x01`**。
   - **对象级 AAD 绑定**：每个分块的 AEAD 认证均绑定对象级关联认证数据（AAD，涵盖头部上下文、所属 `vaultId` 与目标对象内容标识）。
2. **密码学完整性属性**：
   - **防块重排、重复与缺失**：11B 块序号严格递增纳入每块 AEAD Tag 校验，调换任意分块顺序、重复注入分块或删减中间分块均立即触发认证失败。
   - **防尾部截断（Anti-Truncation）**：流读取到达末尾时，解密器强制验证最后一个分块通过了末块标志 `0x01` 的 AEAD 认证；若不可信存储端截断文件尾部的一个或多个完整分块，剩余末尾块的标志位仍为 `0x00`，解密立即失败报错，绝不向本地磁盘写入残缺文件。
   - **防跨对象与跨库密文替换（Anti-Substitution）**：对象级 AAD 绑定配合解密完成后的明文 `SHA-256` 全量强校验，确保存储端无法将同一库（或外部库）中对象 A 的合法 `BRB2` 密文冒名替换到对象 B 的键下。
3. **传输快路径与跨端兼容保留**：
   - **`<= 64 KiB` 单笔记 3-RTT 直传快路径**：常规 Markdown 笔记体积普遍小于 64 KiB，单块即可完成 `BRB2` 封装，完整继承第 4.3 节无前置 `HEAD` 的 **3-RTT 增量直传快路径**（`ListObjectsV2` + Blob `PUT` + 设备清单 `PUT`）。
   - **大附件前置 `HEAD` 长度校验去重与流式落盘缓冲**：超过 64 KiB 的图片、PDF 与音视频附件依托确定性 `HMAC-SHA256` 对象键继续享受上传前 **`HEAD` 去重**（同时校验远端对象字节长度精确等于 `BRB2` 预期密文长度，残缺对象自动覆盖自愈）；下载解密按 64 KiB 窗口流式认证并直接写入本地私有临时缓冲池（`DownloadedBlobSpool`），无需在内存中重复驻留多份明文副本，且二进制帧结构天然兼容未来移动端的全流式 HTTP 传输。
   - **未来 iOS 按需懒加载兼容**：与第 4.5 节完全对齐——iOS 客户端冷启动仅需拉取并解密轻量 `devices/*.json` 即可渲染全库目录树与媒体元信息，大体积 `BRB2` 媒体块仅在打开文档或视口需要时按需拉取并按 64 KiB 分块流式校验解密。

#### 4.8.4 清单对齐填充、防降级认证与单调时间戳棘轮

针对不可信对象存储可能实施的流量侧信道分析、协议降级与历史状态回滚攻击，Protocol v2 实施三项结构性硬化：

1. **清单 `4096B` 对齐填充（4 KiB Alignment Padding）**：
   设备清单明文在送入 `k_manifest` AEAD 加密前，统一填充对齐至 **`4096B`（4 KiB）整数倍**。单次微调笔记、重命名短路径或记录删除墓碑不会暴露字节级密文大小波动，显著抑制基于清单尺寸变化的元数据侧信道推断。
2. **防降级 `headerMac`（Anti-Downgrade Protection）**：
   `beread-vault.json` 头部由 `k_vault_mac` 计算 `headerMac` 覆盖 `schemaVersion: 2`、`vaultId` 及加密配置摘要。已配置为加密模式的客户端在每次解锁与同步时强制验证 `headerMac` 及协议版本——若存储端或中间人篡改 `beread-vault.json` 试图将 `schemaVersion` 降级回 `1`（诱导客户端退回明文上传），校验立即失败并中止同步（Fail-Closed）。
3. **远端设备清单时间戳单调棘轮与已知设备完整性守护（防回滚重放与静默隐藏）**：
   即使远端返回的 `devices/<device_id>.json` 通过了 AEAD 解密认证，不可信存储端仍可能尝试用该设备数天前的合法旧清单替换最新清单（回滚重放攻击），或在 `ListObjectsV2` 中故意隐去已同步过的设备清单以抹除删除墓碑。为此，本地同步状态为每台已观测 `deviceId` 持久化维护认证清单的最高时间戳棘轮：每次同步时，若任何曾观测到的远端设备清单从列表中消失，或新解密清单的时间戳低于本地记录的历史高水位，客户端均立即判定为**回滚/缺失异常**并拒绝执行合并（Fail-Closed）；（注：被动对象存储若对客户端尚未观测过的新更新实施延迟投递/冻结，与对端尚未联网上线在物理上不可区分，棘轮保护的是「一旦观测即不可回退」的单调因果性）。

#### 4.8.5 `bereadsync2:` 双因子配对、本地会话保护、无损迁移与威胁模型边界

1. **`bereadsync2:` 双因子分离配对规范**：
   - 面向 v2 加密库的配对码升级为 `bereadsync2:<base64url-no-pad(compact-json)>`（兼容 `beread://sync?key=bereadsync2:...` 深链与 Smart Paste 解析）。
   - **连接配置与解密密钥严格双因子分离**：`bereadsync2:` 二维码及配对字符串**仅编码 S3 存储桶连接参数与传输访问凭证**（Provider、Endpoint、Region、Bucket、Prefix、AddressingStyle、AccessKeyId、SecretAccessKey 等），**绝不包含用户主密码、`BRK2-` 恢复密钥或 `VMK`**。
   - 新设备扫码或粘贴 `bereadsync2:` 导入桶连接后，必须由用户在本地单独输入主密码（或 `BRK2-` 恢复码）完成 `VMK` 解封方可同步。即便配对二维码在传输、截屏或剪贴板中意外泄露，仅持有配对码的攻击者依然无法解密桶内任何内容。
2. **本地内存 `Zeroizing` 会话缓存与设备包裹存储**：
   - **内存自动清零与最小 IPC 暴露**：运行期内的口令缓冲、恢复密钥缓冲、32B `VMK` 及全部派生子密钥在 Rust 侧统一使用 `Zeroizing` 托管，在手动锁定、断开连接或进程退出时自动清零内存；`VMK` 与派生子密钥绝不跨越 Tauri IPC 暴露给前端 WebView（仅一次性生成的 `BRK2-` 恢复码在首次创建加密库或迁移完成当下单次返回供用户离线备份，本地配置不落盘且后续 `s3_get_vault_config` 永不返回）。
   - **设备本地包裹存储（可选记住解锁）**：当用户启用本机自动解锁时，客户端**绝不明文落盘主密码**，而是使用本机专有的随机设备包裹密钥对 `VMK` 进行 AEAD 认证包裹后，按严格私有权限（目录 `0o700`、文件 `0o600`、Unix `O_NOFOLLOW` 拒绝符号链接、原子替换）分文件存储；用户可随时点击「锁定」立即擦除内存会话密钥与本机包裹缓存。
3. **`v1 -> v2` 新前缀无损迁移策略**：
   - 从既有 Protocol v1 明文同步升级至 Protocol v2 端到端加密时，严格采用**新建隔离远端前缀**的无损迁移策略，绝不在原 v1 前缀上原地混写 v1 明文与 v2 密文对象。
   - 客户端在目标存储桶中分配全新的 v2 前缀，初始化 `schemaVersion: 2` 的 `beread-vault.json` 与 `keys/` 双信封，将本地完整明文 Vault 全量加密上传并发布 v2 设备清单，校验无误后原子切换本机绑定至新前缀并生成 `bereadsync2:` 配对码供其他设备接入。
   - 原 v1 前缀在迁移期间保持原样只读（避免未升级设备同步报错并提供安全回退窗口）；系统同时明确提示用户在确认所有设备切换至 v2 新前缀后，自行前往云存储控制台删除旧 v1 明文前缀下的历史对象，以彻底清除云端历史明文残留。
4. **诚实的威胁模型边界（Threat Model & Boundaries）**：
   - **明确防护范围（In-Scope）**：
     - 抵御对象存储服务商、网关运维或云平台内部对文档内容、目录结构、文件名、库名与真实文件类型的窥探；
     - 抵御存储桶权限误配（公开读）、S3 访问密钥泄露或云端备份外泄导致的静态数据泄密；
     - 抵御不可信存储端或恶意中间人发起的密文篡改、分块重排、尾部截断、跨对象密文替换、协议降级（`headerMac` 防护）以及远端设备清单回滚重放（单调时间戳棘轮防护）。
   - **明确边界与工程取舍（Out-of-Scope & Design Trade-offs）**：
     - **本地磁盘始终保持明文 `.md`（AI 协作铁律与忘密零丢稿容灾）**：零知识加密边界设在「本机 ↔ 云端对象存储」之间，本地磁盘上的 Vault 始终保持原生明文 `.md` 与资源文件（本机物理防盗由 macOS FileVault 全盘加密与系统账户隔离承担）。这一设计一方面确保 Claude Code (CLI)、Codex (CLI)、Agy (CLI)、pi (CLI)、DSH (CLI)、Tivano 及任何外部编辑器始终可以直接读写源文件；另一方面带来至关重要的**忘密零丢稿容灾能力**——倘若用户同时遗忘主密码与 `BRK2-` 恢复码，尽管云端旧前缀密文无法再解封，任一已同步设备磁盘上的完整明文文稿仍完好可用，只需切换新前缀重新初始化加密同步即可无损恢复，绝不会陷入专有加密数据库「忘密即永久锁死全部本地笔记」的绝境。
     - **粗粒度访问模式与体积量级侧信道**：虽然路径、文件名与 MIME 类型均已隐藏且设备清单经 `4096B` 对齐填充，对象存储服务端仍可观测到客户端连接 IP、同步时间点、设备数量（`devices/` 下的对象个数）以及大附件按 64 KiB 分块后的粗粒度字节规模。
     - **已沦陷的本地主机环境**：若运行 BeRead 的本地终端已被具备当前用户权限的恶意软件控制（可直接读取本地明文 Vault 目录、截取键盘输入或读取进程内存），客户端端到端加密无法提供额外防护。
