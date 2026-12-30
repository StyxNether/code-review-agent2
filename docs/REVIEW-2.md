# code-review-agent2 第二轮总审查与测试报告

- 日期：2026-12-30
- 被评审基线 commit：`dfaef7c60c678e031fd86b9820642cf2f54c18cf`（`docs: sync design and readme with audit hardening`）
- 评审对象：`code-review-agent2`（Homework 1 / H1）全仓源码、测试、文档与提交物
- 范围声明：**仅 Homework 1（H1）**。未读取、未修改、未触碰作业二（H2）工作区及任何 H2 事项；H2 复用评估不在本轮范围内。

---

## 1. Homework 1 PPT 技术要求与四个评分维度回顾

本轮以 Homework 1 PPT 的六项技术要求作为功能核对维度，以四个评分维度作为审查侧重（40% / 30% / 20% / 10%）：

| 维度 | 权重 | 本轮审查关注点 |
|---|---|---|
| 功能完整性 | 40% | Agent 循环、工具调用、CLI 与 Web 双入口、上下文与记忆、错误处理与重试、代码审查（含审查会话、导出、eval）在真实使用路径上的完整与正确 |
| Agent 架构 | 30% | 分层边界（`protocol ← core ← server ← cli`、`web → protocol`）、LangChain/LangGraph 隔离、权限/审批/硬拒绝、存储与真源、上下文前缀不变式、可审计性 |
| 代码质量 | 20% | 正确性边界、异步竞态、错误处理与可读性、重复实现、测试覆盖、资源与路径安全 |
| 文档 | 10% | README / Design / CLI `--help` / 示例脚本 / 备份包与实现一致性、可复现性、无隐私与密钥泄漏 |

PPT 技术要求（Agent 循环、工具系统、CLI/Web 入口、上下文与记忆、错误处理与重试、代码审查）的六项能力映射依据为仓库既有 README、`docs/Design.md` 与 H1 既有结构（本轮未直接解析 PPT 文件）。

---

## 2. 审查方法

本轮采用独立总审查流程，按以下顺序执行：

1. **5 路并行只读审计**：功能完整性、Agent 架构与安全、测试与运行验证、代码质量与可维护性、文档与提交物合规各 1 名审计员，并行只读审查源码/测试/文档，并按各自视角运行少量临时目录、不联网的只读探针或针对性单测。
2. **分诊去重**：对 47 条原始发现合并重复/同源项，按本轮范围与优先级筛选候选，其余列入驳回/范围外（不实施）。
3. **逐条独立确认**：对每条候选单独回读源码并（在可行时）用临时目录探针复现，精化问题描述、影响范围与修复要点；确认阶段驳回不成立或被既有规格覆盖的条目。
4. **分批修复**：将确认项分批做最小修复、补回归测试，并同步 `README.md` 与 `docs/Design.md`；不新增功能、不做破坏性公开 API 变更。
5. **2 名独立复核员迭代复核**：每批修复后由正确性复核与测试/文档/范围复核迭代检查，共 4 轮；复核员提出的需修项（should_fix）回修后再次复核。
6. **全量门禁**：工作流统一执行安装、类型检查、Lint、单测、构建、Playwright e2e 与离线 eval。
7. **全新最终验收人**：独立核对源码落地、测试断言、文档同步、工作区改动范围与门禁结果，给出验收结论。
8. **收尾**：提交整理员按逻辑单元整理本地提交、撰写本报告并更新本地 `docs/PROGRESS.md`（经 `git check-ignore` 确认被忽略，不入库）；**不执行 `git push`**。

> 说明：本报告的代码/测试/门禁数据来自本轮工作流各阶段真实记录；收尾整理员只执行了 Git 状态核对与本地提交，**未重跑全量门禁**（见 §9）。

---

## 3. 原始审计摘要与未覆盖声明

五路审计均以只读方式开展，未运行全量门禁（按要求由工作流统一执行），未进行真实 LLM/供应商网络请求，未检查或触碰任何 H2 工作区。各审计视角摘要与未覆盖声明如下：

### 3.1 功能完整性审计员

- **摘要**：审计 README/Design/PROGRESS/MODELS 与 core/server/web/cli 的 Agent 循环、工具、权限、上下文、记忆、审查、配置、服务端与 Web 关键路径，并运行若干仅使用临时目录、不联网且已清理的 Node 复现脚本。确认 11 项可核实问题，包括：服务端审查默认模型在启动时被冻结、启动恢复未补全悬挂工具调用且会话状态不复位、审查会话无法在 Web 中继续对话而直接破坏用户路径；Windows 命令开关被误判为工作区外路径、full 模式允许删除工作区根、普通命令输出的密钥未在持久化消息层掩码等护栏缺口。
- **未覆盖**：
  - 未运行全量门禁与 Playwright 浏览器用例（由工作流统一执行）；仅运行针对具体现象、使用系统临时目录并已清理的只读 Node 复现脚本。
  - 未进行真实 LLM/供应商网络调用，因此未实测 OpenAI 兼容供应商对悬挂 `tool_calls` 的具体 HTTP 400 响应；结论基于代码路径、事件/消息持久化结构及 OpenAI 兼容协议约定。
  - 未覆盖 Windows 真实 PowerShell/Git Bash 下 `run_command` 的完整端到端交互（只验证风险分类/PermissionEngine 决策）、真实环境变量 OS 持久化、真实浏览器焦点/SSE 长连接行为。
  - 未审查 H2 工作区或任何 H2 事项；文档仅按需读取 README/Design/PROGRESS 顶部与 Backlog/REVIEW/MODELS 相关部分，未逐行重读 REVIEW 全文或历史提交 diff。

### 3.2 Agent 架构与安全审计员

- **摘要**：核对分层边界、存储、路径/凭证/审批、artifact、SSE/认证与脱敏。分层与大部分硬化手段（workspace realpath/denied、artifact 读取白名单、Origin/Host/CSP、凭证快照脱敏、恢复不自动放行）整体到位。确认两处高危缺口：`grep`/搜索枚举不执行数据目录硬拒绝，可在数据目录位于工作区内时泄露 `models.json` 明文；命令替换/反引号在 `classifyCommand` 中提前返回 high（`credential/outside=false`、不检查 forbidden），使 full 模式及会话前缀命令规则可自动放行夹带硬拒绝/凭证读取的命令。另有权限模式切换对进行中 run 不生效、changes diff 未统一掩码、审计回调未接线、`listDir` 凭证目录门禁不一致、`safeFileSegment` 点段与两处 Design 文档偏差。
- **未覆盖**：
  - 未运行完整门禁或测试套件；未执行单个 vitest 测试文件，所有可执行验证为针对已构建 `packages/core/dist` 的只读 Node 探针与 grep/代码回读。
  - 未做真实 HTTP/浏览器渗透测试：SSE 重放顺序、Cookie/Origin/Host/CSP/安全头、认证态与静态托管仅通过代码回读判断，未启动服务验证。
  - 未对 `run_command` 风险解析做模糊测试/穷举；命令解析与硬拒绝类结论仅覆盖探针列出的样例，未证明不存在其他 tokenizer 边界。
  - 未在真实 Windows junction/UNC/大小写 NTFS 环境端到端验证 workspace/artifact/session-artifacts 清理；相关结论来自代码与单元测试阅读，未重跑这些测试。
  - 未检查 H2 工作区，未评估 H2 实际 vendoring 行为。
  - 未检查 e2e Playwright 运行结果与完整 Web 组件行为（仅回读 ChatView 权限下拉、Markdown、ToolCard 关键段）。

### 3.3 测试与运行验证审计员

- **摘要**：核对各包单测/helper、e2e 隔离与清理、eval 契约与成本断言、网络禁用护栏及 lint/tsconfig 覆盖；运行 4 个针对性测试文件（core `tmp-root`/`code-hygiene`/`command` 与 cli `eval`，全部通过）及若干 Node 只读验证片段。确认 9 项问题：真实输出截断缺陷（多字节 UTF-8 被按字节切分产生 U+FFFD，现有测试仅用 ASCII 未捕获）、Windows 非 Git Bash shell 路径测试空转、测试禁用网络仅有单文件守卫且与 Design 承诺不符、e2e 固定 sleep 导致弱断言/竞态、测试临时目录清理与 eval 统计/契约断言的多处覆盖缺口。
- **未覆盖**：
  - 未运行完整门禁；仅运行 4 个针对性 Vitest 文件：core `test/tmp-root.test.ts`（5 passed）、core `test/code-hygiene.test.ts`（9 passed）、cli `test/eval.test.ts`（7 passed）、core `test/command.test.ts`（16 passed），以及若干 `node -e` 只读验证；其它测试文件未逐条运行或逐断言复核。
  - 未运行 Playwright e2e（只静态审阅 e2e spec、fixture-server、fixture-home、global-teardown 与 playwright.config）。
  - 未在真实崩溃/并发 worker 场景复现临时目录残留（server/cli/eval 崩溃残留为基于清理代码路径的静态推断）；e2e 端口并发冲突未实测。
  - 未做真实 LLM/网络连通性验证（仓库约束禁止测试真实网络）；未读取或处理任何 H2 内容。

### 3.4 代码质量与可维护性审计员

- **摘要**：重点检查 Web 异步状态/错误处理、core 工具落盘与审批预览、记忆镜像失败可见性、文件 diff 与 apply_patch 边界、server 超时/错误分类及重复实现残留。共报告 12 条可核实问题（5 条中危、7 条低危），集中在真实 UX/数据丢失边界、审批预览误导、凭证路径枚举、静默吞错与两处重复实现。
- **未覆盖**：
  - 未运行任何门禁或测试（遵守只读约束），也未运行单个 Vitest 文件，全部结论来自静态阅读。
  - 未在浏览器中复现 SettingsPage 数字输入与 Onboarding 静默失败；结论基于 React 受控输入与异常传播代码路径。
  - 未逐条核对 `docs/Design.md`、README、MODELS.md 的全部文档一致性（属文档视角审计范围），仅引用 Design §6.2 作为凭证策略依据。
  - 未审计 H2 工作区及任何 H2 事项；未检查 `out/`、`dist/`、`node_modules` 等生成物。
  - 未深入评估协议 schema 全集、编码/归一化算法（`files/encoding.ts`、`normalize.ts`）与 `permissions/risk.ts` 全部分类分支的边界正确性，仅做点状抽查。

### 3.5 文档与提交物合规审计员

- **摘要**：文档与提交物合规总体扎实：README/Design/MODELS 的预设（9 个）、限制常量（2000 行/64 KiB、4000 字符、50000 字符、2 MiB）、CLI 命令与 `--help`（除 eval 一处）、版本号 1.0.0、eval 9/9、测试与 lint/tsconfig 说明基本与实现一致；六项技术要求与四个评分维度均可在 README/Design 找到对应说明；仓库无真实密钥/学号姓名/本机用户路径，本地文档与 PPT 未入库，`git archive` 实测约 0.85 MiB（377 条目）远小于 200 MB；本地工作区干净且 `origin/main == HEAD == dfaef7c`。发现 6 处文档/提交物层面的可核实不一致（eval 帮助文本最实质），均可直接修正文档/演示脚本，不涉及新功能。
- **未覆盖**：
  - 未运行完整门禁套件：`pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm test:e2e` 均未执行；测试/构建通过状态仅引用 PROGRESS 记载与源码静态核对，不能视为本轮实测通过。
  - 未联网：GitHub 仓库是否仍为 public、远端实际分支内容与匿名访问状态无法核实；仅核对本地证据（`origin` 指向 `https://github.com/StyxNether/code-review-agent2.git`，本地 `origin/main` 与 `HEAD` 均为 `dfaef7c`，工作区干净）。
  - 未验证备份包解压后的完整复现命令 `pnpm install --frozen-lockfile --offline && pnpm build && pnpm test`；仅实测 `git archive` 打包成功、大小 887,754 字节与内容清单。
  - 未检查/修改 H2 工作区及任何 H2 相关文件；`docs/REVIEW.md` 中 H2 复用评估仅按文档内容阅读。
  - 未发起真实 LLM/供应商网络请求，未验证 Web 页面交互与可访问性细节；未检查可选演示视频（仓库中不存在）。
  - 未逐项验证 `docs/REVIEW.md` 历史快照中记录的旧测试统计（478 passed / 52 files）与当前测试文件数的演变关系；该文件已明确标注为 `87c7d86` 快照，未作为缺陷计入。

---

## 4. 统计

| 项目 | 数量 | 说明 |
|---|---|---|
| 原始发现 | 47 | 5 路只读审计合计 |
| 分诊合并 | 4 组合并 7→4 项 | `grep/glob/list_dir` 数据目录与凭证枚举（3→1）、`apply_patch` Delete 的 stale 与大小限制（2→1）、Web 记忆/用量页竞态与覆盖缺口（2→1）、Design §9.4 召回查询（2→1） |
| 分诊候选（本轮应处理） | 30 | high 4 / medium 18 / low 8 |
| 确认（进入修复） | 29 | high 4 / medium 16 / low 9（`changes diff` 一项在确认时由 medium 下调为 low）；全部修复并补回归测试 |
| 分诊驳回/范围外 | 12 条（覆盖 13 条原始发现） | 未进入本轮范围（见 §7） |
| 确认阶段驳回 | 1 条 | `write_file` 覆盖写审批预览（属既有 Design §7 明确规格，见 §7） |
| 修复结果条目 | 37 | 确认 29 项 + 复核 4 轮追加修复 8 项（均为确认问题延伸的回归/遗漏，无新功能） |
| 未关闭评审意见 | 0 | 4 轮复核通过；仅余少量不影响通过的 nit（未列为未关闭问题） |
| 全量门禁 | 7/7 exit 0 | install / typecheck / lint / test / build / e2e / eval |
| 单元测试 | 733 passed | 五个包的 `Tests` 行合计 65 + 96 + 466 + 52 + 54 |
| Playwright e2e | 11 passed | 见 §9.3 |
| eval | 退出码 0 | 离线用例逐个 PASS（含 `review-stdin-clean` 等） |

