import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { flagSet, optionValue, parseCommandArgs } from '../args.js';
import type { CliDeps } from '../deps.js';
import { CliError, CliUsageError } from '../errors.js';
import { runEvalCases } from '../eval/cases.js';
import { renderEvalJson, renderEvalMarkdown } from '../eval/report.js';
import { parseEvalCase, type EvalCaseDefinition } from '../eval/types.js';
import type { CliIo } from '../io.js';
import { defaultEvalCasesDir } from '../paths.js';
import { formatErrorMessage } from '../services.js';

export const EVAL_HELP = `用法：cra2 eval [选项]

运行确定性评测用例（评测框架不发起网络请求）：读取 eval/cases/*.json，用真实
core 服务 + 脚本化假模型执行 review/agent 任务，检查确定性断言、输出契约、
trace（工具调用约束、无死循环、审批行为）与成本/缓存/耗时，输出 JSON 或
Markdown 报告。评测用例属于可信配置（--cases-dir/--fixture 可加载外部 JSON）：
review 输入路径限制在临时工作区内；review 用例可通过 request.allowExec（默认
false）开启 run_command，并按 permissionMode/headless 规则在临时工作区执行；
agent 用例使用完整工具集（不读取 allowExec），命令工具受 permissionMode/headless/
approvalPolicy 约束、cwd 限定在临时工作区。

选项：
      --fixture <name|file>   只运行指定用例（id、文件名或 JSON 文件路径）
      --cases-dir <dir>       指定评测用例目录（默认仓库 eval/cases）
      --json                  输出 JSON 报告（默认 Markdown）
  -o, --out <file>            将报告写入文件
  -h, --help                  显示本帮助

退出码：0 全部通过；1 存在失败用例；2 参数/用例文件错误。`;

function readFixtureFile(filePath: string): EvalCaseDefinition {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  } catch (error) {
    throw new CliError(`无法读取评测用例 ${filePath}：${formatErrorMessage(error)}`, 2);
  }
  try {
    return parseEvalCase(raw, path.basename(filePath));
  } catch (error) {
    throw new CliError(formatErrorMessage(error), 2);
  }
}

function loadCaseFiles(casesDir: string): string[] {
  if (!existsSync(casesDir)) {
    throw new CliError(`评测用例目录不存在：${casesDir}`, 2);
  }
  return readdirSync(casesDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => path.join(casesDir, name));
}

function loadAllCases(casesDir: string): EvalCaseDefinition[] {
  const seen = new Map<string, string>();
  const definitions: EvalCaseDefinition[] = [];
  for (const file of loadCaseFiles(casesDir)) {
    const definition = readFixtureFile(file);
    const previous = seen.get(definition.id);
    if (previous !== undefined) {
      throw new CliError(
        `评测用例 id 重复："${definition.id}" 同时出现在 ${path.basename(previous)} 与 ${path.basename(file)}`,
        2,
      );
    }
    seen.set(definition.id, file);
    definitions.push(definition);
  }
  return definitions;
}

function selectCases(
  casesDir: string,
  fixture: string | undefined,
  cwd: string,
): EvalCaseDefinition[] {
  if (fixture !== undefined && fixture.trim() !== '') {
    const trimmed = fixture.trim();
    const directCandidates = [
      path.resolve(cwd, trimmed),
      path.resolve(casesDir, trimmed),
      path.resolve(casesDir, `${trimmed}.json`),
    ];
    for (const candidate of directCandidates) {
      if (existsSync(candidate) && candidate.endsWith('.json')) {
        return [readFixtureFile(candidate)];
      }
    }
    const all = loadAllCases(casesDir);
    const matched = all.filter(
      (item) => item.id === trimmed || path.basename(trimmed, '.json') === item.id,
    );
    if (matched.length === 0) {
      throw new CliError(
        `未找到评测用例 "${trimmed}"（可用：${all.map((item) => item.id).join(', ')}）`,
        2,
      );
    }
    return matched;
  }
  return loadAllCases(casesDir);
}

/** Runs eval fixtures with the deterministic scripted model and renders a report. */
export async function runEval(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommandArgs(argv, [
    { name: 'fixture', takesValue: true },
    { name: 'cases-dir', takesValue: true },
    { name: 'json' },
    { name: 'out', alias: 'o', takesValue: true },
    { name: 'help', alias: 'h' },
  ]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${EVAL_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`eval 不接受位置参数：${parsed.positionals.join(' ')}（使用 --fixture）`);
  }
  const rawCasesDir = optionValue(parsed, 'cases-dir') ?? deps.evalCasesDir ?? defaultEvalCasesDir();
  const casesDir = path.resolve(io.cwd, rawCasesDir);
  const definitions = selectCases(casesDir, optionValue(parsed, 'fixture'), io.cwd);
  if (definitions.length === 0) {
    throw new CliError(`评测用例目录为空：${casesDir}`, 2);
  }
  const report = await runEvalCases(definitions, {
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
  });
  const rendered = flagSet(parsed, 'json')
    ? renderEvalJson(report)
    : renderEvalMarkdown(report);
  const outPath = optionValue(parsed, 'out');
  if (outPath !== undefined && outPath !== '') {
    const absolute = path.resolve(io.cwd, outPath);
    try {
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, rendered, 'utf8');
    } catch (error) {
      throw new CliError(`写入评测报告失败：${formatErrorMessage(error)}`, 2);
    }
  } else {
    io.stdout(rendered);
  }
  return report.failed === 0 ? 0 : 1;
}
