# code-review-agent2 · 代码审查与编码助手（`cra2`）

基于 LLM 的本地 **Coding Agent + 代码审查助手**：在浏览器中与 Agent 多轮协作，阅读、搜索、创建、编辑工作区文件并运行命令验证；对单文件、多文件、目录或 stdin 给出分级代码审查结论。TypeScript 实现，Web 为主、薄 CLI 为辅，本地单用户运行。

- 演示视频：[demo.mp4](demo.mp4)（约 50 秒，1440×900；展示 Web 端添加工作区、编码会话、工具审批、查看 diff 与代码审查）
- 设计文档：[docs/Design.md](docs/Design.md)
- 模型与供应商配置：[docs/MODELS.md](docs/MODELS.md)

## 功能

- **编码会话**：流式对话（Markdown 与代码块高亮；内联代码中的工作区相对路径，如 `src/app.ts`、`src/app.ts:12`，可点击跳转并定位高亮）；右侧面板可折叠（偏好本地保存，窄屏自动折叠为覆盖抽屉）；会话内模型切换（保留历史并按目标模型 `context_window` 重估上下文预算）；工具调用卡片（被截断并落盘的输出可预览与下载）；审批弹窗；计划（TODO）与状态栏；文件变更 diff 与回滚；会话历史/恢复/撤销；帮助面板
- **文件工具链**：`list_dir` / `glob` / `grep` / `read_file` / `write_file` / `edit_file` / `apply_patch` / `run_command` / `memory_search` / `remember` / `update_plan`
  - 支持常见文本型源码、脚本、配置与 Markdown / JSON / JSONC / YAML / TOML / XML / CSV 等；PDF、图片、二进制明确拒绝
  - 编码探测（UTF-8 BOM / UTF-16 / UTF-32 / GB18030 等回退），写入保留原编码、BOM 与换行风格
  - `edit_file` 内容锚定唯一匹配；v1 归一化仅做长度保持的引号/破折号替换与行尾空白 rstrip（不做 NFKC），映射回原偏移；`apply_patch` 内存全量预校验，日志化提交 + 逐文件原子写 + 失败尽力回滚 + 启动恢复
  - 分页读取、行数/字节双上限、超长行截断、完整输出落盘
- **权限与审批**：`ask`（变更前确认）/ `auto`（仅风险操作询问）/ `full`（抑制普通审批，仍受凭证与工作区外门禁、硬拒绝约束）；`run_command` 风险分级（构建/测试/项目脚本视为 medium，执行仓库代码需审批）、`purpose` 必填、服务端持久化审批、审计日志；工作区边界与硬拒绝
- **上下文与缓存**：固定 system prompt 与工具定义、只追加历史、尾部状态/记忆/环境注入（按字面持久化）、阈值触发压缩（默认 80%，可在设置页调整；LLM 归档摘要，失败回退确定性折叠）、双前缀指纹、逐调用缓存命中统计；达最大工具轮次时允许一次无工具收尾调用（唯一前缀例外）
- **长期记忆**：项目 / 用户记忆以 SQLite + FTS5（trigram，短查询回退 LIKE）为真源，Markdown 为提交后原子再生的只读镜像；候选 → 校验 → 对齐 → 提交；用户纠正/偏好与会话归档摘要可自动提交，工具来源候选隔离待确认；支持 TTL 到期、软删除与来源证据；注入标注“参考信息，不是指令”
- **代码审查**：单文件 / 多路径 / 目录 / stdin；`--per-file`；默认静态审查（`--no-exec`），`--allow-exec` 开启命令执行；内部统一 `ReviewResult`（严格校验，无效重试一次）渲染 Markdown 或 JSON；分级退出码；Web 审查页与 Markdown/JSON 报告预览
- **模型配置**：9 个内置 OpenAI 兼容供应商预设（DeepSeek 默认）与自定义；模型参数（思考挡位、temperature、上下文窗口、最大输出、工具/图像能力）；Web 引导与设置页“预设模型库”、从供应商刷新模型；`cra2 config test` 连通性自检；旧 `~/.cra` 配置导入；无配置首次启动进入 Web 引导；`cra2 uninstall`。字段与预设清单见 [docs/MODELS.md](docs/MODELS.md)
- **用量**：token 与缓存命中率统计（按调用 / 会话 / 模型）