原始发现 47 与分类的核对关系：47 = 30 个分诊候选覆盖的 34 条原始发现（合并 4 条重复：3→1 与两组 2→1 共减少 4 条）+ 12 条分诊驳回覆盖的 13 条原始发现（含 Design §9.4 2→1 合并）。

---

## 5. 已确认并处理的问题清单

> 每条包含：标题、位置、严重度、问题与证据、修复与测试、涉及文件、状态。严重度取自分诊/确认记录（`changes diff` 一项在确认阶段由 medium 下调为 low；`audit 回调` 为 medium 级质量/内存卫生项）。

### 5.1 高严重度（4 项）

#### 1. 服务端审查默认模型在启动时被冻结，引导选择其他预设后 Web 审查直接失败
- **位置**：`packages/server/src/context.ts:248-254`；`packages/core/src/review/runner.ts:281-291`；`packages/web/src/components/ReviewPage.tsx:115-126`；`packages/server/src/routes/reviews-memory.ts:124-134`
- **严重度**：high
- **问题与证据**：`createServerContext` 构造 `reviewRunner` 时只求值一次 `modelRef: defaultModelRef()`；无配置启动时回退为 `DeepSeek/deepseek-flash`，之后经引导选择 Kimi/OpenAI 等预设，审查请求不携带 `modelRef` 时仍回退到该过期快照，在 `llmForSession` 解析模型时报 `model_unavailable`（最终 HTTP 502 + `model_error`），并留下 `modelRef` 错误的 review session。运行期切换默认模型同样需重启才生效。独立复现输出 `审查模型运行失败：模型不可用：供应商 "DeepSeek" 未配置（可用：Kimi）。`
- **修复与测试**：`ReviewRunnerOptions.modelRef` 扩展为 `string | (() => string)`，`resolveModelRef` 每次 run 惰性求值（显式 `request.modelRef` 仍最高优先）；server 传入 `() => defaultModelRef()`。补充 core 惰性解析/显式覆盖单测，server 以 fetch 桩验证 onboarding(Kimi)→运行期切换 OpenAI→显式 `modelRef` 优先的端到端回归（断言 review session `modelRef` 跟随 `Kimi/kimi-k3` → `OpenAI/gpt-6-astra`）。
- **涉及文件**：`packages/core/src/review/runner.ts`、`packages/server/src/context.ts`、`packages/core/test/review.test.ts`、`packages/server/test/api.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/review.test.ts`（25 passed）；`pnpm --filter @cra2/server exec vitest run test/api.test.ts`（14 passed 当批）；两包 typecheck 通过。
- **状态**：已修复（fixed）

#### 2. 启动恢复未补齐悬挂 `tool_calls` 也未复位 `session.status`，崩溃重启后继续对话失败
- **位置**：`packages/core/src/session/recovery.ts:41-86`；对照 `packages/core/src/agent/session-agent-send.ts:165,237-259,329-334`；`packages/core/src/agent/session-agent-run.ts:85-154`
- **严重度**：high
- **问题与证据**：`recoverSessionState` 只把 run 标为 `interrupted`、turn 标为 `failed` 并写 `run.failed`、处理审批，未给已持久化 assistant `tool_calls` 追加合成 tool 回复，也未把 `sessions.status` 从 `running` 复位。复现显示恢复后 `session.status = running`，`prepareCall` 得到含 `call_abc/read_file` 的 assistant toolCalls 但无对应 tool 消息；OpenAI 兼容协议会拒绝未配对调用，且运行期回填仅扫描当前 turn，无法自愈旧 turn。
- **修复与测试**：`recoverSessionState` 扫描未 undone 的存活消息，复用 `findDanglingToolCalls` 语义同步追加合成 tool 消息（脱敏文本、原 `turnId`/`contextEpoch`）与经 Zod 校验的 `tool.started`/`tool.completed`/`message.completed` 事件（复用 turn 的 `runId`，幂等），末尾将仍为 `running` 的 session 复位为 `idle`；`sendMessage` 进入模型调用前增加整段存活历史的悬挂 `tool_calls` 兜底回填。新增部分已回复多 tool_calls、审批等待中崩溃、undone turn 不回填、`prepareCall`/续聊成功与二次恢复幂等用例。
- **涉及文件**：`packages/core/src/session/recovery.ts`、`packages/core/src/agent/session-agent-run.ts`、`packages/core/src/agent/session-agent-send.ts`、`packages/core/test/session-store.test.ts`、`packages/core/test/runtime.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/session-store.test.ts`（9 passed）；`test/runtime.test.ts`（24 passed）；`test/contracts.test.ts test/code-hygiene.test.ts`（13 passed）。
- **状态**：已修复（fixed）

#### 3. `grep`/`glob`/`list_dir` 与 Web 文件树未执行数据目录 hard-deny 与凭证过滤，可泄露数据目录明文和凭证清单
- **位置**：`packages/core/src/search/grep.ts:131-136`；`packages/core/src/search/glob.ts:49-75`；`packages/core/src/search/list-dir.ts:107-190`；`packages/server/src/routes/system.ts:325-336`
- **严重度**：high
- **问题与证据**：三个工具仅对显式 `path` 调用 workspace 解析，对返回/遍历项不检查 denied/credential；数据目录位于工作区内时，`grep --hidden` 会返回 `.cra2/models.json` 中的明文 `api_key`，`glob` 与 `list_dir`（含 Web `/api/workspaces/:id/files/tree`）会列出 `.cra2`、`.env`、`.ssh/id_rsa`、`*.pem` 等。探针输出 `grep` 返回 `api_key` 明文，`listDir('.ssh')` 返回 `id_rsa`。
- **修复与测试**：`grep` 将每条结果路径按 `workspace.rootReal` 解析并用 `isInside`/`isDenied`/`isCredential` 过滤；`glob` 结果循环过滤 denied/credential；`list_dir` 对显式凭证 path 结构化拒绝，walk 中对每个条目检查 `isDenied`/`isCredential` 后跳过且不递归（保留 `.github` 等普通隐藏目录）；server `mapFileToolError` 将凭证错误映射为 403 `credential_path`，Web 文件树继承 core 过滤。补 core 数据目录/凭证/自定义 `credentialPatterns` 回归与 server `files/tree` 根遍历、`?path=.ssh` 403 断言。
- **涉及文件**：`packages/core/src/search/grep.ts`、`packages/core/src/search/glob.ts`、`packages/core/src/search/list-dir.ts`、`packages/server/src/routes/system.ts`、`packages/core/test/search.test.ts`、`packages/server/test/api.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/search.test.ts`（14 passed 当批）；`pnpm --filter @cra2/server exec vitest run test/api.test.ts`（14 passed 当批）；typecheck 通过。
- **状态**：已修复（fixed）

#### 4. 命令替换/反引号绕过硬拒绝与会话规则门禁
- **位置**：`packages/core/src/permissions/risk.ts:728-735`；`packages/core/src/permissions/rules.ts:33-43`；`packages/core/src/permissions/engine.ts:242-253,277-283,311-313`
- **严重度**：high
- **问题与证据**：tokenizer 遇 `$()` 或反引号设置 `unparseable`，`classifyCommand` 即返回 `{level:'high', credential:false, outsideWorkspace:false}`，跳过 forbidden/credential/outside 判定；`matchCommandPattern` 的 `*` 正则未排除 `$(`、反引号、`>`/`<`，且 `normalizeCommand` 先折叠换行。结果：auto 模式下会话规则 `pnpm test*` 直接 allow `pnpm test $(rm -rf src)`、反引号版本、`pnpm test > out.txt`；full 模式对 `pnpm test $(rm -rf /)`、`cat $(echo .env)`、`cat $(echo /etc/passwd)` 直接 allow。
- **修复与测试**：`classifyCommand` 扫描 `$()`/反引号（尊重单引号字面量）并用占位符分析外层，递归分析内嵌命令并合并 forbidden/credential/outside/network 风险，保留 high + unparseable 标记；`matchCommandPattern` 对无通配模式做规范化精确比较，通配字符类排除 `; & | < > $ ( )`、反引号及 CR/LF；`normalizeCommand` 仅折叠空格/制表符以保留换行；`deriveCommandPattern` 在规范化前检查复合/重定向/换行/`$()`，命中返回精确命令串；`ruleMatches` 禁止 unparseable 命令被通配或工具级 allow 规则自动放行（仅同串精确规则可复用），engine full 模式对 unparseable 命令改为 ask。
- **涉及文件**：`packages/core/src/permissions/risk.ts`、`packages/core/src/permissions/rules.ts`、`packages/core/src/permissions/engine.ts`、`packages/core/test/permissions.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/permissions.test.ts`（29 passed 当批，含新增 `matchCommandPattern`/`deriveCommandPattern`/内嵌替换/engine auto+session_pattern 与 full 回归）；typecheck 与改动文件 eslint 通过。
- **状态**：已修复（fixed）

### 5.2 中严重度（17 项；其中 `changes diff` 一项在确认时下调为 low，实际 medium 16 + low 1）

#### 5. Web 打开审查会话后发送消息必因工具前缀不变式失败，审查会话在聊天页不可用
- **位置**：`packages/core/src/review/runner.ts:310-331`；`packages/core/src/agent/session-agent-send.ts:47-49`；`packages/server/src/context.ts:317-345`；`packages/core/src/context/manager.ts:310-318`；`packages/web/src/components/ReviewPage.tsx:355-361`
- **严重度**：medium
- **问题与证据**：审查会话以 `REVIEW_SYSTEM_PROMPT` + 受限审查工具（5/6 个）初始化并持久化 `toolsCanonicalJson`；ReviewPage“打开审查会话”在 ChatView 可继续输入，服务端默认 `SessionAgent` 未传 tools 时回退 11 个 builtin 工具，`ContextManager.prepareCall` 比对不等抛 `ContextError(static_prefix_changed)`，run 必失败（复现：`finishReason=error`, `code=static_prefix_changed`），且 UI 未展示该 run 错误（消息无回复）。
- **修复与测试**：采用只读方案：基于 review 记录或 `kind='review'` 的 run 可靠识别审查会话。core `sendMessage` 在未显式传入工具/systemPrompt 且非 review run 时抛 `AgentError(review_session_read_only)`；server `POST /api/sessions/:id/messages` 预检返回 409 `review_session_read_only`，并将该 AgentError 映射为 409；Web `isReviewSessionDetail` 识别审查会话并于 ChatView 隐藏输入/发送并显示只读说明。补 core 审查工具集持久化与拒绝发送、server 409、web 识别函数单测。
- **涉及文件**：`packages/core/src/agent/session-agent-send.ts`、`packages/core/src/agent/errors.ts`、`packages/server/src/routes/sessions.ts`、`packages/server/src/errors.ts`、`packages/web/src/state.ts`、`packages/web/src/components/ChatView.tsx`、`packages/core/test/review.test.ts`、`packages/server/test/api.test.ts`、`packages/web/test/state.test.ts`、`docs/Design.md`、`README.md`
- **验证**：core `test/review.test.ts`（25 passed 当批）；server `test/api.test.ts`（14 passed 当批）；web `test/state.test.ts`（6 passed）；三包 typecheck。
- **状态**：已修复（fixed）

#### 6. Windows 下 cmd 风格 `/s`、`/b` 等开关被当作绝对路径，`dir /s` 等命令在所有模式被拒绝
- **位置**：`packages/core/src/permissions/risk.ts:430-438,660-666,680-686`；`packages/core/src/permissions/engine.ts:277-283`
- **严重度**：medium
- **问题与证据**：`resolveTarget` 对不以 `-` 开头的参数做 `path.isAbsolute` 判定，`/s` 被解析为工作区外路径，导致 `dir /s`、`cmd /c dir`、`rmdir /s /q sub`、`del /s /q file` 等在 ask/auto/full 全模式被 `outsideWorkspace` 拒绝；`rm/rmdir/del` 分支后又落入未知命令分支二次扫描，附带多余“未知命令”原因。
- **修复与测试**：在 win32 工作区且命令属于 cmd/PowerShell 斜杠开关命令集合时，用按命令维护的显式白名单识别开关并在所有参数扫描分支跳过 `inspectPath`，同时排除 `/etc`、`/usr` 等真实根目录名；`rm/rmdir/del/erase` 与 `remove-item` 分支改为 else-if 链，消除落穿与重复原因；后续复核轮进一步补全白名单、否定前缀与带值/路径取值处理（见 §5.4）。保留 `cat /etc/passwd`、`cat ~/notes.txt`、`rm -rf /` 等反向门禁。补 win32 分类器/引擎 auto·full 回归。
- **涉及文件**：`packages/core/src/permissions/risk.ts`、`packages/core/test/permissions.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/permissions.test.ts`（29 passed 当批）；typecheck 与 eslint `--max-warnings 0` 通过。
- **状态**：已修复（fixed）

