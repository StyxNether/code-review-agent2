# code-review-agent2 · 代码审查与编码助手（`cra2`）

基于 LLM 的本地 **Coding Agent + 代码审查助手**：在浏览器中与 Agent 多轮协作，阅读、搜索、创建、编辑工作区文件并运行命令验证；对单文件、多文件、目录或 stdin 给出分级代码审查结论。TypeScript 重做版，Web 为主、薄 CLI 为辅，本地单用户运行。

> 设计文档见 [docs/Design.md](docs/Design.md)。

## 功能

- **编码会话**：流式对话；工具调用卡片；审批弹窗；计划（TODO）与状态栏；文件变更 diff 与回滚；会话历史/恢复/撤销
- **完整文件工具链**：`list_dir` / `glob` / `grep` / `read_file` / `write_file` / `edit_file` / `apply_patch` / `run_command` / `memory_search` / `remember` / `update_plan`
  - 覆盖任意文本型源码、脚本、配置以及 Markdown / JSON / JSONC / YAML / TOML / XML / CSV 等
  - 编码探测（UTF-8 BOM / UTF-16 / UTF-32 / GB18030 等回退），写入保留原编码、BOM 与换行风格
  - 内容锚定的唯一匹配编辑与多文件补丁校验；失败给出可操作诊断；PDF/图片/二进制明确拒绝
  - 分页读取、双上限（行数 + 字节）、超长行截断、完整输出落盘
- **权限与审批**：`ask`（变更前确认）/ `auto`（仅风险操作询问）/ `full`（完全访问）；`run_command` 风险分级、目的说明、服务端持久化审批、审计日志；工作区边界与硬拒绝
- **上下文工程**：固定 system prompt 与工具定义、只追加历史、尾部状态栏/记忆注入、阈值触发压缩、前缀指纹、逐调用缓存命中统计（cached tokens）
- **分层记忆**：项目 / 用户长期记忆（Markdown 索引 + 主题文件 + SQLite FTS5）；候选 → 校验 → 对齐 → 提交；来源与有效期；记忆仅作参考、不是指令
- **代码审查**：单文件 / 多路径 / 目录 / stdin；`--json` 结构化 findings；Markdown 报告；分级退出码；Web 审查面板与导出
- **模型配置**：多供应商 OpenAI 兼容（DeepSeek 默认；DeepSeek / Kimi / OpenAI / 阿里云百炼 / Z.ai / BigModel 预设 + 自定义）；思考挡位；key 明文或环境变量存储；连通自检；旧 `~/.cra` 配置导入
- **用量**：token 与缓存命中率统计（按调用/会话/模型）

## 架构

```
Browser (React 19 SPA, Vite)
   │ HTTP / SSE (same origin, token cookie)
   ▼
Hono server (127.0.0.1)
   ├─ SQLite (WAL) + 事件日志（按 seq 重放）
   └─ @cra2/core —— LangChain.js createAgent + LangGraph.js
        tools / permissions / context / memory / review / usage
```

Monorepo：`packages/protocol` → `packages/core` → `packages/server` → `packages/cli`；`packages/web` 只依赖 protocol 与 HTTP/SSE。详细设计、工具规格、权限矩阵、记忆与上下文契约见 [docs/Design.md](docs/Design.md)。

## 快速开始

前置：Node.js ≥ 24、pnpm ≥ 11、任一 OpenAI 兼容供应商的 API key（默认 DeepSeek）。

```bash
pnpm install
pnpm build
pnpm cra2            # 启动本地服务并打开浏览器（Web 为主）
```

首次启动在 Web 设置页配置供应商与 key；或使用环境变量 `CRA2_DEEPSEEK_API_KEY`（Windows 新终端生效）。旧版配置可从 `~/.cra/models.json` 导入（设置页或 `cra2 config import`）。

## 使用方式

### Web

