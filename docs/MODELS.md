# MODELS.md — 模型预设与参数配置（`cra2`）

> 面向用户的模型配置参考：`models.json` 字段、内置经典模型预设（供应商 Base URL、环境变量、模型参数），以及这些字段与 ZCode 模型配置口径的对应关系。实现与校验以 `packages/protocol/src/config.ts`、`packages/core/src/config/` 为准；本文是说明文档，不参与运行时校验。

## 1. 配置文件与优先级

- 数据目录：`CRA2_HOME`，否则 `~/.cra2/`；配置真源为 `models.json`、`settings.json`（无 SQLite settings 表）。
- `models.json` 严格 Zod 校验（未知字段拒绝），写入采用临时文件 + 原子替换并保留 `.bak` 备份；API key 仅以掩码出现在 Web/API 快照中。
- 解析优先级：`--model/--provider` > `models.json` 的 `default` > 环境变量回退（`CRA2_MODEL`、`CRA2_BASE_URL`、`CRA2_<PROVIDER>_API_KEY`）。
- API key 存储二选一：明文写入 `models.json`（`api_key`）或环境变量（`~/.cra2/env-vars.json` 只登记变量名，不存值；Web 引导/设置页可一键保存为环境变量）。预设环境变量沿用历史厂商名：Kimi → `CRA2_MOONSHOT_API_KEY`、阿里云百炼 → `CRA2_DASHSCOPE_API_KEY`、Z.ai → `CRA2_ZAI_API_KEY`、BigModel → `CRA2_ZHIPUAI_API_KEY`、OpenRouter → `CRA2_OPENROUTER_API_KEY`。
- 连通性验证：`cra2 config test`（或 Web 首次引导向导中的“测试连接（可选）”）发送 `max_tokens=1` 的最小请求（推理模型省略 `max_tokens`），短超时且不重试。

## 2. `models.json` 结构

```json
{
  "default": "DeepSeek/deepseek-flash",
  "providers": [
    {
      "name": "DeepSeek",
      "base_url": "https://api.deepseek.com",
      "api_key": "sk-...",
      "models": [
        {
          "name": "deepseek-flash",
          "thinking": { "selected": "off", "levels": ["off", "none", "low", "high", "max"] },
          "temperature": 0.2,
          "context_window": 1048576,
          "max_output_tokens": 393216,
          "supports_tools": true,
          "supports_vision": true
        },
        "deepseek-v4-pro"
      ]
    }
  ]
}
```

### 2.1 供应商（provider）

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 供应商名，不能包含 `/`；用于 `Provider/model` 引用与环境变量推导；同名不允许重复 |
| `base_url` | string | OpenAI 兼容 API Base URL（如 `https://api.deepseek.com`） |
| `api_key` | string? | 明文 key（可选；缺省走环境变量回退）；写入 API 时可省略（保持）/`null`（清除）/非空字符串（设置） |
| `models` | ModelEntry[] | 非空模型清单，模型名不能重复 |

### 2.2 模型条目（model entry）

模型条目可以是字符串（`"deepseek-flash"`）或对象；对象字段如下：

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 模型名（传给供应商的 model id） |
| `thinking` | `{ selected, levels }`? | 思考挡位配置：`levels` 非空去重；`selected` 为 `off` 或 `levels` 之一。挡位到请求体字段的映射见 Design §5.2（`off`/`disabled`→`thinking.type="disabled"`、`on`→`thinking.type="enabled"`、`none`→`reasoning_effort="none"`、`minimal/low/medium/high`→`reasoning_effort=<level>`、`max`→`reasoning_effort="high"` + `thinking.type="enabled"`、`enabled`/`enable-off`→`enable_thinking: true/false`、`budget:<n>`→`thinking_budget`；未知档位按 `{<name>: true}` 顶层字段透传，与 `model`/`messages`/`temperature`/`tools` 等保留字段冲突时拒绝） |
| `temperature` | number? (0–2) | 模型级温度覆盖；非推理模型默认 `0.2`，推理/思考模型默认省略（不发送该字段） |
| `context_window` | integer? | 上下文窗口（tokens）；作为会话默认上下文预算（按会话当前模型动态求值；显式 `CRA2_MAX_CONTEXT_TOKENS` 设置时取两者较小值；未配置时回退 env 或 100000；不扣除 `max_output_tokens`） |
| `max_output_tokens` | integer? | 最大输出（tokens）参考值；配置后作为 LLM 客户端的默认输出上限（非推理模型通常序列化为 `max_tokens`，被 SDK 判定为推理模型的 `o*`/`gpt-5*`/`gpt-6*` 序列化为 `max_completion_tokens`；`config test` 探测不继承） |
| `supports_tools` | boolean? | 是否支持工具/函数调用（界面展示；不阻断工具注册） |
| `supports_vision` | boolean? | 是否支持图像输入（界面展示；v1 不读取图片内容） |