#### 7. `Remove-Item -Recurse` 删除工作区根未被 forbidden 拦截，full 模式自动允许
- **位置**：`packages/core/src/permissions/risk.ts:538-552`（对照 498-536）；`packages/core/src/permissions/engine.ts:306-317`；`docs/Design.md:376`
- **严重度**：medium
- **问题与证据**：`Remove-Item` 分支只检查 `isRootOrHomeTarget`（不含 `.`/`*`），未检查工作区根或数据目录；`Remove-Item -Recurse -Force .` 仅 high，full 模式直接 allow，违背 Design §7.3 “删除工作区根属于 forbidden 且硬拒绝不受模式影响”；`ri`/`rd` 别名也未进入删除分支。
- **修复与测试**：将 `remove-item`、`ri`、`rd` 并入统一递归删除分支：按 `options.cwd ?? workspace.root` 解析目标并调用 `workspace.resolve`，命中工作区根 bump forbidden `删除工作区根目录`，`*` 在 cwd 为工作区根时 bump `删除工作区根目录内容`，命中 denied 时 bump `删除数据目录`；非递归保持 medium、递归子目录保持 high。补分类器/引擎 full 模式断言，并被复核轮扩展至 PowerShell 递归缩写与别名（见 §5.4）。
- **涉及文件**：`packages/core/src/permissions/risk.ts`、`packages/core/test/permissions.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/permissions.test.ts`（30 passed 当批）；typecheck、eslint 通过。
- **状态**：已修复（fixed）

#### 8. 非凭证命令输出中的密钥只在 preview/artifact 掩码，SQLite 消息与 durable 事件仍持久化明文
- **位置**：`packages/core/src/tools/executor.ts:405-429`；`packages/core/src/command/runner.ts:433-444`；`packages/core/src/agent/session-agent-run.ts:352-380`；`README.md:129`
- **严重度**：medium
- **问题与证据**：非凭证分支 `persistedContent = result.content`，随后 tool message 原样写入 messages 与 `message.completed` 事件；只有 `tool.completed` preview 与 artifact 落盘做掩码。执行 `echo sk-abc12345` 后 `result.content`/`persistedContent` 均含原文，落库消息与 `message.completed` 事件均含原文，跨 run 重建上下文时再次进入模型。
- **修复与测试**：executor 非凭证分支改为 `persistedContent = maskSecrets(result.content)`，非凭证 artifact 写入/已有 `fullOutputPath` 同样掩码；保留 `result.content` 原文给本轮模型推理（`contentOverrides` 保持本轮可见原文、DB 掩码）；修正 `maskSecrets` 键值正则仅匹配水平空白，避免空值跨行吞掉下一行键名并保持行数不变。补 executor 级与 session-agent 级测试断言 messages 与 `message.completed` 不含 `sk-*`/`key=value` 原文。
- **涉及文件**：`packages/core/src/tools/executor.ts`、`packages/core/src/permissions/redact.ts`、`packages/core/test/tool-executor.test.ts`、`packages/core/test/runtime.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/tool-executor.test.ts test/runtime.test.ts test/credential-artifacts.test.ts test/m5-security.test.ts`（通过，含新增掩码用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 9. `apply_patch` `Delete File` 分支缺失 stale 校验与 10 MiB/二进制上限
- **位置**：`packages/core/src/files/apply-patch.ts:272-296`（对照 247,305-325,409-421）；`packages/core/src/files/write-file.ts:34-54`
- **严重度**：medium
- **问题与证据**：`Delete File` 分支仅检查存在/非目录后直接 `readFileSync`，无 `checkStale`（模型读取后文件被外部修改仍静默删除最新内容）与 `MAX_FILE_BYTES`/`detectUnsupported` 检查；删除 10 MiB+1 文件会整文件读入并生成等大快照备份，与 Update/Add 上限口径不一致。复现：Delete stale 返回“已应用补丁”，同 tracker 下 Update 返回“文件在读取后已被修改”；Delete 10,485,761 字节文件成功并生成等大快照。
- **修复与测试**：`Delete File` 预校验先 `statSync` 并在 `readFileSync` 前检查 `MAX_FILE_BYTES`，读取后再做长度兜底并调用 `checkStale`（mtime/size/hash）；stale 或超限返回结构化错误，不进入 planned、不创建 journal/快照。明确 Delete 不做文本解码，允许删除二进制/图片/PDF，并在注释与 Design/README 记录该策略。补多文件补丁含 stale delete 全成全败与超大 Delete 目标不产生 snapshot/journal 的回归测试。
- **涉及文件**：`packages/core/src/files/apply-patch.ts`、`packages/core/test/apply-patch.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/apply-patch.test.ts`（16 passed，含新增用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 10. 命令/工具输出截断按任意字节切分 UTF-8，多字节字符边界产生 U+FFFD 乱码且测试只用 ASCII
- **位置**：`packages/core/src/tools/artifacts.ts:16-29`；`packages/core/src/command/runner.ts:226-240`；`packages/core/src/search/grep.ts:164-171`；对照 `packages/core/test/command.test.ts:336-348`、`packages/core/test/tools.test.ts:195-201`
- **严重度**：medium
- **问题与证据**：`truncateToolContent`、`truncateHeadTail`、grep 首个文件块裁剪直接对 Buffer 做 head/tail 字节 `subarray` 后 `toString('utf8')`，切点落在多字节字符中间会生成 U+FFFD；OutputCollector 环缓冲 tail、`full()` 封顶、流式逐 chunk `toString`、`read_file`/审查首行预算裁剪与 changes 读取切片同构。复现 `truncateToolContent('中文🙂'.repeat(4000),1024)` 含 `\uFFFD`；现有测试只用 `'x'`/`'a'` 重复 ASCII。
- **修复与测试**：新增共享 `packages/core/src/util/utf8.ts`（`utf8CompleteEnd`/`utf8AlignStart`/`decodeUtf8Head`/`truncateUtf8HeadTail`），按实际保留字节重算 `omittedBytes`；接入 artifacts、command runner（含环缓冲 tail 对齐、`full()` 尾部裁整、`StringDecoder` 流式 onOutput）、grep 首块裁剪、read_file/审查首行预算裁剪与 changes 读取切片。补中英/emoji 混合场景的 command/tools/search 回归（含环缓冲尾部、模型截断、流式 delta 无 U+FFFD）。
- **涉及文件**：`packages/core/src/util/utf8.ts`、`packages/core/src/index.ts`、`packages/core/src/tools/artifacts.ts`、`packages/core/src/command/runner.ts`、`packages/core/src/search/grep.ts`、`packages/core/src/files/read-file.ts`、`packages/core/src/review/runner.ts`、`packages/core/src/read-model/changes.ts`、`packages/core/test/command.test.ts`、`packages/core/test/tools.test.ts`、`packages/core/test/search.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/tools.test.ts test/command.test.ts test/search.test.ts test/read-file.test.ts test/review.test.ts test/read-model.test.ts`（全部通过，含新增 UTF-8 用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 11. 权限模式在 run 开始时被捕获，运行中切换 `PATCH /api/sessions/:id` 不影响当前 run 的后续工具调用
- **位置**：`packages/core/src/agent/session-agent-send.ts:47,240`；`packages/core/src/agent/task-runtime.ts:789`；`packages/server/src/routes/sessions.ts:156-169`；`packages/core/src/permissions/engine.ts:519-521`；`packages/web/src/components/ChatView.tsx:553-563`
- **严重度**：medium
- **问题与证据**：`sendMessage` 启动时读取一次 `session.permissionMode` 并传给 TaskRuntime，每个工具执行复用该值；`PATCH` 切换只更新 DB 并调用 `runtime.permission.setMode`（仅发内存审计事件），不改变 evaluate 使用的 mode；UI 下拉未 disabled。用户在 full 运行中切回 ask/auto 后当前回合剩余写文件/命令仍自动放行，HTTP 仍返回 200。
- **修复与测试**：采用方案 A：`PATCH /api/sessions/:id` 对与当前模式不同的 `permissionMode` 切换先检查活动 run（`agent.getActiveRunId()` 或 `readModel.findRunningRun`），活动时返回 409 `run_active` 且不写库/不追加 `permission.mode_changed`；Web 抽出 `PermissionModeSelect` 组件，运行中 `disabled` 并带 title 说明，`changePermission` 同步防重入。补 server 活动 run 409 与 Web disabled 渲染测试，并同步 Design §7.1/§13 与 README。
- **涉及文件**：`packages/server/src/routes/sessions.ts`、`packages/web/src/components/ChatView.tsx`、`packages/web/test/permission-select.test.tsx`、`packages/server/test/api.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/server exec vitest run test/api.test.ts`（15 passed 当批，含 409/模式未变/无 `permission.mode_changed` 断言）；web `test/permission-select.test.tsx test/state.test.ts`（7 passed）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 12. 会话 changes diff 未对非凭证文件做 `maskSecrets`（确认阶段严重度下调为 low）
- **位置**：`packages/core/src/read-model/changes.ts:101-141`；`packages/core/src/files/diff.ts:12-31`；对照 `packages/core/src/permissions/engine.ts:349-353`
- **严重度**：low（原分诊 medium；确认时认定既有承诺仅覆盖凭证类路径，本质为掩码一致性/纵深防御缺口）
- **问题与证据**：审批 preview 对所有内容 `maskSecrets`，但 `computeSessionChanges` 对非凭证路径直接 `summarizeDiff` 返回原始 diff，由 `/api/sessions/:id` 与 Web 变更面板原样呈现。复现写入 `API_KEY = "sk-REAL-SECRET-1234567890"` 后变更 diff 含完整密钥，审批预览已掩码。
- **修复与测试**：非凭证分支在 `summarizeDiff` 前对 `beforeText`/`afterText` 应用 `maskSecrets`（保留行计数与路径头，凭证路径继续用占位符），并配合 `redact` 正则不跨行修正保证掩码不改变行数。新增 read-model 测试断言 `sk-*`/`api_key` 原文不出现、脱敏标记与行数计数正确、形如 `sk-secret-file.ts` 的路径头不被改写。
- **涉及文件**：`packages/core/src/read-model/changes.ts`、`packages/core/src/permissions/redact.ts`、`packages/core/test/read-model.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/read-model.test.ts test/permissions.test.ts test/credential-artifacts.test.ts test/m5-security.test.ts`（39 passed，含新增用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 13. `PermissionEngine` 的 `audit` 回调在组合根从未接线，`permission.allowed/denied` 仅存无界内存数组且不可读
- **位置**：`packages/core/src/permissions/engine.ts:74-82,139-157,522-524`；`packages/core/src/agent/core-runtime.ts:152-159`；`packages/core/src/runtime/composition.ts:194-202`；`packages/server/src/context.ts:175-181`
- **严重度**：medium（质量/内存卫生与可观测性；审批/模式切换的 durable 审计已由 `approval.*`/`permission.mode_changed` 满足）
- **问题与证据**：`evaluate`/审批/模式变更向每实例无上限 `auditLog` 追加事件并可选调用 `options.audit`，但所有生产组合根（server context、composition、review runner、cli eval）均未传 `audit`，也无 `getAuditLog` 消费者；长期运行会话的引擎数组单调增长且 allow/deny 决策（risk/rule/reason）无处持久化或输出。
- **修复与测试**：engine 给内存 `auditLog` 设容量上限（`DEFAULT_AUDIT_LOG_LIMIT=500`，可经 `auditLogLimit` 覆盖，保留最新事件），并让早期 forbidden/denied 分支的 audit payload 也带 `risk`；`createRuntimeSessionAgent` 与 `ReviewRunnerOptions` 新增 `onPermissionAudit` 透传；server `createPermissionFor` 将 `permission.allowed/denied` 接到 `logger.info` 输出脱敏结构化日志（`tool`/`effect`/`risk`/`reason`）。补容量上限、组合根回调与 server allow/deny 日志测试，并在 README/Design 明确 durable 审计与引擎级 audit 的边界（不新增 protocol 事件类型）。
- **涉及文件**：`packages/core/src/permissions/engine.ts`、`packages/core/src/runtime/composition.ts`、`packages/core/src/review/runner.ts`、`packages/server/src/context.ts`、`packages/core/test/permissions.test.ts`、`packages/core/test/runtime-composition.test.ts`、`packages/server/test/api.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/permissions.test.ts test/memory.test.ts test/runtime-composition.test.ts`（55 passed）；`pnpm --filter @cra2/server exec vitest run test/api.test.ts test/schemas.test.ts`（17 passed，含日志断言）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 14. 记忆编辑保存失败后仍无条件关闭编辑框，用户输入丢失
- **位置**：`packages/web/src/components/MemoryPage.tsx:137-154,416-421`
- **严重度**：medium
- **问题与证据**：`mutate()` 的 catch 只 `setError` 后正常 resolve，保存按钮 `.then(() => setEditingId(null))` 在任何失败（超 1000 字 422、密钥拒绝、网络错误）时同样关闭编辑态；再次编辑时用旧 `memory.content` 覆盖，用户刚输入内容丢失。textarea 无 `maxLength`/前端校验，超长可触发 422。
- **修复与测试**：抽出 `runMemoryMutation` 返回 `Promise<boolean>`：动作失败时设置 error 并返回 false，不再关闭编辑态；成功后刷新列表/search 的失败单独提示且不否定已保存结果；`mirrorStale=true` 时一次性 notice 提示镜像陈旧。MemoryPage 保存按钮仅在返回 true 时清 `editingId`/`editContent`。补成功/失败/刷新失败与镜像陈旧纯逻辑测试。
- **涉及文件**：`packages/web/src/components/MemoryPage.tsx`、`packages/web/src/memory-actions.ts`、`packages/web/test/memory-actions.test.ts`
- **验证**：`pnpm --filter @cra2/web exec vitest run test/memory-actions.test.ts test/onboarding-actions.test.ts test/settings-drafts.test.ts`（9 passed，含新增 3 用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 15. 引导页测试/完成路径静默吞掉参数校验与网络异常，点击无任何提示
- **位置**：`packages/web/src/components/Onboarding.tsx:70-105,122-145`
- **严重度**：medium
- **问题与证据**：`ensureSaved()` 把 `const request = buildRequest()` 放在 try 之前，`buildRequest` 对空供应商/Base URL/API Key、名称含 `/`、未选模型抛普通 Error；`handleTest` 的 catch 只处理 `ApiClientError`，`handleFinish` 用空 catch 依赖“ensureSaved 已展示错误”。因此自定义名称含 `/` 或清空预设 Base URL 走到第 4 步后，点击“测试/完成”完全无反馈；`api.testConfig` 的 fetch TypeError/SyntaxError 也静默。
- **修复与测试**：抽出 `onboarding-actions`（`ensureOnboardingSaved`/`testOnboardingConnection`/`finishOnboarding`）：`buildRequest` 移入 try 并统一 `setError`，busy 正确复位；test 路径对所有异常（含 TypeError/SyntaxError）显示错误；finish 不再空 catch，`onComplete` 失败也展示错误；保存前重置 saved 状态。补参数校验、网络异常、完成失败与成功路径纯逻辑测试。
- **涉及文件**：`packages/web/src/components/Onboarding.tsx`、`packages/web/src/onboarding-actions.ts`、`packages/web/test/onboarding-actions.test.ts`
- **验证**：`pnpm --filter @cra2/web exec vitest run test/onboarding-actions.test.ts`（3 passed）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 16. `updateMemory`/`softDeleteMemory` 丢弃镜像再生成失败结果，Markdown 镜像陈旧对调用方不可见
- **位置**：`packages/core/src/memory/service.ts:445-448,487`（对照 279-281,700-750）
- **严重度**：medium
- **问题与证据**：`regenerateMirrorSafe` 失败会记录 `staleTargets`，`remember`/`expireDue` 返回 `mirrorStale`，但 `updateMemory` 显式 `void mirrorStale;`，`softDeleteMemory` 不接收返回值；`confirmMemory`/`archiveMemory` 经 `updateMemory` 同样丢弃。编辑/确认/归档/软删除时镜像写入失败，HTTP 调用方与 UI 无任何信号。复现：阻塞镜像目录后 update/delete 返回对象无 `mirrorStale`，`getMirrorState().stale=true`。
- **修复与测试**：新增 `MemoryMutationResult{entry, mirrorStale}`；`updateMemory`/`confirmMemory`/`archiveMemory`/`softDeleteMemory` 均返回并透传 `regenerateMirrorSafe` 结果；protocol `MemoryUpdate/DeleteResponseSchema` 增加 `mirrorStale`；server `PATCH/DELETE /api/memory/:id` 返回 `mirrorStale` 并在陈旧时记录诊断日志；web api 类型与 MemoryPage 同步并提示陈旧。补 core 阻塞镜像后 update/confirm/archive/softDelete 均 `mirrorStale=true` 且 SQLite 真源正确、server 响应断言等测试。
- **涉及文件**：`packages/core/src/memory/types.ts`、`packages/core/src/memory/service.ts`、`packages/protocol/src/api.ts`、`packages/server/src/routes/reviews-memory.ts`、`packages/web/src/api.ts`、`packages/web/src/components/MemoryPage.tsx`、`packages/web/src/memory-actions.ts`、`packages/core/test/memory.test.ts`、`packages/server/test/api.test.ts`、`packages/web/test/memory-actions.test.ts`、`docs/Design.md`、`README.md`
- **验证**：core `test/memory.test.ts`（18 passed）；server `test/api.test.ts test/schemas.test.ts`（17 passed 当批）；web `test/memory-actions.test.ts`（3 passed）；typecheck 通过。
- **状态**：已修复（fixed）