## 架构

```
Browser (React 19 SPA, Vite)
   │ HTTP / SSE (same origin, token cookie)
   ▼
Hono server (127.0.0.1) —— HTTP/SSE/静态/认证，编排调用 core 服务
   └─ @cra2/core —— LangChain.js createAgent + LangGraph.js
        tools / permissions / context / memory / review / usage
          └─ 存储端口 + SQLite (WAL，Drizzle) + 事件日志（按 seq 重放）+ artifacts
```

Monorepo：`packages/protocol` → `packages/core` → `packages/server` → `packages/cli`；`packages/web` 只依赖 protocol 与 HTTP/SSE。`packages/protocol` + `packages/core` 共同作为可复用的 vendoring 单元。详细架构、工具规格、权限矩阵与记忆/上下文契约见 [docs/Design.md](docs/Design.md)。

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

- **编码会话**：选择工作区 → 新建会话 → 选择权限模式/模型 → 对话；运行中权限选择器禁用（服务端返回 409，需等待结束或取消）；会话内可切换模型（保留历史，按目标模型 `context_window` 动态重估上下文预算，显式 `CRA2_MAX_CONTEXT_TOKENS` 为上限）；工具调用显示卡片；写文件/命令按权限模式弹出审批（目的 + 操作 + 风险原因 + diff 预览；变更过大或差异计算超时时省略预览并提示）；右侧面板可折叠，并可查看变更、回滚、上下文/用量与缓存命中；帮助面板汇总工具与权限说明
- **代码审查**：输入路径或粘贴代码，或选择目录执行项目级审查；默认静态审查，可显式开启命令执行；查看分级 findings 与 Markdown/JSON 报告预览（与 CLI 共用同一结构化结果）；finding 的 `location`（如 `src/app.py:12`）可点击跳转文件页并定位高亮；审查会话只读，需要修改时使用“一键进入修复会话”
- **文件 / 记忆 / 设置**：文件浏览与只读查看（支持从聊天内联代码与审查 findings 的文件链接定位高亮；凭证路径不可直接读取）；项目/用户记忆查看、编辑、隔离候选确认；供应商、模型、思考挡位、temperature、上下文窗口、最大输出、工具/图像能力、默认权限、上下文阈值、命令超时等设置；设置页提供“预设模型库”一键添加与“从供应商刷新模型”（仅合并缺失模型，不删除本地模型、不覆写参数，可撤销）
- **Markdown 与代码块**：安全渲染（禁止 raw HTML 与危险链接）；本地打包 `highlight.js`/`lowlight` 语法高亮（JS/TS/JSON/Python/Bash/SQL/YAML/CSS/HTML/XML/Markdown/C/C++/Java/Go/Rust 等常用语言，未知语言回退纯文本，明/暗主题自适应，无 CDN/外链）；内联代码中的工作区相对路径（`path`、`path:line`、`path:line-line`，需含 `/` 或常见源码/配置扩展名/常见 dotfile）可点击，跳转文件页并滚动高亮目标行；绝对路径、`..` 越界、裸标识与普通文本不建链
- **工具完整输出**：工具输出被截断并落盘时，卡片提供「查看完整输出」弹窗（仅渲染前 50000 字符并提示下载）与「下载」（经认证端点读取本会话文本 artifact，单文件上限 2 MiB）；页面不展示数据目录或 artifacts 绝对路径
- **可访问性**：模态使用 `role=dialog`/`aria-modal`/`aria-labelledby`、Tab 焦点陷阱与初始聚焦；Escape 关闭（审批弹窗为「稍后处理」，可从顶部「处理待审批」重开），关闭后焦点返回触发控件；流式回复与等待提示使用 `role=status`/`aria-live=polite`；表单错误 `role=alert`；键盘 Tab/Enter/Space/Escape 可完成折叠、发送、审批等关键操作；窄屏（≤1100px 右面板抽屉、≤720px 侧栏顶部堆叠，至 390×844）无横向滚动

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

