# code-review-agent2 · 代码审查与编码助手（`cra2`）

基于 LLM 的本地 **Coding Agent + 代码审查助手**：在浏览器中与 Agent 多轮协作，阅读、搜索、创建、编辑工作区文件并运行命令验证；对单文件、多文件、目录或 stdin 给出分级代码审查结论。TypeScript 重做版，Web 为主、薄 CLI 为辅，本地单用户运行。

> 设计文档见 [docs/Design.md](docs/Design.md)。当前版本已完成全部里程碑（M0–M6）：编码会话 Web UI、服务端 API/SSE、薄 CLI、离线评测与 `cra2 uninstall`。

## 功能

- **编码会话**：流式对话（Markdown 代码块带行号与本地语法高亮；内联代码中的工作区相对路径如 `src/app.ts`、`src/app.ts:12`、`src/app.ts:12-20` 可点击跳转文件页并定位高亮目标行/范围）；右侧面板可折叠（顶部按钮带 `aria-expanded`/`aria-controls`，偏好保存在 `localStorage` 刷新后保留；桌面默认展开，窄屏 ≤1100px 默认折叠为覆盖抽屉、≤720px 侧栏顶部堆叠，390×844 等窄视口无横向滚动）；会话内模型切换（保留历史、按目标模型 `context_window` 动态重估上下文预算，显式 `CRA2_MAX_CONTEXT_TOKENS` 为上限）；工具调用卡片（输出被截断并落盘时提供「查看完整输出」弹窗预览与「下载」完整输出）；审批弹窗（焦点陷阱、Escape 稍后处理、重开与焦点返回）；计划（TODO）与状态栏；文件变更 diff 与回滚；会话历史/恢复/撤销；帮助面板
- **完整文件工具链**：`list_dir` / `glob` / `grep` / `read_file` / `write_file` / `edit_file` / `apply_patch` / `run_command` / `memory_search` / `remember` / `update_plan`
  - 覆盖任意文本型源码、脚本、配置以及 Markdown / JSON / JSONC / YAML / TOML / XML / CSV 等
  - 编码探测（UTF-8 BOM / UTF-16 / UTF-32 / GB18030 等回退），写入保留原编码、BOM 与换行风格
  - 内容锚定的唯一匹配编辑（v1 仅做长度保持的引号/破折号归一化与行尾空白 rstrip，映射回原偏移）与多文件补丁（内存全量预校验；日志化提交 + 逐文件原子写 + 失败尽力回滚与启动恢复）；失败给出可操作诊断；PDF/图片/二进制明确拒绝
  - 分页读取、双上限（行数 + 字节）、超长行截断、完整输出落盘
