# REVIEW.md — Homework 1 评审报告与整改清单

> **历史快照**：本报告针对 commit `87c7d86`（2026-12-29），其中测试统计、问题状态与对本地 `docs/PROGRESS.md`/`AGENTS.md` 的引用仅代表当时状态，不代表当前实现；后续审查、整改与最终结论见 [docs/REVIEW-2.md](REVIEW-2.md)。
>
> 项目：`code-review-agent2`（CLI 命令 `cra2`）· 作业：Homework 1（Code Agent：代码审查与编码助手）
> 评审日期：2026-12-29 · 被评审版本：`87c7d86`（源码与 M6 `e88f212` 一致；新评审文档提交后行号不变）
> 评审依据：`Homework 1.pptx` 评审标准（功能完整性 40%、Agent 架构 30%、代码质量 20%、文档 10%）
> 范围：仅本仓库；Homework 2 工作区不在本次范围，仅在 §8 评估本仓库对 H2 的复用就绪度（不计入总分）
> 用途：本文件是下一轮整改会话的输入文档；§6 为整改清单（P0 / P1 / P2），§9 为可直接粘贴的新会话 kickoff 提示词，§10 为整改勾选表

---

## 1. 评审结论

### 1.1 总分

| 维度 | 权重 | 得分 | 加权得分 | 结论 |
|---|---:|---:|---:|---|
| 功能完整性 | 40% | 85.0 | 34.00 | 核心链路全部可用且测试厚实；存在 4 项与文档承诺/默认路径相关的实质缺陷 |
| Agent 架构 | 30% | 83.8 | 25.14 | 分层、护栏、审批、上下文、记忆、事件链路体现成熟 Agent 设计；契约对齐与模块化有扣分 |
| 代码质量 | 20% | 86.6 | 17.32 | 严格类型、零 `any`、478 个行为测试；静默 catch、重复逻辑、巨型模块有扣分 |
| 文档 | 10% | 87.9 | 8.79 | README/Design 覆盖全面且可照做；个别设计章节超前于实现、缺提交物指引 |
| **总分** | **100%** |  | **85.25** | **良好偏优秀（80–89）** |

> **口径说明**：以上是“按本项目自定高标准（`docs/Design.md` / `README.md` 承诺全部兑现 + 工程级质量）”的严格自评。若只对照 Homework 1 的底线要求（Agent 循环 + ≥1 工具 + CLI/Web + 上下文记忆 + 错误处理与重试 + 代码审查方向），本项目显著超额完成，课程评分预期为优秀档；下面的扣分用于定位下一轮可改进项，不代表作业不达标。

### 1.2 关键结论

**优势**

1. **完成度远超作业底线**：5 包 monorepo（约 35k 行 TS/TSX 源码 + 约 15k 行测试），478 个 Vitest 用例 + 3 条 Playwright + 9 个离线 eval 用例全绿，离线可复现。
2. **Agent 架构真实落地**：LangChain `createAgent` + middleware 护栏、11 个工具的统一执行管道、权限三模式 + 持久化审批、缓存友好的上下文工程（固定前缀 / 双指纹 / epoch 压缩）、SQLite + FTS5 记忆、事件溯源与 SSE 重放。
3. **审查方向闭环完整**：单文件 / 多路径 / 目录 / stdin、`--per-file`、默认静态审查与 `--allow-exec`、headless 审批拒绝、统一 `ReviewResult` 同源渲染 MD/JSON、分级退出码、Web 审查页与导出。
4. **文档与测试扎实**：README 使用说明可照做；Design.md 19 章含 ADR、风险与复用契约；测试以行为断言为主（含并发、取消、回退、安全等边界），不是浅层冒烟。

**主要扣分（进入 §6 整改）**

1. **提交阻断（评审收尾时已解决）**：评审中发现 `origin/main` 停在 M5（`0670d8b`），本地领先 2 个 commit（M6 `e88f212` + `.gitignore` chore `87c7d86`）；收尾时网络恢复，已成功推送 `279a55b`（含 M6、chore 与本评审文档），`origin/main == HEAD`，匿名访问仓库返回 HTTP 200（public）。
2. **功能实质缺陷**：Web 审查页“留空 = 整个工作区”实际返回 422（F-1）；服务运行期间执行 `cra2 sessions ...` / `cra2 review` 会触发启动恢复，破坏活动 run 与待审批（F-2）；README/Design 承诺的“会话摘要自动提交记忆”与“LLM 归档摘要”未接线（F-3 / F-4）。
3. **契约漂移**：`CoreRuntimePort` 未按文档导出、Design §19.1 签名与占位字段和实现不一致、`createCore().createTaskRuntime` 不绑定 workspace 导致工具静默失败（A-1）。
4. **边界与安全一致性**：Web 保存设置会把 schema 默认 `command.timeoutMs` 落盘、遮蔽 `CRA2_EXEC_TIMEOUT`（F-6）；凭证文件写前快照以原文写入 artifacts，与“artifacts 一律掩码”的承诺矛盾（F-5）；无锚点纯新增 patch hunk 静默插到文件顶部（F-8）等。

### 1.3 下一步

- 下一轮只做 §6 的 **P0 + P1**（用户 2026-12-29 已确认）；**P2 记入 `docs/PROGRESS.md` Backlog，下一轮不做**。
- 已确认决策：
  1. LLM 归档摘要（P1-1）与会话摘要记忆提取（P1-2）**补实现**（不收敛文档）。
  2. `CoreRuntimePort` v1 契约漂移与 generic `TaskRuntime` 缺口（P0-2 / P1-3）**纳入并修代码**。
  3. 本仓库是纯 Homework 1 项目，不触碰 Homework 2 工作区。
- 新会话直接使用 §9 的 kickoff 提示词；进度可在 §10 勾选。

---

## 2. 评审依据、范围与方法

### 2.1 评分维度（来自 `Homework 1.pptx`）

| 维度 | 权重 | 评分要点 |
|---|---:|---|
| 功能完整性 | 40% | 核心功能是否可用、边界情况处理 |
| Agent 架构 | 30% | 是否体现 Agent 设计模式、架构清晰度 |
| 代码质量 | 20% | 规范性、可维护性、错误处理 |
| 文档 | 10% | README、使用说明、技术文档 |

作业技术要求（核对基线）：基本 Agent 循环（输入 → 推理 → 工具调用 → 输出）、至少一种工具、CLI 或简单 Web 界面、主流 Agent 框架（或原生 API）、上下文记忆、错误处理与重试机制、方向为“代码审查 Agent：分析代码质量、发现潜在 Bug、给出改进建议”。

### 2.2 评审方法与证据

- 三条独立只读审计线索：① 功能完整性与边界（对照 README/Design 核查实现与测试）；② Agent 架构与代码质量（分层、模式、类型、错误处理、测试质量）；③ 文档、提交物与 H2 复用就绪度。主评审对全部关键结论逐条回读源码/文档复核。
- 实测门禁：见 §3.1（typecheck / lint / test / build / e2e / eval / 离线安装）。
- 未做的验证：不发起真实 LLM 网络请求（遵守仓库约束，测试内仅 fake/mock）；不做人工用户体验主观打分；不评审 H2 工作区。GitHub 仓库公开性在评审收尾网络恢复后已核验（匿名访问 HTTP 200）。
- 行号均基于被评审版本 `87c7d86`。

### 2.3 评分细则

- 各维度 0–100；维度得分 = Σ(子项得分 × 子项权重)；总分 = Σ(维度得分 × 维度权重)。
- 等级：≥90 优秀；80–89 良好；70–79 中等；60–69 及格；<60 不及格。
- 扣分只针对**确认缺陷 / 与自身文档承诺不一致 / 交付风险**；已在 README“限制”或 PROGRESS 披露的设计取舍不重复重罚。

---

## 3. 实测基线与项目规模

### 3.1 门禁实测（2026-12-29，本机 Node v24.19.0 / pnpm 11.7.0）

| 命令 | 结果 | 关键输出 |
|---|---|---|
| `pnpm typecheck` | 通过 | 5 个包 + e2e tsconfig 全过 |
| `pnpm lint` | 通过 | 5 个包 + `e2e` / `playwright.config.ts` 全过 |
| `pnpm test` | 通过 | **478 passed / 0 failed**：protocol 60、core 339、server 19、web 9、cli 51；共 52 个测试文件 |
| `pnpm build` | 通过 | Web dist：JS 481.30 kB（gzip 144.07 kB）、CSS 21.79 kB |
| `pnpm test:e2e` | 通过 | **3 passed**（10.2s）：onboarding → chat stream/tool/approval → diff → model switch → review → memory → settings；拒绝审批不写文件；CSP 与无内联脚本 |
| `node packages/cli/dist/main.js eval` | 通过 | **9 / 9** 用例；17 次模型调用；缓存命中 38.0%（1 个用例 unknown，保持未知不写 0） |
| `pnpm install --frozen-lockfile --offline` | 通过 | lockfile 最新、原生依赖可用（`better-sqlite3`、`@vscode/ripgrep`） |

### 3.2 规模与栈

