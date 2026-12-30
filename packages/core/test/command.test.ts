import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createCommandRunner,
  detectShell,
  resolveCommandTimeoutMs,
  sanitizeEnv,
  type ShellInfo,
} from '../src/command/index.js';
import { makeWorkspace } from './helpers.js';

/** Shell-specific long-running command so timeout/cancel tests work on any fallback shell. */
function sleepCommand(shellKind: ShellInfo['kind'], ms = 30_000): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  switch (shellKind) {
    case 'cmd':
      // ping's 1s interval approximates a sleep without assuming node/PATH quoting.
      return `ping -n ${String(seconds + 1)} 127.0.0.1 > nul`;
    case 'pwsh':
    case 'powershell':
      return `Start-Sleep -Seconds ${String(seconds)}`;
    default:
      return `sleep ${String(seconds)}`;
  }
}

/** Default-style process-tree termination used by the killTree spy. */
function killProcessTree(pid: number, platform: NodeJS.Platform): void {
  if (platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process may already have exited.
    }
  }
}

describe('timeout resolution', () => {
  it('follows timeout_ms > settings > env > default priority', () => {
    expect(resolveCommandTimeoutMs({})).toBe(120_000);
    expect(resolveCommandTimeoutMs({ execTimeoutSeconds: 30 })).toBe(30_000);
    expect(resolveCommandTimeoutMs({ settingsTimeoutMs: 5_000, execTimeoutSeconds: 30 })).toBe(5_000);
    expect(
      resolveCommandTimeoutMs({ timeoutMs: 1_000, settingsTimeoutMs: 5_000, execTimeoutSeconds: 30 }),
    ).toBe(1_000);
  });

  it('caps timeouts at 600000ms and rejects non-positive values', () => {
    expect(resolveCommandTimeoutMs({ timeoutMs: 999_999 })).toBe(600_000);
    expect(resolveCommandTimeoutMs({ execTimeoutSeconds: 900 })).toBe(600_000);
    expect(() => resolveCommandTimeoutMs({ timeoutMs: 0 })).toThrow();
    expect(() => resolveCommandTimeoutMs({ settingsTimeoutMs: -1 })).toThrow();
    expect(() => resolveCommandTimeoutMs({ execTimeoutSeconds: 0 })).toThrow();
  });
});

describe('environment sanitization', () => {
  it('strips credential variables and CRA/CRW prefixes while keeping essentials', () => {
    const env = sanitizeEnv({
      PATH: '/usr/bin',
      HOME: '/home/user',
      LANG: 'en_US.UTF-8',
      OPENAI_API_KEY: 'sk-secret',
      DEEPSEEK_API_KEY: 'sk-secret',
      SOME_APIKEY: 'secret',
      SE_CodeAgent: 'sk-secret',
      CRA2_HOME: '/tmp/cra2',
      CRA_MODEL: 'deepseek-flash',
      CRW2_TOKEN: 'secret',
      CRW_SESSION: 'secret',
      GITHUB_TOKEN: 'ghp-secret',
      DB_PASSWORD: 'pw',
      AWS_SECRET_ACCESS_KEY: 'secret',
      MY_CREDENTIAL: 'x',
      EMPTY: undefined,
    });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/user');
    expect(env.LANG).toBe('en_US.UTF-8');
    for (const key of [
      'OPENAI_API_KEY',
      'DEEPSEEK_API_KEY',
      'SOME_APIKEY',
      'SE_CodeAgent',
      'CRA2_HOME',
      'CRA_MODEL',
      'CRW2_TOKEN',
      'CRW_SESSION',
      'GITHUB_TOKEN',
      'DB_PASSWORD',
      'AWS_SECRET_ACCESS_KEY',
      'MY_CREDENTIAL',
      'EMPTY',
    ]) {
      expect(env[key], key).toBeUndefined();
    }
    expect(env.PYTHONIOENCODING).toBe('utf-8');
    expect(env.PYTHONDONTWRITEBYTECODE).toBe('1');
    expect(env.TERM).toBe('dumb');
  });
});