- **权限与审批**：`ask`（变更前确认）/ `auto`（仅风险操作询问）/ `full`（抑制普通审批，仍受凭证/工作区外门禁与硬拒绝约束）；`run_command` 风险分级（构建/测试/项目脚本视为 medium，执行仓库代码需审批）、目的说明、服务端持久化审批、审计日志（审批/模式切换与工具事件持久化；引擎级 allow/deny 决策经 `audit` 回调、server 写脱敏结构化日志，内存环形日志默认上限 500 条）；工作区边界与硬拒绝
- **上下文工程**：固定 system prompt 与工具定义、只追加历史、尾部状态栏/记忆注入（按字面持久化）、阈值触发压缩（LLM 归档摘要，失败/空输出回退确定性折叠；context epoch 快照）、双前缀指纹、逐调用缓存命中统计（cached tokens）；达最大工具轮次时允许一次无工具收尾调用（唯一前缀例外）
- **分层记忆**：项目 / 用户长期记忆以 SQLite + FTS5 为真源，Markdown 索引/主题文件为只读生成镜像；候选 → 校验 → 对齐 → 提交；用户纠正/偏好与会话归档时自动提取的会话摘要可自动提交（受 `settings.memory.enabled` 控制，归档只提取一次），工具/文件来源候选隔离待确认；来源与有效期（TTL 到期由服务启动/60s 后台定时器/记忆读取接口/CLI review 触发 `expireDue` 标记 `expired` 并写审计事件）；编辑/确认/归档/删除响应透出 `mirrorStale` 并在 UI 提示镜像陈旧（SQLite 真源不受影响）；记忆仅作参考、不是指令
- **代码审查**：单文件 / 多路径 / 目录 / stdin；`--per-file`；默认静态审查（`--no-exec`），`--allow-exec` 开启命令执行（无交互审批一律拒绝）；内部统一 `ReviewResult`（`files` 至少 1 项、`summary` 非空，严格校验失败带错误清单重试一次）渲染 `--json` 或 Markdown；单文件/stdin 内联内容受 2000 行 / 64 KiB（单行 2000 字符）上限约束，超限安全截断并在提示中明确说明；分级退出码；Web 审查面板与导出
- **模型配置**：多供应商 OpenAI 兼容（DeepSeek 默认；DeepSeek / Kimi / OpenAI / 阿里云百炼 / Z.ai / BigModel + OpenRouter 共 9 个预设 + 自定义）；内置经典模型参数预设（Base URL、思考挡位、temperature、上下文窗口、最大输出、工具/图像能力与 API Key 获取页）；Web 引导与设置页提供“预设模型库”一键填入和结构化模型参数编辑；设置页支持“从供应商刷新模型”（使用已保存的 Base URL 与 API Key 查询 `/models`，仅把缺失模型以字符串简写合并进草稿，可一键加入/撤销，不删除本地模型、不覆写参数）；key 明文或环境变量存储；连通自检；旧 `~/.cra` 配置导入；无配置首次启动 Web 引导；`cra2 uninstall`。字段与预设清单见 [docs/MODELS.md](docs/MODELS.md)
- **用量**：token 与缓存命中率统计（按调用/会话/模型）
- **原版功能对照**：原 CLI 的 REPL 命令（`/help`、`/clear`、`/change model`、`/setting`、`/save`、`/load`、`/delete`、`/resume`、`/undo`、`/context`、`/export`、`/process`、`/confirm` 等）、首次向导与 `uninstall` 均映射到 Web/CLI，详见 [Design §2.4](docs/Design.md)

## 架构

```
Browser (React 19 SPA, Vite)
   │ HTTP / SSE (same origin, token cookie)
   ▼
Hono server (127.0.0.1) —— HTTP/SSE/静态/认证，编排调用 core 服务
   └─ @cra2/core —— LangChain.js createAgent + LangGraph.js
        tools / permissions / context / memory / review / usage
          └─ 存储端口 + SQLite (WAL，注入 dataDir) + 事件日志（按 seq 重放）+ artifacts
```

Monorepo：`packages/protocol` → `packages/core` → `packages/server` → `packages/cli`；`packages/web` 只依赖 protocol 与 HTTP/SSE。`packages/protocol` + `packages/core` 共同作为后续工作流项目的 vendoring 单元。详细设计、工具规格、权限矩阵、记忆与上下文契约见 [docs/Design.md](docs/Design.md)。

## 快速开始

前置：Node.js ≥ 24、pnpm ≥ 11、任一 OpenAI 兼容供应商的 API key（默认 DeepSeek）。

```bash
pnpm install
pnpm build
pnpm cra2            # 启动本地服务并打开浏览器（Web 为主）
```

`@cra2/cli` 提供 `cra2` 可执行入口（`packages/cli/dist/main.js`）；`pnpm cra2 ...` 等价于运行该入口，构建后也可直接 `node packages/cli/dist/main.js ...`。

首次启动无配置时自动进入 **Web 引导向导**：选择预设供应商 → 粘贴 API key（掩码输入，选择明文或环境变量存储）→ 选择默认模型 → 可选连通测试 → 完成并开始使用。选择环境变量存储时，CLI/服务会通过操作系统持久化（Windows 用户环境变量；POSIX shell 配置文件托管块），**新开终端生效**；`env-vars.json` 仅登记变量名。也可直接设置 `CRA2_DEEPSEEK_API_KEY` 等环境变量；旧版配置可从 `~/.cra/models.json` 导入（设置页或 `cra2 config import`）。

## 使用方式

### Web

