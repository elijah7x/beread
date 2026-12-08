# 渐进式本地优先同步设计（Progressive Local-First Sync）

> **关联文档**：[ARCHITECTURE.md](../ARCHITECTURE.md)  
> **核心铁律**：**本地文件夹中的纯 `.md` 与静态资源文件永远是唯一真实来源（Single Source of Truth）。** 同步层只是围绕纯文本文件工作的传输与版本机制，绝不允许引入专有二进制数据库格式，确保 Claude Code、Codex、OpenCode 及任何外部脚本随时可直接读写 Vault。

---

## 1. 演进路线总览

| 阶段 | 同步方案 | 目标场景与核心诉求 | 本地文件形态 |
| :--- | :--- | :--- | :--- |
| **V1** | **iCloud Drive 目录直连** | macOS（及未来 Apple 生态）零配置跨机同步 | 原生 `.md` 直存于 iCloud Drive 文件夹 |
| **V2** | **Rust 后台 Git 同步** | 开发者/团队协作、完整版本历史、多平台代码级同步 | 原生 `.md` + `.git/` 仓库 |
| **V3** | **S3 / Cloudflare R2 + 客户端 E2EE** | 摆脱 iCloud 限速与厂商锁定、零知识端到端加密、跨端快速增量同步 | 本地仍为**明文 `.md`**（供 AI 读写），仅上传前于本地加密分片 |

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

## 4. V3：S3 / Cloudflare R2 内容寻址 + 客户端端到端加密（E2EE）

V3 解决 iCloud 跨平台缺失及 Git 仓库随附件膨胀的痛点，依托极其廉价的对象存储（Cloudflare R2 / 任意 S3 兼容桶）提供**零知识（Zero-Knowledge）端到端加密同步**。

### 4.1 关键设计：本地明文 vs 云端密文
- **本地永远明文**：Vault 目录下的所有 `.md` 与图片资源依然以明文存储，确保本地 AI Agent、Spotlight、脚本工具无任何解密障碍。
- **上传前本地加密**：所有加密、分块与密钥派生均在 Rust 后端内存中完成，R2/S3 存储桶内永远只存放无可读路径名和无可读内容的密文 Blob。

### 4.2 密钥体系与加密原语
```text
用户主密码 / 24词恢复密钥 (Recovery Key)
  │
  ▼ [Argon2id (高内存抗暴力派生)]
主密钥加密密钥 (KEK) ── 解密存储在云端信封中的随机 256-bit Vault 数据密钥 (DEK)
  │                      (本机首次解锁后将 DEK 安全缓存于 macOS Keychain)
  ▼
逐文件 / 逐块加密：AES-256-GCM 或 Age (X25519 + ChaCha20-Poly1305)
```

### 4.3 内容寻址存储与同步协议
为避免泄露文件名及实现天然去重，云端采用**内容寻址结构**：
- `blobs/<ciphertext_sha256_hex>`：加密后的文件内容切片（使用基于 DEK + 文件明文内容的确定性/随机 nonce 策略：若采用随机 96-bit nonce 封装标准 AES-256-GCM，则以内容寻址 `blob_id` 映射到加密对象，避免相同文本在不同时间暴露指纹，且由加密后的清单记录引用关系）。
- `manifests/<device_or_rev_id>.enc`：用 DEK 加密的同步清单（Manifest），内部包含：
  ```json
  {
    "rev": 142,
    "parentRev": 141,
    "entries": {
      "notes/q3-report.md": {
        "plaintextSha256": "...",
        "size": 18432,
        "lamportTs": 891,
        "blobId": "b7f9...e2",
        "deleted": false
      }
    }
  }
  ```

### 4.4 三方合并与冲突处理
1. 同步周期开始时，拉取最新远端加密 Manifest，本地用 DEK 解密。
2. 对每个相对 Path 执行基于 `last_synced_manifest`（Base）、`local_disk_state`（Local）与 `remote_manifest`（Remote）的 **三方元数据比对**：
   - 仅 Local `plaintextSha256` 变化 -> 加密新内容上传 Blob，更新并上传新 Manifest（S3 条件写 `If-Match` / `If-None-Match` 防并发写覆盖）。
   - 仅 Remote 变化 -> 下载对应 `blobId`、本地内存解密验证认证标签（AEAD Tag）、走 `Dirty-Buffer Guard` 检查后原子写盘。
   - Local 与 Remote 均变化且 `plaintextSha256` 不一致 -> 若当前文件无自动无损合并结果，写入安全冲突副本 `<name>.conflict-...md` 并呼出 BeRead 块级视觉对比界面由用户拍板，确保本地 AI 产出与人类编辑永远零丢失。