- 源码（TS/TSX，不含 CSS）：**34,979 行**（protocol 1,720 / core 20,956 / server 2,975 / cli 4,293 / web 5,035；另有 `styles.css` 1,786 行）。
- 测试：**15,142 行**（52 个 Vitest 测试文件 + 1 个 Playwright spec）；git 跟踪 267 个文件。
- 栈：TypeScript 6.0.3（`strict` + `noUncheckedIndexedAccess` 等）、Node ≥24、pnpm 11.7.0、LangChain 1.6.16（`createAgent` + `createMiddleware`）、`@langchain/openai` 1.9.1、React 19.3.1 + Vite 8.4.6、Hono 5.0.6、better-sqlite3 13.2.0 + Drizzle、Zod 4.6.7、Vitest 5.1.2、Playwright 1.66.1。
- 版本标识：全部 package.json 与 `cra2 --version` 均为 `0.0.0`（见 D-3 / P1-8）。

---

## 4. 分维度评分与评价

### 4.1 功能完整性 — 85.0 / 100（权重 40%）

| 子项 | 满分 | 得分 | 评分理由 |
|---|---:|---:|---|
| 核心功能可用性 | 60 | 52 | 主链路全部可用并经 478 测试 / e2e / eval 验证；扣分：Web 整工作区审查 422、记忆自动提取未接线、CLI 并发恢复破坏活动 run、Web 记忆页默认看不到项目记忆 |
| 边界情况处理 | 40 | 33 | 编码/BOM/EOL、二进制/PDF、路径越界/凭证、审批超时/取消、headless 拒绝、补丁回滚/恢复覆盖突出；扣分：跨进程恢复竞态、设置默认值遮蔽 env 超时、凭证快照原文落盘、无锚点 patch 静默插入、大 inline 审查无字节护栏、空 ReviewResult 被接受、删除残留 artifacts |
| **合计** | **100** | **85.0** | |

**已实现且已核实的能力（节选）**

| 能力 | 核实要点（证据） |
|---|---|
| Agent 循环 | `packages/core/src/agent/task-runtime.ts:452-915` 用 `createAgent` + `createMiddleware` 包装模型/工具调用；max_rounds 无工具收尾、循环检测、连续失败上限、token 预算、溢出压缩重试、取消/超时、dangling tool 回填；`runtime.test.ts` 22 例 |
| 工具集（11 个） | `list_dir` / `glob` / `grep` / `read_file` / `write_file` / `edit_file` / `apply_patch` / `run_command` / `memory_search` / `remember` / `update_plan`；统一 schema 校验 + `错误：…` 结构化返回 |
| 文件引擎 | 编码探测/BOM/EOL 保留（`files/encoding.ts`）、分页双上限读取、内容锚定唯一编辑 + 长度保持归一化（`files/normalize.ts`）、`apply_patch` 内存预校验全成全败 + journal 提交/回滚/启动恢复（`files/apply-patch.ts`）；PDF/图片/二进制明确拒绝 |
| 权限与审批 | `ask`/`auto`/`full`；风险分级（构建/测试/项目脚本 medium）；服务端持久化审批可重连；全链路凭证掩码（事件/DB/预览/diff）；headless 一律 DENY；工作区边界与硬拒绝 |
| 上下文工程 | 固定 system/tools + 只追加历史 + 尾部注入（字面持久化 `seq/kind/epoch/covers_seq`）；80% 阈值压缩新 epoch；双前缀指纹；`cached tokens` 未知保持未知 |
| 记忆 | SQLite + FTS5 trigram + LIKE 回退；候选 → 校验（evidence 必填/密钥拒绝/PII 掩码）→ 隔离/去重/supersede → 提交；Markdown 只读镜像；pinned 1.5k / recall top 8 ≤ 2k tokens |
| 代码审查 | inline / stdin / project / per-file；默认静态、`--allow-exec`；headless 审批拒绝；`ReviewResult` strict 校验失败带错误清单重试一次；MD/JSON 同源渲染；退出码 0/1/2 |
| 配置与 LLM | 8 预设 + 自定义；thinking/temperature 请求体映射（假 HTTP 断言）；key 仅掩码；`settings.json`/`models.json` Zod 校验 + 原子写 + 备份；旧 `~/.cra` 导入；连通性 probe |
| Server / SSE / 安全 | 127.0.0.1、token → HttpOnly cookie、Origin/Host、CSP、错误 envelope、`Last-Event-ID` 仅重放 durable、seq 顺序器、409/幂等 |
| Web | 首次引导、流式会话、工具卡片、审批弹窗（目的/命令/风险原因/diff）、diff/回滚/撤销、模型切换、上下文/用量面板、审查页、文件页、记忆页、设置页、帮助页 |
| CLI / eval / uninstall | `serve`/`review`/`config`/`sessions`/`eval`/`uninstall`；eval 严格校验 fixtures + trace/contract/cost 断言；uninstall 分级确认 + 安全护栏 + 服务锁 |

**扣分项（功能完整性）**

| ID | 问题 | 证据 | 影响 | 整改 |
|---|---|---|---|---|
| F-1 | Web 审查页“留空 = 整个工作区”实际返回 422 | `packages/web/src/components/ReviewPage.tsx:94,197`（空路径不传 `paths`）；`packages/server/src/routes/reviews-memory.ts:124-134`；`packages/core/src/review/scan.ts:187-189`（无 paths/stdin 抛 `invalid_params`） | UI 默认提示的整工作区审查不可用，只能手输 `.` 绕过；e2e 未覆盖 | P0-3 |
| F-2 | 服务运行期间执行 `cra2 sessions list/show/export` 或 `cra2 review` 会触发启动恢复，破坏活动 run 与待审批 | `packages/core/src/storage/index.ts:57-64`（默认 `recoverOnOpen`）；`packages/core/src/agent/core-runtime.ts:110`；`packages/cli/src/commands/sessions.ts:37-43`（打开存储早于任何锁检查，仅 delete 在 `:299` 检查）；`packages/cli/src/commands/review.ts:129-133`；`packages/core/src/session/recovery.ts:41-101` | 活动 run 在 DB 中被标 `interrupted`、turn 标 `failed` 并写 `run.failed`；pending approvals 被 cancel/expire，服务端随后审批 409；无测试 | P0-4 |
| F-3 | “会话摘要自动提交记忆”未接线（README 宣称、Design §9.3 要求） | `README.md:17`；`docs/Design.md:475-480`；`packages/core/src/memory/service.ts:284-305` 的 `commitSessionSummary` 仅被 `memory.test.ts:175` 调用；`session-agent.ts`/`task-runtime.ts` 无提取调用 | 对话过程不会自动沉淀长期记忆，仅 Web 手写/隔离候选；演示时“记忆靠手写” | P1-2 |
| F-4 | LLM 归档摘要未接线（Design §8.2 要求“由 LLM 生成、失败回退”） | `docs/Design.md:424`；`packages/core/src/context/summary.ts:4-12,104-135`（接口 + 失败回退已具备）；`packages/server/src/context.ts:92-97` 与 `packages/cli/src/commands/review.ts:139-144` 均未传 `summarizer`；生产恒为 `deterministicFoldSummary` | 压缩摘要始终为确定性折叠，与设计承诺不符；高级上下文能力未兑现 | P1-1 |
| F-5 | 凭证文件写前快照以原文落盘 artifacts | `packages/core/src/storage/snapshot-store.ts:95-99` 将 `beforeBytes` 原样写 `<dataDir>/artifacts/snapshots/<id>.bin`；`write/edit/apply_patch` 不区分凭证路径；`README.md:113,126` 与 `docs/Design.md` §6.2/§17 称“artifacts 一律掩码” | 经审批编辑 `.env` 等凭证文件后，密钥原文留在 artifacts 快照，与公开安全承诺矛盾 | P1-4 |
| F-6 | Web 保存设置会把 schema 默认 `command.timeoutMs=120000` 落盘，遮蔽 `CRA2_EXEC_TIMEOUT` | `packages/web/src/components/SettingsPage.tsx:167`（提交完整 `settings`）；`packages/core/src/config/service.ts:575+`（GET 返回含默认值的解析后 settings）；`packages/core/src/config/settings.ts:51-63` 原样写输入；`service.ts:790-807` 显式数字优先于 env | 任一 Web 设置保存后 `CRA2_EXEC_TIMEOUT` 永久失效，违背 `README.md:119` 的优先级 | P1-5 |
| F-7 | Web 记忆页默认看不到项目记忆 | `packages/web/src/components/MemoryPage.tsx:33-36`（默认 `scope='all'`、`projectId=''`）；`packages/core/src/memory/service.ts:498-507,533`（无 projectId 时 `all` 退化为 `user`） | 项目记忆需手填工作区 ID 才出现，易被误判“无项目记忆”，与 Design §13 分组展示不符 | P1-6 |
| F-8 | 无 `@@` 锚点的纯新增 hunk 静默插到文件顶部 | `packages/core/src/files/apply-patch.ts:105-110`（`oldLines.length === 0` 且无 anchor/EOF 时 `insertAt = cursor = 0`）；`files/patch-parser.ts:150-160` 允许该形态 | 缺少上下文的补丁不按“全量预校验失败”拒绝，可能静默插错位置 | P1-7 |
| F-9 | inline 审查缺字节级护栏 | `packages/core/src/review/runner.ts:236`（`maxBytes = MAX_FILE_BYTES` 10 MiB）；`read-file.ts` 行/宽上限 2,000×2,000，理论可嵌入约 4 MB prompt | 大文件内联审查首调用可能必触发 overflow / 浪费 token | P2-8 |
| F-10 | `ReviewResult` 允许空 `files` 与空 `summary` | `packages/protocol/src/review.ts:16-26`（无 min 约束）；Design §10.3 写明“summary 必填” | `{"files":[],"summary":""}` 被当成功空审查，不触发校验重试 | P2-7 |
| F-11 | 删除会话不清理磁盘 artifacts | `packages/core/src/session/store.ts:482-506` 仅删 DB 行；审查报告/快照/journal 文件未删（PROGRESS 已部分披露） | 长期使用残留磁盘文件 | P2-9 |