- **首次引导**：无配置启动自动进入向导（预设、key 与存储方式、默认模型、可选连通测试），完成后进入会话
- **编码会话**：选择工作区 → 新建会话 → 选择权限模式/模型 → 对话；运行中权限选择器禁用（服务端切换返回 409 `run_active`，需等待结束或取消）；会话内可切换模型（保留历史，并按目标模型 `context_window` 动态重估上下文预算，显式 `CRA2_MAX_CONTEXT_TOKENS` 为上限）；Agent 调用工具时显示卡片；写文件/命令按权限模式弹审批（展示目的 + 操作 + 风险原因 + diff；`write_file`/`edit_file` 的审批预览为 `diff` 库生成的标准 unified diff，含 `---`/`+++` 头与 `@@` hunk，超长按 4000 字符截断并标注；输入超过 256 KiB 或 2000 行，或 diff 计算超过 100ms 时省略预览并提示“变更内容过大，已省略预览”）；右侧面板可通过顶部「收起右侧面板 / 展开右侧面板」按钮切换（键盘可达，偏好本地保存并在刷新后保留；窄屏下以不挤压主区的覆盖抽屉展开/收起）；可查看变更、回滚、查看上下文/用量与缓存命中；帮助面板汇总工具与权限说明
- **可访问性**：审批与工具输出模态使用 `role=dialog`/`aria-modal`/`aria-labelledby`、document 级 Tab 焦点陷阱与初始聚焦；Escape 关闭（审批弹窗为「稍后处理」，pending 保留并可从顶部「处理待审批」重开；关闭/决策后焦点返回触发控件）；流式回复与等待气泡为 `role=status`/`aria-live=polite`；表单错误 `role=alert`、状态提示 `role=status`；图标/符号按钮带 `aria-label` 或可见文本；键盘 Tab/Enter/Space/Escape 可完成折叠、发送、审批等关键操作，并保留 `focus-visible` 样式
- **工具完整输出预览/下载**：工具输出被截断并落盘时（普通工具统一 64 KiB 上限；`run_command` 单流输出超 8 KiB 头尾裁剪或总输出超 64 KiB 环缓冲即落盘），完整输出保存到 `<dataDir>/artifacts/<sessionId>/<toolCallId>.txt`；工具卡片提供「查看完整输出」弹窗（仅渲染前 50000 字符并提示下载，支持加载/错误/重试、关闭按钮、Escape 关闭与焦点陷阱）与「下载」（经认证端点 `GET /api/sessions/:id/artifacts/:toolCallId` 读取后以 Blob 保存为 `<toolCallId>.txt`）。端点为本地会话级只读入口：标识白名单 `[A-Za-z0-9_-]{1,120}`、目录包含校验、2 MiB 上限、仅 UTF-8 文本；响应只含 `{sessionId, toolCallId, content, byteLength}`（`content` 为工具原始输出），不包含 artifact 路径元数据，`fullOutputPath` 等标记不渲染，页面不展示数据目录/artifacts 绝对路径（工作区路径按既有设计在侧栏显示；应用自身拼接的「完整输出已落盘：…」「恢复日志：…」状态行在显示层脱敏）
- **Markdown 与代码块**：安全渲染（禁止 raw HTML 与危险链接）；fenced 代码块保留行号与语言标识，并由本地打包的 `highlight.js`/`lowlight` 进行语法高亮（仅注册常用语言：JS/TS/JSX/TSX/JSON/Python/Bash/Shell/SQL/YAML/CSS/HTML/XML/Markdown/C/C++/Java/Go/Rust；未知或未注册语言回退纯文本；明/暗主题配色自适应；无 CDN/外链、无内联脚本/样式）；内联代码若像工作区相对路径（`path`、`path:line`、`path:line-line`，1-based；需含 `/` 或常见源码/配置扩展名，`console.log`/`Math.max` 等裸标识不建链）渲染为可点击入口（按钮语义、键盘可达），点击切换文件页并加载当前会话工作区的文件、滚动并高亮目标行/行范围；绝对路径、盘符路径、`..` 越界与普通文本不建链，凭证路径/不存在文件/无工作区或未选择工作区给出可读提示
- **代码审查**：审查页输入路径或粘贴代码，或选择目录执行项目级审查；默认静态审查，可显式开启命令执行；查看分级 findings 并导出 Markdown/JSON（与 CLI 共用同一结构化结果）；finding 的 `location`（如 `src/app.py:12`、`src/app.py:12-20`）可点击跳转文件页并定位/高亮目标行；审查默认模型每次运行按当前配置解析（引导/设置切换后无需重启）；审查会话为只读，聊天页不可继续发送消息（需修改请使用“一键进入修复会话”）
- **文件 / 记忆 / 设置**：文件浏览与只读查看（支持从聊天内联代码/审查 findings 的文件链接定位滚动并高亮目标行/范围；凭证路径不可直接读取）；项目/用户记忆查看、编辑（保存失败保留编辑框与输入）、隔离候选确认；供应商、模型、思考挡位、模型级 temperature、上下文窗口、最大输出、工具/图像能力、默认权限、上下文阈值、命令超时等（设置页含“预设模型库”一键添加经典供应商/模型、“从供应商刷新模型”查询已保存供应商的 `/models` 并仅合并缺失模型为字符串简写、可撤销；引导页展示选中模型的参数摘要；设置保存仅提交与初始快照相比改动的字段，不落盘 schema 默认值，避免遮蔽 `CRA2_EXEC_TIMEOUT` 等环境变量回退）

