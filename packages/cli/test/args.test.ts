import { describe, expect, it } from 'vitest';
import { flagSet, optionValue, parseCommandArgs } from '../src/args.js';
import { CliUsageError } from '../src/errors.js';

describe('CLI argument parsing', () => {
  it('parses long/short flags, aliases, values and positionals', () => {
    const parsed = parseCommandArgs(
      ['review', '-o', 'out.md', '--json', 'a.py', '--permission=auto', '--', '--literal'],
      [
        { name: 'out', alias: 'o', takesValue: true },
        { name: 'json' },
        { name: 'permission', takesValue: true },
      ],
    );
    expect(optionValue(parsed, 'out')).toBe('out.md');
    expect(flagSet(parsed, 'json')).toBe(true);
    expect(optionValue(parsed, 'permission')).toBe('auto');
    expect(parsed.positionals).toEqual(['review', 'a.py', '--literal']);
  });

  it('treats a lone dash as a positional stdin marker', () => {
    const parsed = parseCommandArgs(['-', '--json'], [
      { name: 'json' },
    ]);
    expect(parsed.positionals).toEqual(['-']);
    expect(flagSet(parsed, 'json')).toBe(true);
  });

  it('rejects unknown options, missing values and values on boolean flags', () => {
    expect(() => parseCommandArgs(['--nope'], [])).toThrow(CliUsageError);
    expect(() => parseCommandArgs(['--out'], [{ name: 'out', takesValue: true }])).toThrow(
      /需要一个值/,
    );
    expect(() =>
      parseCommandArgs(['--out', '--json'], [
        { name: 'out', takesValue: true },
        { name: 'json' },
      ]),
    ).toThrow(/需要一个值/);
    expect(() => parseCommandArgs(['--out='], [{ name: 'out', takesValue: true }])).toThrow(
      /不能为空/,
    );
    expect(() => parseCommandArgs(['--json=1'], [{ name: 'json' }])).toThrow(/不接受值/);
  });
});