**不计缺陷（已在文档声明的设计取舍）**：非沙箱/命令尽力解析、`apply_patch` 非跨文件原子事务、压缩有损、无语法高亮/行号跳转/artifact 下载、`full` 仍受凭证/越界门禁约束、`cra2 review` 默认静态、无向量检索/LSP。

---

### 4.2 Agent 架构 — 83.8 / 100（权重 30%）

| 子项 | 权重 | 得分 | 评分理由 |
|---|---:|---:|---:|
| 分层与依赖方向 | 20% | 92 | protocol 仅 zod、core 不 import server/web/cli、server 不写 SQL、LangChain 类型不越出 core、core 无 `process.env` 全局读取；有边界测试锁定 |
| Agent 设计模式与核心机制 | 30% | 88 | `createAgent` + middleware 护栏、统一工具管道、持久化审批、上下文工程、记忆闭环、事件溯源、ReviewRunner 全部真实实现 |
| 架构清晰度与模块化 | 20% | 78 | 8 个 750+ 行核心模块；重复 helper / usage 汇总 / 回填逻辑；组合根重复；generic TaskRuntime 被 H1 hooks 渗透 |
| H2 复用接缝 | 15% | 76 | 契约形态在，但导出命名漂移、storage/context 占位未消费、workspace 未绑定、storage 注入未实现 |
| 文档-实现一致性 | 15% | 80 | Design/PROGRESS 极详尽，但 §8.2 / §9.3 / §19.1 / §5.2 个别声明超前于实现 |
| **加权** | **100%** | **83.8** | 92×0.20 + 88×0.30 + 78×0.20 + 76×0.15 + 80×0.15 |

**架构亮点（已核实）**

- **依赖方向有测试锁定**：`packages/core/test/boundaries.test.ts:12-27`（core 不 import server/web/cli）、`packages/protocol/test/boundaries.test.ts:46-57`（protocol 仅 zod）；`web` 仅依赖 protocol；`core/src` 中 `process.env` 仅出现在注释；`createCore` 强制注入绝对 `appHome`（`core-runtime.ts:98-100`）。
- **LangChain/LangGraph 真实使用且隔离**：`task-runtime.ts:3,880` 使用 `createAgent` / `createMiddleware`；`chat-model.ts:121` 以 `BaseChatModel` 适配自有 `ChatModelPort`，`agent/index.ts` 不导出（根入口不含 LangChain 类型）。
- **护栏完整**：max-rounds 无工具收尾 + `cache.prefix_changed(reason=max_rounds_finalize)`（`task-runtime.ts:462,636-661`）；循环检测（615-635,762-777）；连续工具失败上限（860）；token 预算（706-716）；溢出压缩重试一次（567-583）；取消/超时/晚到事件抑制（895-950）；终态补 dangling tool reply（979-1005）。
- **工具执行单一管道**：`tools/executor.ts:388-658`：schema 校验 → 路径上下文 → 权限判定 → headless 自动拒绝 → 持久化 Approval → handler → 截断/落盘 → durable 事件；写操作 per-path 锁（261-303）；凭证在 args/preview/事件/artifact 全链路掩码（314-370,412,631）。
- **上下文工程**：`context/manager.ts:262-288` 固定前缀不可变；`context/builder.ts:116-124` 双指纹；80% 阈值 + 最小间隔（382-413）；压缩事务外摘要 + 事务内冲突检测（422-545）；只按已存字节重建（186-218）；undo 前缀变化检测（655-708）。
- **存储与事务**：`storage/database.ts:119-150` 单写者串行事务（`BEGIN IMMEDIATE` + ALS 嵌套）；`session/store.ts:769-805` 事务内分配 seq + 唯一约束；`session/recovery.ts:41-110` 启动恢复不自动重试/放行审批；`server/sse.ts:112-137` seq 顺序器。
- **审查**：strict 校验 + 错误清单重试一次（`review/runner.ts:361-386`）；路径归一（`review/output.ts:213-247`）；MD/JSON 同源（250-309）；per-file 失败隔离（597-734）。

**架构问题 / 风险**

| ID | 严重度 | 问题 | 证据 |
|---|---|---|---|
| A-1 | 高（P0 文档+类型 / P1 代码） | **CoreRuntimePort v1 契约漂移**：① Design 声称导出 `CoreRuntimePort`，实际只有 `interface CoreRuntime`（无 `CoreRuntimePort` 导出）；② §19.1 `TaskRunInput`/`TaskResult` 签名与 `contracts.ts` 不一致（`tools?` 可选、`TaskToolEvent` 非 `ToolEvent`、`runTask` 是 `TaskRuntime` 方法而非顶层导出）；③ `TaskRuntimeOptions.storage/context` 被注入但 `task-runtime.ts` 从不读取（grep 0 命中）；④ `createCore().createTaskRuntime` 不绑定 workspace，缺 workspace 时每个工具静默失败“运行时未配置工作区/数据目录”（`task-runtime.ts:744-752`）；⑤ Design §19 称 H2 可注入自己的 `SqliteStorageFactory`，但 `CoreOptions` 无 storage 字段且 `createCore` 无条件创建 H1 存储（`core-runtime.ts:35-46,96-110`）；⑥ Design §5.2 的 `extra_body.thinking` 措辞过时（实现经 `modelKwargs` 发顶层字段，`llm/thinking.ts:76-98`、`llm/model.ts:295-298`）；⑦ Design `:801` 引用外部读者不可见的本地 `PROGRESS.md` | `docs/Design.md:194,219,230,424,480,801,806,809,811,840-874,898`；`packages/core/src/agent/core-runtime.ts:71-89,178-190`；`packages/core/src/agent/contracts.ts:173-244`；`packages/core/src/agent/task-runtime.ts:744-752` |
| A-2 | 高（同 F-3 / F-4） | LLM 归档摘要与会话结束记忆提取未接线，组合根未传 `summarizer` | 见 F-3 / F-4 |
| A-3 | 中 | server 路由直读 `ctx.storage` 共 38 处（`sessions.ts` 25、`system.ts` 8、`reviews-memory.ts` 5；含权限模式切换事务/审计事件拼装），弱化“server 只调 core 服务” | `packages/server/src/routes/sessions.ts:61-79,151-172` 等；PROGRESS Backlog 已披露 |
| A-4 | 中低 | 组合根重复：`server/src/context.ts:86-137,249-307` 与 `cli/src/commands/review.ts:129-172` 各自组装 ContextManager / ReviewRunner / timeoutSources / agent 缓存（均漏 summarizer） | 两处代码 |
| A-5 | 中低 | “通用” TaskRuntime 被 H1 需求渗透：`TaskRuntimeHooks` 10+ 字段、`TaskRuntimeOptions` 19 个可选字段；generic 路径仅 1 个测试；`core-runtime.ts:112` 暴露的 `tools.executor` 从未被 runtime 使用（`task-runtime.ts:256` 自建） | `packages/core/src/agent/contracts.ts:101-164,216-240`；`task-runtime.ts:256`；`runtime.test.ts:699` |
| A-6 | 中低 | 巨型模块：`session-agent.ts` 1162、`session/store.ts` 1075、`task-runtime.ts` 1067、`memory/service.ts` 860、`config/service.ts` 822、`permissions/risk.ts` 793、`review/runner.ts` 787、`context/manager.ts` 786 行 | 源码行数 |

---

### 4.3 代码质量 — 86.6 / 100（权重 20%）

| 子项 | 权重 | 得分 | 评分理由 |
|---|---:|---:|---|
| 类型与工具链 | 20% | 93 | `strict` + `noUncheckedIndexedAccess` + `noUnused*` + `verbatimModuleSyntax`；src 中 `any` / `@ts-ignore` / 非空断言 0 处；扣分：ESLint 仅 recommended + 2 条规则 |
| 错误处理与脱敏 | 20% | 86 | 统一错误类型与 `错误：` 文本、全链路掩码；扣分：终态持久化静默 catch、review 错误分类失真、凭证快照未掩码 |
| 测试与评测 | 25% | 88 | 478 个行为测试 + 3 e2e + 9 eval（trace/contract/cost），假模型耗尽即抛错防假通过；扣分：generic 路径、并发 CLI、Web 空路径、自动记忆提取无覆盖，测试临时目录不清理 |
| 并发 / 事务 / 资源清理 | 15% | 88 | 单写者事务、压缩冲突检测、per-path 锁、取消/计时器清理扎实；扣分：跨进程启动恢复竞态（F-2） |
| 可维护性 / 规范 | 20% | 78 | 命名/注释/文档串质量好；扣分：重复 helper / usage 汇总 / 回填、巨型文件、恒真代码、死接口 |
| **加权** | **100%** | **86.6** | 93×0.20 + 86×0.20 + 88×0.25 + 88×0.15 + 78×0.20 |

