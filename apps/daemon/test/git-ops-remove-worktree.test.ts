import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Execa from 'execa';
import { removeWorktree } from '../src/services/orchestrator/git-ops';
import type * as Platform from '../src/lib/platform';
import { GIT_ID, tempDir, writeTree } from './helpers';

const platformState = vi.hoisted(() => ({ isWindows: false }));
vi.mock('../src/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof Platform>();
  return {
    ...actual,
    get isWindows() {
      return platformState.isWindows;
    },
  };
});

/**
 * Lets a test stand in for "git worktree remove" without depending on a real Windows
 * file-lock, which isn't reproducible cross-platform. `null` means "run the real
 * execa call"; anything else is returned instead, and the handler is responsible for
 * mutating the filesystem itself if it wants to simulate a successful removal.
 */
const execaOverride = vi.hoisted(() => ({
  handler: null as
    ((args: string[]) => { exitCode: number; stdout: string; stderr: string } | null) | null,
  removeCalls: 0,
}));
vi.mock('execa', async (importOriginal) => {
  const actual = await importOriginal<typeof Execa>();
  return {
    ...actual,
    execa: (async (file: string, args: string[], opts: unknown) => {
      if (args.includes('remove')) execaOverride.removeCalls++;
      const override = execaOverride.handler?.(args);
      if (override) return override;
      return actual.execa(file as never, args as never, opts as never);
    }) as unknown as typeof actual.execa,
  };
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' }).trim();

function repoWithWorktree(): { repo: string; worktree: string; branch: string } {
  const repo = tempDir('af-gitops-');
  sh(repo, 'init', '--initial-branch=main');
  writeTree(repo, { 'README.md': '# x\n' });
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-m', 'initial');
  const worktree = join(tempDir('af-gitops-wt-'), 'wt');
  const branch = 'af/test-branch';
  sh(repo, 'worktree', 'add', '-b', branch, worktree, 'main');
  return { repo, worktree, branch };
}

describe('removeWorktree', () => {
  beforeEach(() => {
    platformState.isWindows = false;
    execaOverride.handler = null;
    execaOverride.removeCalls = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('removes a real worktree end-to-end (no mocking)', async () => {
    const { repo, worktree } = repoWithWorktree();
    expect(existsSync(worktree)).toBe(true);
    const result = await removeWorktree(repo, worktree);
    expect(result).toEqual({ ok: true });
    expect(existsSync(worktree)).toBe(false);
  });

  it('is a no-op success when the worktree path is already gone', async () => {
    const { repo, worktree } = repoWithWorktree();
    rmSync(worktree, { recursive: true, force: true });
    const result = await removeWorktree(repo, worktree);
    expect(result).toEqual({ ok: true });
  });

  it('retries a transient Windows lock failure and succeeds once it clears', async () => {
    const { repo, worktree } = repoWithWorktree();
    platformState.isWindows = true;
    let failuresLeft = 2;
    execaOverride.handler = (args) => {
      if (!args.includes('remove')) return null;
      if (failuresLeft > 0) {
        failuresLeft--;
        return { exitCode: 1, stdout: '', stderr: 'fatal: unable to remove: in use (EBUSY)' };
      }
      // Simulate the real removal that a successful `git worktree remove` would perform.
      rmSync(worktree, { recursive: true, force: true });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const result = await removeWorktree(repo, worktree);

    expect(result).toEqual({ ok: true });
    expect(existsSync(worktree)).toBe(false);
    expect(execaOverride.removeCalls).toBe(3);
  });

  it('reports failure (not silent success) once the bounded retries are exhausted on Windows', async () => {
    const { repo, worktree } = repoWithWorktree();
    platformState.isWindows = true;
    execaOverride.handler = (args) =>
      args.includes('remove')
        ? { exitCode: 1, stdout: '', stderr: 'fatal: unable to remove: in use (EBUSY)' }
        : null;

    const result = await removeWorktree(repo, worktree);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('EBUSY');
    expect(existsSync(worktree)).toBe(true);
    // Bounded: exactly REMOVE_WORKTREE_RETRIES attempts, never retried indefinitely.
    expect(execaOverride.removeCalls).toBe(4);

    rmSync(worktree, { recursive: true, force: true });
  });

  it('does not retry on POSIX: a single failed attempt is reported immediately', async () => {
    const { repo, worktree } = repoWithWorktree();
    platformState.isWindows = false;
    execaOverride.handler = (args) =>
      args.includes('remove')
        ? { exitCode: 1, stdout: '', stderr: 'fatal: some non-transient failure' }
        : null;

    const result = await removeWorktree(repo, worktree);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('non-transient failure');
    expect(execaOverride.removeCalls).toBe(1);

    rmSync(worktree, { recursive: true, force: true });
  });
});