### CLI（薄封装）

```bash
cra2                                   # 启动本地服务并打开浏览器（无配置进入 Web 引导）
cra2 serve [--port <n>] [--no-open]    # 仅启动服务（--no-open 只打印一次性 URL）
cra2 review a.py                       # 非交互静态审查单文件
cra2 review a.py b.py src/ --per-file -o report.md
cra2 review a.py --allow-exec --permission auto   # 开启命令执行：auto 仅自动放行低风险命令
cra2 review a.py --json --max-rounds 10           # JSON 输出（严重问题退出码 1）
cat a.py | cra2 review - --json        # stdin 输入，报告路径 <stdin>
cra2 config                            # 配置摘要（key 仅掩码；show --json 可机读）
cra2 config test                       # 供应商连通性自检（--model/--provider/--thinking/--json）
cra2 config import                     # 导入旧 ~/.cra/models.json（--overwrite 覆盖）
cra2 config set default DeepSeek/deepseek-flash
cra2 config set permissionMode auto
cra2 sessions list [--all] [--json]    # 会话列表（默认隐藏归档）
cra2 sessions show <id> [--json]       # 会话摘要 / 完整导出数据
cra2 sessions export <id> [--json] [-o file]
cra2 sessions delete <id> [--yes]      # 交互确认默认 N；非 TTY 需 --yes
cra2 eval                              # 离线评测（默认 Markdown；--json / --fixture / -o）
cra2 uninstall                         # 分级确认卸载（只清数据目录/artifacts/已登记环境变量）
cra2 --version / --help               # 版本与帮助（各子命令支持 --help）
```

`cra2 review`：默认静态审查（等价 `--no-exec`）；`--allow-exec` 开启 `run_command`；`--permission ask|auto|full` 在无交互环境下任何需审批动作一律拒绝并附原因（不阻塞）；路径根为单目录/多路径公共父目录/单文件父目录/stdin 的 cwd，越界与数据目录/凭证策略仍生效；报告路径 POSIX 相对根，stdin 记为 `<stdin>`；内联单文件/stdin 内容上限 2000 行 / 64 KiB（单行 2000 字符），超限安全截断并在 prompt 中明确说明；`ReviewResult` 要求 `files` 至少 1 项且 `summary` 非空（校验失败重试一次）；运行错误区分存储/内部/IO 分类且均退出码 2；无配置时打印引导并退出 2。退出码：`0` 完成；`1` 仅 `--json` 模式且存在【严重】问题；`2` 运行错误。stdout 只输出结果/JSON，错误走 stderr。

`cra2 uninstall`（需交互式终端，v1 不提供 `--yes`）：先检测数据目录内的服务锁（`server.lock`），服务运行中拒绝并提示先停止；然后列出数据目录（`CRA2_HOME`/`~/.cra2` 的数据库、artifacts、记忆镜像与配置）与 `env-vars.json` 登记的环境变量；首问“继续卸载？”默认 N，数据目录删除默认 Y，已登记环境变量清除默认 N。只清理数据目录与已登记且以 `CRA2_` 为前缀的变量，绝不触碰工作区/仓库/源码或未登记环境变量；安全护栏会拒绝文件系统根目录、等于/包含当前工作目录或用户主目录、Git 仓库目录及符号链接/联接点，并在确认后执行前重新原子获取服务锁（确认期间有服务启动则拒绝删除）；环境变量清除失败时保留数据目录与登记文件以便重试。

### 评测（eval，离线）