**代码质量亮点**：见 4.2 亮点；另：`core/test/*.test.ts` 以行为断言为主（并发压缩冲突、审批中取消、凭证仅内存可见、溢出重试、undo 恢复、并发 seq 唯一）；`web/test/markdown.test.tsx` 覆盖 XSS/危险链接/`innerHTML` 禁用；`server/test/api.test.ts` 校验所有 REST 响应形状与 protocol schema；eval 用例断言事件契约与 `tool.started/completed` 配对。

**代码质量问题清单**

| ID | 严重度 | 问题 | 证据 | 整改 |
|---|---|---|---|---|
| Q-1 | 中（P0） | 终态持久化异常被静默吞掉：`run.failed` 事件与会话 `status=error` 更新 `.catch(() => undefined)`，无日志无注释，违反 AGENTS“不允许静默吞掉异常” | `packages/core/src/agent/session-agent.ts:1051-1054` | P0-5 |
| Q-2 | 中（P1） | generic 预算裁剪 `messages = messages.slice(1)` 可能删掉带 `toolCalls` 的 assistant 或首条 task，留下孤立 tool 消息 / 非法请求（仅 generic + `maxContextTokens` 路径） | `packages/core/src/agent/task-runtime.ts:156-164` | P1-3 |
| Q-3 | 低 | 重复实现：`messageText`/`parseToolArgs`（`chat-model.ts:29-61` vs `task-runtime.ts:45-77`）、`isRecord` 5 处、usage 汇总 3 套、dangling tool 回填 2 套 | 对应文件 | P2-5 |
| Q-4 | 低 | 死代码/恒真：`emitEphemeral !== undefined` 恒真（`task-runtime.ts:807`）；`active = undefined` 重复多处；`core-runtime.ts:112` executor 未消费 | 对应文件 | P2-5 |
| Q-5 | 低 | 错误分类失真：`review/runner.ts:771-782` 将 DB/编程错误一并归 `io_error` | `packages/core/src/review/runner.ts:771-782` | P2-7 |
| Q-6 | 低 | 测试卫生：临时目录不清理（`core/test/helpers.ts:17-22`，`cra2-m2-tests` staging root 永不删除） | `packages/core/test/helpers.ts:17-22` | P2-6 |
| Q-7 | 低 | ESLint 仅 recommended + `consistent-type-imports`/`no-unused-vars`，缺 type-aware（`no-floating-promises`、`no-misused-promises`） | `eslint.config.js` | P2-6 |
| Q-8 | 低 | 审批 diff 预览为手拼 `+/-` 行（非真实 unified diff） | `packages/core/src/tools/executor.ts:182-211` | P2-12 |

---

### 4.4 文档 — 87.9 / 100（权重 10%）

| 子项 | 权重 | 得分 | 评分理由 |
|---|---:|---:|---|
| 内容完整性与准确性 | 40% | 88 | README/Design 结构完整、统计一致（478 测试 / 9 eval / 8 预设 / `allowBuilds` 均核实）；扣分：Design 个别章节与实现不一致（D-1） |
| 使用说明可执行性 | 25% | 92 | 快速开始、Web/CLI 用法、配置/环境变量、限制、开发命令清晰；`cra2 --help` 与实际参数一致；扣分：无演示视频/备份包说明 |
| 技术文档深度 | 20% | 92 | Design 19 章 + ADR + 风险 + 复用契约 + 工具/权限/上下文/记忆规格；扣分：个别接口声明需对齐 |
| 交付与提交指引 | 15% | 75 | 缺演示视频（可选）与备份包（学号姓名，<200M）指引、无截图/演示脚本、版本 0.0.0、Design:801 引用本地文件 |
| **加权** | **100%** | **87.9** | 88×0.40 + 92×0.25 + 92×0.20 + 75×0.15 |

**文档亮点**：README 覆盖项目说明 / 架构图 / 快速开始 / Web+CLI 用法 / 工具权限表 / 配置 / 限制 / 开发 / 路线图（`README.md:1-155`）；Design 与实现可逐项核对（M0–M6、8 预设、CLI 参数、eval 9 例、`allowBuilds` 等）；`AGENTS.md` 与 `docs/PROGRESS.md` 明确为本地维护、不入库（`README.md:145`），仓库卫生好。

**文档扣分项**

| ID | 问题 | 证据 | 整改 |
|---|---|---|---|
| D-1 | 设计文档与实现不一致：§5.2 `extra_body` 已过时（实现为 `modelKwargs` 顶层字段）；§8.2 LLM 摘要、§9.3 会话摘要提取未接线；§19.1 契约漂移；`:801` 引用本地 `PROGRESS.md` | `docs/Design.md:194,219,230,424,480,801,806,811,898`；`README.md:17` | P0-2 / P1-1 / P1-2 |
| D-2 | 缺提交物指引：演示视频（≤1 分钟，可选）与备份包（学号姓名，<200M）的准备方式未写入 README/Design | README/Design 全文无相关说明 | P1-8 |
| D-3 | 版本号 0.0.0：6 个 package.json 与 `cra2 --version` 均为 `0.0.0`，无发布标识 | `node packages/cli/dist/main.js --version` → `cra2 0.0.0` | P1-8 |
| D-4 | 无截图/GIF/演示脚本，外部读者只能跑起来才能看到界面（可选改进） | README 无图片 | P1-8（可选） |

---

## 5. 项目亮点（答辩 / 演示要点）

1. **不是玩具 loop**：真实 `createAgent` + middleware 护栏（轮次收尾、循环检测、连续失败上限、token 预算、溢出重试、取消/超时），11 个工具全部经统一权限/审批/审计/截断管道。
2. **缓存友好的上下文工程**：固定 system + canonical tools、只追加历史、尾部注入按字面落库、80% 阈值触发 epoch 压缩、双指纹 + 逐调用 cached tokens 统计（未知不写 0），达到生产级 Agent 上下文管理水平。
3. **有记忆、有审计、可恢复**：SQLite + FTS5(trigram) 为真源、Markdown 只读镜像、候选隔离/证据必填/脱敏；durable 事件按 seq 持久化并可 SSE 重放；`apply_patch` journal + 写前快照 + 按 turn 回滚。
4. **权限与安全边界清晰**：三模式 + 风险分类 + 服务端持久审批（可重连）+ headless 自动拒绝 + 硬拒绝/凭证/越界门禁 + 全链路掩码 + CSP/XSS 测试；且诚实声明“非沙箱”。
5. **工程化程度高**：严格 TS、478 测试 + 3 e2e + 9 eval 离线可复现、5 包分层有边界测试、Conventional Commits、Design 含 ADR 与风险清单。
6. **可演示的多入口**：Web（引导/流式对话/审批 diff/审查/记忆/用量）+ 薄 CLI（review/config/sessions/eval/uninstall）+ 离线评测报告。

---

## 6. 优化意见与整改清单

**优先级定义**

- **P0（下一轮必须）**：交付阻断、明确规则违反、文档承诺必须一致的问题。
- **P1（下一轮完成）**：显著影响评分维度或核心能力完整性的实质缺口。
- **P2（记入 Backlog，下一轮不做）**：打磨、重构、覆盖补强类。

### 6.1 P0（5 项）

#### P0-1 推送远端（提交阻断）

- **状态：✅ 已于 2026-12-29 评审收尾完成**——网络恢复后 `git push origin main` 成功，`origin/main == HEAD == 279a55b`（含 M6、chore、本评审文档）；匿名访问 GitHub 仓库返回 HTTP 200（public）。下一轮无需重复；后续整改 commit 仍需按流程推送。
- **问题与证据（评审时）**：`origin/main` 停在 `0670d8b`（M5）；本地领先 2 个 commit（M6 `e88f212` + `.gitignore` chore `87c7d86`）；`git push origin main` 超时。远端仓库缺少 M6（CLI、eval、uninstall、文档更新）即核心提交物不完整。
- **整改方案**：网络恢复后执行 `git push origin main`；用无痕/未登录浏览器或 `curl` 确认仓库为 public 且能看到 M6 文件与 `docs/Design.md`；再推送本评审文档 commit。若仍失败，在最终汇报中给出可复制命令与状态。
- **验收标准**：`git rev-parse origin/main` == `git rev-parse HEAD`；远程页面可匿名访问且包含 `packages/cli/src/eval/`、`README.md`、`docs/Design.md`、`docs/REVIEW.md`。
- **涉及**：git 远程（无源码改动）。

#### P0-2 CoreRuntimePort v1 契约对齐（文档 + 类型导出）

