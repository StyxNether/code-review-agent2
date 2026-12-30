import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOsEnvWriter, createPosixEnvWriter } from '../src/env-writer.js';
import { createTempRoot } from './helpers.js';

describe('POSIX env writer managed block', () => {
  it('sets, updates and removes only the managed block and preserves user shell content', async () => {
    const root = createTempRoot('cra2-m6-env-');
    const profile = path.join(root, '.bashrc');
    writeFileSync(profile, '# user line\nexport FOO=bar\n', 'utf8');
    const writer = createPosixEnvWriter({ profilePath: profile });

    await writer.set('CRA2_DEEPSEEK_API_KEY', "sk-test-a'b");
    await writer.set('CRA2_OTHER', 'value 2');
    let content = readFileSync(profile, 'utf8');
    expect(content).toContain('# user line\nexport FOO=bar\n');
    expect(content).toContain('# >>> cra2 managed env >>>');
    expect(content).toContain("export CRA2_DEEPSEEK_API_KEY='sk-test-a'\\''b'");
    expect(content).toContain("export CRA2_OTHER='value 2'");
    expect(content).toContain('# <<< cra2 managed env <<<');

    await writer.set('CRA2_DEEPSEEK_API_KEY', 'sk-test-updated');
    content = readFileSync(profile, 'utf8');
    expect(content.match(/CRA2_DEEPSEEK_API_KEY/g)).toHaveLength(1);
    expect(content).toContain("export CRA2_DEEPSEEK_API_KEY='sk-test-updated'");
    expect(content).toContain("export CRA2_OTHER='value 2'");

    await writer.remove('CRA2_DEEPSEEK_API_KEY');
    content = readFileSync(profile, 'utf8');
    expect(content).not.toContain('CRA2_DEEPSEEK_API_KEY');
    expect(content).toContain("export CRA2_OTHER='value 2'");

    await writer.remove('CRA2_OTHER');
    content = readFileSync(profile, 'utf8');
    expect(content).not.toContain('# >>> cra2 managed env >>>');
    expect(content).toContain('# user line\nexport FOO=bar\n');
  });

  it('rejects invalid variable names and multiline values', () => {
    const root = createTempRoot('cra2-m6-env-');
    const writer = createPosixEnvWriter({ profilePath: path.join(root, '.profile') });
    expect(() => writer.set('BAD NAME', 'x')).toThrow(/不合法/);
    expect(() => writer.set('CRA2_X', 'a\nb')).toThrow(/换行/);
  });

  it('refuses to claim success when removing a missing block or variable', async () => {
    const root = createTempRoot('cra2-m6-env-');
    const profile = path.join(root, '.profile');
    const writer = createPosixEnvWriter({ profilePath: profile });
    expect(() => writer.remove('CRA2_MISSING')).toThrow(/未在/);
    await writer.set('CRA2_PRESENT', '1');
    expect(() => writer.remove('CRA2_OTHER')).toThrow(/未在.*托管环境变量块中找到/);
    expect(readFileSync(profile, 'utf8')).toContain("export CRA2_PRESENT='1'");
  });

  it('preserves CRLF line endings and updates atomically', async () => {
    const root = createTempRoot('cra2-m6-env-');
    const profile = path.join(root, '.profile');
    writeFileSync(profile, '# user\r\nexport A=1\r\n', 'utf8');
    const writer = createPosixEnvWriter({ profilePath: profile });
    await writer.set('CRA2_CRLF', 'v');
    const content = readFileSync(profile, 'utf8');
    expect(content).toContain('# user\r\nexport A=1\r\n');
    expect(content).toContain("export CRA2_CRLF='v'");
    expect(content.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('resolves the profile lazily from SHELL and HOME when no profilePath is supplied', async () => {
    const root = createTempRoot('cra2-m6-env-');
    const missingHome = createOsEnvWriter({ platform: 'linux', env: {} });
    expect(() => missingHome.set('CRA2_X', '1')).toThrow(/无法确定用户主目录/);
    const zsh = createOsEnvWriter({ platform: 'linux', env: { HOME: root, SHELL: '/bin/zsh' } });
    await zsh.set('CRA2_ZSH', '1');
    expect(readFileSync(path.join(root, '.zshrc'), 'utf8')).toContain("export CRA2_ZSH='1'");
  });
});

describe('Windows env writer', () => {
  it('uses PowerShell user-scope SetEnvironmentVariable and never leaks values in errors', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const writer = createOsEnvWriter({
      platform: 'win32',
      exec: (file, args) => {
        calls.push({ file, args });
      },
    });
    await writer.set('CRA2_TEST_KEY', "sk-'secret-value");
    await writer.remove('CRA2_TEST_KEY');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.file).toBe('powershell.exe');
    expect(calls[0]?.args).toContain('-NoProfile');
    expect(calls[0]?.args.at(-1)).toBe(
      "[Environment]::SetEnvironmentVariable('CRA2_TEST_KEY', 'sk-''secret-value', 'User')",
    );
    expect(calls[1]?.args.at(-1)).toBe(
      "[Environment]::SetEnvironmentVariable('CRA2_TEST_KEY', $null, 'User')",
    );
    expect(() => writer.set('bad-name', 'v')).toThrow(/不合法/);
  });
});
