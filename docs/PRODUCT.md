# BeRead 产品需求与路线图（PRD）

> **Written by AI, made to BeRead.**

本文档定义 BeRead 的产品定位、核心痛点、明确边界（Non-Goals）、核心用户闭环与分阶段路线图。

---

## 1. 产品核心命题（Product Thesis）

在 AI 时代，人与知识文档之间的关系已经发生**角色反转**：

- **过去（Human-Writer PKM）**：人类亲自敲下每一个字、手工维护双链、标签、属性与目录树，软件围绕「人类高频录入与重度整理」设计。
- **现在（AI-Writes / Human-Reads-Reviews-Directs）**：越来越多的研究笔记、架构方案、调研总结、周报与决策简报由 AI 起草和重构；人类真正高频进行的动作变成了——**阅读、审阅、向 AI 下达修订指令，以及亲手做最后一公里的轻量微调**。

BeRead 不再把用户当成苦力打字员，而是围绕「AI 执笔，为人而读」重构阅读与轻量编辑体验：macOS 原生质感、极低视觉噪音、直接集成本地 AI Agent 工作流，并始终把文档以纯 `.md` 文件留在用户手中。

---

## 2. 核心痛点与解法

### 痛点 A：纯 Markdown 的视觉表达力存在天花板
当 AI 产出一份多方案对比、复杂阶段路线图或结构化决策简报时，纯 Markdown 的表格与引用块往往信息密度过低、层次不够直观。实际上，现代 AI 极擅长生成语义清晰、视觉直观的嵌入式 HTML/CSS 视觉块（如对比卡片、指标摘要、时间线等），但传统 Markdown 工具要么不支持渲染，要么破坏整体阅读美感。
- **BeRead 解法**：在保持极简 Markdown 主体排版的前提下，通过 Shadow DOM 隔离渲染嵌入式 HTML 视觉块，使文档既克制耐看，又具备清晰的结构化视觉表达力。

### 痛点 B：AI 生成的 HTML 块极难手动微调
在现有 Markdown 编辑器中，嵌入式 HTML 块在阅读态或许还能看，但只要发现一个错别字、一个过期数字或一句生硬措辞，点击进去修改就会立刻「炸开」成满屏 `<div>`、`style="..."` 和尖括号源码。为了改两个字而重新调用 AI 过慢，自己钻进源码标签里改又极易改错并打断阅读心流。
- **BeRead 解法**：提供**无标签源码暴露的块内就地文本编辑**。用户点击渲染后的 HTML 块文本即可直接改字，底层通过精确范围定位与字节级外科手术式写回（Surgical Edit），只更新对应文本节点并原封不动保留其余 Markdown 行与 HTML 结构。

### 痛点 C：同步锁定与专有格式绑架
许多笔记与知识库软件通过专有数据库、非标准语法或封闭的付费同步服务绑定用户。一旦 AI Agent 需要从终端直接读写你的知识库，或者你想切换存储方式，就会遇到重重阻碍。
- **BeRead 解法**：坚持 **Local-First 纯 `.md` 文件**作为唯一事实源（Single Source of Truth），本地文件系统即库。同步采取渐进式、用户完全自主的路径（iCloud → Git → 自有 S3/R2 端到端加密），不存在平台锁定。

---

## 3. 明确不做（Explicit Non-Goals）

为保持产品小而美与长期工程专注，以下方向明确排除在 BeRead 范围之外：

1. **不做传统重型 PKM 体系**
   - 不做全局力导向关系图谱（Graph View）。
   - 不做类 Dataview 的复杂结构化查询语言与数据库引擎。
   - 不做第三方插件集市（Plugin Bazaar）与脚本扩展运行时。
2. **不做 Webflow 式的可视化 HTML 排版建站器**
   - 不提供拖拽网格、CSS 属性面板、盒模型调参器等重型网页设计器界面。
   - 复杂视觉布局的生成与大改交由侧边栏 AI Agent 完成；人类在页面上只做无标签的文本微调与轻量格式操作。
3. **不做专有云托管文档库**
   - 不自建强绑定的中心化文档服务器，不以私有二进制/数据库替代本地 `.md` 文件。

---

## 4. 核心用户闭环（Core User Loops）

BeRead 的日常使用围绕一条紧凑的五步闭环展开：

```text
  Read（沉浸阅读）
    ↓ 发现逻辑偏差、需补充材料或重排版
  Direct via AI Sidebar / Canvas Spotlight（通过侧边栏或画布聚光灯胶囊向三层 AI 助手下达指令）
    ↓ 内置助手通过受限文档手术刀工具、外部 CLI/ACP Agent 在工作区改写 .md 文件
  Review Diff（审阅文件与视觉块的变更差异）
    ↓ 发现局部用词或数字仍需微调
  Quick In-place Text Tweak（点击页面文字，无标签就地微调并无损写回）
    ↓ 自动落盘为标准 .md
  Sync（通过用户自有后端无感同步）
```