- **问题与证据**：见 A-1：Design `:806,811` 声称导出 `CoreRuntimePort`（实际只有 `interface CoreRuntime`）；§19.1 的 `TaskRunInput` / `TaskResult` 与实际 `contracts.ts` 不一致（`tools?` 可选、`TaskToolEvent`、`runTask` 为 `TaskRuntime` 方法）；§19.1 称 `createCore` 已绑定 `storage/context` 但 generic 路径不消费；`:898` 称 H2 可注入 `SqliteStorageFactory` 但 `CoreOptions` 无该字段；§5.2 的 `extra_body.thinking` 与实现（`modelKwargs` 顶层字段）不一致；`:801` 引用外部不可见的本地 `PROGRESS.md`。
- **整改方案**：
  1. `packages/core/src/agent/core-runtime.ts` 增加 `export type CoreRuntimePort = CoreRuntime;`（或在 `index.ts` 显式重导出），并补导出断言测试。
  2. 按实际类型重写 `docs/Design.md` §19.1 的类型块（`tools?`、`TaskToolEvent`、`runTask` 是方法、`CoreRuntimePort` 别名）；`TaskRuntimeOptions.storage/context` 的语义写明“v1 generic 路径暂不消费，P1-3 完成后更新”；`:898` 与 P1-3 的 storage 注入实现保持一致（不要先写未实现承诺）。
  3. §5.2 改为“经 `modelKwargs` 作为请求体顶层字段发送（Python SDK 的 `extra_body` 仅是合并语义）”；删除/改写 `:801` 对本地 `PROGRESS.md` 的引用。
  4. 本轮如尚未实现 P1-1/P1-2/P1-3 涉及的文档条目，先不写“已实现”，以最终实现为准同步。
- **验收标准**：`import type { CoreRuntimePort } from '@cra2/core'` 可编译（typecheck 通过）；新增/修改的契约测试断言根入口导出；`docs/Design.md` §5.2/§19.1 与声明/实现逐项一致；仓库内不再把 `extra_body` 当作线上字段描述。
- **涉及**：`packages/core/src/agent/core-runtime.ts`、`packages/core/src/index.ts`、`packages/core/test/*`、`docs/Design.md`。

#### P0-3 修复 Web 审查页“留空 = 整个工作区”返回 422

- **问题与证据**：见 F-1（`ReviewPage.tsx:94,197`；`reviews-memory.ts:124-134`；`scan.ts:187-189`）。
- **整改方案**：在 `ReviewPage` 的 `paths` 模式下，当输入为空时向请求体传 `paths: ['.']`（保持 API “paths 或 stdin 必填”的严格契约，不必改服务端语义）；若希望服务端也支持“默认整工作区”，需同步 Design §12.2 与 README，二选一，推荐只改 Web。
- **验收标准**：Web 审查页选择“路径 / 目录”且留空提交时返回 200，`ReviewTarget.kind === 'project'`、`root === 工作区根`；新增/修改测试覆盖（Web 单测或 `e2e/app.spec.ts` 增加留空路径审查步骤）；显式路径与 stdin 行为不变。
- **涉及**：`packages/web/src/components/ReviewPage.tsx`、`e2e/app.spec.ts` / `packages/web/test/*`。

#### P0-4 修复 CLI 与服务并发时的启动恢复竞态

- **问题与证据**：见 F-2（`storage/index.ts:57-64`、`core-runtime.ts:110`、`cli/src/commands/sessions.ts:37-43,299`、`cli/src/commands/review.ts:129-133`、`session/recovery.ts:41-101`）。服务运行期间执行 `cra2 sessions list/show/export` 或 `cra2 review` 会把 DB 中 `running` 的 run 标为 `interrupted`、turn 标 `failed`、写 `run.failed`，并 expire/cancel 所有 pending approvals；服务端随后审批返回 409，正在执行/等待审批的会话被破坏。无测试覆盖。
- **整改方案**：
  1. 打开存储前检测服务锁：`@cra2/server` 的 `getRunningServer(appHome)`（CLI 已依赖 `@cra2/server`）。`sessions` 与 `review` 在检测到活动服务时以 `recoverOnOpen: false` 打开存储（`createStorage` / `createCore` 透传该选项）；`sessions delete` 维持现有“服务运行中拒绝”。
  2. 不要把恢复逻辑改成“只在 serve 启动时跑”而丢掉其他场景的恢复：CLI 单跑（无服务）时恢复仍应执行；建议把锁检测封装为 CLI 共享 helper，并在 `cra2 review` 启动前同样检查。
  3. 补测试：构造带服务锁 + DB 含 `running` run 与 pending approval 的临时环境，执行 sessions list/show/export 与 review 后断言 run 仍 `running`、approval 仍 pending；无锁时仍正常恢复（现有 recovery 测试保持）。
- **验收标准**：上述测试通过；`packages/core/src/storage/index.ts` 的 `recoverOnOpen` 选项可通过 `createCore` 传入；Design §11.2/§14 补一句“服务运行期间 CLI 不执行启动恢复”；全量门禁绿。
- **涉及**：`packages/cli/src/commands/sessions.ts`、`packages/cli/src/commands/review.ts`、`packages/core/src/agent/core-runtime.ts`、`packages/cli/test/*`、`docs/Design.md`。

#### P0-5 消除终态持久化静默异常吞没

- **问题与证据**：见 Q-1（`session-agent.ts:1051-1054`：`appendDurable(run.failed).catch(() => undefined)`、`sessions.updateSession(status=error).catch(() => undefined)`，无日志无注释）。
- **整改方案**：保留“不覆盖原始错误、继续抛出”的语义，但让二次失败可观察：通过注入的 logger/诊断回调或把二次错误附加到 `run.failed` 的 error 数据/`TaskResult.error.message` 中（并写入可选事件字段时保持 protocol schema 兼容）；不要直接 `console.error` 硬编码在 core 内部。实现方式以不破坏 protocol schema 与冻结决策为准。
- **验收标准**：`session-agent.ts` 的终态持久化路径不再有裸 `.catch(() => undefined)`；新增单测模拟二次持久化失败并断言可观察的日志/错误信息；`pnpm typecheck/lint/test` 绿。
- **涉及**：`packages/core/src/agent/session-agent.ts`、相关测试。

### 6.2 P1（8 项）

#### P1-1 接入 LLM 归档摘要（Design §8.2）

- **问题与证据**：见 F-4（`Design.md:424`；`summary.ts:4-12,104-135` 已具备 `ContextSummarizer` 接口与失败回退；`server/src/context.ts:92-97`、`cli/src/commands/review.ts:139-144` 均未传 `summarizer`；生产恒为确定性折叠）。
- **整改方案**：
  1. 在 core 提供 `ChatModelPort` 驱动的摘要器工厂（输入：`sessionId`、消息、`previousSummary`、`maxTokens`；系统提示要求产出归档式摘要：目标/约束/决策/已完成/未决/失败与原因/文件路径/记忆 id；单次调用、无工具，超时/取消可中止）。
  2. 在 server 组合根按会话解析模型后把摘要器传给 `createContextManager`（模型切换后下一次压缩应使用当前模型）；在 CLI 的 `review` 组合根同样传入（review 会话的压缩也生效）。
  3. 摘要器异常/空输出/超限时复用现有 `generateSummary` 回退与 4000 token 截断；不得改变已有固定前缀与 `cache.prefix_changed` 语义（摘要写入新 epoch 消息）。
  4. 若某些组合根确实无法获得模型，则仍回退确定性折叠，并在日志/事件可观察（不静默）。
- **验收标准**：新增测试：① 触发压缩时摘要器被调用且传入正确消息与预算，生成的摘要写入新 epoch 消息；② 摘要器抛错/返回空时回退确定性折叠且 `usedFallback=true`；③ 摘要 ≤ 4000 tokens 截断标记；④ 无真实网络（fake model）；⑤ `pnpm test` / `test:e2e` 绿。
- **涉及**：`packages/core/src/context/summary.ts`（或新 `summarizer.ts`）、`packages/server/src/context.ts`、`packages/cli/src/commands/review.ts`、相关测试、`docs/Design.md`。

#### P1-2 接入会话结束记忆自动提取（Design §9.3 / README:17）

- **问题与证据**：见 F-3（`README.md:17`；`Design.md:475-480`；`memory/service.ts:284-305` 的 `commitSessionSummary` 无生产调用；`memory.test.ts:175` 是唯一调用点）。
- **整改方案**：
  1. 触发点：**会话归档（archive）时**执行一次提取（`SessionService.setArchived(true)` 或 server `PATCH /api/sessions/:id` 的归档分支；确认当前 Web/CLI 的归档入口，并支持幂等，避免重复提取——可用 durable 事件或会话字段记录已提取）。
  2. 提取器：使用会话当前模型做一次结构化候选提取（输入为会话摘要/最近消息的受控裁剪；输出 `{kind, scope, key?, content, evidence, importance?, ttl?}` 数组，仅当有值得长期保留的内容才产出）；只产候选，经 `MemoryService.commitSessionSummary` / `remember` 走既有校验（evidence 必填、密钥拒存、PII 掩码、去重/supersede、隔离规则）。
  3. 受 `settings.memory.enabled=false` 控制：关闭时不发起提取；提取失败/超时不得让归档失败（记录可观察错误，不静默）。
  4. 明确 README/Design 触发条件（“归档会话时”），若与 Design 原文“每轮/会话结束”有差异需同步文档。
- **验收标准**：新增测试：① 归档会话触发一次提取并写入 session_summary 记忆（evidence 必填、自动提交语义正确）；② 再次归档/重复调用不重复提取；③ `memory.enabled=false` 时无模型调用；④ 模型失败时归档仍成功且错误可观察；⑤ 提取结果含密钥/缺 evidence 时被拒绝/脱敏；⑥ 无真实网络。
- **涉及**：`packages/core/src/session/service.ts`（或 server 路由 + core extractor 模块）、`packages/core/src/memory/service.ts`、相关测试、`README.md`/`docs/Design.md`。

