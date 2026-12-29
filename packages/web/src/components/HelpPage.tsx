import type { ReactNode } from 'react';

const TOOLS: Array<{ name: string; description: string }> = [
  { name: 'list_dir', description: '列出工作区内目录树（默认忽略 .git/node_modules/dist 等，遵守 .gitignore）' },
  { name: 'glob', description: '按 glob 模式查找工作区文件' },
  { name: 'grep', description: '在工作区内搜索文本（ripgrep，默认过滤凭证路径）' },
  { name: 'read_file', description: '读取文本文件（2000 行 / 64 KiB 双上限，自动探测编码）' },
  { name: 'write_file', description: '新建或覆盖文件（保留编码/BOM/EOL，写前快照，支持按轮回滚）' },
  { name: 'edit_file', description: '内容锚定编辑（精确匹配优先，保守归一化，唯一匹配）' },
  { name: 'apply_patch', description: '多文件补丁：内存全量预校验 + journaled 逐文件原子写 + 失败回滚' },
  { name: 'run_command', description: '非交互执行命令（超时上限、进程树终止、输出截断落盘、环境净化）' },
  { name: 'memory_search', description: '检索项目/用户长期记忆（FTS5 + 短查询 LIKE 回退）' },
  { name: 'remember', description: '写入候选记忆（默认隔离，待用户确认后生效）' },
  { name: 'update_plan', description: '更新任务计划，显示在状态栏与右侧面板' },
];

export function HelpPage(): ReactNode {
  return (
    <div className="page help-page" data-testid="help-page">
      <div className="page-head">
        <h1>帮助</h1>
        <span className="muted">快捷键、工具、权限与操作说明</span>
      </div>

      <section className="card">
        <h2>快捷操作</h2>
        <ul className="plain-list">
          <li>
            <kbd>Enter</kbd> 发送消息；<kbd>Shift</kbd> + <kbd>Enter</kbd> 换行
          </li>
          <li>新建会话：左侧「新建会话」（在当前工作区创建；清空当前对话视图）</li>
          <li>切换模型：会话顶部的「模型」选择器（保留历史、记录 session.model_changed、重估预算）</li>
          <li>切换权限：会话顶部的「权限」选择器（记录 permission.mode_changed）</li>
          <li>撤销上一轮：右侧「变更与回滚」→ 撤销上一轮（可同时按快照恢复文件）</li>
          <li>右侧面板：顶部「收起右侧面板 / 展开右侧面板」按钮切换（偏好本地保存；窄屏下为可切换抽屉）</li>
          <li>审批弹窗：<kbd>Esc</kbd> 或「稍后处理审批」暂时关闭（不改变待审批状态），顶部「处理待审批」重新打开；<kbd>Tab</kbd> 在弹窗内循环焦点</li>
          <li>导出会话：顶部「导出 MD / JSON」</li>
          <li>刷新页面或网络断开后，SSE 会按 Last-Event-ID / after 重放持久事件，审批也不会丢失</li>
        </ul>
      </section>

      <section className="card">
        <h2>权限模式</h2>
        <table className="data-table">
          <thead>
            <tr>
              <th>模式</th>
              <th>读/搜索</th>
              <th>文件写入</th>
              <th>命令</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>ask</td>
              <td>自动</td>
              <td>逐次审批</td>
              <td>逐次审批</td>
            </tr>
            <tr>
              <td>auto</td>
              <td>自动</td>
              <td>工作区内自动（生成 diff，可回滚）</td>
              <td>低风险自动；中/高风险审批</td>
            </tr>
            <tr>
              <td>full</td>
              <td>自动</td>
              <td>自动</td>
              <td>自动（仍受硬拒绝、凭证与工作区外门禁约束）</td>
            </tr>
          </tbody>
        </table>
        <p className="muted">
          凭证类路径（.env、*.pem、id_rsa 等）与工作区外访问在所有模式下都需要显式允许规则；审批弹窗展示目的、命令/操作、风险原因与预览，可选择本次允许、本会话允许同类或拒绝并说明。
        </p>
      </section>

      <section className="card">
        <h2>工具清单</h2>
        <table className="data-table">
          <thead>
            <tr>
              <th>工具</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {TOOLS.map((tool) => (
              <tr key={tool.name}>
                <td className="mono">{tool.name}</td>
                <td>{tool.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2>上下文与记忆</h2>
        <ul className="plain-list">
          <li>上下文采用固定 system + 工具定义前缀、只追加历史、尾部动态注入（状态栏/记忆/环境）。</li>
          <li>上下文用量达到阈值时自动压缩为新的 epoch 摘要，旧消息不删除；每次调用记录缓存命中统计。</li>
          <li>记忆以 SQLite + FTS5 为唯一真源，Markdown 文件仅作只读镜像；工具写入的候选默认隔离，需在记忆页确认。</li>
          <li>代码审查默认静态（不启用命令执行）；可在审查页显式勾选「允许执行命令」。</li>
        </ul>
      </section>
    </div>
  );
}