> 预设回退语义：**字符串简写条目**（如 `"deepseek-flash"`）与纯环境变量回退会继承同名内置预设的 `thinking`/`temperature`/元数据提示（仅当模型名在预设中唯一匹配时；`glm-5.3`、`glm-5.3-flash` 等跨预设共享名称不继承，并回退 DeepSeek Base URL、无元数据，需配合 `--provider` 或显式 `models.json`）；**对象条目**的字段是显式的，留空即不启用（不会回填预设值），因此在设置页取消思考配置或清空 `max_output_tokens` 会真正生效。

## 3. 内置供应商预设

预设用于 Web 首次引导（onboarding）与设置页的“预设模型库”；`base_url`、模型清单与参数都是可编辑提示，模型名与价格/能力可能随供应商更新而变化，以 `cra2 config test` 与供应商实际返回为准。

| 预设 id | 名称 | Base URL | 环境变量 | 经典模型 |
|---|---|---|---|---|
| `deepseek` | DeepSeek | `https://api.deepseek.com` | `CRA2_DEEPSEEK_API_KEY` | `deepseek-flash`、`deepseek-v4-pro` |
| `kimi` | Kimi | `https://api.moonshot.cn/v1` | `CRA2_MOONSHOT_API_KEY` | `kimi-k3`、`kimi-k2.6` |
| `openai` | OpenAI | `https://api.openai.com/v1` | `CRA2_OPENAI_API_KEY` | `gpt-6-astra`、`gpt-6-luna`、`gpt-5`、`o3`、`o4-mini` |
| `dashscope` | 阿里云百炼 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `CRA2_DASHSCOPE_API_KEY` | `qwen3.8-max`、`qwen3.8-flash`、`qwen3-max`、`qwen-plus`、`qwen-flash` |
| `zai-coding` | Z.ai Coding | `https://api.z.ai/api/coding/paas/v4` | `CRA2_ZAI_API_KEY` | `glm-5.3`、`glm-5.3-flash` |
| `zai-api` | Z.ai API | `https://api.z.ai/api/paas/v4` | `CRA2_ZAI_API_KEY` | `glm-5.3`、`glm-5.3-flash` |
| `bigmodel-coding` | BigModel Coding | `https://open.bigmodel.cn/api/coding/paas/v4` | `CRA2_ZHIPUAI_API_KEY` | `glm-5.3`、`glm-5.3-flash` |
| `bigmodel-api` | BigModel API | `https://open.bigmodel.cn/api/paas/v4` | `CRA2_ZHIPUAI_API_KEY` | `glm-5.3`、`glm-5.3-flash` |
| `openrouter` | OpenRouter | `https://openrouter.ai/api/v1` | `CRA2_OPENROUTER_API_KEY` | `openai/gpt-6-astra`、`anthropic/claude-sonnet-5.5`、`anthropic/claude-haiku-5.5`、`deepseek/deepseek-v4-pro`、`deepseek/deepseek-v4.1-flash`、`moonshotai/kimi-k3`、`z-ai/glm-5.3`、`z-ai/glm-5.3-flash`、`x-ai/grok-4.7` |

各预设的 API key 获取页（`api_key_url`）与简介（`description`）随预设下发给 Web 引导/设置页；OpenRouter 另带 `docs_url`。

### 3.1 预设模型参数（参考值，可编辑）