#### P1-3 generic TaskRuntime 真正可用（H2 复用，含 Q-2）

- **问题与证据**：见 A-1 ③④⑤、A-5、Q-2：
  - `task-runtime.ts` 从不读取 `options.storage` / `options.context`（grep 0 命中）。
  - `createCore().createTaskRuntime` 不绑定 workspace；缺 workspace 时每个工具返回“运行时未配置工作区/数据目录”（`:744-752`）而不是提前明确失败。
  - 预算裁剪 `messages.slice(1)`（`:156-164`）可能删掉带 `toolCalls` 的 assistant / 首条 task，留下孤立 tool 消息。
  - `core-runtime.ts:112` 暴露 `tools.executor` 但 runtime 在 `task-runtime.ts:256` 自建 executor；`CoreOptions` 无 storage 注入字段。
- **整改方案（任选实现细节，但须满足验收）**：
  1. `CoreOptions` 增加可选 `storage?: SqliteStorageFactory`（默认 `createStorage`），使 §19 的“H2 可注入自己的 storage 适配器”成立；`createCore` 内 memory/approvals/storageFactory 使用注入实例。
  2. `createTaskRuntime`（含 `createCore().createTaskRuntime`）：
     - generic 路径使用注入的 `ContextBuilder` 生成消息与指纹（至少调用 `buildRequest`/`fingerprint`，保留双指纹与 epoch 字段）；
     - 消费 `storage`：当 `storage` 提供且未显式给 `snapshots`/`patchJournals` 时，从 `storage` 派生（同时为工具补齐 `dataDir` 默认值），使 generic 工具写前快照/journal 真实生效；
     - 运行前校验：若工具集需要工作区而 `options.workspace` 缺失，在第一次模型调用前以结构化 `TaskResult.error`（如 `workspace_required`）或明确抛错返回，不能静默逐工具失败；
     - 预算裁剪按完整 turn 边界删除历史（绝不拆散 assistant `toolCalls` 与其 `tool` 回复，至少保留最近一条 task 消息）。
  3. 新增 generic 契约测试：`createCore()` → `createTaskRuntime({ llm: fake, permission, tools, workspace: core.tools.workspaceFactory(root), ... })` 执行 `read_file` → `write_file` 成功；`maxContextTokens` 裁剪后 tool 配对完整；注入自定义 `context`/`storage` 生效；无 workspace 时清晰失败。
  4. 在 `docs/Design.md` §19.1 补充最小 H2 接线示例（3-10 行），并同步签名（与 P0-2 一致）。
- **验收标准**：上述测试通过；`createCore` 注入 storage 的测试；Design §19.1 与实际声明/行为一致；`pnpm typecheck/lint/test/build` 绿。
- **涉及**：`packages/core/src/agent/core-runtime.ts`、`task-runtime.ts`、`contracts.ts`、`packages/core/test/*`、`docs/Design.md`。

#### P1-4 凭证写前快照 / artifacts 不得原文落盘

- **问题与证据**：见 F-5（`snapshot-store.ts:95-99` 原样写 `beforeBytes`；`README.md:113,126`、`Design.md` §6.2/§17 承诺 artifacts 一律掩码）。
- **整改方案**：
  1. 对凭证类路径（`workspace/credentials.ts` 判定）与工作区外拒绝路径：写前快照不保存原文——保存脱敏占位/不生成 `backup_path` 并标记不可恢复（或明确禁止凭证文件回滚），确保 `<dataDir>/artifacts/**` 不出现密钥原文。
  2. 同时审计 `apply_patch` 的 `patch_journal`/恢复日志、命令输出 artifact、审查报告中可能由凭证文件产生的内容，确认同样满足“artifacts 一律掩码”或明确文档例外。
  3. 文档写清具体保证（例如“凭证文件快照不保存可恢复原文/不提供回滚”）。
- **验收标准**：新增测试：审批通过后写入含 `sk-` 秘密的 `.env` 类文件 → `<dataDir>/artifacts/**` 全目录扫描不含该秘密；快照记录/回滚行为按文档可预期；其他路径的快照/回滚测试仍通过；文档与实现一致。
- **涉及**：`packages/core/src/storage/snapshot-store.ts`、`packages/core/src/files/write-file.ts` / `edit-file.ts` / `apply-patch.ts`（调用点）、`packages/core/src/workspace/credentials.ts`、测试、`README.md`/`docs/Design.md`。

#### P1-5 Web 保存设置不得遮蔽 `CRA2_EXEC_TIMEOUT`

- **问题与证据**：见 F-6（`SettingsPage.tsx:167`；`config/service.ts:575+`、`:790-807`；`config/settings.ts:51-63`；`README.md:119` 优先级）。
- **整改方案**：
  - 方案 A（推荐）：Web `SettingsPage` 保存时只发送**改动过的字段**（对 `settings` 做与初始快照的差异，生成部分 patch）；`updateSettings` 已支持 sparse merge。
  - 方案 B：服务端 `PUT /api/config` 对 `settings` 做“与当前解析设置比较，仅写入变化字段”的 diff，避免客户端全量默认值落盘。
  - 两者任选其一，并确保 onboarding 等其他写设置入口没有类似全量默认值落盘问题（检查 `completeOnboarding`）。
- **验收标准**：新增回归测试（web 或 server/config 均可）：无 `settings.json`、注入 `env: { CRA2_EXEC_TIMEOUT: '30' }` → 获取快照并保存无关设置（如 `permissionMode`）→ `settings.json` 不得出现 `command.timeoutMs` 默认值；`getExecTimeoutSeconds()`/有效超时仍为 30s；显式修改 `command.timeoutMs` 时正确落盘并优先生效；`pnpm test` 绿。
- **涉及**：`packages/web/src/components/SettingsPage.tsx`（或 `packages/server/src/routes/system.ts` + `packages/core/src/config/service.ts`）、测试。

#### P1-6 Web 记忆页默认展示项目记忆

- **问题与证据**：见 F-7（`MemoryPage.tsx:33-36`；`memory/service.ts:498-507,533`）。
- **整改方案**：`MemoryPage` 在 `workspaces` 有值时默认选中第一个工作区（或提供明确的“工作区”下拉并默认选中，`projectId` 传入请求）；`scope='all'` 时传 `projectId` 即可同时列出 user + 该项目记忆（`listMemories` 逻辑已支持）；保留“无 projectId 的 all 只查 user”的防泄漏规则不动。空状态给出提示。
- **验收标准**：新增/修改测试（web 单测或 e2e）：预置项目记忆（`scope=project`，带 `projectId`）与用户记忆，打开记忆页默认视图两者都可见；切换工作区/筛选正常。
- **涉及**：`packages/web/src/components/MemoryPage.tsx`、测试。

#### P1-7 `apply_patch` 无锚点纯新增 hunk 必须拒绝（而非静默插入顶部）

- **问题与证据**：见 F-8（`apply-patch.ts:105-110`、`patch-parser.ts:150-160`）。
- **整改方案**：在预校验阶段，Update hunk 若 `oldLines.length === 0` 且既无 `@@` 锚点也非 `*** End of File`，返回结构化 `错误：…`（提示需 `@@` 上下文或 `*** End of File`），不修改任何文件；保留 `@@` 锚定新增与 EOF 追加两种合法形态。
- **验收标准**：新增单测：无锚点纯新增 hunk 被拒绝且文件不变、内存预校验全成全败仍成立；已有 `@@` 新增、`*** End of File` 追加测试保持通过；`apply-patch.test.ts` 绿。
- **涉及**：`packages/core/src/files/apply-patch.ts`、`patch-parser.ts`、`packages/core/test/apply-patch.test.ts`。

#### P1-8 文档交付完善（提交物指引 + 版本号 + 本地引用）

- **问题与证据**：见 D-2 / D-3 / D-4 / A-1⑦（`README.md` 无演示视频/备份包说明；6 个 package 均 `0.0.0`；`Design.md:801` 引用本地 `PROGRESS.md`）。
- **整改方案**：
  1. README 新增“作业提交物 / 演示”小节：提交物清单（代码仓库、README/Design、演示视频可选）、1 分钟内演示视频的建议脚本（`pnpm install → pnpm build → pnpm cra2` 引导 → 会话发起 → 审批 diff → 回滚 → 审查页 → 记忆 → `cra2 review` CLI → `cra2 eval`）、备份包准备步骤（源码 + 文档，排除 `node_modules/`、`out/`、`.git/`、`.env*`、数据目录、PPT；包名按作业要求使用学号姓名、<200M；**不要把学号姓名写进仓库**）。
  2. 版本号统一改为 `1.0.0`（root + 5 个 package；`cra2 --version` 显示 1.0.0）；或说明版本策略。
  3. 删除/改写 `Design.md:801` 的本地文件引用（外部读者不可见）。
  4. 可选：添加 1-2 张界面截图或 GIF（不含个人信息/密钥）。
- **验收标准**：README 有新小节且步骤可照做；`node packages/cli/dist/main.js --version` 输出 `cra2 1.0.0`；`grep -n "PROGRESS.md" docs/Design.md` 无指向本地不可见文件的引用；仓库内无学号姓名/个人路径/密钥。
- **涉及**：`README.md`、`docs/Design.md`、root `package.json`、`packages/*/package.json`。