#### 17. 设置页数值输入每次 onChange 直接 `Number()`，清空显示 0、输入小数被重置
- **位置**：`packages/web/src/components/SettingsPage.tsx:659-715`
- **严重度**：medium
- **问题与证据**：压缩阈值、命令超时、默认轮次/上限 4 个受控 `<input type="number">` 每次 onChange 直接 `Number(event.target.value)`：空串→0 并立即回显为 0；小数输入“0.”被浏览器清洗为空串→0→DOM 覆写回“0”，继续输入 9 得 9，触发 `threshold (0,1]` 校验失败；`timeoutMs`/rounds 清空为 0 同样非法。同页模型参数已用字符串草稿，行为不一致。
- **修复与测试**：新增 `settings-drafts`（`settingsDraftsFromSettings`/`settingsFromDrafts`）保存字符串草稿并在保存时按 schema 同口径校验（threshold (0,1]、timeoutMs 1–600000 整数、rounds 1–50 整数且 default<=limit）；SettingsPage 四组输入改为字符串草稿 + `text`/`inputMode`（避免 number 输入清洗中间态），加载/保存后同步草稿，保存前校验并展示可读错误，不发送非法数值；模型保存不丢弃未保存的设置草稿。补空串、`0.`、越界、小数/整数与默认>上限纯逻辑测试。
- **涉及文件**：`packages/web/src/components/SettingsPage.tsx`、`packages/web/src/settings-drafts.ts`、`packages/web/test/settings-drafts.test.ts`
- **验证**：`pnpm --filter @cra2/web exec vitest run test/settings-drafts.test.ts`（3 passed）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 18. 文件页陈旧响应 e2e 用固定 800ms sleep 等待 700ms 延迟，弱化保护验证
- **位置**：`e2e/app.spec.ts:1474-1476,1493-1495,1530-1532,1552-1554`
- **严重度**：medium
- **问题与证据**：“discards stale tree/change responses”通过 `page.waitForTimeout(800)` 等待路由内 700ms 延迟的旧响应；该断言在旧响应到达前即成立（页面已先清空），慢机或调度繁忙时旧响应晚到也能通过，陈旧响应丢弃逻辑未被真正验证；旧响应晚到还可能干扰后续断言。
- **修复与测试**：移除两处 `waitForTimeout(800)` 与 700ms 延迟，改为在路由中挂起可控 Promise gate：注册 `waitForResponse` 捕获旧 `ws-a` tree / `sess-a` detail 响应，切换目标并确认 loading 结束后再释放 gate，`await` 响应 `finished()` 并等待双 `requestAnimationFrame` 刷新 React 提交后断言旧数据不得覆盖；保留后续正向/错误断言。
- **涉及文件**：`e2e/app.spec.ts`
- **验证**：`pnpm exec playwright test e2e/app.spec.ts -g "files page discards stale"`（1 passed, 9.3s）；`pnpm exec tsc -p e2e/tsconfig.json --noEmit` 通过；`pnpm exec eslint e2e/app.spec.ts --max-warnings 0` 通过；`grep -n waitForTimeout e2e/app.spec.ts` 无输出。
- **状态**：已修复（fixed）