| 预设 | 模型 | context_window | max_output_tokens | 能力 | 默认思考配置 |
|---|---|---:|---:|---|---|
| DeepSeek | `deepseek-flash` | 1,048,576 | 393,216 | 工具、图像 | `off`（可选 `off/none/low/high/max`） |
| DeepSeek | `deepseek-v4-pro` | 1,048,576 | 393,216 | 工具 | `off`（可选 `off/none/low/high/max`） |
| Kimi | `kimi-k3` | 1,048,576 | 131,072 | 工具、图像 | `high`（`low/high/max`，不可关闭） |
| Kimi | `kimi-k2.6` | 262,144 | 98,304 | 工具、图像 | `off`（`off/on`） |
| OpenAI | `gpt-6-astra` | 1,050,000 | 128,000 | 工具、图像 | `low`（`low/medium/high/max`） |
| OpenAI | `gpt-6-luna` | 1,050,000 | 128,000 | 工具、图像 | `none`（`none/low/medium/high/max`） |
| OpenAI | `gpt-5` | 400,000 | 128,000 | 工具、图像 | `none`（`none/low/medium/high`） |
| OpenAI | `o3` / `o4-mini` | 200,000 | 100,000 | 工具、图像 | `medium`（`low/medium/high`，不支持 `none`） |
| 阿里云百炼 | `qwen3.8-max` / `qwen3.8-flash` | 1,000,000 | 131,072 | 工具、图像 | `enable-off`（`enabled/enable-off`） |
| 阿里云百炼 | `qwen3-max` / `qwen-plus` / `qwen-flash` | — | — | 工具、图像（仅 `qwen3-max`；`qwen-plus`/`qwen-flash` 未标注图像） | `enable-off`（`enabled/enable-off`） |
| Z.ai / BigModel（4 个预设） | `glm-5.3` | 1,000,000 | 131,072 | 工具 | always-on（不配置关闭参数） |
| Z.ai / BigModel（4 个预设） | `glm-5.3-flash` | 1,000,000 | 131,072 | 工具、图像 | always-on（不配置关闭参数） |
| OpenRouter | `openai/gpt-6-astra` | 1,050,000 | 128,000 | 工具、图像 | `low`（`low/medium/high/max`） |
| OpenRouter | `anthropic/claude-sonnet-5.5` / `claude-haiku-5.5` | 1,000,000 | 128,000 | 工具、图像 | `low`（`low/medium/high/max`） |
| OpenRouter | `deepseek/deepseek-v4-pro` | 1,048,576 | 393,216 | 工具 | `low`（`low/high/max`） |
| OpenRouter | `deepseek/deepseek-v4.1-flash` | 1,048,576 | 393,216 | 工具、图像 | `low`（`low/high/max`） |
| OpenRouter | `moonshotai/kimi-k3` | 1,048,576 | 131,072 | 工具、图像 | `high`（`low/high/max`） |
| OpenRouter | `z-ai/glm-5.3` | 1,048,576 | 131,072 | 工具 | `high`（`low/high/max`） |
| OpenRouter | `z-ai/glm-5.3-flash` | 1,048,576 | 131,072 | 工具、图像 | `low`（`low/high/max`） |
| OpenRouter | `x-ai/grok-4.7` | 500,000 | 128,000 | 工具、图像 | `medium`（`low/medium/high/max`） |

> 参考值来源（2026-12-29）：DeepSeek 官方 `/models` 返回的 `context_window` / `max_output_tokens` / `input_modalities` / `effort.supported_levels`，以及 ZCode 内置供应商目录（含 OpenRouter 公共 `/api/v1/models`）中的 `contextWindow`、`maxOutputTokens`、`reasoningLevel`、`supportsToolCall`、`inputFormat.supportsImage` 等字段。数值仅作配置预填参考，用户可在 Web 设置页或 `models.json` 中直接编辑；不同渠道/套餐可能提供不同的上下文或输出上限。

## 4. 与 ZCode 模型配置口径的对应

参考 ZCode 的“供应商模板 + 模型能力元数据”建模方式（供应商模板含 API 类型/Base URL/Key 管理页/内置模型清单，模型规则含上下文窗口、最大输出、思考挡位、工具与多模态能力），结合本项目的 OpenAI 兼容单客户端实现，映射为：

| ZCode 配置字段 | 本项目字段 | 说明 |
|---|---|---|
| `providerConfigRules.templateRules[].config.api.baseUrl` | `provider.base_url` / 预设 `base_url` | 本项目仅支持 OpenAI Chat Completions 兼容接入点（`openai-chat-completions`）；Anthropic/Responses/Google 原生协议不在 v1 范围 |
| `builtinModelIds` / `personalModelIds` | `provider.models[].name` | 预设给出经典模型清单，可增删 |
| `access.apiKeyManagementUrl` | 预设 `api_key_url` | Web 引导/设置页显示“获取 API Key”链接 |
| `access.type = api-key` | `api_key`（明文）或环境变量 | 环境变量存储由 `env-vars.json` 登记且不存值 |
| 模型 `contextWindow` | `context_window` | 会话默认上下文预算；显式 `CRA2_MAX_CONTEXT_TOKENS` 为上限；模型切换时按新旧模型的有效预算比较 `reEvaluatedBudget` |
| 模型 `optionSpecs.maxOutputTokens.max` | `max_output_tokens` | 配置后作为默认输出上限传给 LLM 客户端（推理模型按 SDK 规则使用 `max_completion_tokens`）；探测请求不继承 |
| 模型 `optionSpecs.reasoningLevel.values` / `map` | 模型 `thinking.{selected,levels}` + core 思考映射表 | `map` 由 core 统一实现（见 Design §5.2），不把供应商专用表达式塞入 `models.json` |
| 模型 `supportsToolCall` | `supports_tools` | 界面能力标记 |
| 模型 `inputFormat.supportsImage` | `supports_vision` | 界面能力标记（v1 不解析图片） |
| 模型 `temperature` 选项 | `temperature` | 模型级覆盖（0–2），显式设置优先于默认策略 |