### 6.3 P2（记入 `docs/PROGRESS.md` Backlog，下一轮不做）

| ID | 事项 | 证据 / 说明 |
|---|---|---|
| P2-1 | server 路由直读 storage 收敛为 core 读模型服务（38 处：`sessions.ts` 25、`system.ts` 8、`reviews-memory.ts` 5；权限模式切换事务/审计事件拼装、会话详情多 repository 直读） | `packages/server/src/routes/*.ts`；见 A-3 |
| P2-2 | 统一组合根：`server/src/context.ts` 与 `cli/src/commands/review.ts` 各自组装 ContextManager/ReviewRunner/timeoutSources/agent 缓存，抽 core 工厂或共享 helper | 见 A-4 |
| P2-3 | generic TaskRuntime 去除 H1 渗透：`TaskRuntimeHooks` 10+ 字段 / `TaskRuntimeOptions` 19 个可选字段；`tools.executor` 暴露未用（`core-runtime.ts:112` vs `task-runtime.ts:256`） | 见 A-5 |
| P2-4 | 巨型模块拆分：session-agent 1162、session/store 1075、task-runtime 1067、memory/service 860、config/service 822、permissions/risk 793、review/runner 787、context/manager 786 行 | 见 A-6 |
| P2-5 | 重复/死代码收敛：`messageText`/`parseToolArgs` 重复（`chat-model.ts:29-61` vs `task-runtime.ts:45-77`）、`isRecord` 5 处、usage 汇总 3 套、dangling tool 回填 2 套；`emitEphemeral !== undefined` 恒真（`task-runtime.ts:807`）、重复 `active = undefined` | 见 Q-3/Q-4 |
| P2-6 | 工程卫生：ESLint 加 type-aware 规则（`no-floating-promises`、`no-misused-promises` 等）；测试临时目录清理（`core/test/helpers.ts:17-22` 的 `cra2-m2-tests` staging root） | 见 Q-6/Q-7 |
| P2-7 | 审查小项：`ReviewResult` 增加非空约束（`protocol/src/review.ts:16-26` 的 `files`/`summary`；Design §10.3 写“summary 必填”）；`review/runner.ts:771-782` 把 DB/编程错误误归 `io_error` | 见 F-10/Q-5 |
| P2-8 | 大文件 inline 审查预算：`review/runner.ts:236` 仅受 10 MiB 限制，2,000 行 × 2,000 字符理论 ~4 MB prompt；入口估算/预压缩或更严格字节上限 | 见 F-9 |
| P2-9 | 会话删除清理 artifacts（快照、审查报告、patch journal）——`session/store.ts:482-506` 只删 DB 行 | 见 F-11 |
| P2-10 | Web 打磨：语法高亮、`文件:行号` 点击跳转、工具完整输出 artifact 下载、右侧面板折叠 | README/Backlog 已列 |
| P2-11 | 测试与覆盖补强：真实 Windows 环境变量写入端到端（当前注入 exec 单测）、超大批量扫描/进程树 kill 压测、Web 可访问性；CI（当前无 `.github/workflows`，可加离线门禁） | 评审未覆盖项 |
| P2-12 | 审批 diff 预览改真实 unified diff（当前 `tools/executor.ts:182-211` 手拼 `+/-` 行） | 见 Q-8 |
| P2-13 | 本地维护文档一致性：`AGENTS.md` 仍写 `onlyBuiltDependencies`（实际/README/Design 为 `allowBuilds`）；把本清单同步到 `docs/PROGRESS.md` Backlog | 本地文件，不入库 |
| P2-14 | 既有 Backlog 保留项：向量检索（明确不做）、LSP/tree-sitter（不做）、per-model context window 元数据、SSE durable 慢消费者背压、LLM Rubric、记忆事件补偿撤销 API、`session_summary`/用户纠正自动提交已由 P1-2 覆盖 | `docs/PROGRESS.md` |

### 6.4 建议执行顺序与提交拆分

1. **P0-2** 契约/文档对齐 + `CoreRuntimePort` 导出（小步，先清文档债）。
2. **P0-5** 静默 catch 可观察化。
3. **P0-3** Web 空路径审查 + 测试。
4. **P0-4** CLI 并发恢复竞态 + 测试。
5. **P1-3** generic TaskRuntime（消费 context/storage、workspace fail-fast、裁剪保持 tool 配对、storage 注入）+ 契约测试/示例。
6. **P1-1** LLM 归档摘要接线 + 测试。
7. **P1-2** 会话归档记忆提取接线 + 测试。
8. **P1-4** 凭证快照/artifacts 掩码一致性 + 测试。
9. **P1-5** Web 设置默认值落盘修复 + 回归测试。
10. **P1-6** Web 记忆页默认展示项目记忆 + 测试。
11. **P1-7** `apply_patch` 无锚点新增拒绝 + 测试。
12. **P1-8** README 提交物指引 + 版本号 1.0.0 + 本地引用清理。
13. **收尾**：全量门禁（typecheck / lint / test / build / test:e2e）+ `cra2 eval` 9/9 + `pnpm install --frozen-lockfile --offline`；更新 `docs/PROGRESS.md` 与 `docs/REVIEW.md` §10 勾选；按 Conventional Commits 提交（建议每个 P 项一个 commit 或按包/主题合并）；`git push origin main`（网络失败则记录可复制命令）；最后尝试 **P0-1** 并确认远端。

### 6.5 完成定义（Definition of Done）

- [ ] P0-1…P0-5、P1-1…P1-8 全部满足各自“验收标准”。
- [ ] `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm test:e2e` 全绿；`node packages/cli/dist/main.js eval` 9 / 9。
- [ ] `pnpm install --frozen-lockfile --offline` 成功。
- [ ] `README.md` / `docs/Design.md` 与实现一致；新增行为均有对应文档与测试。
- [ ] 没有顺手做 P2 范围外重构（若某 P2 项是实现 P0/P1 的必要前置，在 PROGRESS 记录理由）。
- [ ] 更新 `docs/PROGRESS.md`（完成记录、Backlog、下一轮提示词）与本文件 §10 勾选；commit 并尝试 push。

---

## 7. 提交物与合规检查

| 检查项 | 状态 | 说明 / 证据 |
|---|---|---|
| 源代码仓库（GitHub/Gitee） | ✔ 已推送（2026-12-29 评审收尾） | `origin/main == HEAD == 279a55b`（含 M6 `e88f212`、`87c7d86` chore、本评审文档）；repo 为 public（匿名访问 HTTP 200）。后续整改 commit 需继续推送 |
| 文档 README.md / Design.md | ✔ 已入库 | 结构/内容/统计与实现基本一致；D-1～D-4 由 P0-2 / P1-1 / P1-2 / P1-8 修正 |
| 演示视频（≤1 分钟，可选） | ✖ 未提供 | 可选；P1-8 在 README 提供录制脚本/大纲 |
| 备份包（学号姓名，<200M） | ✖ 需用户本地完成 | P1-8 提供打包步骤（排除 node_modules/out/.git/数据目录/密钥/PPT）；仓库内不得出现学号姓名 |
| 仓库卫生（无 PPT/out/tmp/密钥/本机路径） | ✔ 通过 | `git ls-files` 267 项仅源码/测试/配置/README/Design；`.gitignore` 覆盖 `out/`、`.env*`、`AGENTS.md`、`docs/PROGRESS.md`、`*.pptx`；grep 仅测试占位 `sk-*`，无本机用户路径 |
| 公开仓库可访问性 | ✔ 通过 | 匿名 `curl` 返回 HTTP 200（public） |
| LICENSE | ✖（可选） | 无 LICENSE 文件；建议补 MIT 或课程作业声明（P2） |
| CI | ✖（可选） | 无 `.github/workflows`；可加离线门禁（P2-11） |
| 版本标识 | ⚠ | 全部 `0.0.0` → P1-8 改为 `1.0.0` |

---

## 8. 附录 A：Homework 2 复用就绪度（不计入 H1 总分）

> H2 工作区未纳入本次评审；以下只评估本仓库作为 vendoring 底座（`packages/protocol` + `packages/core`）的接口与边界是否就绪。

### 8.1 已核实

- **根入口导出**：`createCore`、`createTaskRuntime`、`buildRequest`/`compactHistory`/`fingerprint`、`ContextBuilder`、`TaskRuntimeOptions`、`CoreMemoryPort`、`CoreRuntime`；**未导出** `CoreRuntimePort` 名（仅注释提及）与顶层 `runTask`（它是 `TaskRuntime` 的方法）。
- **边界**：protocol 仅 zod（`protocol/package.json:21-23`）；core 无 server/web/cli import；core 无 `process.env` 全局读取（仅注入 env）；LangChain 类型未从 core 根入口泄露（`agent/index.ts` 未导出 `chat-model.ts`）；`web` 仅依赖 protocol；`createCore` 强制注入绝对 `appHome`。
- **未绑定项**：`createCore().createTaskRuntime` 不绑定 workspace；`TaskRuntimeOptions.storage/context` 未被 generic 路径消费；`CoreOptions` 无 storage 注入字段（见 A-1 / P0-2 / P1-3）。

### 8.2 H2 四维就绪度

