import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  comSpec,
  gitBashPath,
  interactiveShell,
  pathExts,
  ptyCommand,
  shellCommand,
} from '../src/lib/platform';
import { classifyCommand } from '../src/safety/classify';

describe('platform: shellCommand', () => {
  it('uses bash -c (not a login shell) on POSIX', () => {
    expect(shellCommand('npm run build', 'linux')).toEqual({
      file: 'bash',
      args: ['-c', 'npm run build'],
    });
  });
  it('uses cmd.exe on Windows, wrapped in a fresh quote pair with verbatim set', () => {
    expect(shellCommand('npm run build', 'win32', { ComSpec: 'C:\\Windows\\cmd.exe' })).toEqual({
      file: 'C:\\Windows\\cmd.exe',
      args: ['/d', '/s', '/c', '"npm run build"'],
      verbatim: true,
    });
  });
  it('falls back to cmd.exe when %ComSpec% is unset', () => {
    expect(shellCommand('x', 'win32', {}).file).toBe('cmd.exe');
  });
  it('does not set verbatim on POSIX', () => {
    expect(shellCommand('npm run build', 'linux').verbatim).toBeUndefined();
  });

  // Regression test for a Windows CI failure: a command whose own quoting both starts and
  // ends the string (a quoted exe path followed by a quoted argument) was corrupted because
  // node-pty's array-mode argv escaping unconditionally backslash-escapes every `"` it finds,
  // even inside an argument that's already fully quote-enclosed. Verified directly against
  // node-pty's own shipped escaping (`argsToCommandLine`, deep-imported since it isn't part of
  // its public API) rather than just reasoning about it.
  it('round-trips a command with embedded quotes through node-pty’s real Windows escaping', () => {
    // node-pty's public export doesn't re-export its escaping internals; deep-import the
    // same module it ships so this test exercises its real behaviour, not a re-implementation.
    const require = createRequire(import.meta.url);
    const { argsToCommandLine } = require('node-pty/lib/windowsPtyAgent.js') as {
      argsToCommandLine: (file: string, args: string[] | string) => string;
    };
    const command =
      '"C:\\hostedtoolcache\\windows\\node\\22.23.5\\x64\\node.exe" -e "console.log(1)"';
    const spec = shellCommand(command, 'win32', { ComSpec: 'cmd.exe' });
    expect(spec.verbatim).toBe(true);
    // What terminals.ts actually sends: args joined into one string, per `verbatim: true`.
    // node-pty's string-mode just appends this verbatim after the (escaped) file name — it
    // does not itself apply cmd.exe's `/s` semantics, so the fresh wrapping quotes are still
    // literally present here; cmd.exe strips them at its own parse time, simulated below.
    const line = argsToCommandLine(spec.file, spec.args.join(' '));
    expect(line).toBe(`cmd.exe /d /s /c "${command}"`);

    // Simulate cmd.exe's documented `/s` behaviour: strip exactly the first and last quote
    // character of the text after `/c `, regardless of what's in between — leaving the
    // command's own internal quoting (which itself starts and ends with `"`) untouched.
    const afterC = line.slice(line.indexOf('/c ') + 3);
    const unwrapped = afterC.slice(1, -1);
    expect(unwrapped).toBe(command);
  });

  // A login shell (`-l`) sources /etc/profile on macOS, which runs `path_helper` and
  // reorders PATH to put system directories (/usr/bin, …) ahead of whatever PATH this
  // process was given — silently resolving the real `/usr/bin/true` instead of a
  // caller-supplied stub earlier on PATH. `-c` (no `-l`) must not do this.
  it.skipIf(process.platform === 'win32')(
    'honours the given PATH order end-to-end, unlike a login shell',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'af-shellcommand-'));
      try {
        // `hostname` (unlike `true`) is a real external binary, not a shell builtin, so bash
        // must actually search PATH for it — a precondition for this test to prove anything.
        const stub = join(dir, 'hostname');
        writeFileSync(stub, '#!/bin/sh\necho stub-ran\n');
        chmodSync(stub, 0o755);
        const spec = shellCommand('hostname');
        const r = spawnSync(spec.file, spec.args, {
          env: { PATH: `${dir}:/usr/bin:/bin` },
          encoding: 'utf8',
        });
        expect(r.stdout.trim()).toBe('stub-ran');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('platform: interactiveShell', () => {
  it('honours $SHELL on POSIX', () => {
    expect(interactiveShell('linux', { SHELL: '/bin/zsh' })).toEqual({
      file: '/bin/zsh',
      args: ['-l'],
    });
  });
  it('uses cmd.exe on Windows', () => {
    expect(interactiveShell('win32', {})).toEqual({ file: 'cmd.exe', args: [] });
  });
});

describe('platform: ptyCommand', () => {
  it('passes commands through unchanged on POSIX', () => {
    expect(ptyCommand('/usr/local/bin/claude', ['auth', 'login'], 'linux')).toEqual({
      file: '/usr/local/bin/claude',
      args: ['auth', 'login'],
    });
  });
  it('wraps a .cmd shim through cmd.exe on Windows', () => {
    expect(ptyCommand('C:\\npm\\claude.cmd', ['auth', 'login'], 'win32', {})).toEqual({
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', 'C:\\npm\\claude.cmd', 'auth', 'login'],
    });
  });
  it('wraps an extensionless shim through cmd.exe on Windows', () => {
    expect(ptyCommand('C:\\npm\\claude', ['--version'], 'win32', {}).file).toBe('cmd.exe');
  });
  it('runs a real .exe directly on Windows', () => {
    expect(ptyCommand('C:\\ext\\claude.exe', ['-p'], 'win32', {})).toEqual({
      file: 'C:\\ext\\claude.exe',
      args: ['-p'],
    });
  });
  it('does not double-wrap cmd.exe itself', () => {
    expect(ptyCommand('cmd.exe', ['/c', 'dir'], 'win32', {})).toEqual({
      file: 'cmd.exe',
      args: ['/c', 'dir'],
    });
  });
});

describe('platform: pathExts', () => {
  it('is empty on POSIX', () => {
    expect(pathExts('linux')).toEqual([]);
  });
  it('parses %PATHEXT% on Windows', () => {
    expect(pathExts('win32', { PATHEXT: '.COM;.EXE;.BAT;.CMD' })).toEqual([
      '.com',
      '.exe',
      '.bat',
      '.cmd',
    ]);
  });
  it('defaults when %PATHEXT% is unset', () => {
    expect(pathExts('win32', {})).toContain('.cmd');
  });
});

describe('platform: comSpec', () => {
  it('defaults to cmd.exe', () => {
    expect(comSpec({})).toBe('cmd.exe');
  });
});

describe('platform: gitBashPath', () => {
  const has =
    (...paths: string[]) =>
    (p: string) =>
      paths.includes(p);

  it('is undefined on POSIX (bash is native)', () => {
    expect(gitBashPath('linux', { PATH: '/usr/bin' }, () => true)).toBeUndefined();
  });

  it('honours CLAUDE_CODE_GIT_BASH_PATH when it exists', () => {
    const preset = 'D:\\tools\\Git\\bin\\bash.exe';
    expect(gitBashPath('win32', { CLAUDE_CODE_GIT_BASH_PATH: preset }, has(preset))).toBe(preset);
  });

  it('ignores CLAUDE_CODE_GIT_BASH_PATH that does not exist and detects instead', () => {
    const real = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const env = {
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\gone\\bash.exe',
      ProgramFiles: 'C:\\Program Files',
    };
    expect(gitBashPath('win32', env, has(real))).toBe(real);
  });

  it('derives the Git root from git.exe on PATH (…\\mingw64\\bin)', () => {
    const root = 'C:\\Users\\me\\AppData\\Local\\Programs\\Git';
    const env = { PATH: `C:\\Windows;${root}\\mingw64\\bin` };
    const exists = has(`${root}\\mingw64\\bin\\git.exe`, `${root}\\bin\\bash.exe`);
    expect(gitBashPath('win32', env, exists)).toBe(`${root}\\bin\\bash.exe`);
  });

  it('derives from git.exe in …\\cmd and falls back to usr\\bin\\bash.exe', () => {
    const root = 'C:\\Git';
    const env = { Path: `${root}\\cmd` };
    const exists = has(`${root}\\cmd\\git.exe`, `${root}\\usr\\bin\\bash.exe`);
    expect(gitBashPath('win32', env, exists)).toBe(`${root}\\usr\\bin\\bash.exe`);
  });

  it('falls back to %LOCALAPPDATA%\\Programs\\Git when git is not on PATH', () => {
    const bash = 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';
    const env = { PATH: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
    expect(gitBashPath('win32', env, has(bash))).toBe(bash);
  });

  it('is undefined on Windows when no Git install is found', () => {
    expect(gitBashPath('win32', { PATH: 'C:\\Windows' }, () => false)).toBeUndefined();
  });
});

describe('safety: Windows-specific commands', () => {
  const ROOT = 'C:\\project';
  it('denies formatting a drive', () => {
    expect(classifyCommand('format C:', ROOT).level).toBe('deny');
    expect(classifyCommand('Format-Volume -DriveLetter C', ROOT).level).toBe('deny');
  });
  it('denies a recursive delete of a drive root', () => {
    expect(classifyCommand('rm -rf C:\\', ROOT).level).toBe('deny');
  });
  it('denies shutting the machine down via PowerShell', () => {
    expect(classifyCommand('Stop-Computer -Force', ROOT).level).toBe('deny');
  });
  it('still allows an ordinary command', () => {
    expect(classifyCommand('npm test', ROOT).level).toBe('allow');
  });
});