```bash
cra2 eval                       # 运行 eval/cases/*.json 全部用例，输出 Markdown 报告
cra2 eval --json                # 机器可读 JSON 报告
cra2 eval --fixture review-per-file --json
cra2 eval --cases-dir <dir>     # 指定评测用例目录（默认仓库 eval/cases）
cra2 eval -o out/eval.md        # 写入文件（stdout 保持为空）
```

评测框架不发起网络请求：使用真实 `@cra2/core`（会话/存储/权限/上下文/审查/运行器）配合 `eval/cases/*.json` 中的确定性脚本化 `ChatModelPort` 响应执行。每个用例声明内联输入文件/任务、脚本化模型步骤与预期断言，覆盖：findings 命中与 JSON 结构、`ReviewResult` 严格 schema 与单结果渲染（含校验失败重试一次与重试提示内容）、逐文件隔离审查（独立会话与文件提示）、Agent 工具 trace（工具调用约束、无重复/无死循环、模型调用上限、收尾调用禁用工具）、审批允许/拒绝/headless 自动拒绝、`max_rounds` 无工具收尾与前缀事件、durable 事件契约（envelope/payload、同会话 seq 单调唯一、runId 配对）与 `tool.started/completed` 按会话一一配对且 started 先于 completed，以及 tokens / cached tokens（未知保持未知不写 0）/ cachedInputTokens 与缓存命中率（汇总仅以有缓存数据用例的输入为分母）/ 耗时报告。评测用例属于可信配置（`--cases-dir`/`--fixture` 可载入外部 JSON）；review 输入路径被限制在临时工作区内，review 用例可通过 `request.allowExec` 开启 `run_command`（按 `permissionMode`/headless 规则执行）；agent 用例使用完整工具集（不读取 `allowExec`），命令工具受 `permissionMode`/`headless`/`approvalPolicy` 约束、cwd 限定在临时工作区；每用例默认 30 秒超时中止。失败用例退出码 1，参数或用例文件错误退出码 2。

## 工具与权限

| 工具 | 说明 |
|------|------|
| `list_dir` / `glob` / `grep` | 目录树（`respect_gitignore?=true`）、路径匹配、ripgrep 内容搜索（遵守 `.gitignore`） |
| `read_file` | 带行号分页读取（双上限、超长行截断、二进制拒绝） |
| `write_file` | 新建/覆盖文件（`overwrite?=false`；原子写、写前快照、保留编码/BOM/EOL、写前需读） |
| `edit_file` | 内容锚定唯一替换（原样精确；v1 归一化仅长度保持的引号/破折号替换与行尾空白 rstrip，不做 NFKC，显式行映射回原 span；0/多匹配结构化诊断；`replace_all`） |
| `apply_patch` | 多文件补丁（Add/Update/Delete/Move、`@@` 上下文、`*** End of File`；纯新增 hunk 必须带 `@@` 锚点或 `*** End of File`；内存预校验全成全败；日志化提交 + 逐文件原子写 + 失败尽力回滚/启动恢复，结果报告 committed/rolledBack/failed 与恢复日志路径） |
| `run_command` | 非交互命令（`purpose` 必填；shell 自动探测；风险审批；超时优先级 `timeout_ms` > `settings.command.timeoutMs` > `CRA2_EXEC_TIMEOUT`×1000 > 120000ms；进程树强杀；输出截断+落盘；环境净化） |
| `memory_search` / `remember` | 检索长期记忆（仅 active 非隔离）/ 写入候选记忆（`evidence` 必填、`key?`、`importance?`、`ttl?`；工具来源默认隔离待确认） |
| `update_plan` | 维护任务计划（显示在状态栏与 UI） |

权限模式（会话级）：`ask`（写文件与命令逐次审批）、`auto`（工作区内写自动；命令仅风险操作审批——构建/测试/lint/项目脚本视为 medium 需审批，low 仅只读/版本/帮助命令）、`full`（抑制普通审批；凭证类读取、工作区外访问仍需显式允许规则，硬拒绝始终生效）。凭证读取经审批后仅内存中供模型推理，持久化事件/数据库/预览/diff/artifacts 一律掩码脱敏。非沙箱：路径与风险规则约束工具参数与尽力命令解析，不约束 shell 任意副作用。

## 配置

