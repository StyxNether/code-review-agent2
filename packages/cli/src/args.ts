import { CliUsageError } from './errors.js';

export interface OptionDef {
  /** Canonical option name without leading dashes, e.g. `json`, `permission`, `no-exec`. */
  name: string;
  /** Optional single-letter alias without dash, e.g. `o` for `-o`. */
  alias?: string;
  /** When true the option consumes a value (`--name value` or `--name=value`). */
  takesValue?: boolean;
}

export interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  flags: Set<string>;
}

function stripDashes(token: string): { name: string; inline?: string } {
  if (token.startsWith('--')) {
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq === -1) {
      return { name: body };
    }
    return { name: body.slice(0, eq), inline: body.slice(eq + 1) };
  }
  const body = token.slice(1);
  const eq = body.indexOf('=');
  if (eq === -1) {
    return { name: body };
  }
  return { name: body.slice(0, eq), inline: body.slice(eq + 1) };
}

/**
 * Small deterministic option parser shared by all commands: supports
 * `--name`, `--name=value`, `--name value`, `-x`, `-x value`, `--` and a lone
 * `-` positional (stdin marker).
 */
export function parseCommandArgs(argv: readonly string[], specs: readonly OptionDef[]): ParsedArgs {
  const byName = new Map<string, OptionDef>();
  for (const spec of specs) {
    byName.set(spec.name, spec);
    if (spec.alias !== undefined) {
      byName.set(spec.alias, spec);
    }
  }
  const parsed: ParsedArgs = { positionals: [], values: new Map(), flags: new Set() };
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    index += 1;
    if (token === undefined) {
      break;
    }
    if (token === '--') {
      parsed.positionals.push(...argv.slice(index));
      break;
    }
    if (token === '-' || !token.startsWith('-')) {
      parsed.positionals.push(token);
      continue;
    }
    const { name, inline } = stripDashes(token);
    const spec = byName.get(name);
    if (spec === undefined) {
      throw new CliUsageError(`未知选项：${token}`);
    }
    if (spec.takesValue === true) {
      let value = inline;
      if (value === undefined) {
        const next = argv[index];
        if (next === undefined || (next.startsWith('-') && next !== '-')) {
          throw new CliUsageError(`选项 ${token} 需要一个值`);
        }
        value = next;
        index += 1;
      }
      if (value === '') {
        throw new CliUsageError(`选项 ${token} 的值不能为空`);
      }
      parsed.values.set(spec.name, value);
    } else {
      if (inline !== undefined) {
        throw new CliUsageError(`选项 ${token} 不接受值`);
      }
      parsed.flags.add(spec.name);
    }
  }
  return parsed;
}

export function flagSet(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.has(name);
}

export function optionValue(parsed: ParsedArgs, name: string): string | undefined {
  return parsed.values.get(name);
}