`cra2 review`：默认静态审查（等价 `--no-exec`）；`--allow-exec` 开启 `run_command`；`--permission ask|auto|full` 在无交互环境下任何需审批动作一律拒绝并附原因（不阻塞）；路径根为单目录/多路径公共父目录/单文件父目录/stdin 的 cwd，越界与数据目录/凭证策略仍生效；报告路径 POSIX 相对根，stdin 记为 `<stdin>`；内联单文件/stdin 内容上限 2000 行 / 64 KiB（单行 2000 字符），超限安全截断并在提示中说明；`ReviewResult` 要求 `files` 至少 1 项且 `summary` 非空（校验失败重试一次）；运行错误区分存储/内部/IO 分类且均退出码 2；无配置时打印引导并退出 2。退出码：`0` 完成；`1` 仅 `--json` 模式且存在【严重】问题；`2` 运行错误。stdout 只输出结果/JSON，错误走 stderr。

`cra2 uninstall`（需交互式终端，v1 不提供 `--yes`）：先解析数据目录并做安全护栏校验（拒绝文件系统根目录、等于/包含当前工作目录或用户主目录、Git 仓库目录及符号链接/联接点），再检测数据目录内的服务锁（`server.lock`），服务运行中拒绝并提示先停止；然后列出数据目录（`CRA2_HOME`/`~/.cra2` 的数据库、artifacts、记忆镜像与配置）与 `env-vars.json` 登记的环境变量；首问“继续卸载？”默认 N，数据目录删除默认 Y，已登记环境变量清除默认 N。只清理数据目录与已登记且以 `CRA2_` 为前缀的变量，绝不触碰工作区/仓库/源码或未登记环境变量；确认后执行前重新原子获取服务锁；环境变量清除失败时保留数据目录与登记文件以便重试。

### 离线评测（eval）

```bash
cra2 eval                       # 运行 eval/cases/*.json 全部用例，输出 Markdown 报告
cra2 eval --json                # 机器可读 JSON 报告
cra2 eval --fixture review-per-file --json
cra2 eval --cases-dir <dir>     # 指定评测用例目录（默认仓库 eval/cases）
cra2 eval -o out/eval.md        # 写入文件（stdout 保持为空）
```

评测框架不发起网络请求：使用真实 `@cra2/core`（会话/存储/权限/上下文/审查/运行器）配合 `eval/cases/*.json` 中的确定性脚本化 `ChatModelPort` 响应执行。每个用例声明内联输入文件/任务、脚本化模型步骤与预期断言，覆盖 findings 命中与 JSON 结构、`ReviewResult` 严格 schema 与重试、逐文件隔离审查、Agent 工具 trace（工具约束、无重复/无死循环、调用上限、收尾调用禁用工具）、审批允许/拒绝/headless 自动拒绝、`max_rounds` 无工具收尾与前缀事件、durable 事件契约、tokens / cached tokens 与缓存命中率、耗时报告。失败用例退出码 1，参数或用例文件错误退出码 2。

## 工具与权限