#### 19. Windows 无 Git Bash 时命令测试会静默跳过进程树终止或硬编码 POSIX `sleep` 失败；shell 探测未集成验证 pwsh/cmd
- **位置**：`packages/core/test/command.test.ts:11-16,285-331`
- **严重度**：medium
- **问题与证据**：`shellQuote` 两分支均原样返回 command 为空实现；超时/取消用例硬编码 `sleep 30`，cmd 下不存在；进程树用例在 shell 非 bash/sh 时直接 `return`（零断言计通过），Windows 无 Git Bash 时 `taskkill /T /F` 完全未验证；探测测试只用注入 `exists` 校验 `ShellInfo`，无用例真正在 pwsh/powershell/cmd 下执行命令。
- **修复与测试**：移除空操作 `shellQuote`，新增按 shell 类型生成延时的 `sleepCommand`（bash/sh `sleep`、pwsh/powershell `Start-Sleep`、cmd `ping`）；超时/取消新增 `metadata.timedOut`/`cancelled` 断言；进程树用例非 bash/sh 时用 `ctx.skip` 带明确原因；新增注入 `killTree` spy 断言超时与取消均以 `child.pid` 与 platform 调用；新增注入 pwsh/powershell/cmd `ShellInfo` 的真实执行用例（echo/Write-Output、`node -e`、`exit /b 3`、`exit 3` 与超时，缺失可执行文件或非 win32 显式 skip）。同时修复 cmd 回退下嵌入式引号被 Node 默认参数引号破坏的问题：`shell.kind==='cmd'` 时 spawn 使用 `windowsVerbatimArguments:true`。
- **涉及文件**：`packages/core/test/command.test.ts`、`packages/core/src/command/runner.ts`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/command.test.ts`（19 passed，含注入 cmd/powershell 与 killTree spy/超时/取消用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 20. `cra2 eval --help` 误称 agent 用例受 `allowExec` 控制，与 README/Design 及实现相反
- **位置**：`packages/cli/src/commands/eval.ts:15-20`
- **严重度**：medium
- **问题与证据**：`EVAL_HELP` 写“声明 allowExec 的 agent 用例会按权限模式在临时工作区执行本地命令”，但 README.md:101 与 Design.md:766 明确 `request.allowExec` 仅用于 review 用例（默认 false），agent 用例使用完整工具集且不读取 `allowExec`；实测 agent fixture 带 `request.allowExec:true` 会被严格校验以未知字段拒绝（允许键：`task, permissionMode, maxRounds, headless, maxTotalTokens, approvalPolicy`）。
- **修复与测试**：按 README/Design 与实现改写 `EVAL_HELP`：仅 review 用例可通过 `request.allowExec` 开启 `run_command`，agent 用例使用完整工具集、不读取 `allowExec`，命令受 `permissionMode`/`headless`/`approvalPolicy` 与工作区 cwd 约束。新增 `--help` 文案回归测试，并补充 agent fixture 带 `request.allowExec` 被严格校验拒绝的断言。
- **涉及文件**：`packages/cli/src/commands/eval.ts`、`packages/cli/test/eval.test.ts`
- **验证**：`pnpm --filter @cra2/cli exec vitest run test/eval.test.ts -t "documents review-only|rejects malformed nested"`（2 passed, 6 skipped）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 21. README 演示脚本引用的 `buggy.py` 在仓库中不存在，照做会失败
- **位置**：`README.md:154,156`
- **严重度**：medium
- **问题与证据**：演示步骤 4 提示输入 `buggy.py`，步骤 6 执行 `pnpm cra2 review buggy.py --json`，但仓库未跟踪任何 `buggy.py`（仅测试临时写入同名文件）；新克隆/解压备份照做时 Web 报文件不存在，CLI 返回退出码 2。
- **修复与测试**：采用方案 A：新增被跟踪的示例文件 `examples/buggy.py`（含空列表除零、空用户列表索引、裸 except 等明显缺陷，无真实密钥/个人路径），README 步骤 4/6 改为引用 `examples/buggy.py`，并说明演示工作区可使用仓库根目录或先把示例复制到工作区。
- **涉及文件**：`examples/buggy.py`、`README.md`
- **验证**：检查 README.md 两处引用均指向 `examples/buggy.py` 且文件存在（含缺陷文本、UTF-8/LF）；本次未运行完整演示脚本（需要真实模型/浏览器配置）。
- **状态**：已修复（fixed）

### 5.3 低严重度（8 项，其中 `changes diff` 已按确认降级列于 5.2）

#### 22. `grep` 在非 Git 仓库工作区不遵守 `.gitignore`，与 README 承诺不符
- **位置**：`packages/core/src/search/grep.ts:83-109,134`；对照 `packages/core/src/search/list-dir.ts:32-90`、`packages/core/src/search/glob.ts:61-74`；`README.md:107`
- **严重度**：low
- **问题与证据**：`grepFiles` 直接把目标交给 ripgrep，`rgArgs` 无 `--no-require-git`/`--no-ignore-parent`，也未像 `list_dir`/`glob` 那样在结果层用 `createGitignoreChecker` 过滤；ripgrep 默认仅在检测到 git 仓库时应用 `.gitignore`。探针显示无 `.git` 时 `.gitignore` 中忽略的文件仍被搜索返回，加 `--no-require-git --no-ignore-parent` 后仅返回未忽略文件；现有 grep 测试夹具主动写了 `.git/config` 掩盖了该缺陷。
- **修复与测试**：在 ripgrep 参数加入 `--no-require-git` 与 `--no-ignore-parent`，使工作区根与嵌套 `.gitignore` 在无 `.git` 工作区生效且不继承工作区之上父目录的忽略规则，与 `list_dir`/`glob` 边界语义一致；新增无 `.git` 工作区的根/嵌套 `.gitignore` 回归测试，并同步 Design §6.4 grep 规格。
- **涉及文件**：`packages/core/src/search/grep.ts`、`packages/core/test/search.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/search.test.ts`（16 passed 当批，含新增用例）。
- **状态**：已修复（fixed）

#### 23. `ReviewRunner` 未传入 `projectId`，审查 Agent 的 `memory_search` 无法检索项目记忆
- **位置**：`packages/core/src/review/runner.ts:61,318-319,502-541`；`packages/server/src/context.ts:248-266`；`packages/cli/src/commands/review.ts:166-181`；`packages/core/src/memory/service.ts:515-533`；`docs/Design.md:522-524`
- **严重度**：low
- **问题与证据**：`ReviewRunnerOptions` 支持 `projectId` 并传给 `SessionAgent`，但 server 与 CLI 均未传；三个审查形态经 `ensureWorkspaceId` 得到的 `workspaceId` 未作为 `projectId` 传入。`memory_search` 使用 `ctx.projectId`，缺省时 `searchMemories` 在 `scope=all` 且无 `projectId` 时退化为 `user`，项目记忆在审查会话中整体不可见（显式 `scope=project` 返回空；自动召回也只含 user）。复现：默认无 `projectId` 时 `未找到匹配的记忆。`，对照传 `projectId` 时返回项目记忆。
- **修复与测试**：在 `askWithRetry` 中以 `options.projectId ?? session.workspaceId` 作为 `projectId` 传给 `createSessionAgent`，覆盖 inline/stdin/project/per-file 及 server/CLI 多工作区场景；审查会话的固定项目记忆注入、召回与 `memory_search` 均按审查工作区隔离。新增测试为审查 workspace 及其他 workspace 写入项目记忆，断言 `memory_search` 显式 `scope=project` 与默认 `scope=all` 均只返回当前审查 workspace 记忆，且首轮固定注入不含其他项目记忆；同步 Design §10.3。
- **涉及文件**：`packages/core/src/review/runner.ts`、`packages/core/test/review.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/review.test.ts`（26 passed 当批，含新增 `scopes memory_search and pinned memory to the review session workspace`）；typecheck 通过。
- **状态**：已修复（fixed）

#### 24. `safeFileSegment` 允许 `.`/`..` 点段，`writeToolArtifact`/`run_command` 拼接 `sessionId` 可越出 artifacts 目录
- **位置**：`packages/core/src/util/fs.ts:12-15`；`packages/core/src/tools/artifacts.ts:33-42`；`packages/core/src/command/runner.ts:412-415`
- **严重度**：low
- **问题与证据**：`safeFileSegment` 仅替换 `[^A-Za-z0-9._-]+` 并 trim 下划线，保留纯点段：`safeFileSegment('..') === '..'`、`'.' === '.'`、`'.._'`/`'_.._'` 塌缩为 `'..'`。`writeToolArtifact` 与 command runner 用 `safeFileSegment(sessionId)` 直接 `path.join(dataDir,'artifacts',sessionSegment)`，通用调用方传入 `'..'` 时落盘到 `<dataDir>/<callSegment>.txt`，可越出 artifacts 目录覆盖数据目录 `.txt` 文件；探针证实 `writeToolArtifact(tmp,'..','call_1','LEAKTEST')` 写入 `<tmp>/call_1.txt`。H1 HTTP 会话 id 均由 `makeId` 生成不可直接触发，属公共 API 边界加固。
- **修复与测试**：`safeFileSegment` 在清洗/trim 后若结果恰为 `.` 或 `..`（含 `.._`、`_.._` 塌缩）回退 fallback；`writeToolArtifact` 与 command runner 写 artifact 前用 `path.resolve` + 严格包含校验确保目录/文件严格位于 `<dataDir>/artifacts` 内，否则抛错/不落盘；新增点段断言、`writeToolArtifact` 点段写入位置/可读性断言及 command runner `sessionId='..'` 的 `fullOutputPath` 包含断言，并同步 Design artifact 路径说明。
- **涉及文件**：`packages/core/src/util/fs.ts`、`packages/core/src/tools/artifacts.ts`、`packages/core/src/command/runner.ts`、`packages/core/test/artifacts.test.ts`、`packages/core/test/command.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/artifacts.test.ts test/command.test.ts test/review.test.ts`（55 passed，含新增用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 25. `MemoryService.expireDue` 已实现但生产路径从未调用，TTL 到期记忆状态永不转为 `expired`
- **位置**：`packages/core/src/memory/service.ts:700-750`；`packages/server/src/context.ts:143-155`；`docs/Design.md:501`
- **严重度**：low
- **问题与证据**：`expireDue` 负责把 `validUntil` 到期的 active 记忆标为 `expired`、写 `memory_events` 并刷新镜像，但仅 core 测试调用；server/CLI/Web 无调度或启动维护。通过 `remember ttl` 或 `POST /api/memory` 带 ttl 创建的记忆到期后 DB/API/`MemoryPage` 仍显示 `active`/“生效中”，也不产生 `expired` 审计事件；recall/search/selectPinned 仍按 `validAt` 过滤，不影响拼接上下文。
- **修复与测试**：server 启动时立即调用 `memory.expireDue`，并以 60s `unref()` 定时器持续扫描（`close()` 清理定时器）；`GET /api/memory` 与 `GET /api/memory/:id` 在读取前按需扫描 TTL；`cra2 review` 在启用记忆时启动前扫描。失败仅记录诊断日志/警告，不阻断读取。补 API 读取触发、启动扫描及事件/搜索排除测试，并同步 Design/README 的记忆维护语义。
- **涉及文件**：`packages/server/src/context.ts`、`packages/server/src/routes/reviews-memory.ts`、`packages/cli/src/commands/review.ts`、`packages/server/test/api.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/server exec vitest run test/api.test.ts`（18 passed 当批，含 TTL API 读取过期与启动扫描两条新增用例）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 26. eval 聚合缓存命中率丢弃 `cachedInputTokens`，混合缓存/未知调用时与单用例口径不一致
- **位置**：`packages/cli/src/eval/cases.ts:162-171,1096-1128`；`packages/cli/src/eval/types.ts:150-159`；`packages/protocol/src/usage.ts:37-38`；`packages/core/src/util/usage-summary.ts:97-115`
- **严重度**：low
- **问题与证据**：`EvalUsageSummary`/`toUsageSummary` 未携带 `cachedInputTokens`；`aggregateUsage` 用 `cachedInputTokens += item.usage.inputTokens`（用例全部输入，含未上报缓存步骤）作分母。现有 9 个 fixture 每用例全有或全无 `cachedTokens` 掩盖差异；构造混合用例（第 1 步 input 900/cached 300，第 2 步 input 1600 未知）实测 case 级 `cacheHitRate=300/900≈0.333`，totals 级 `300/2500=0.12`，违反 Design §4.1 的 `sum(cached)/sum(cachedInput)` 口径。
- **修复与测试**：`EvalUsageSummary` 增加可选 `cachedInputTokens`；`toUsageSummary` 透传 core 汇总的 `cachedInputTokens`；`aggregateUsage` 以有缓存数据用例的 `cachedInputTokens`（兼容旧报告时按 `cacheHitRate` 反推）作为命中率分母，不再把未知缓存用例的 `inputTokens` 计入分母，并在汇总输出 `cachedInputTokens`；补混合缓存/未知用例汇总断言并同步文档。
- **涉及文件**：`packages/cli/src/eval/types.ts`、`packages/cli/src/eval/cases.ts`、`packages/cli/test/eval.test.ts`、`docs/Design.md`、`README.md`
- **验证**：`pnpm --filter @cra2/cli exec vitest run test/eval.test.ts`（8 passed，全仓 9 个离线用例，断言 `cachedInputTokens` 求和与命中率仅按已知缓存输入加权）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 27. Web 记忆页/用量页缺少陈旧响应防护，且用量页无任何单测/e2e 覆盖
- **位置**：`packages/web/src/components/MemoryPage.tsx:66-88,195-250`；`packages/web/src/components/UsagePage.tsx:20-50`；对照 `packages/web/src/components/FilesPage.tsx:116-131`
- **严重度**：low
- **问题与证据**：`MemoryPage.loadMemories` 由 scope/projectId/复选框驱动但无请求序号/取消，旧响应可覆盖新结果并在 finally 提前关 loading；筛选变化不清理 `searchResult`，仍显示上次搜索结果。`UsagePage.load`/`loadSession` 无请求序号与卸载失效，快速点击不同会话时旧响应可覆盖新选择；用量页无任何单测/e2e（grep `UsagePage|usage-page` 无匹配）。
- **修复与测试**：新增 `createLatestRequestGate` 请求序号门；MemoryPage 为列表、搜索、事件详情加 gate/序号与卸载失效，筛选变化立即清除旧搜索结果并作废旧列表/搜索响应，异步刷新读取最新筛选/查询；UsagePage 为概览和会话调用明细加 gate/卸载失效与加载态，丢弃过期会话明细响应。补 web 单测（`latest-request.test.ts`、`usage-page.test.tsx`）与 Playwright 用例覆盖记忆筛选/搜索乱序响应和用量会话明细乱序响应。
- **涉及文件**：`packages/web/src/latest-request.ts`、`packages/web/src/components/MemoryPage.tsx`、`packages/web/src/components/UsagePage.tsx`、`packages/web/test/latest-request.test.ts`、`packages/web/test/usage-page.test.tsx`、`e2e/app.spec.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/web exec vitest run test/latest-request.test.ts test/usage-page.test.tsx`（2 files / 3 passed）；`pnpm --filter @cra2/web build && pnpm exec playwright test -g "memory and usage pages discard stale"`（1 passed）；`pnpm exec playwright test -g "critical path: onboarding"`（1 passed 回归）；web/e2e typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 28. 发送消息路由双 30s 超时竞争：`waitForDurable` 拒绝先触发通用 500 `internal_error`，`run_start_timeout` 分支几乎不可达
- **位置**：`packages/server/src/routes/sessions.ts:244,259-288`；`packages/server/src/sse.ts:94-100`
- **严重度**：low
- **问题与证据**：路由先创建 `waitForDurable(..., 30_000)`（内部 30s 定时器到期以普通 `Error('timeout waiting for durable event')` reject），随后又创建同样 30s 的 `timeoutPromise` 并 `Promise.race`；waiter 先注册，常规顺序下先 reject，路由走 `mapError` 兜底为 500 `internal_error` + 英文消息，`run_start_timeout`（500 + 中文可操作提示）不可达；且 `clearTimeout`/`waiter.cancel()` 在异常路径被跳过。复现 20/20 次命中 waiter 拒绝。
- **修复与测试**：`EventHub.waitForDurable` 超时改为抛可区分的 `DurableWaitTimeoutError`；`POST /api/sessions/:id/messages` 删除重复的 30s `timeoutPromise` 与不可达分支，仅由 waiter 持有单一超时，并在 `finally` 中 `waiter.cancel()`；捕获 `DurableWaitTimeoutError` 映射为 500 `run_start_timeout`（中文可读提示）。新增路由超时映射/取消与 `waitForDurable` 类型化超时测试，并同步 API 文档。
- **涉及文件**：`packages/server/src/sse.ts`、`packages/server/src/routes/sessions.ts`、`packages/server/test/message-timeout.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/server exec vitest run test/message-timeout.test.ts test/api.test.ts`（message-timeout 2 passed、api 17 passed 当批；含新增启动测试单独重跑 api 18 passed）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

#### 29. 工具输出截断落盘两套重复实现（`finalizeToolResult` 生产未用），落盘失败被空 catch 静默吞掉
- **位置**：`packages/core/src/tools/artifacts.ts:59-79`；`packages/core/src/tools/executor.ts:381-427`；`packages/core/test/tools.test.ts:203,216`
- **严重度**：low
- **问题与证据**：`artifacts.finalizeToolResult` 与 `executor.finishResult` 分别实现“超限截断 + 写 artifact + 设置 fullOutputPath”，`finalizeToolResult` 在生产代码中无人调用（仅测试引用），`executor` 另加凭证掩码分支；两处 `writeToolArtifact` 失败都用空 `catch` 吞掉（`command/runner.ts` 还有第三套带空 catch 的落盘），模型只看到“输出已截断”而无完整输出或诊断提示，违反 AGENTS“不允许静默吞掉异常”。
- **修复与测试**：`finalizeToolResult` 增加 `sanitize` 与 `onDiagnostic` 选项，成为统一截断+落盘实现，落盘失败调用诊断并追加“完整输出保存失败，仅返回截断内容”提示；`ToolExecutor` 两个分支改为调用 `finalizeToolResult` 并传入凭证/普通内容脱敏与诊断回调，移除重复逻辑与空 catch；`CommandRunner` 复用 `writeToolArtifact` 与同一失败提示/诊断。补普通与凭证 artifact 脱敏、落盘失败提示/诊断及 `finalizeToolResult` 失败路径测试，并同步 Design。
- **涉及文件**：`packages/core/src/tools/artifacts.ts`、`packages/core/src/tools/executor.ts`、`packages/core/src/command/runner.ts`、`packages/core/test/tools.test.ts`、`packages/core/test/tool-executor.test.ts`、`packages/core/test/command.test.ts`、`docs/Design.md`
- **验证**：`pnpm --filter @cra2/core exec vitest run test/tools.test.ts test/tool-executor.test.ts test/command.test.ts test/artifacts.test.ts test/memory.test.ts`（5 files / 64 passed 当批；修改后重跑 tool-executor 5 passed）；typecheck 与 eslint 通过。
- **状态**：已修复（fixed）

### 5.4 复核阶段追加修复（8 项，均为确认问题的回归/遗漏延伸）

以下条目在 4 轮独立复核中由复核员提出（should_fix），均核实并修复、补测试，不新增功能：

| # | 标题 | 位置 | 严重度 | 问题与修复 | 涉及文件 | 状态 |
|---|---|---|---|---|---|---|
| R1 | Windows 斜杠开关例外误放行根相对路径 `/cmd`、`/srv` 等，且 `cmd /c` 包装命令未递归分析 | `packages/core/src/permissions/risk.ts`；`packages/core/test/permissions.test.ts`；`docs/Design.md` | medium | 宽泛正则把 `dir /cmd`、`dir /srv`、`find /cmd`、`find /x`、`type /srv` 等当作开关放行（应为工作区外路径）；修复：改为按命令维护的显式开关白名单，未列出路径继续交给 `inspectPath`；`cmd /c|/k` payload 经 `analyzeCommandText` 递归分析并透传嵌套 depth，保留内部 forbidden/凭证/工作区外/网络风险，包装器自身仍标记 high。测试：permissions.test.ts 31 passed（win32 回归与反向护栏）。 | `packages/core/src/permissions/risk.ts`、`packages/core/test/permissions.test.ts`、`docs/Design.md` | fixed |
| R2 | `Remove-Item`/`ri`/`rd` 递归标志未识别 PowerShell 缩写与 `:$true` 形式，full 模式可绕过删除工作区根禁止 | `packages/core/src/permissions/risk.ts`；`packages/core/test/permissions.test.ts`；`docs/Design.md` | medium | 新增 `hasPowerShellRecurseFlag` 大小写不敏感识别 `-Recurse`/`-Rec`/`-R` 及 `:$true` 后缀（`:$false` 不视为递归），`remove-item`/`ri`/`rd` 统一使用（`rd` 同时保留 `/s`）；工作区根/数据目录命中 forbidden。测试：permissions.test.ts 31 passed（`-Rec`、`-Recurse:$true`、大小写变体、`ri`/`rd` 缩写与 engine full deny；`-Recurse:$false .` 为 medium）。 | 同上 | fixed |
| R3 | 消息发送路径审查会话只读检查构造完整 `SessionDetail` 并计算 changes diff，造成同步开销回归 | `packages/core/src/read-model/service.ts`；`packages/server/src/routes/sessions.ts`；`packages/core/test/read-model.test.ts`；`packages/server/test/review-session-check.test.ts`；`docs/Design.md` | low | 新增轻量 `CoreReadModel.listRuns(sessionId)`；server `isReviewSession` 改为 `listReviews({sessionId})` + `listRuns(sessionId).some(kind==='review')`，不再调用 `getSessionDetail`、不读 messages/snapshots/usage、不触发 `computeSessionChanges`。测试：`review-session-check.test.ts test/api.test.ts test/layering.test.ts`（3 files / 21 passed，含将 `getSessionDetail`/`listSessionChanges` 替换为抛错 spy 后发送仍 202）；`read-model.test.ts`（4 passed）。 | `packages/core/src/read-model/service.ts`、`packages/server/src/routes/sessions.ts`、`packages/core/test/read-model.test.ts`、`packages/server/test/review-session-check.test.ts`、`docs/Design.md` | fixed |
| R4 | Windows 斜杠开关白名单不完整且不支持否定前缀与带值形式，合法开关仍被当作绝对路径拒绝 | `packages/core/src/permissions/risk.ts`；`packages/core/test/permissions.test.ts`；`docs/Design.md` | medium | 补全并校对按命令维护的白名单（`dir c/n/4/AD/A`、`find v/c/i/n/?/off/offline`、`net`、`schtasks`、`copy`、`xcopy`、`robocopy`、`cmd x/y/r` 等）；`isWindowsSwitchArg` 支持 `/-C` 否定前缀及 `/A:-D`、`/O:N`、`/c:"..."`、`/lev:2` 等带值后缀，仅命中该命令白名单才视作开关；移除了 `find /s` 等不存在的开关，恢复工作区外判定。测试：permissions.test.ts 31 passed（合法开关非 outside 且 auto 不 deny；`find /s`、`dir /cmd`、`find /cmd`、`type /srv` 仍 outside/deny）。 | 同上 | fixed |
| R5 | PowerShell 递归删除标志未覆盖 `del`/`erase`/`rmdir` 别名与 `rm` 冒号布尔形式，full 模式可绕过工作区根硬拒绝 | `packages/core/src/permissions/risk.ts`；`packages/core/test/permissions.test.ts`；`docs/Design.md` | medium | 删除分支统一递归判定：`rm` 使用 `isRecursiveRm \|\| hasPowerShellRecurseFlag`；`remove-item/ri` 用 `hasPowerShellRecurseFlag`；`del/erase/rmdir/rd` 用 `hasFlag(['/s']) \|\| hasPowerShellRecurseFlag`；补充 `del -Recurse .`、`erase -Recurse:$true .`、`rmdir -Rec .`、`rm -Recurse:$true .` 的 forbidden 与 engine full deny 断言，`-Recurse:$false` 保持 medium。测试：permissions.test.ts 31 passed。 | 同上 | fixed |
| R6 | PowerShell `-Recurse` 无歧义前缀仅识别 `-R`/`-Rec`/`-Recurse`，`-Re`/`-Recurs` 等仍可绕过递归删除硬拒绝 | `packages/core/src/permissions/risk.ts`；`packages/core/test/permissions.test.ts`；`docs/Design.md` | medium | `hasPowerShellRecurseFlag` 覆盖全部无歧义前缀 `r/re/rec/recu/recur/recurs/recurse`，并支持 `-Recurse:$true`、`: $true`（冒号后空白再跟独立 `$true` token）与 `:$false`/`: $false` 非递归语义；命中后对 `Remove-Item`/`ri`/`rd` 及删除别名统一触发工作区根/数据目录 forbidden。测试：permissions.test.ts 31 passed（`-Re`、`-Recurs`、`-Recurs:$true`、`-Recurse: $true`、`rd -Recurs` forbidden/full deny；`-Recurs:$false` medium）。 | 同上 | fixed |
| R7 | `dir`/`find`/`findstr` 合法开关与带空格取值（`/n`、`/c`、`/4`、`/off`、`/c:"..."`）仍被误判为工作区外路径 | `packages/core/src/permissions/risk.ts`；`packages/core/test/permissions.test.ts`；`docs/Design.md` | medium | 值后缀匹配扩展为 `^([a-z0-9?]+)(?:[-:]([\s\S]+))?$`，允许 tokenizer 去引号后形成的 `/c:foo bar` 及 `/d:path`、`/lev:2`、`/grant:r`、`/exclude:file` 等含空格/路径/连字符取值；`dir` 白名单补齐 `c/n/4` 并支持 `/-c`、`/a:-d`，`find` 补齐 `i/off/offline` 并移除不存在的 `b/e/s`。测试：permissions.test.ts 31 passed（`dir /n /c /4 /a:-d /-c`、`find /i /off /offline`、`findstr /c:"foo bar"` 非 outside 且 auto 不 deny；`find /s`、`dir /cmd` outside/deny）。 | 同上 | fixed |
| R8 | 路径型 Windows 开关取值被整体跳过 `inspectPath`，`findstr /F:`/`/G:`/`/D:` 与 `xcopy /EXCLUDE:` 等可绕过工作区外/凭证门禁 | `packages/core/src/permissions/risk.ts`；`packages/core/test/permissions.test.ts`；`docs/Design.md` | medium | 抽出 `parseWindowsSwitchArg`（保留大小写与空格的原始取值），`isWindowsSwitchArg` 仅作布尔判断；新增 `windowsSwitchPathValues` 仅在路径型开关上提取值并交给 `analyzeSegment` 统一 `inspectPath`：`findstr /F:`/`/G:`（单文件，`-` 控制台跳过）与 `/D:`（按 `;` 拆分为多个目录）、`xcopy /EXCLUDE:`（按 `+` 拆多个文件）、`robocopy /LOG:/UNILOG:/JOB:/XD:/XF:/XC:/XN:/XO:/XX:/XY:`（按空白拆多路径）、`schtasks /XML:`；字面量取值开关（`findstr /C:string`、`dir /A:-D`、`robocopy /LEV:2`、`reg /D:data` 等）保持不按路径处理。测试：permissions.test.ts 31 passed（越界/凭证开关均 outsideWorkspace=true 且 auto/full deny；合法字面量/工作区内路径 outside=false）。 | 同上 | fixed |

> 复核记录中的 `fixOutcomes` 共 37 条（29 + 8），与上表一致。测试计数为各批修复时的定向运行结果；最终全量门禁结果见 §9。

---

## 6. 独立复核与最终验收结论

### 6.1 复核轮次与结论

本轮共执行 **4 轮**独立复核（每轮含正确性复核 + 测试/文档/范围复核），复核员共 2 名。最终 `reviewApproved = true`，`reviewIssuesOpen = []`（无未关闭阻塞意见）。

- **第 1 轮**：
  - 正确性复核：29 条确认问题的主体修复均在源码中落地且最小、向后兼容（文档与冻结决策一致）；但发现 Windows 斜杠开关修复引入两处权限边界回归/遗漏（短根路径不再判越界、`Remove-Item` 缩写/冒号递归开关绕过禁止），另有一处消息发送热路径性能回归，需修复后再通过。
  - 测试/文档/范围复核：全部 28 项确认问题的修复均可在源码中找到对应实现，新增/修改测试对核心修复点有真实断言（如 review 默认模型惰性解析的 server fetch 桩回归、启动恢复悬挂 `tool_calls` 的回填/续聊/幂等、Unix/Windows 权限规则、UTF-8 截断、持久化掩码、TTL 扫描、e2e gate 替代固定 sleep 等），README/Design 已同步且基本无夸大；未发现阻断或应修问题，仅余若干文档与测试覆盖的 nit。
- **第 2 轮**：
  - 正确性复核：第 1 轮三项问题主体已修复（`cmd /c` payload 递归分析、常见短根路径不再被当开关、审查会话只读检查改为 `listReviews`/`listRuns` 轻量查询），但 Windows 斜杠开关白名单不完整（`dir /n`、`/c`、`/4`、`/a:-d`、`/-c`、`find /i` 等合法开关仍被当越界路径全模式拒绝，属原问题残留/回退），且 PowerShell 递归删除标志识别未覆盖 `del`/`erase`/`rmdir` 别名与 `rm -Recurse:$true`，full 模式仍可绕过工作区根删除禁止。
  - 测试/文档/范围复核：本轮新增 3 项修复方向正确且有有效回归测试（定向运行 permissions/read-model 35 passed、review-session-check/api 19 passed），但两项 `risk.ts` 修复各留一个真实缺口：PowerShell 递归参数的其他合法缩写（如 `-Recurs`/`-Re`）仍绕过 full 模式工作区根删除 forbiddance；`cmd` 斜杠开关白名单不完整（`find /i`、`dir /n /c /4 /-c`、`findstr /c:"... ..."` 等合法开关仍被当作工作区外路径拒绝）。修复后可批准；其余为 nit。
- **第 3 轮**：
  - 正确性复核：第 3 轮修复已补全 `dir/find/net/schtasks/xcopy/robocopy` 等主要开关并统一 PowerShell 递归别名判定，先前 should_fix 主体已解决；但为支持带空格取值把开关值后缀放宽为任意字符后，带路径值的开关 token（如 `findstr /f:..\outside.txt`、`/g:<盘符>\outside\file`、`xcopy /exclude:<盘符>\outside\list`）整体跳过 `inspectPath`，工作区外路径/凭证判定出现回归，仍需修复。
  - 测试/文档/范围复核：第 3 轮新增 4 项修复（Windows 斜杠开关白名单补全与带值/否定前缀支持、PowerShell 递归别名与 `rm` 冒号布尔形式、PowerShell `-Recurse` 全部无歧义前缀、`dir/find/findstr` 合法开关与带空格取值）均在源码中核对为有效实现，回归测试断言真实（定向运行 permissions.test.ts 31 passed，node 探针验证语义），未发现新的阻断或应修问题；仅余若干文档/边界/测试 nit。
- **第 4 轮**：
  - 正确性复核：第 4 轮修复正确——路径型开关取值（`findstr /F:/G:/D:`、`xcopy /EXCLUDE:`、`robocopy /LOG:/JOB:/XD:` 等、`schtasks /XML:`）已在 `analyzeSegment` 中统一提取并经 `inspectPath` 执行工作区外/凭证判定，先前 should_fix 已解决且未发现新的安全边界回归；仅剩若干 fail-closed 的白名单/帮助降级小瑕疵（nit），不影响通过。
  - 测试/文档/范围复核：第 4 轮新增修复已在源码中核对，新增 win32 越界/凭证与反向护栏断言有效（定向运行 permissions.test.ts 31 passed），Design §7.3 同步准确；未发现新的阻断或应修问题，仅余此前若干文档/边界/测试 nit 与一个 pre-existing 的 HIGH 分支路径检查观察（不阻塞）。

**未关闭意见**：无（`reviewIssuesOpen: []`）。复核摘要中提及的 nit（文档措辞、边缘白名单 fail-closed 瑕疵等）不构成阻断，未作为未关闭问题保留。

### 6.2 最终验收

- 验收方式：全新最终验收人对当前工作区逐条只读核对，确认 29 项确认问题与复核期追加修复均在源码落地，有对应单测/集成测试与 README/Design 同步；核对工作区 diff 全在本轮问题范围内，无新功能、无 H1 越界、无 H2 触碰、无临时文件/密钥/个人信息。
- 验收补充抽测：`pnpm --filter @cra2/core exec vitest run test/permissions.test.ts test/session-store.test.ts test/search.test.ts`（56 passed）；`pnpm --filter @cra2/server exec vitest run test/api.test.ts -t "resolves the review default model"`（1 passed, 17 skipped）；基于 `packages/core/dist` 的只读 node 探针验证风险分类/规则/截断/路径段。
- 验收结论：**通过**（`finalAcceptanceIssues: []`，`accepted: true`，`canCommit: true`）。未发现 blocker 或 should_fix，仅余若干 nit。
- 验收未覆盖：
  - 未重跑全量门禁（按要求由工作流统一执行），全量结果依赖附带的退出码与输出摘要（install/typecheck/lint/test 733 passed 分项 65+96+466+52+54 / build / e2e 11 passed / eval exit 0）；本地仅另跑了上述定向测试与只读 node 探针；未重跑 Playwright/eval。
  - 未做真实网络/真实模型与浏览器交互验证（禁止联网）；e2e 仅依据门禁输出与源码/测试断言核对。
  - 按约束未读取、未触碰任何 H2 工作区；H2 相关边界仅通过 `git diff` 未见相关改动确认。
  - 未直接解析 Homework 1 PPT 文件；以 README/Design 与仓库既有 H1 结构作为 PPT 技术要求映射依据。
  - 最终验收针对的是当时尚未提交的当前工作区内容；提交/推送与 PROGRESS 收尾记录不在验收范围内（由收尾整理员完成本地提交，不 push）。

---

## 7. 未确认、驳回或转 Backlog 的问题及理由

### 7.1 分诊阶段驳回/范围外（12 条，覆盖 13 条原始发现）

| # | 原始条目 | 理由 |
|---|---|---|
| 1 | Design §9.4 召回查询由“用户消息 + 任务关键词 + 最近工具上下文”组成，实现仅传用户消息文本（F11/A9 合并 2→1） | 有效但仅为文档口径与低影响检索增强点，可改文档对齐或列后续增强；超出本轮优先级（30 条上限） |
| 2 | Design §6.2 称凭证模式“可由设置扩展”，但 `SettingsSchema` 无该字段、组合根也从不传 `credentialPatterns` | 低影响文档与实现不一致（当前无新增配置字段需求）；超出本轮优先级 |
| 3 | `Design.md:107` 仍引用未入库的 `docs/PROGRESS.md`，外部评阅人不可访问 | 低影响文档引用清理；超出本轮优先级 |
| 4 | README 备份包步骤只用 `git archive`，未说明如何把可选演示视频纳入压缩包 | 交付说明的低风险补充（视频为可选且 README 已说明 `git archive` 排除了未跟踪文件）；超出本轮优先级 |
| 5 | `docs/REVIEW.md` 未标注历史快照状态，且大量引用未入库的 `PROGRESS.md`/`AGENTS.md` 与内部 kickoff 提示词 | 历史评审文档的呈现/归档问题，不影响代码与可复现交付；超出本轮优先级 |
| 6 | `README:56` 审批 diff 预览说明遗漏“输入超过 256 KiB/2000 行直接省略预览”的实际行为 | 低影响文档补充；超出本轮优先级 |
| 7 | e2e `.mjs` 配置 `allowJs:true` 但 `checkJs:false`，与 README/Design“纳入 allowJs 检查”表述不符 | 低影响文档措辞/测试硬化问题；超出本轮优先级 |
| 8 | server/cli/eval 测试临时根崩溃后永久残留且无 `globalSetup`，`sweepStaleRuns` 无单测 | S9 已完成 core/e2e 清扫主干且正常路径各测试文件自清理；server/cli 属低危边缘加固；超出本轮优先级 |
| 9 | eval 契约断言只校验 envelope/payload schema 与 `toolCallId` 计数，未校验 seq 单调/唯一、started 先于 completed 与 `runId` 配对 | 测试断言增强建议，现有单测仍覆盖主要契约；低影响；超出本轮优先级 |
| 10 | `summarizeDiff` 对最大 10 MiB 输入同步无超时 diff，与审批预览的 256 KiB/100ms 限流不一致 | 仅在超大文件写入/编辑路径有潜在阻塞，属低危性能打磨；超出本轮优先级 |
| 11 | 审查读取失败用中文正则分类，“文件过大”被误归 `io_error` | 低危错误分类打磨（S8 已解决主要存储/内部错误分类）；超出本轮优先级 |
| 12 | 测试禁用真实网络仅有 eval 单点 fetch guard，缺少全局 socket/fetch 拦截 | Design §15 明确允许“socket 拦截或 mock”，现有测试均用脚本化假模型/fake HTTP，未发现实际真实网络路径；全局拦截属额外加固，不列本轮缺陷 |

### 7.2 确认阶段驳回（1 条）

| 原始条目 | 位置 | 驳回理由 |
|---|---|---|
| 覆盖已有文件的 `write_file` 审批预览把 before 当空文件，隐藏将被删除的原有内容 | `packages/core/src/tools/executor.ts:245-248` | 该行为是 `docs/Design.md §7`（403 行）明确规定的 `write_file` 审批预览规格（按新文件内容生成新文件式 unified diff）与既有实现选择，已被 README:56、PROGRESS 与 `tool-executor.test.ts:194-201` 记录/锁定，非回归也非未记录缺陷。按本轮“不含已接受的取舍/新功能”及冻结设计规则（不自行更改设计、新想法先记 Backlog 经用户确认），不直接改代码。若未来确需提升覆盖写审批透明度，应先经用户确认更新 Design §7/README 并记录 Backlog，明确覆盖前读取旧文件的凭证掩码策略、编码解码与覆盖时点陈旧性处理后再实施。 |

> 上述驳回条目均未修改代码；其中低影响项可按需在后续轮次作为文档/测试增强或 Backlog 处理，本轮不纳入。收尾打磨轮（2026-12-30，最后一个开发会话）已对 §7.1 的 12 条逐项处理/明确关闭，见 §13；本表的历史分诊理由保持不变。

---

## 8. 改动文件与本地提交列表

本轮基线为 `dfaef7c60c678e031fd86b9820642cf2f54c18cf`。工作区共修改 61 个跟踪文件、新增 14 个文件（`examples/buggy.py`、`packages/core/src/util/utf8.ts`、2 个 server 测试、4 个 web 源文件、5 个 web 测试），另新增本报告 `docs/REVIEW-2.md`；`docs/PROGRESS.md` 为本地维护（已 gitignore，不入库）。未提交 `out/`、`.zcode/`、`.v2c/`、`.video_agent/`、`docs/ORCHESTRATION.md` 等本地辅助物；未提交任何真实密钥/学号姓名/本机用户路径。

本地提交列表（按逻辑单元，**未 push**）：

| 序号 | Hash | Subject |
|---|---|---|
| 1 | `74f4b69` | `fix(core): harden command risk analysis and permission auditing` |
| 2 | `dc352f9` | `fix(core): harden tool output, artifacts and apply_patch boundaries` |
| 3 | `6e7f5da` | `fix(core): filter denied and credential paths in search tools` |
| 4 | `5ecd010` | `fix(core): repair dangling tool calls and reject review-session chat sends` |
| 5 | `761ea7f` | `fix(core): harden review runner defaults, memory scope and change diffs` |
| 6 | `0fa5771` | `fix(core): report mirror staleness on memory mutations` |
| 7 | `5255696` | `fix(server): align review model, audit, memory expiry and session guards` |
| 8 | `be9f774` | `fix(web): make review sessions read-only and lock permission mode during runs` |
| 9 | `dac50c8` | `fix(web): harden async state and form validation across pages` |
| 10 | `4a0a368` | `fix(cli): align eval aggregation and help with implementation` |
| 11 | `0993f7f` | `test(e2e): replace fixed sleeps with deterministic stale-response checks` |
| 12 | `32151b1` | `docs: sync design, readme and demo example with review hardening` |
| 13 | 本报告自身提交 | `docs: add second-round review and test report`（hash 见 `git log -- docs/REVIEW-2.md`，无法写入文件自身内容） |

各提交按包/子系统划分逻辑单元；同一文件若同时承载确认问题的多个修复片段（如 `context.ts` 的审查默认模型、审计接线与记忆 TTL 维护），随其主归属提交，未拆分单个 hunk；每个提交的文件集互不重叠，工作区无未提交的跟踪改动。

---

## 9. 全量门禁命令与结果

以下结果来自本轮工作流统一执行记录（收尾整理员未重跑全量门禁；最终验收另做了 §6.2 的定向抽测）。全部门禁 **exit 0**：

| 门禁命令 | 退出码 | 关键输出 |
|---|---|---|
| `pnpm install` | 0 | 依赖安装成功 |
| `pnpm typecheck` | 0 | 通过 |
| `pnpm lint` | 0 | 通过（`--max-warnings 0`） |
| `pnpm test` | 0 | 见下方测试汇总 |
| `pnpm build` | 0 | 见下方构建尾部 |
| `pnpm test:e2e` | 0 | **11 passed (21.3s)** |
| `pnpm cra2 eval` / `cra2 eval` | 0 | 离线用例逐个 PASS（含 `review-schema-retry`、`review-stdin-clean` 等，详见输出尾部） |

### 9.1 单元测试

`pnpm test` 汇总行（五个包的 `Tests` 行）：

```text
Tests  65 passed (65) | Tests  96 passed (96) | Tests  466 passed (466) | Tests  52 passed (52) | Tests  54 passed (54)
```

通过数合计：**65 + 96 + 466 + 52 + 54 = 733 passed**。

### 9.2 构建（`pnpm build`）输出尾部要点

```text
Scope: 5 of 6 workspace projects
packages/protocol build$ tsc -p tsconfig.build.json
packages/protocol build: Done
packages/core build$ tsc -p tsconfig.build.json
packages/web build$ vite build
packages/web build: vite v8.4.6 building client environment for production...
packages/web build: ✓ 498 modules transformed.
packages/web build: dist/index.html                   0.49 kB │ gzip:   0.30 kB
packages/web build: dist/assets/index-C5EoYA0g.css   37.00 kB │ gzip:   7.71 kB
packages/web build: dist/assets/index-DfY2GoDi.js   612.39 kB │ gzip: 187.36 kB
packages/web build: (!) Some chunks are larger than 500 kB after minification. ...
packages/web build: ✓ built in 372ms
packages/web build: Done
packages/core build: Done
packages/server build$ tsc -p tsconfig.build.json
packages/server build: Done
packages/cli build$ tsc -p tsconfig.build.json
packages/cli build: Done
```

说明：保留既有 Vite 大 chunk 警告（612.39 kB，gzip 187.36 kB），未新增 code-splitting 配置（不在本轮范围）。

### 9.3 e2e（`pnpm test:e2e`，Playwright / Chromium）

`Running 11 tests using 1 worker` → `11 passed (21.3s)`：

1. `critical path: onboarding → chat stream/tool/approval → diff → model switch → review → memory → settings`（6.9s）
2. `tool output artifacts can be previewed and downloaded without leaking server paths`（4.6s）
3. `denying an approval reports the reason back to the model without writing files`（997ms）
4. `CSP headers and no inline scripts`（313ms）
5. `file links show a readable prompt when no workspace is available`（393ms）
6. `right panel collapse persists, expands the main column, and works from the keyboard`（494ms）
7. `narrow viewport avoids horizontal overflow and keeps the chat key path usable`（825ms）
8. `approval modal traps focus, closes with Escape, and returns focus to its reopen control`（557ms）
9. `files page discards stale tree/change responses and exposes accessible errors`（879ms）
10. `memory and usage pages discard stale responses across filters, searches and session details`（863ms）
11. `overlapping preview and approval modals only let the top dialog handle Escape and Tab`（415ms）

### 9.4 eval

`eval` 退出码 0。输出尾部显示各离线用例断言全部 `[x]` 并通过（如 `review-schema-retry` 与 `review-stdin-clean` 的契约、trace、cost 断言；`review-stdin-clean` 保留未知缓存语义：输入 800、输出 90、缓存未知）。全仓共 9 个离线 eval 用例。

---

## 10. 未覆盖与限制

合并最终验收 `finalNotCovered` 与五路审计的未覆盖声明：

1. **未发起真实 LLM/供应商网络请求**：全部测试使用脚本化假模型/fake OpenAI 兼容 HTTP 服务/离线 eval fixture；未验证真实 DeepSeek/Kimi/OpenAI 等供应商的在线响应、悬挂 `tool_calls` 的实际 HTTP 400 行为、模型目录拉取或真实费用统计。本轮未联网核实 GitHub 远端状态与实际 `origin/main` 内容。
2. **未读取、未修改、未触碰任何 H2 工作区**：H2 相关事项（含复用评估）不在本轮范围；仅通过 `git diff` 未见 H2 相关改动确认边界。
3. **未重跑全量门禁**：全量门禁结果（install / typecheck / lint / test / build / e2e / eval）由工作流统一执行记录提供；收尾整理员仅执行 Git 状态检查、报告撰写、本地提交与 PROGRESS 更新，最终验收仅做定向抽测（core permissions+session-store+search 56 passed、server review 默认模型回归 1 passed、只读 node 探针），未重跑 Playwright/eval/完整安装构建。
4. **未做真实浏览器/操作系统端到端**：未在真实浏览器中验证 Web 页面交互与可访问性细节（e2e 为 Chromium Playwright 自动化，非人工交互）；未在真实 Windows PowerShell/Git Bash 下做完整 `run_command` 交互、真实环境变量 OS 持久化、真实 junction/UNC/大小写 NTFS 端到端验证；未在真实崩溃/并发 worker 场景复现临时目录残留或 e2e 端口并发冲突。
5. **未进行真实 HTTP/浏览器渗透测试**：SSE 重放顺序、Cookie/Origin/Host/CSP/安全头、认证态与静态托管以代码回读与单测/e2e 断言为主；未对 `run_command` 命令解析做模糊测试/穷举，未证明不存在其他 tokenizer 边界。
6. **未做真实供应商网络连通性与备份包解压复现**：未执行 `pnpm install --frozen-lockfile --offline && pnpm build && pnpm test` 的备份包复现流程；仅由文档审计员核对 `git archive` 打包结果（约 0.85 MiB / 377 条目）。本轮未运行完整 README 演示脚本（需要真实模型/浏览器配置）。
7. **未直接解析 Homework 1 PPT 文件**：技术要求与评分维度映射依据 README/Design 与仓库既有 H1 结构。
8. **未逐行验证全部文档与历史快照**：`docs/REVIEW.md` 为 `87c7d86` 历史快照，未逐项复算旧测试统计；文档审计只按需阅读 README/Design/PROGRESS 相关部分。
9. **本轮未实现的功能范围**：不新增功能、不做破坏性公开 API 变更、不处理 Won't 项、不实施 §7 驳回/Backlog 条目；公开 API 仅做向后兼容扩展（如 `ReviewRunnerOptions.modelRef` 增加函数形式、`onPermissionAudit` 可选回调、`CoreReadModel.listRuns`、`MemoryMutationResult`、`EvalUsageSummary.cachedInputTokens` 等；`updateMemory`/`confirmMemory`/`archiveMemory`/`softDeleteMemory` 返回结构由 `MemoryEntry` 调整为 `MemoryMutationResult`，调用方（server/web/测试）已同步，属仓库内公开服务的兼容性调整，需在 H2 复用时注意，但按约束未评估 H2）。
10. **本地辅助物不入库**：`docs/PROGRESS.md`、`docs/ORCHESTRATION.md`、`out/`、`.zcode/`、`.v2c/`、`.video_agent/` 等保持忽略，不纳入任何提交；本轮所有提交仅在本地，**未执行 `git push`**。

---

## 11. 结论

- 本轮在基线 `dfaef7c60c678e031fd86b9820642cf2f54c18cf` 上完成了对 H1 全仓的独立总审查与测试：5 路只读审计共提出 47 条原始发现，经分诊保留 30 条候选（high 4 / medium 18 / low 8），逐条确认 29 条（另 1 条确认阶段按既有 Design 规格驳回），其余 12 条（覆盖 13 条原始发现）按低影响/范围外驳回记录；确认项全部修复并补回归测试，4 轮独立复核追加修复 8 项回归/遗漏，最终无未关闭阻塞意见（`reviewIssuesOpen: []`、`reviewApproved: true`）。
- 最终验收对源码、测试、文档与工作区改动范围核对通过（`finalAcceptanceIssues: []`、`accepted: true`、`canCommit: true`），仅余不阻塞的 nit。
- 全量门禁 7 项全部 exit 0：单元测试 **733 passed**、Playwright e2e **11 passed**、eval 9 个离线用例通过、构建与类型/Lint 通过。
- 改动已按逻辑单元整理为 12 个 Conventional Commits（另加本报告提交），**仅本地提交、未 push**；工作区无未提交的跟踪改动；未提交本地辅助物；未包含真实密钥、个人信息或本机用户路径。
- 结论：**第二轮总审查与测试通过，可交付；H1 当前无后续断点，等待用户指示是否推送及后续任务。**

---

## 12. 编排器收尾复核与真实模型 smoke（主会话补记，2026-12-30）

- **全量门禁复跑**（工作流提交后由主会话独立执行）：`pnpm install --frozen-lockfile --offline`、`pnpm typecheck`、`pnpm lint`、`pnpm test`（**733 passed**：protocol 65 / web 96 / core 466 / server 52 / cli 54）、`pnpm build`（Vite JS 612.39 kB，gzip 187.36 kB）、`pnpm test:e2e`（Playwright **11 passed**，22.1s）、`node packages/cli/dist/main.js eval`（9 个离线用例 PASS）全部退出码 0；工作区干净。
- **真实模型 smoke**（用户明确授权，仅少量低频最小调用，控制成本；只由主会话手动执行，不进入自动化测试套件）：
  - Provider / 模型：DeepSeek `deepseek-flash`（`DeepSeek/deepseek-flash`，`https://api.deepseek.com`）。
  - 凭证与隔离：从本机 ZCode 供应商配置读取已有 key，仅在进程内通过 `CRA2_DEEPSEEK_API_KEY` 环境变量注入；使用临时 `CRA2_HOME`（内含不含 key 的 `models.json`）；未写入仓库、日志或持久配置；临时目录验证完成后已移入回收站；仓库工作区保持干净。
  - `node packages/cli/dist/main.js config test --json`：退出码 0，`status=ok`，`model=deepseek-flash`，`modelRef=DeepSeek/deepseek-flash`，约 2.0s（1 次最小连通性请求）。
  - `node packages/cli/dist/main.js review examples/buggy.py --json --permission auto --max-rounds 4`：退出码 1（`--json` 且检出【严重】问题的预期退出码），约 4.1s；返回单个文件 4 条 findings（含 `buggy.py:11` 严重问题：空序列触发 `ZeroDivisionError` 等），summary 为“审查了 buggy.py 共 26 行，发现 3 个确定的严重/一般缺陷（空序列除零、查找失败静默回退、裸 except 吞异常）及 1 条建议性改进项”。静态审查、未启用 `--allow-exec`、无真实命令执行或文件改动。