## 5. 使用与自检

```bash
# 查看配置摘要（key 仅掩码）
cra2 config show
# 修改默认模型 / 默认权限
cra2 config set default DeepSeek/deepseek-flash
# 真实连通性自检（使用当前配置的 key）
cra2 config test
# 真实静态审查
cra2 review path/to/file.py --permission auto
# 离线评测（不联网）
cra2 eval
```

Web 端：无配置首次启动进入引导向导（选择预设 → 填写/保存 API Key → 选择默认模型并查看模型元数据 → 可选连通测试 → 完成）；已配置后在“设置 → 模型供应商”中可通过预设模型库一键添加/重置供应商、逐模型编辑参数（名称、temperature、上下文窗口、最大输出、工具/图像能力、思考挡位）、**从供应商刷新模型**或导入旧 `~/.cra` 配置；连通性自检使用 `cra2 config test`（或首次引导中的“测试连接（可选）”）。

### 5.1 从供应商刷新模型目录（Web 设置页）

- 设置页每个已保存的供应商卡片提供“从供应商刷新模型”按钮：服务端端点 `POST /api/config/provider-models` 使用该供应商**已保存**的 `base_url` 与 API key（`models.json` 明文 key 或 `CRA2_<PROVIDER>_API_KEY` 环境变量）请求 `GET <base_url>/models`（兼容末尾斜杠与 `/v1` 路径，Bearer 认证），解析 OpenAI 兼容 `{ "data": [{ "id": "..." }] }`（也兼容顶层数组与缺字段/非字符串条目），去重排序后返回模型 id 列表（`{ provider, models }`）。请求体二选一：`{ provider }`（供应商名）或 `{ modelRef }`（`Provider/model`，也支持纯环境变量回退时的 `Environment/<model>`；两者不能同时提供）。
- 刷新结果只展示尚未在本地的模型；点击“一键加入”仅把缺失模型以**字符串简写**（如 `"deepseek-chat"`）合并进模型草稿，已有条目及其参数保持不变，**不自动删除本地模型、不覆写参数**；可“撤销”本次加入。草稿需点击“保存模型配置”后才写入 `models.json`。
- 失败时显示可读错误：未知供应商或无效请求（422）、空或非法 JSON 请求体（400 `invalid_json`）、未配置 API key（422 `missing_key`，含 `models.json` 与纯环境变量回退路径）、上游 401/403（502 `provider_auth`，认证失败提示）、上游 5xx/畸形响应（502 `provider_error`）、上游网络错误（502 `provider_network`）、超时（502 `provider_timeout`）；错误消息经掩码处理（`sk-*` 与精确 key 不回显），不会记录或回传 key。查询是只读的，不修改 `models.json` 或设置。

## 6. 限制与注意事项

- 预设参数为参考值，不保证与供应商当前账号/套餐的实际限制一致；以 `cra2 config test` 和实际调用为准。
- `context_window` 决定会话默认上下文预算：每次按会话当前模型动态求值，显式 `CRA2_MAX_CONTEXT_TOKENS` 作为上限（取较小值），未配置时回退 env 或 100000；压缩阈值默认为 80%（`settings.json` 的 `compaction.threshold`，可在设置页调整，运行期动态生效），输出预留不单独扣除。`supports_tools` / `supports_vision` 仅是配置元数据与界面提示，不因 `supports_vision=true` 而读取图片（文件引擎仍拒绝图片/二进制）。
- `max_output_tokens` 会作为默认输出上限发送（非推理模型通常为 `max_tokens`，被 SDK 判定为推理模型的 `o*`/`gpt-5*`/`gpt-6*` 为 `max_completion_tokens`）；若某供应商拒绝该字段或数值过大，请调低/留空该项或依赖模型默认值。
- 不要把包含真实密钥的 `models.json` 提交或共享；明文存储仅限本机用户目录，仓库、日志与测试样例不得包含真实密钥或本机路径，建议优先使用环境变量存储。
- “从供应商刷新模型”依赖供应商实际实现 `/models` 的 OpenAI 兼容格式与权限（部分聚合/代理渠道可能返回不同字段或要求不同认证）；刷新失败时可手动在模型编辑器中添加模型名称，不阻塞配置保存。刷新不会校验或变更已有模型的参数与默认模型。