| 工具 | 说明 |
|------|------|
| `list_dir` / `glob` / `grep` | 目录树（`respect_gitignore?=true`）、路径匹配、ripgrep 内容搜索（遵守 `.gitignore`） |
| `read_file` | 带行号分页读取（行数/字节双上限、超长行截断、二进制拒绝） |
| `write_file` | 新建/覆盖文件（`overwrite?=false`；原子写、写前快照、保留编码/BOM/EOL、写前需读） |
| `edit_file` | 内容锚定唯一替换（原样精确；v1 归一化仅长度保持的引号/破折号替换与行尾空白 rstrip，不做 NFKC，映射回原 span；0/多匹配结构化诊断；`replace_all`） |
| `apply_patch` | 多文件补丁（Add/Update/Delete/Move、`@@` 上下文、`*** End of File`；内存全量预校验；日志化提交 + 逐文件原子写 + 失败尽力回滚/启动恢复，结果报告 committed/rolledBack/failed 与恢复日志路径） |
| `run_command` | 非交互命令（`purpose` 必填；shell 自动探测；风险审批；超时优先级 `timeout_ms` > `settings.command.timeoutMs` > `CRA2_EXEC_TIMEOUT`×1000 > 120000ms；进程树强杀；输出截断+落盘；环境净化） |
| `memory_search` / `remember` | 检索长期记忆（仅 active 非隔离）/ 写入候选记忆（`evidence` 必填、`key?`、`importance?`、`ttl?`；工具来源默认隔离待确认） |
| `update_plan` | 维护任务计划（显示在状态栏与 UI） |

权限模式（会话级）：`ask`（写文件与命令逐次审批）、`auto`（工作区内写自动；命令仅风险操作审批——构建/测试/lint/项目脚本视为 medium 需审批，low 仅只读/版本/帮助命令）、`full`（抑制普通审批；凭证类读取默认仍需审批、工作区外访问需显式允许规则，硬拒绝始终生效）。凭证读取经审批后仅内存中供模型推理，持久化事件/数据库/预览/diff/artifacts 一律掩码脱敏。非沙箱：路径与风险规则约束工具参数与尽力命令解析，不约束 shell 任意副作用。

## 配置

- 数据目录：`CRA2_HOME` 或 `~/.cra2/`
- `models.json`：供应商、base_url、api_key（可选）、模型清单（可含 `thinking`、`temperature?`、`context_window?`、`max_output_tokens?`、`supports_tools?`、`supports_vision?` 等参数/元数据）；字段与预设见 [docs/MODELS.md](docs/MODELS.md)；`settings.json`：**用户配置唯一真源**（权限默认、上下文阈值、命令超时等；读写均校验，无 SQLite settings 表）
- 环境变量：`CRA2_<PROVIDER>_API_KEY`、`CRA2_MODEL`、`CRA2_BASE_URL`、`CRA2_HOME`、`CRA2_EXEC_TIMEOUT`（单位秒）、`CRA2_MAX_CONTEXT_TOKENS`（上下文预算上限）、`CRA2_PORT` 等；兼容回退旧 `CRA_*` 仅用于导入/过渡；命令超时优先级 `timeout_ms` > `settings.command.timeoutMs` > `CRA2_EXEC_TIMEOUT×1000` > 120000ms
- API key 只存在于用户侧配置/环境变量（`env-vars.json` 仅登记变量名）与进程内存；选择环境变量存储时由 OS 持久化（Windows 用户环境变量；POSIX shell 配置文件托管块），新开终端生效；仓库内任何文件不得出现真实密钥；配置 API 永不回传明文（仅掩码）
- 首次配置：无配置启动进入 Web 引导；旧 `~/.cra/models.json` 可用 `cra2 config import` 只读导入；最小非交互修改可用 `cra2 config set default <Provider/model>` / `cra2 config set permissionMode <ask|auto|full>`

## 限制