1. **Read**：以类似 `quiet-md` 的安静排版打开本地目录中的 `.md` 文档，平滑浏览 Markdown 正文与嵌入式 HTML 视觉块。
2. **Direct via AI Sidebar / Canvas Spotlight**：在类 Claudian 的常驻侧边栏或画布内聚光灯胶囊中唤醒当前默认助手。BeRead 提供完整的**三层无锁定 AI 接入体系**：
   - **零门槛内置层**：`BeRead 内置助手`（Rust 原生流式 HTTPS + `read_doc`/`search_vault`/`surgical_edit`/`upsert_html_block` 4 个受限文档手术刀工具，支持 OpenRouter OAuth PKCE 一键授权、标准 BYOK API Key 与本地 Ollama，密钥仅存本地应用数据目录 `0600` 文件、永不进 Vault、绝不开放任意 Shell 执行）；
   - **本地主力 CLI / App 桥接层**：`Claude Code (CLI)`、`Codex (CLI)`、`Agy (CLI)`、`pi (CLI)`、`DSH (CLI)`、`Tivano`；
   - **开放长尾扩展层**：`自定义 ACP 助手`（任意兼容 Agent Client Protocol JSON-RPC over stdio 的本地 Agent 命令）。
   默认助手统一在**设置 → AI 助手**中切换，对话输入栏仅保留当前助手的模型与访问权限选择以保持阅读界面极简；在阅读画布中可通过聚光灯胶囊针对 Markdown 段落与 HTML 视觉块一键触发上下文感知快捷动作，或引用当前文档与选区直接下达修改指令。
3. **Review Diff**：当 Agent 或外部工具更新文件后，BeRead 安全捕获并发写入并保留撤销快照，帮助用户快速审阅改动内容（不覆盖未保存微调）。
4. **Quick In-place Text Tweak**：遇到细微文字瑕疵，直接在渲染态点击编辑（包括 HTML 块内文本），完成后字节级精准写回 `.md` 原文件。
5. **Sync**：纯文件变更自动触发用户选定的同步机制，在多设备间安全流转。

---

## 5. 分阶段路线图（Phased Roadmap）

### Phase 0：Foundation & PoC（基础骨架与关键技术验证）
- **目标**：验证最核心、最易踩坑的技术假设，不急于堆砌 UI 功能。
- **关键交付**：
  - Tauri 2 + Rust + macOS `WKWebView` 最小工程骨架建立。
  - Shadow DOM 隔离渲染与 HTML 块内 `contenteditable` / 文本节点精准映射 PoC。
  - Markdown 字节级无损写回（Byte-preserving Surgical Edit）PoC：确保未修改行、Frontmatter 与缩进零改动。
  - 供应商无关的本地 CLI / ACP Agent 通信桥接原型。

### V1：Daily-Driver macOS MVP（日常可用的 macOS 最小可行产品）
- **目标**：达到作者与早期用户每天真实打开用于阅读、审阅 AI 产出和微调文档的可用标准。
- **核心能力**：
  - 极简目录树与 `quiet-md` 风格的高水准阅读/轻量编辑排版系统。
  - HTML 视觉块完整渲染与无标签就地文本编辑。
  - 类 Claudian 的 AI Agent 侧边栏与三层无锁定接入体系：零门槛 `BeRead 内置助手`（OpenRouter OAuth PKCE / BYOK / Ollama + 4 个受限文档手术刀工具）、本地主力 CLI / App 桥接（Claude Code (CLI)、Codex (CLI)、Agy (CLI)、pi (CLI)、DSH (CLI)、Tivano）及开放长尾 `自定义 ACP 助手`（JSON-RPC over stdio），配合画布聚光灯胶囊双模式语义快捷动作与当前文档上下文注入。
  - 并发外部写入安全保护（文件监听、哈希校验、冲突保护与撤销快照）。
  - **iCloud Drive 同步**：原生适配 iCloud 文件夹，配合文件协调与冲突检测实现零配置 macOS/跨设备同步。

### V2：Diff Review & Rust Git Sync（变更审阅流与原生 Git 同步）
- **目标**：强化「审阅 AI 改动」与工程化版本回溯体验。
- **核心能力**：
  - 内置文档级与块级 **Diff Review** 视图，直观审阅 AI Agent 刚写入的修改并支持接受/回退。
  - **Rust 原生 Git 同步**：内置自动快照提交、拉取/推送与轻量冲突处理界面，无需用户频繁切回终端。

### V3：S3 / R2 Object Storage & Client-Side E2EE Sync（对象存储与零知识端到端加密同步）
- **目标**：为不依赖特定厂商生态、兼顾跨端高效同步与隐私安全的用户提供自主可控的对象存储同步体系，同时始终保持本地磁盘纯明文 `.md` 可供外部工具与 AI Agent 直接读写。
- **核心能力**：
  - 支持用户自备 **S3 / Cloudflare R2**（以及 OSS / COS / B2 / MinIO 等）兼容对象存储桶，基于无锁内容寻址与按设备清单实现跨端增量同步。
  - **标准明文（Protocol v1）与客户端零知识端到端加密（Protocol v2）双模式可选**：
    - **标准同步（v1）**：经 HTTPS 传输并以明文落桶，配置轻量透明，便于云端直接检视与外部工作流集成。
    - **客户端零知识端到端加密（v2）**：基于**信封密钥层级**（Argon2id 主密码与 256-bit `BRK2-` 恢复密钥双独立信封包裹随机主密钥，支持 `O(1)` 改密免重传）与 **64 KiB 分块流式 AEAD**，文件、路径清单与库名在离开本地设备前全部完成认证加密与 Keyed 内容寻址混淆，服务端仅存储密文；本地磁盘继续保持原生明文 `.md`，既不阻碍 AI Agent 直接读写，也确保忘密场景下本地文稿零丢失。