- **推送与最终状态**：编排器复核通过后已将本轮全部提交推送 `origin/main`；最终 HEAD 与推送结果记录在本地 `docs/PROGRESS.md`。原报告 §10 中“未重跑全量门禁 / 未执行 git push”为工作流收尾时点状态，现已由本节复核与推送结果覆盖。

---

## 13. 收尾打磨记录（最后一个开发会话，2026-12-30）

- 范围：Homework 1（H1）`E:\code-review-agent2`；不读取/不修改/不处理 H2 工作区。本轮为最后开发会话，不新增功能、不做破坏性公开 API/DB schema 变更、不处理 §7.2 的既有规格驳回；Backlog 清空（已完成项关闭，不做项明确移除，不再新增挂账）。
- **§7.1 十二条处理结果**：

| # | 处理结果 | 落地内容与证据 |
|---|---|---|
| 1 | 完成（文档） | `docs/Design.md §9.4` 改为：每轮自动召回以当前用户消息文本为查询、不拼接任务关键词/最近工具上下文；`memory_search` 以调用方 `query` 查询（对齐 `session-agent-send.ts` 与 `memory/tools.ts`）。 |
| 2 | 完成（文档/注释） | `docs/Design.md §6.2` 改为：额外凭证模式是 core 的 `WorkspaceOptions.credentialPatterns` 可选 API，v1 `SettingsSchema` 不暴露、组合根不传入；`workspace.ts` 字段注释同步。 |
| 3 | 完成（文档） | 移除 `docs/Design.md` 对本地未入库交接文档 Backlog 的引用；仓库跟踪文件不再引用本地辅助文档（历史报告 `docs/REVIEW.md` 保留并加历史快照声明）。 |
| 4 | 完成（文档） | `README.md` 备份包步骤补充可选演示视频说明：`git archive` 不包含未跟踪视频、不要为打包提交视频、解压后复制并重新压缩或追加、总大小保持 <200 MB、视频不得泄露密钥/个人路径。 |
| 5 | 完成（文档） | `docs/REVIEW.md` 顶部加入“历史快照（针对 `87c7d86`；后续见 `docs/REVIEW-2.md`）”声明，说明旧统计与本地文档引用仅代表当时状态。 |
| 6 | 完成（文档+边界修正） | `README.md` 审批 diff 预览说明补充：输入超过 256 KiB 或 2000 行，或 diff 计算超过 100ms 时省略预览并提示“变更内容过大，已省略预览”；同时将 256 KiB 改为按 UTF-8 字节计并修正行数计数（末尾换行不再多算 1 行），补多字节与 2000/2001 行边界单测。 |
| 7 | 完成（文档，未启用 checkJs） | `README.md` 与 `docs/Design.md §15` 统一改为：e2e fixture `.mjs` 纳入非类型感知推荐规则与 `e2e/tsconfig.json` 的 `allowJs` 语法/模块解析范围（`checkJs: false`，不做 JS 类型检查）；未强行开启 `checkJs`。 |
| 8 | 完成（清扫单测）+ 剩余关闭 | `packages/core/test/tmp-root.ts` 的 `sweepStaleRuns` 支持注入 `tmpDir`/存活性/时钟，新增死/活进程 staging root 与旧 legacy root 清扫单测；core `globalSetup/globalTeardown` 覆盖崩溃残留。server/cli/eval 正常路径均由测试文件 `afterAll`/`finally` 自清理；不引入跨包崩溃清扫基础设施（不挂账）。 |
| 9 | 完成（测试加固） | 新增 `packages/cli/src/eval/contract.ts` 并在 `cases.ts` 接入：durable 事件同会话 `seq` 唯一且单调递增、`runId` 与同会话 `run.started`/终态事件一一配对（重复/缺失/terminal 缺 envelope runId 均报错）、`tool.started/completed` 按会话配对且 `started` 先于 `completed`；新增 `packages/cli/test/eval-contract.test.ts` 覆盖正反例。 |
| 10 | 完成（代码/测试） | `files/diff.ts` 改为单次 `structuredPatch` + 100ms 超时；正常输出保持不变，超时返回“变更内容过大或差异计算超时，已省略预览”并用线性首尾行估算 `addedLines`/`removedLines`；新增 `packages/core/test/diff.test.ts`（常规/超长截断/强制超时）。 |
| 11 | 完成（代码/测试） | `review/errors.ts` 新增 `classifyReviewReadFailure`，`runner.ts` 统一使用；“文件过大”、目录/不支持/编码等归 `unsupported_file`，不存在→`not_found`，权限/工作区越界→`permission_denied`，其余→`io_error`；`review.test.ts` 增补分类断言。 |
| 12 | 完成（测试护栏） | 根目录新增 `vitest.setup.ts` 全局替换 `globalThis.fetch` 为抛错守卫，五个包（含新增 `packages/protocol/vitest.config.ts`）均接入并各自新增 `network-guard.test.ts` 断言已安装且调用会以守卫错误拒绝；需 HTTP 的测试继续注入 fake fetch/脚本化模型。 |