- 数据目录：`CRA2_HOME` 或 `~/.cra2/`
- `models.json`：供应商、base_url、key（可选）、模型清单（可含 `thinking`、`temperature?`、`context_window?`、`max_output_tokens?`、`supports_tools?`、`supports_vision?` 等参数/元数据）；预设清单与字段说明见 [docs/MODELS.md](docs/MODELS.md)；`settings.json`：**用户配置唯一真源**（权限默认、上下文阈值、命令超时等；读写均校验，无 SQLite settings 表）
- 环境变量：`CRA2_<PROVIDER>_API_KEY`、`CRA2_MODEL`、`CRA2_BASE_URL`、`CRA2_HOME`、`CRA2_EXEC_TIMEOUT`（单位秒）、`CRA2_MAX_CONTEXT_TOKENS`（显式设置时作为模型上下文预算上限；未设置时由模型 `context_window` 决定，无元数据回退 100000）、`CRA2_PORT` 等；兼容回退旧 `CRA_*` 仅用于导入/过渡；命令超时优先级 `timeout_ms` > `settings.command.timeoutMs` > `CRA2_EXEC_TIMEOUT×1000` > 120000ms
- API key 只存在于用户侧配置/环境变量（`env-vars.json` 仅登记变量名）与进程内存；选择环境变量存储时由 OS 持久化（Windows PowerShell 用户环境变量；POSIX shell 配置文件中的 `# >>> cra2 managed env >>>` 托管块），新开终端生效；仓库内任何文件不得出现真实密钥；配置 API 永不回传明文（仅掩码）
- 首次配置：无配置启动进入 Web 引导；旧 `~/.cra/models.json` 可用 `cra2 config import` 只读导入；最小非交互修改可用 `cra2 config set default <Provider/model>` / `cra2 config set permissionMode <ask|auto|full>`

## 限制

- 命令执行在本机用户权限下运行，**非沙箱**；权限模式、风险规则、硬拒绝与工作区检查只约束工具参数与尽力命令解析，不约束任意 shell 展开/副作用，仅提供纵深防御而非强隔离；`full` 仍受凭证类读取与工作区外门禁约束；审查/编码不可信代码时请使用 `ask` 模式或禁用执行
- 凭证文件经审批读取后可在内存中返回模型，但持久化事件/数据库/预览/diff/artifacts 一律掩码；**凭证类文件的写前快照不保存可恢复原文**——已存在文件不生成备份文件且回滚被拒绝，新建文件仅记录“之前不存在”（回滚仅删除新建文件，不涉及密钥原文）——确保 `<dataDir>/artifacts/**` 不出现密钥原文；`apply_patch` 直接拒绝凭证路径，命令完整输出、非凭证工具结果持久化（messages 与 `message.completed`）、会话变更 diff 与审查报告落盘前对 `sk-*` 与 `key=value` 类明显密钥模式掩码（原始输出仅在本轮模型推理内存可见）；模型回复中的转述仍可能进入会话或报告文本
- `apply_patch` 提交不是跨文件原子事务：内存预校验全成全败，提交中途失败仅能尽力回滚并依赖启动恢复日志；Delete File 同样执行读追踪过期校验与单文件 10 MiB 上限（允许删除二进制/图片/PDF，不做文本解码）
- 工具完整输出预览/下载仅服务截断落盘的文本 artifact（单个上限 2 MiB；二进制/PDF/图片/无效 UTF-8 拒绝；不提供任意文件读取）；`toolCallId` 必须是原样落盘的安全标识（`[A-Za-z0-9_-]{1,120}` 且不含首尾 `_`；常见供应商 `call_*`/`toolu_*` 满足），异常标识的完整输出不提供在线预览/下载（工具卡片显示不可用提示）
- 工具输出/命令输出/grep 块/read_file 首行截断按 UTF-8 字符边界切分，不产生 U+FFFD 乱码；完整 artifact 保留原文
- 删除会话（Web、`cra2 sessions delete` 或存储 API）在数据库删除成功后清理该会话的 artifacts：工具输出目录 `<dataDir>/artifacts/<sessionId>/`、快照备份、patch journal 恢复日志与失败备份、审查报告（`<dataDir>/artifacts/reviews/` 下记录路径）；清理严格校验 `sessionId` 与路径包含、不跟随符号链接/联接点，DB 删除失败时不触碰任何文件，不影响其它会话、工作区或数据目录外文件
- 不支持 PDF、图片、音视频、二进制内容；不支持向量嵌入检索（预留接口）；不做 LSP/符号级索引
- 上下文压缩有损（新 epoch 摘要 ≤4000 tokens，原始轨迹与旧 epoch 行保留在数据库）；压缩阈值按当前 `settings.json` 动态读取；本地服务仅绑定 127.0.0.1
- LLM 请求重试沿用锁定版 LangChain `AsyncCaller`（`maxRetries` 默认 3 次，429/5xx/网络/超时等按 SDK 策略重试；个别不可重试的 4xx 如 422 也可能被重试）；流式中途断开不重试
- 模型预设参数为可编辑参考值（来源见 [docs/MODELS.md](docs/MODELS.md)）：`context_window` 作为会话默认上下文预算（按会话当前模型动态求值；显式 `CRA2_MAX_CONTEXT_TOKENS` 设置时取两者较小值；无元数据回退 env 或 100000；不扣除 `max_output_tokens` 输出预留），`supports_vision` 仅作界面提示（v1 仍拒绝图片/二进制读取），`max_output_tokens` 配置后作为默认 `max_tokens` 上限（连通性探测不继承），供应商拒绝时可留空；“从供应商刷新模型”只读取已保存供应商的 `base_url` 与 key 并查询 `/models`（不联网拉取文档/价格），只向草稿追加缺失模型（字符串简写），不会自动删除本地模型或覆写模型参数
- `cra2 review` 默认静态审查，`--allow-exec` 在无交互环境下弱于 Web 交互审查（需审批动作一律拒绝）
- 窄屏仅做可用降级（右面板覆盖抽屉、侧栏顶部堆叠、无横向溢出），不做移动端专门交互/触控优化
- 审查意见由大模型生成，仅供参考，不能替代人工评审