- **编码会话**：选择工作区 → 新建会话 → 选择权限模式/模型 → 对话；Agent 调用工具时显示卡片；写文件/命令按权限模式弹审批（展示目的 + 操作 + 风险原因 + diff）；可查看变更、回滚、查看用量与缓存命中
- **代码审查**：审查页输入路径或粘贴代码，或选择目录执行项目级审查；查看分级 findings 并导出 Markdown/JSON
- **文件 / 记忆 / 设置**：文件浏览与只读查看；项目/用户记忆查看与编辑；供应商、模型、思考挡位、默认权限等

### CLI（薄封装）

```bash
cra2                                   # 启动本地服务并打开浏览器
cra2 serve [--port <n>] [--no-open]    # 仅启动服务
cra2 review a.py                       # 非交互审查单文件
cra2 review a.py b.py src/ -o report.md
cat a.py | cra2 review - --json        # JSON 输出（严重问题退出码 1）
cra2 config test                       # 供应商连通性自检
cra2 config import                     # 导入旧 ~/.cra/models.json
cra2 sessions list                     # 会话列表
cra2 eval                              # 运行评测（fixture / 用量与缓存报告）
```

`cra2 review` 退出码：`0` 完成；`1` 仅 `--json` 模式且存在【严重】问题；`2` 运行错误。

## 工具与权限

| 工具 | 说明 |
|------|------|
| `list_dir` / `glob` / `grep` | 目录树、路径匹配、ripgrep 内容搜索（遵守 `.gitignore`） |
| `read_file` | 带行号分页读取（双上限、超长行截断、二进制拒绝） |
| `write_file` | 新建/覆盖文件（原子写、保留编码/BOM/EOL、写前需读） |
| `edit_file` | 内容锚定唯一替换（保守归一化阶梯；0/多匹配结构化诊断；`replace_all`） |
| `apply_patch` | 多文件补丁（Add/Update/Delete/Move；全部预校验、全成全败） |
| `run_command` | 非交互命令（`purpose` 必填；shell 自动探测；风险审批；超时强杀进程树；输出截断+落盘；环境净化） |
| `memory_search` / `remember` | 检索长期记忆 / 写入候选记忆（经校验/脱敏/对齐后提交） |
| `update_plan` | 维护任务计划（显示在状态栏与 UI） |

权限模式（会话级）：`ask`（写文件与命令逐次审批）、`auto`（工作区内写自动；命令仅风险操作审批）、`full`（不弹审批，硬拒绝仍生效）。凭证类路径与工作区外访问默认需审批。

## 配置

- 数据目录：`CRA2_HOME` 或 `~/.cra2/`
- `models.json`：供应商、base_url、key（可选）、模型清单（可含思考挡位）；`settings.json`：权限默认、上下文阈值、命令超时等
- 环境变量：`CRA2_<PROVIDER>_API_KEY`、`CRA2_MODEL`、`CRA2_BASE_URL`、`CRA2_HOME`、`CRA2_EXEC_TIMEOUT`、`CRA2_MAX_CONTEXT_TOKENS` 等；兼容回退旧 `CRA_*` 仅用于导入/过渡
- API key 只存在于用户侧配置/环境变量与进程内存；仓库内任何文件不得出现真实密钥

## 限制

- 命令执行在本机用户权限下运行，**非沙箱**；权限模式、风险规则与审批是纵深防御而非强隔离；审查/编码不可信代码时请使用 `ask` 模式或禁用执行
- 不支持 PDF、图片、音视频、二进制内容；不支持向量嵌入检索（预留接口）；不做 LSP/符号级索引
- 上下文压缩有损（原始轨迹保留在数据库）；本地服务仅绑定 127.0.0.1
- 审查意见由大模型生成，仅供参考，不能替代人工评审

## 开发

```bash
pnpm install
pnpm -r typecheck
pnpm -r lint
pnpm -r test
pnpm -r build
```

测试内禁止真实网络调用（LLM 一律 mock）。`AGENTS.md` 与 `docs/PROGRESS.md` 为本地维护的开发辅助文档，不随仓库分发。

## 路线图

- [ ] M0 脚手架与协议基线
- [ ] M1 配置与 LLM
- [ ] M2 工具引擎与权限
- [ ] M3 上下文与记忆
- [ ] M4 Agent 运行时与审查
- [ ] M5 服务端与 Web
- [ ] M6 CLI、评测与收尾