- **本轮顺手关闭的问题（不新增挂账）**：
  - `apply_patch` 多文件 `pathGlob` 规则：`permissions/rules.ts` 支持多目标路径判定（`allow` 须覆盖所有目标，`deny`/`ask` 任一匹配即生效），`engine.ts` 提供全部相对路径（空串代表工作区外目标，避免 allow 规则漏判越界目标）；新增权限单测。
  - 审批预览边界与文档对齐：256 KiB 按 UTF-8 字节计、行数精确计数（恰好 2000 行可用，2001 行省略），补边界测试。
  - `classifyReviewReadFailure` 采用消息前缀分类，避免路径名含“编码/不存在”等字样时误判。
  - `settings.json` 的 `compaction.threshold` 运行期动态读取：`ContextManager` 支持阈值 getter，server 组合根传入 `() => config.readSettings().settings.compaction.threshold`；新增 manager 单测与 server context 集成断言，运行中修改阈值下一次检查生效。
  - `sweepStaleRuns({ tmpDir })` 的清理校验使用注入临时根；`removeTempPath` 支持显式基目录，避免自定义 tmpDir 在 `os.tmpdir()` 外时静默不清。
  - 源码注释不再引用本地未入库交接文档；README 限制补充 LLM 重试沿用锁定版 LangChain `AsyncCaller` 策略（个别 4xx 也可能被重试）。
  - 本地 Backlog 已清空：历史已完成项移除，明确不做的项（H2/多 Agent、向量检索、LSP、PTY、自动更新、Rubric、记忆撤销 API、SSE 慢消费者背压、外部 eval 用例隔离、跨文件配置事务、per-server 内存/权限热刷新等）明确关闭，不再保留挂账项。
- **验证（本轮主会话实跑）**：`pnpm install --frozen-lockfile --offline`、`pnpm typecheck`、`pnpm lint`、`pnpm test`（**748 passed**：protocol 66 / web 97 / core 474 / server 53 / cli 58）、`pnpm build`、`pnpm test:e2e`（**11 passed**）、`node packages/cli/dist/main.js eval`（**9/9**）全部退出码 0；真实模型 smoke（用户授权，少量）：临时 `CRA2_HOME` + 进程内 `CRA2_DEEPSEEK_API_KEY`，`config test --json` exit 0，`review examples/buggy.py --json --permission auto --max-rounds 4` 预期 exit 1，两次 smoke 检出 3–4 条问题（覆盖 `buggy.py:11` 空序列除零、`:18` 查找失败回退/IndexError、`:25` 裸 except；严重级别归属随模型输出波动），临时目录已移入回收站，未写入仓库/日志。
- **最终状态**：H1 无后续断点，Backlog 为空，进入半冻结收口/提交材料阶段。