## 作业提交物与演示

### 提交物清单

- 源代码仓库（GitHub 公开）：<https://github.com/StyxNether/code-review-agent2>（包含 5 包 monorepo 源码、测试、离线 eval 用例与文档；备份包内为同一份源码快照，不含 `.git`）。
- 文档：`README.md`（项目说明、使用方法、限制与提交物指引）、[docs/Design.md](docs/Design.md)（架构、契约、ADR、风险与复用说明）与 [docs/MODELS.md](docs/MODELS.md)（模型与供应商配置说明）。
- 演示视频（可选，≤ 1 分钟）：备份包顶层 `demo.mp4`（与 `code-review-agent2/` 目录同级，便于直接查找；49.6 秒，1440×900，H.264；真实模型 DeepSeek/deepseek-flash、思考挡位 low），展示 Web 端添加工作区 → 新建会话 → 发起编码任务 → 思考过程与工具审批 → 查看 diff → 代码审查结果。
- 备份包（按课程要求命名为 `学号姓名.zip`，< 200 MB）：只在本地准备并提交到课程平台；包内顶层为 `code-review-agent2/` 源码/测试/配置与文档目录及 `demo.mp4`，不含 `.git`、构建产物与本地辅助材料；**不要把学号/姓名写入仓库内容**。

### 演示视频说明与可选复现脚本（≤ 1 分钟）

上述顶层 `demo.mp4` 已覆盖编码任务主流程与代码审查页；如需重新录制或在 1 分钟内展示更多功能，可按下面的建议脚本录制（无真实 API key 时可用 `cra2 eval` 展示离线评测）：

1. `pnpm install && pnpm build` → `pnpm cra2` 启动本地服务并打开浏览器：展示首次 Web 引导（预设、掩码 key、默认模型、可选连通测试；若本机已有 `~/.cra2` 配置，可临时将 `CRA2_HOME` 指向空的本地目录后再启动以进入引导）。
2. 添加工作区并新建会话 → 发送“创建 hello.txt 并写入内容” → 展示流式回答、工具卡片与审批弹窗（目的 / 操作 / 风险原因 / diff）→ 允许写入。
3. 在右侧面板查看变更 diff 并回滚/撤销，或查看上下文用量与缓存命中率。
4. 打开“代码审查”页：路径留空直接审查整个工作区（或输入 `examples/buggy.py`；示例文件在仓库根目录，演示工作区可使用仓库根目录或先把该文件复制到工作区）→ 展示 findings、严重级别过滤与 Markdown/JSON 报告。
5. 打开“记忆”页：默认选中工作区同时展示项目/用户记忆，新建/确认记忆并搜索，查看来源证据与隔离候选。
6. 终端在仓库根目录执行 `pnpm cra2 review examples/buggy.py --json`（展示退出码）与 `pnpm cra2 eval`（离线评测 9/9 通过）。