describe('shell detection', () => {
  it('prefers Git Bash, then pwsh, then powershell, then cmd on Windows', () => {
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const cmd = 'C:\\Windows\\System32\\cmd.exe';

    const all = new Set([gitBash, pwsh, powershell, cmd]);
    const withBash = detectShell({ platform: 'win32', env: {}, exists: (p) => all.has(p) });
    expect(withBash.kind).toBe('bash');
    expect(withBash.path).toBe(gitBash);
    expect(withBash.args('echo hi')).toEqual(['-lc', 'echo hi']);

    const withoutBash = new Set([pwsh, powershell, cmd]);
    const withPwsh = detectShell({ platform: 'win32', env: {}, exists: (p) => withoutBash.has(p) });
    expect(withPwsh.kind).toBe('pwsh');
    expect(withPwsh.args('echo hi')).toEqual(['-NoProfile', '-NonInteractive', '-Command', 'echo hi']);

    const onlyPowershell = new Set([powershell, cmd]);
    const withPowershell = detectShell({
      platform: 'win32',
      env: {},
      exists: (p) => onlyPowershell.has(p),
    });
    expect(withPowershell.kind).toBe('powershell');

    const onlyCmd = detectShell({ platform: 'win32', env: {}, exists: (p) => p === cmd });
    expect(onlyCmd.kind).toBe('cmd');
    expect(onlyCmd.args('echo hi')).toEqual(['/d', '/s', '/c', 'echo hi']);
  });

  it('derives Git Bash from git.exe in PATH and skips WSL/Store bash aliases', () => {
    const gitExe = 'D:\\Git\\cmd\\git.exe';
    const gitBash = 'D:\\Git\\bin\\bash.exe';
    const wslBash = 'C:\\Windows\\System32\\bash.exe';
    const storeBash = 'C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe';
    const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const cmd = 'C:\\Windows\\System32\\cmd.exe';
    const env = { PATH: 'C:\\Windows\\System32;D:\\Git\\cmd' };
    const existing = new Set([gitExe, gitBash, wslBash, storeBash, powershell, cmd]);
    const detected = detectShell({ platform: 'win32', env, exists: (p) => existing.has(p) });
    expect(detected.kind).toBe('bash');
    expect(detected.path).toBe(gitBash);
    expect(detected.label).toBe('Git Bash');

    const mingwGit = 'D:\\Git\\mingw64\\bin\\git.exe';
    const usrBash = 'D:\\Git\\usr\\bin\\bash.exe';
    const derived = detectShell({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32;D:\\Git\\mingw64\\bin' },
      exists: (p) => new Set([mingwGit, usrBash, wslBash, powershell, cmd]).has(p),
    });
    expect(derived.kind).toBe('bash');
    expect(derived.path).toBe(usrBash);
  });

  it('skips WSL/Store bash aliases and falls through when no Git Bash exists', () => {
    const wslBash = 'C:\\Windows\\System32\\bash.exe';
    const storeBash = 'C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe';
    const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const cmd = 'C:\\Windows\\System32\\cmd.exe';
    const detected = detectShell({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32;C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps' },
      exists: (p) => new Set([wslBash, storeBash, powershell, cmd]).has(p),
    });
    expect(detected.kind).toBe('powershell');
    expect(detected.path).toBe(powershell);

    const msysBash = 'D:\\msys64\\usr\\bin\\bash.exe';
    const nonWsl = detectShell({
      platform: 'win32',
      env: { PATH: 'D:\\msys64\\usr\\bin' },
      exists: (p) => p === msysBash,
    });
    expect(nonWsl.kind).toBe('bash');
    expect(nonWsl.path).toBe(msysBash);
  });

  it('uses $SHELL, bash, then sh on POSIX', () => {
    const zsh = detectShell({
      platform: 'linux',
      env: { SHELL: '/bin/zsh' },
      exists: (p) => p === '/bin/zsh',
    });
    expect(zsh.kind).toBe('bash');
    expect(zsh.args('echo hi')).toEqual(['-lc', 'echo hi']);

    const sh = detectShell({
      platform: 'linux',
      env: { SHELL: '/bin/sh' },
      exists: (p) => p === '/bin/sh',
    });
    expect(sh.kind).toBe('sh');
    expect(sh.args('echo hi')).toEqual(['-c', 'echo hi']);

    const fallback = detectShell({
      platform: 'linux',
      env: {},
      exists: (p) => p === '/bin/bash',
    });
    expect(fallback.kind).toBe('bash');
  });
});