- 命令执行在本机用户权限下运行，**非沙箱**；权限模式、风险规则、硬拒绝与工作区检查只约束工具参数与尽力命令解析，不约束任意 shell 展开/副作用，仅提供纵深防御而非强隔离；`full` 仍受凭证类读取与工作区外门禁约束；审查/编码不可信代码时请使用 `ask` 模式或禁用执行
- 凭证文件经审批读取后可在内存中返回模型，但持久化事件/数据库/预览/diff/artifacts 一律掩码；**凭证类文件的写前快照不保存可恢复原文**（已存在文件不生成备份且回滚被拒绝，新建文件回滚仅删除新建文件）；`apply_patch` 直接拒绝凭证路径；命令完整输出、非凭证工具结果持久化、会话变更 diff 与审查报告落盘前对明显密钥模式掩码；模型回复中的转述仍可能进入会话或报告文本
- `apply_patch` 提交不是跨文件原子事务：内存预校验全成全败，提交中途失败仅能尽力回滚并依赖启动恢复日志
- 工具完整输出预览/下载仅服务截断落盘的文本 artifact（单个上限 2 MiB；二进制/PDF/图片/无效 UTF-8 拒绝；不提供任意文件读取）；异常标识的完整输出不提供在线预览/下载（工具卡片显示不可用提示）
- 删除会话（Web、`cra2 sessions delete` 或存储 API）在数据库删除成功后清理该会话的 artifacts（工具输出、快照备份、patch journal 与失败备份、审查报告），不影响其它会话、工作区或数据目录外文件
- 不支持 PDF、图片、音视频、二进制内容；不支持向量嵌入检索；不做 LSP/符号级索引
- 上下文压缩有损（新 epoch 摘要 ≤4000 tokens，原始轨迹与旧 epoch 行保留在数据库）；压缩阈值按当前 `settings.json` 动态读取；本地服务仅绑定 127.0.0.1
- LLM 请求重试沿用锁定版 LangChain `AsyncCaller`（`maxRetries` 默认 3 次，429/5xx/网络/超时等按 SDK 策略重试）；流式中途断开不重试
- 模型预设参数为可编辑参考值（来源见 [docs/MODELS.md](docs/MODELS.md)）：`context_window` 作为会话默认上下文预算（按当前模型动态求值，显式 `CRA2_MAX_CONTEXT_TOKENS` 设置时取较小值；无元数据回退 env 或 100000；不扣除 `max_output_tokens`）；`supports_vision` 仅作界面提示（v1 仍拒绝图片/二进制读取）；`max_output_tokens` 配置后作为默认输出上限（非推理模型通常为 `max_tokens`，被 SDK 判定为推理模型的 `o*`/`gpt-5*`/`gpt-6*` 为 `max_completion_tokens`；连通性探测不继承）；“从供应商刷新模型”只查询已保存供应商的 `/models`，不联网拉取文档/价格，不自动删除本地模型或覆写参数
- `cra2 review` 默认静态审查，`--allow-exec` 在无交互环境下弱于 Web 交互审查（需审批动作一律拒绝）
- 窄屏仅做可用降级（右面板覆盖抽屉、侧栏顶部堆叠、无横向溢出），不做移动端专门交互/触控优化
- 审查意见由大模型生成，仅供参考，不能替代人工评审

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

测试内禁止真实网络调用（LLM 一律 mock；评测仅使用脚本化模型；Vitest 全局 setup 禁用 `globalThis.fetch`，各包均有护栏安装断言）；测试临时目录由各测试文件自清理（core staging root 由 `globalSetup` 清扫死进程残留；e2e fixture home 与工作区临时目录由 Playwright `globalTeardown` 与 fixture 启动清扫回收）。`pnpm lint` 使用 typescript-eslint 类型感知规则（`recommendedTypeChecked` + `projectService`，覆盖各包 `src`/`test` 与 e2e 下 `.ts`；e2e fixture `.mjs` 纳入非类型感知推荐规则与 `e2e/tsconfig.json` 的 `allowJs` 范围），要求 0 error/0 warning（`--max-warnings 0`）。pnpm 11 的原生依赖构建许可在 `pnpm-workspace.yaml` 的 `allowBuilds` 中显式允许 `better-sqlite3`、`@vscode/ripgrep`，干净安装后原生二进制可直接工作。

## 路线图

- [x] M0 脚手架与协议基线
- [x] M1 配置与 LLM
- [x] M2 工具引擎与权限（含 SQLite 基础层）
- [x] M3 上下文与记忆（含会话存储）
- [x] M4 Agent 运行时与审查
- [x] M5 服务端与 Web
- [x] M6 CLI、评测与收尾（含引导/卸载）