| H2 维度 | 就绪度 | 本仓库提供的接缝 | 缺口 / 备注 |
|---|---|---|---|
| 流程完整性 | 部分就绪 | `TaskRuntime.runTask` 提供单节点执行（历史/预算/审批/取消/事件）；`createCore` 提供 LLM/工具/权限/存储工厂 | 无工作流图、Spec 编译器、checkpointer、编排器（按 Design §19 属 H2 自建） |
| Agent 协作 | 部分就绪（本体未就绪） | 可复用的审批回调、工具执行、`CoreEvent`/`eventSink`；各角色可独立传 `systemPrompt/history` 调 `runTask` | 无角色记忆命名空间、共享黑板/消息总线、委派、节点工作日志；`CoreMemoryPort` 仅通用记忆 |
| 可扩展性 | 部分就绪 | 注入式 `CoreOptions`（appHome/env/clock/fetch/envWriter）、可注入 permission/approval、纯函数 `ContextBuilder`、workspaceFactory、工具注册表 | P0-2 / P1-3：workspace 未绑定、`storage/context` 未消费、`CoreRuntimePort` 命名漂移、无法注入 storage |
| 文档 | 部分就绪 | §19/§19.1 清楚划分 vendoring 单元与 H1/H2 边界 | 草案与真实 `.d.ts` 不一致；缺最小 H2 接线示例；`VENDOR.json`/CHANGELOG 待 H2 侧补建 |

### 8.3 结论

H2 在 H1 侧的主要风险集中在 **P0-2（类型/契约命名）** 与 **P1-3（generic TaskRuntime 可用性与 workspace 绑定）**；完成这两项后即可作为 H2 的稳定 vendoring 底座。其余 H2 自身能力（图编排、角色记忆、节点工作日志、Spec 编译、编排器）按设计由 H2 工作区实现，本仓库不提前实现。

---

## 9. 下一轮 kickoff 提示词（可直接复制）

```text
请按 `docs/REVIEW.md` 执行 Homework 1 评审整改（工程整改，不是新里程碑功能开发）。

开工前：通读 `AGENTS.md`、`docs/Design.md`、`docs/PROGRESS.md`、`docs/REVIEW.md` 与 `README.md`。

范围：只做 `docs/REVIEW.md` §6 的 P0（P0-1 … P0-5）与 P1（P1-1 … P1-8）；§6.3 的 P2 全部记入 `docs/PROGRESS.md` Backlog，本轮不做、不顺手重构。遵守 AGENTS.md 全部冻结决策；不引入不必要的新依赖；不发起真实网络请求（测试内 LLM/HTTP 一律 mock/fake）。

已确认决策：
1. Design/README 承诺的 LLM 归档摘要（P1-1）与会话归档记忆自动提取（P1-2）选择“补实现”，不收敛文档；
2. CoreRuntimePort v1 契约漂移与 generic TaskRuntime 缺口（P0-2 / P1-3）纳入并修代码；
3. 本仓库是纯 Homework 1 项目，不触碰 Homework 2 工作区。

执行要求：
- 逐项按各条“整改方案”和“验收标准”实现，并补对应单测/回归/契约测试（含反例）；文档与实现必须一致；
- 每完成一个逻辑单元按 Conventional Commits 提交（`fix:`/`docs:`/`test:`/`refactor:` 等）；
- 全部完成后跑全量门禁：`pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm test:e2e`、`node packages/cli/dist/main.js eval`（应为 9/9），并验证 `pnpm install --frozen-lockfile --offline`；
- 更新 `docs/PROGRESS.md`（完成记录、Backlog、下一轮提示词）与 `docs/REVIEW.md` §10 勾选表；
- 尝试 `git push origin main` 并确认远端包含本次全部 commit（若网络仍失败，给出可复制命令并记录）；
- 最终向用户输出：整改总结（逐项 P0/P1 状态）、测试指南（可执行命令与预期结果）、切换提醒、下一轮提示词。
```

---

## 10. 整改勾选表（下一轮填写）

**P0**
- [x] P0-1 推送远端（2026-12-29 评审收尾已推送 `279a55b`；`origin/main == HEAD`；匿名访问 HTTP 200）
- [x] P0-2 CoreRuntimePort v1 契约对齐（`285db40`：导出类型别名 + 契约测试 + Design §19.1/§5.2/§801 修正）
- [x] P0-3 Web 审查页留空 = 整个工作区（`0b7d45d`：paths:['.'] + e2e 覆盖 kind=project）
- [x] P0-4 CLI 服务运行期间不触发启动恢复（`55c34fb`：activeServer 共享 helper + recoverOnOpen 透传 + sessions/review 测试）
- [x] P0-5 终态持久化静默 catch 可观察化（`78b0f46`：onDiagnostic + server logger + 测试）

**P1**
- [x] P1-1 LLM 归档摘要接入（`4d0ad3f`：createLlmSummarizer + server 按会话当前模型解析/CLI 接入 + 回退测试与文档）
- [x] P1-2 会话归档记忆提取接入（`d5085da`：归档触发提取、memory_extracted_at 幂等、memory.enabled 控制、失败可观察 + 测试与文档）
- [x] P1-3 generic TaskRuntime 可用（`13e4379`：context/storage 消费、workspace fail-fast、turn-safe 裁剪、CoreOptions storage 注入、契约测试/Design 示例）
- [x] P1-4 凭证写前快照/artifacts 不原文落盘（`aefb532`：凭证快照不写备份且回滚拒绝 + 审查报告掩码 + 测试与文档）
- [x] P1-5 Web 保存设置不遮蔽 `CRA2_EXEC_TIMEOUT`（`5960e87`：稀疏 diff 保存 + web/config 回归测试）
- [x] P1-6 Web 记忆页默认展示项目记忆（`0864f82`：默认选首个工作区 + e2e 项目/用户记忆与切换验证）
- [x] P1-7 `apply_patch` 无锚点纯新增 hunk 拒绝（`971b31e`：预校验拒绝 + @@/EOF 合法形态测试）
- [x] P1-8 文档交付完善（`7c306ec`/`e284717`：提交物/演示/备份包指引、版本 1.0.0 含 /api/health、本地引用清理）

**收尾**
- [x] 全量门禁绿（typecheck / lint / test 503 passed / build / test:e2e 3 passed / eval 9/9 / 离线安装通过）
- [x] `docs/PROGRESS.md` 与 `docs/REVIEW.md` 已更新；整改 commit 已推送 `origin/main`（`abba14f` 及收尾提交）；向用户输出总结与下一轮提示词

**最终交付确认（2026-12-29）**
- [x] 远端同步与匿名访问：收尾前本地 `HEAD == 9235df3`，GitHub API 确认 `origin/main` 同 SHA、仓库 `private=false`，匿名访问 `README.md`/`docs/Design.md`/`docs/REVIEW.md`/`packages/cli/src/eval/cases.ts` 均 HTTP 200（本机 `github.com`/`git ls-remote` 偶发连接重置，API 稳定；收尾 docs commit 推送后 `origin/main` 前移）
- [x] README/Design 与实现一致：只读子代理审计发现 7 处文档与实现不一致（模型切换按全局预算而非 per-model 上下文能力、environment/状态栏实际字段与 git、`patches/` fixture 目录、eval `allowExec` 仅 review 用例、记忆页镜像状态、未知思考挡位保留字段冲突、预设环境变量名），均已按实现修正文档（无代码行为变更）；README 演示步骤 1 补充“已有 `~/.cra2` 配置时用临时 `CRA2_HOME` 进入引导”的说明
- [x] 演示脚本与备份包步骤：演示脚本逐步可执行（e2e 覆盖 onboarding→写入/审批/diff→审查→记忆→设置）；`git archive --format=zip --prefix=code-review-agent2/ -o "../STUDENT_ID_NAME.zip" HEAD` 实测约 694 KiB（274 个文件 + 40 个目录条目），不含 `AGENTS.md`/`docs/PROGRESS.md`/`node_modules`/`.env*`/`out`/`.pptx`；学号姓名仅在本地按课程要求命名，未写入仓库
- [x] 全量门禁：typecheck / lint / test **503 passed**（protocol 60、core 357、server 21、web 12、cli 53；56 files）/ build / Playwright **3 passed** / eval **9/9** / `pnpm install --frozen-lockfile --offline` 通过
- [x] P2 未做（用户未指定，全部保持 `docs/PROGRESS.md` Backlog）；收尾 docs commit 提交并推送 `origin/main`（推送结果与最终 SHA 记录于 `docs/PROGRESS.md`）

---

## 11. 附录 B：评审局限

- 不发起真实 LLM 网络请求；真实供应商错误分支、SDK 实际重试行为、真实 API key 端到端未实测（由现有 fake HTTP/脚本化模型测试覆盖协议层）。
- 未做人工用户体验/可访问性/键盘路径的主观评估。
- GitHub 仓库公开状态在评审收尾网络恢复后已核验（匿名 HTTP 200）；评审过程中网络不可达期间未核验。
- H2 工作区未评审；§8 只评估 H1 侧复用契约。
- 行号基于 `87c7d86`；若后续提交改动文件，引用行号可能偏移，以符号/文件名为准。
- 全部子代理审计发现已由主评审回读复核关键项；未复核到的细节以代码现状为准，不应直接当作已确认缺陷。