describe('command runner', () => {
  it('requires purpose and rejects empty commands', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-purpose');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const noPurpose = await runner.run({ command: 'echo hi', purpose: '  ' });
    expect(noPurpose.ok).toBe(false);
    expect(noPurpose.content).toContain('purpose');
    const empty = await runner.run({ command: '   ', purpose: 'test' });
    expect(empty.ok).toBe(false);
    expect(empty.content).toContain('command 不能为空');
  });

  it('rejects interactive and background commands', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-interactive');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const vim = await runner.run({ command: 'vim file.txt', purpose: 'edit' });
    expect(vim.ok).toBe(false);
    expect(vim.content).toContain('交互式');
    const repl = await runner.run({ command: 'python', purpose: 'repl' });
    expect(repl.ok).toBe(false);
    expect(repl.content).toContain('交互式');
    const py3 = await runner.run({ command: 'python3', purpose: 'repl' });
    expect(py3.ok).toBe(false);
    expect(py3.content).toContain('交互式');
    const background = await runner.run({ command: 'sleep 1 &', purpose: 'bg' });
    expect(background.ok).toBe(false);
    expect(background.content).toContain('后台');
    const midBackground = await runner.run({ command: 'sleep 1 & echo hi', purpose: 'bg' });
    expect(midBackground.ok).toBe(false);
    expect(midBackground.content).toContain('后台');
    const nohup = await runner.run({ command: 'nohup sleep 1', purpose: 'bg' });
    expect(nohup.ok).toBe(false);
    expect(nohup.content).toContain('后台');
    const started = await runner.run({ command: 'start notepad', purpose: 'bg' });
    expect(started.ok).toBe(false);
    expect(started.content).toContain('后台');
  });

  it('restricts cwd to existing workspace directories', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-cwd');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const outside = await runner.run({ command: 'echo hi', purpose: 'test', cwd: '../' });
    expect(outside.ok).toBe(false);
    expect(outside.content).toContain('cwd 超出工作区范围');
    const missing = await runner.run({ command: 'echo hi', purpose: 'test', cwd: 'missing' });
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain('cwd 不存在');
    const denied = await runner.run({ command: 'echo hi', purpose: 'test', cwd: dataDir });
    expect(denied.ok).toBe(false);
    expect(denied.content).toContain('数据目录');
  });

  it('executes a command and reports exit code, duration and output', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-run');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const ok = await runner.run({ command: 'echo hello-runner', purpose: 'say hi' });
    expect(ok.ok).toBe(true);
    expect(ok.content).toContain('hello-runner');
    expect(ok.metadata?.exitCode).toBe(0);
    expect(typeof ok.metadata?.durationMs).toBe('number');

    const exitCommand = runner.shell.kind === 'cmd' ? 'exit /b 3' : 'exit 3';
    const failed = await runner.run({ command: exitCommand, purpose: 'fail' });
    expect(failed.ok).toBe(false);
    expect(failed.content).toContain('退出码 3');
    expect(failed.metadata?.exitCode).toBe(3);
  });

  it('runs detectable Windows shells through injected ShellInfo', async (ctx) => {
    if (process.platform !== 'win32') {
      ctx.skip('Windows shell smoke tests only run on win32');
      return;
    }
    const shells: Array<{ shell: ShellInfo; echo: string; exit: string }> = [];
    const cmdPath = process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe';
    if (existsSync(cmdPath)) {
      shells.push({
        shell: detectShell({ platform: 'win32', env: {}, exists: (p) => p === cmdPath }),
        echo: 'echo shell-ok',
        exit: 'exit /b 3',
      });
    }
    const powershellPath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    if (existsSync(powershellPath)) {
      shells.push({
        shell: detectShell({
          platform: 'win32',
          env: {},
          exists: (p) => p === powershellPath,
        }),
        echo: "Write-Output 'shell-ok'",
        exit: 'exit 3',
      });
    }
    const pwshPath = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    if (existsSync(pwshPath)) {
      shells.push({
        shell: detectShell({ platform: 'win32', env: {}, exists: (p) => p === pwshPath }),
        echo: "Write-Output 'shell-ok'",
        exit: 'exit 3',
      });
    }
    if (shells.length === 0) {
      ctx.skip('no Windows shell executable found in standard paths');
      return;
    }
    for (const entry of shells) {
      const { workspace, dataDir } = makeWorkspace(`cmd-shell-${entry.shell.kind}`);
      const runner = createCommandRunner({
        workspace,
        dataDir,
        env: process.env,
        shell: entry.shell,
      });
      const ok = await runner.run({ command: entry.echo, purpose: `echo via ${entry.shell.kind}` });
      expect(ok.ok, entry.shell.kind).toBe(true);
      expect(ok.content, entry.shell.kind).toContain('shell-ok');
      expect(ok.metadata?.shell, entry.shell.kind).toBe(entry.shell.kind);
      const nodeEcho = await runner.run({
        command: 'node -e "console.log(\'node-shell-ok\')"',
        purpose: `node echo via ${entry.shell.kind}`,
      });
      expect(nodeEcho.ok, entry.shell.kind).toBe(true);
      expect(nodeEcho.content, entry.shell.kind).toContain('node-shell-ok');
      const failed = await runner.run({
        command: entry.exit,
        purpose: `exit via ${entry.shell.kind}`,
      });
      expect(failed.ok, entry.shell.kind).toBe(false);
      expect(failed.content, entry.shell.kind).toContain('退出码 3');
      expect(failed.metadata?.exitCode, entry.shell.kind).toBe(3);
      // The shell-specific sleep command must time out under each shell.
      const timed = await runner.run({
        command: sleepCommand(entry.shell.kind),
        purpose: `timeout via ${entry.shell.kind}`,
        timeout_ms: 200,
      });
      expect(timed.metadata?.timedOut, entry.shell.kind).toBe(true);
    }
  });

  it('sanitizes the child environment', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-env');
    const env = {
      ...process.env,
      TEST_API_KEY: 'sk-should-not-leak',
      CRA2_SECRET_TOKEN: 'secret',
    };
    const runner = createCommandRunner({ workspace, dataDir, env });
    if (runner.shell.kind === 'bash' || runner.shell.kind === 'sh') {
      const result = await runner.run({
        command: 'echo "key=${TEST_API_KEY:-missing} cra=${CRA2_SECRET_TOKEN:-missing} py=$PYTHONIOENCODING"',
        purpose: 'check env',
      });
      expect(result.ok).toBe(true);
      expect(result.content).toContain('key=missing');
      expect(result.content).toContain('cra=missing');
      expect(result.content).toContain('py=utf-8');
      expect(result.content).not.toContain('sk-should-not-leak');
    } else {
      // For non-POSIX shells assert via node reading process.env.
      const result = await runner.run({
        command: 'node -e "console.log((process.env.TEST_API_KEY||\'missing\')+\'|\'+(process.env.CRA2_SECRET_TOKEN||\'missing\')+\'|\'+process.env.PYTHONIOENCODING)"',
        purpose: 'check env',
      });
      expect(result.ok).toBe(true);
      expect(result.content).toContain('missing|missing|utf-8');
    }
  });

  it('kills the command on timeout and reports partial output', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-timeout');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const started = Date.now();
    const result = await runner.run({
      command: sleepCommand(runner.shell.kind),
      purpose: 'timeout test',
      timeout_ms: 300,
    });
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.content).toContain('超时');
    expect(result.metadata?.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(5000);
  });

  it('calls injected killTree with child pid and platform on timeout and abort', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-kill-tree-spy');
    const calls: Array<{ pid: number; platform: NodeJS.Platform }> = [];
    const runner = createCommandRunner({
      workspace,
      dataDir,
      env: process.env,
      killTree: (pid, platform) => {
        calls.push({ pid, platform });
        killProcessTree(pid, platform);
      },
    });
    const timed = await runner.run({
      command: sleepCommand(runner.shell.kind),
      purpose: 'timeout killTree spy',
      timeout_ms: 200,
    });
    expect(timed.metadata?.timedOut).toBe(true);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0]?.pid).toBeGreaterThan(0);
    expect(calls[0]?.platform).toBe(process.platform);

    calls.length = 0;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const cancelled = await runner.run(
      { command: sleepCommand(runner.shell.kind), purpose: 'abort killTree spy' },
      { signal: controller.signal },
    );
    expect(cancelled.metadata?.cancelled).toBe(true);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0]?.pid).toBeGreaterThan(0);
    expect(calls[0]?.platform).toBe(process.platform);
  });

  it('kills child processes in the process tree on timeout', async (ctx) => {
    const { workspace, dataDir } = makeWorkspace('cmd-tree');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    if (runner.shell.kind !== 'bash' && runner.shell.kind !== 'sh') {
      ctx.skip(`进程树用例依赖 POSIX sh；当前 shell=${runner.shell.kind}`);
      return;
    }
    const started = Date.now();
    const result = await runner.run({
      command: "sh -c 'sleep 30 & wait'",
      purpose: 'tree kill test',
      timeout_ms: 300,
    });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('超时');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('honors AbortSignal cancellation', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-abort');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const result = await runner.run(
      { command: sleepCommand(runner.shell.kind), purpose: 'cancel test' },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    expect(result.content).toContain('取消');
    expect(result.metadata?.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('keeps UTF-8 boundaries when truncating multibyte command output and deltas', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-utf8-output');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const command =
      'node -e "process.stdout.write(\'\\u6d88\\u606f\\ud83d\\ude42\'.repeat(20000))"';
    const deltas: string[] = [];
    const result = await runner.run(
      { command, purpose: 'multibyte output' },
      {
        sessionId: 'sess-utf8',
        callId: 'call-utf8-cmd',
        onOutput: (_stream, delta) => deltas.push(delta),
      },
    );
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.content).not.toContain('\uFFFD');
    expect(result.content).toContain('中间省略');
    expect(result.fullOutputPath).toBeTruthy();
    const full = readFileSync(result.fullOutputPath as string, 'utf8');
    expect(full).toContain('消息🙂');
    expect(full).not.toContain('\uFFFD');
    expect(deltas.join('')).not.toContain('\uFFFD');
    expect(deltas.join('')).toContain('消息🙂');
  });

  it('spills oversized output to an artifact and truncates the model view', async () => {
    const { workspace, dataDir } = makeWorkspace('cmd-output');
    const runner = createCommandRunner({ workspace, dataDir, env: process.env });
    const command = 'node -e "process.stdout.write(\'x\'.repeat(100000))"';
    const result = await runner.run(
      { command, purpose: 'large output' },
      { sessionId: 'sess-out', callId: 'call-1' },
    );
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.fullOutputPath).toBeTruthy();
    expect(existsSync(result.fullOutputPath as string)).toBe(true);
    expect(statSync(result.fullOutputPath as string).size).toBeGreaterThan(100_000);
    expect(result.content).toContain('中间省略');
    expect(result.content).toContain('完整输出已落盘');
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThan(32 * 1024);

    const traversal = await runner.run(
      { command: 'node -e "process.stdout.write(\'y\'.repeat(70000))"', purpose: 'traversal artifact' },
      { sessionId: '..', callId: 'call-dd' },
    );
    expect(traversal.fullOutputPath).toBeTruthy();
    const artifactsRoot = path.resolve(dataDir, 'artifacts');
    const resolvedPath = path.resolve(traversal.fullOutputPath as string);
    expect(resolvedPath.startsWith(`${artifactsRoot}${path.sep}`)).toBe(true);
    expect(existsSync(path.join(dataDir, 'call-dd.txt'))).toBe(false);

    const blockedWs = makeWorkspace('cmd-output-blocked');
    mkdirSync(blockedWs.dataDir, { recursive: true });
    writeFileSync(path.join(blockedWs.dataDir, 'artifacts'), 'blocked', 'utf8');
    const diagnostics: Array<{ message: string; error: unknown }> = [];
    const blockedRunner = createCommandRunner({
      workspace: blockedWs.workspace,
      dataDir: blockedWs.dataDir,
      env: process.env,
      onDiagnostic: (message, error) => diagnostics.push({ message, error }),
    });
    const blocked = await blockedRunner.run(
      { command, purpose: 'artifact spill failure' },
      { sessionId: 'sess-out', callId: 'call-blocked' },
    );
    expect(blocked.ok).toBe(true);
    expect(blocked.truncated).toBe(true);
    expect(blocked.fullOutputPath).toBeUndefined();
    expect(blocked.content).toContain('完整输出保存失败，仅返回截断内容');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toBe('完整输出保存失败，仅返回截断内容');
  });
});