录制时不要展示真实 API key、个人路径或其他敏感信息（界面与日志只出现掩码值如 `sk-***`）。

### 备份包准备步骤

在仓库根目录执行（压缩包写到上一级目录；把 `STUDENT_ID_NAME` 替换为按课程要求命名的学号姓名——仅用于本机文件名，不要写入仓库）：

```bash
git archive --format=zip --prefix=code-review-agent2/ -o "../STUDENT_ID_NAME.zip" HEAD
```

- `git archive` 只打包已跟踪的源码、测试、配置与文档，自动排除 `node_modules/`、`out/`、`.git/`、`.env*`、本地数据目录（`~/.cra2` / `CRA2_HOME`）与 `*.pptx` 等未入库文件，通常远小于 200 MB。
- 可选演示视频不会被 `git archive` 自动包含，且不要为打包把视频提交进仓库：将上面的 zip 解压到本地临时目录，把视频（建议命名为 `demo.mp4`）放到压缩包顶层（与 `code-review-agent2/` 目录同级，便于直接查找）后重新压缩为课程要求文件名；或用本机压缩工具直接向已有 zip 追加视频。打包后确认总大小仍 **< 200 MB**，并检查视频画面/音频不出现真实 API key、个人路径或其他敏感信息。
- 若手动压缩，请排除上述目录与本地辅助文档，并确认包内不含真实密钥、个人路径或学号/姓名；文件名仅在本机按课程要求填写。
- 提交前可解压核对：`pnpm install --frozen-lockfile --offline && pnpm build && pnpm test` 仍可复现。

## 开发

```bash
pnpm install --frozen-lockfile   # 干净安装（锁定依赖）
pnpm typecheck                   # 含 e2e tsconfig
pnpm lint                        # 含 e2e 配置
pnpm test                        # Vitest 全量（protocol/core/server/web/cli）
pnpm build                       # 全包构建（含 Web dist 与 CLI dist）
pnpm test:e2e                    # Playwright 关键路径（使用本机 Chrome，假 LLM fixture，无真实网络）
pnpm cra2 eval                   # 离线评测用例（假模型，不联网）
```

测试内禁止真实网络调用（LLM 一律 mock；评测仅使用脚本化模型；Vitest 全局 setup 禁用 `globalThis.fetch`，各包均有护栏安装断言）；测试临时目录由各测试文件自清理（core staging root 由 `globalSetup` 清扫死进程残留并单测 `sweepStaleRuns`；e2e fixture home 与带 PID 的 `cra2-e2e-ws-*` 工作区目录由 Playwright `globalTeardown` 与 fixture 启动清扫按同一白名单回收；重复运行不累积）。`pnpm lint` 使用 typescript-eslint 类型感知规则（`recommendedTypeChecked` + `projectService`，覆盖各包 `src`/`test` 与 e2e 下 `.ts`；e2e fixture `.mjs` 纳入非类型感知推荐规则与 `e2e/tsconfig.json` 的 `allowJs` 语法/模块解析范围（`checkJs: false`，不做 JS 类型检查）；含 `no-floating-promises`/`no-misused-promises`，要求 0 error/0 warning，脚本带 `--max-warnings 0`）。pnpm 11 的原生依赖构建许可在 `pnpm-workspace.yaml` 的 `allowBuilds`（等价于 `onlyBuiltDependencies`）中显式允许 `better-sqlite3`、`@vscode/ripgrep`，干净安装后原生二进制可直接工作。本地开发辅助文档不随仓库分发（不入库）。

## 路线图

- [x] M0 脚手架与协议基线
- [x] M1 配置与 LLM
- [x] M2 工具引擎与权限（含 SQLite 基础层）
- [x] M3 上下文与记忆（含会话存储）
- [x] M4 Agent 运行时与审查
- [x] M5 服务端与 Web
- [x] M6 CLI、评测与收尾（含引导/卸载）
