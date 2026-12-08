import type { AgentEvent } from '@ai-harness/shared';
import * as childProcess from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../src/engines/adapters/claude-code';
import { killWindowsProcessTree } from '../src/engines/cli-adapter';
import type { AdapterEnv, AgentRunInput } from '../src/engines/types';
import type * as Platform from '../src/lib/platform';
import { makeFakeCli, type FakeCli } from './fake-cli';
import { tempDir } from './helpers';

// `spawnSync` is a named ESM export, which vitest can't `spyOn` directly (its module namespace
// isn't configurable) — mocking the whole module up front, keeping everything else real, is the
// documented workaround.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
const spawnSync = vi.mocked(childProcess.spawnSync);

// `vi.mock` is hoisted above every import in this file (including cli-adapter.ts's own, transitive
// `import { isWindows } from '../lib/platform'`), so every test in this file exercises the Windows
// branch — appropriate here since that's the only thing this file is about.
vi.mock('../src/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof Platform>();
  return { ...actual, isWindows: true };
});

/**
 * Unit coverage for `killWindowsProcessTree` (the Windows-only process-termination path
 * `cli-adapter.ts`'s `run()` relies on — see its own doc comment), plus integration tests driving
 * `run()` with `isWindows` forced true so the Windows branch executes on any CI platform. The
 * grace delay is real (not faked), just made tiny via the function's own `graceMs` parameter, to
 * keep these fast and avoid interleaving fake timers with a real child process's I/O.
 */
describe('killWindowsProcessTree', () => {
  afterEach(() => vi.restoreAllMocks());

  it('resolves ok:true once taskkill reports success, not before the grace delay', async () => {
    spawnSync.mockReturnValue({
      status: 0,
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    });
    const started = Date.now();
    const result = await killWindowsProcessTree(12345, 30);
    expect(result).toEqual({ ok: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(spawnSync).toHaveBeenCalledWith('taskkill', ['/pid', '12345', '/t', '/f'], {
      encoding: 'utf8',
    });
  });

  it('resolves ok:false with the reported reason when the process is already gone', async () => {
    spawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: 'ERROR: The process "12345" not found.',
      pid: 0,
      output: [],
      signal: null,
    });
    const result = await killWindowsProcessTree(12345, 10);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('not found');
  });

  it('resolves ok:false (never throws/rejects) when spawnSync itself throws', async () => {
    spawnSync.mockImplementation(() => {
      throw new Error('ENOENT: taskkill not found');
    });
    const result = await killWindowsProcessTree(12345, 10);
    expect(result).toEqual({ ok: false, error: 'ENOENT: taskkill not found' });
  });

  it('is independently invokable per call (repeated cancellation stays safe)', async () => {
    spawnSync.mockReturnValue({
      status: 0,
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    });
    const [a, b] = await Promise.all([
      killWindowsProcessTree(111, 10),
      killWindowsProcessTree(111, 10),
    ]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });
});

describe('run() Windows abort path (isWindows forced true)', () => {
  let dir: string;
  let fake: FakeCli;

  beforeEach(() => {
    dir = tempDir('af-cli-adapter-win-');
    fake = makeFakeCli(dir, 'cli');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const env = (): AdapterEnv => ({ binaryOverride: () => fake.path, apiKey: () => null });
  const input = (o: Partial<AgentRunInput> = {}): AgentRunInput => ({
    prompt: 'Create hello.txt',
    cwd: dir,
    permission: 'edit',
    ...o,
  });

  it('awaits a successful kill before settling, and still reports cancelled', async () => {
    spawnSync.mockReturnValue({
      status: 0,
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    });
    fake.setResponses([
      {
        match: '-p',
        stdout: '{"type":"system","subtype":"init","session_id":"s"}\n',
        sleepMs: 600,
      },
    ]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const events: AgentEvent[] = [];
    const result = await new ClaudeCodeAdapter(env()).run(
      input({ signal: controller.signal }),
      (e) => events.push(e),
    );
    expect(result.status).toBe('cancelled');
    expect(spawnSync).toHaveBeenCalled();
  });

  it('still kills the process when the signal was already aborted before run() attached its listener', async () => {
    // `addEventListener('abort', ...)` never fires for a signal that's already aborted, and
    // `run()`'s own `await this.requireBinary()` is a real window for that to happen before the
    // listener is even attached — abort synchronously, before `run()` is called at all, to
    // reproduce the worst case of that race deterministically rather than trying to time it.
    spawnSync.mockReturnValue({
      status: 0,
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    });
    fake.setResponses([
      {
        match: '-p',
        stdout: '{"type":"system","subtype":"init","session_id":"s"}\n',
        sleepMs: 600,
      },
    ]);
    const controller = new AbortController();
    controller.abort();
    const result = await new ClaudeCodeAdapter(env()).run(
      input({ signal: controller.signal }),
      () => {},
    );
    expect(result.status).toBe('cancelled');
    expect(spawnSync).toHaveBeenCalled();
  });

  it('logs rather than silently swallows a failed taskkill', async () => {
    spawnSync.mockReturnValue({
      status: 1,
      stdout: '',
      stderr: 'ERROR: Access is denied.',
      pid: 0,
      output: [],
      signal: null,
    });
    fake.setResponses([
      {
        match: '-p',
        stdout: '{"type":"system","subtype":"init","session_id":"s"}\n',
        sleepMs: 600,
      },
    ]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const events: AgentEvent[] = [];
    await new ClaudeCodeAdapter(env()).run(input({ signal: controller.signal }), (e) =>
      events.push(e),
    );
    expect(
      events.some(
        (e) => e.kind === 'log' && e.stream === 'stderr' && e.line.includes('Access is denied'),
      ),
    ).toBe(true);
  });
});
