import type { AnyAppEvent } from '@ai-harness/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from './helpers';

let t: TestApp;
const events: AnyAppEvent[] = [];
beforeEach(async () => {
  t = await createTestApp();
  events.length = 0;
  t.ctx.bus.subscribe((e) => events.push(e));
});
afterEach(async () => t.cleanup());

const output = (id: string) =>
  events
    .filter((e) => e.type === 'terminal.output' && e.payload.terminalId === id)
    .map((e) => (e.type === 'terminal.output' ? e.payload.data : ''))
    .join('');
const until = async (fn: () => boolean) => {
  const end = Date.now() + 5000;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('TerminalService', () => {
  // Windows: node-pty can't reliably attach a console under vitest (flaky "AttachConsole failed"),
  // so interactive PTY I/O can't be exercised here; the live daemon drives PTYs fine. Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'runs an interactive PTY: input, resize, scrollback, exit',
    async () => {
      const term = t.ctx.terminals.create({
        kind: 'shell',
        title: 'test',
        cwd: t.home,
        command: 'bash',
        args: ['--noprofile', '--norc', '-c', 'echo ready; read x; echo "got:$x"; stty size'],
      });
      await until(() => output(term.id).includes('ready'));
      await t.app.inject({
        method: 'POST',
        url: `/api/terminals/${term.id}/resize`,
        payload: { cols: 120, rows: 40 },
      });
      expect(
        (
          await t.app.inject({
            method: 'POST',
            url: `/api/terminals/${term.id}/input`,
            payload: { data: 'hello\r' },
          })
        ).statusCode,
      ).toBe(204);
      await until(() =>
        events.some((e) => e.type === 'terminal.exit' && e.payload.terminalId === term.id),
      );
      expect(output(term.id)).toContain('got:hello');
      expect(output(term.id)).toContain('40 120');
      const info = (await t.app.inject({ method: 'GET', url: `/api/terminals/${term.id}` })).json();
      expect(info).toMatchObject({ status: 'exited', exitCode: 0 });
      expect(info.scrollback).toContain('got:hello');
      expect(
        (
          await t.app.inject({
            method: 'POST',
            url: `/api/terminals/${term.id}/input`,
            payload: { data: 'x' },
          })
        ).statusCode,
      ).toBe(409);
    },
  );

  // Windows: killing a node-pty PTY and removing its temp dir races with async handle
  // release under vitest (no console to attach); the live daemon handles this fine. Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'kills and removes terminals; output events are transient',
    async () => {
      const term = t.ctx.terminals.create({
        kind: 'shell',
        title: 'sleep',
        cwd: t.home,
        command: 'sleep',
        args: ['30'],
      });
      expect(t.ctx.terminals.list().map((x) => x.id)).toContain(term.id);
      await t.app.inject({ method: 'POST', url: `/api/terminals/${term.id}/kill` });
      await until(() =>
        events.some((e) => e.type === 'terminal.exit' && e.payload.terminalId === term.id),
      );
      expect(
        (await t.app.inject({ method: 'DELETE', url: `/api/terminals/${term.id}` })).statusCode,
      ).toBe(204);
      expect(
        (await t.app.inject({ method: 'GET', url: `/api/terminals/${term.id}` })).statusCode,
      ).toBe(404);
      expect(
        t.ctx.bus
          .replay(0, new Set([`terminal:${term.id}`]))
          .events.every((e) => e.type !== 'terminal.output'),
      ).toBe(true);
    },
  );

  // Regression test for a real incident: a bus listener threw while handling a real, flushed
  // `terminal.output` event, which in turn made the configured error reporter throw too,
  // crashing the daemon. This exercises the real TerminalService.flush() -> EventBus.emit()
  // path end to end (no physical device needed) and asserts the app keeps working afterward.
  it.skipIf(process.platform === 'win32')(
    'survives a subscriber throwing while handling real flushed terminal output',
    async () => {
      let threw = false;
      t.ctx.bus.subscribe(() => {
        if (!threw) {
          threw = true;
          throw new Error('simulated listener failure during flush');
        }
      });
      const term = t.ctx.terminals.create({
        kind: 'shell',
        title: 'test',
        cwd: t.home,
        command: 'bash',
        args: ['--noprofile', '--norc', '-c', 'echo flushed-output'],
      });
      await until(() => output(term.id).includes('flushed-output'));
      // The daemon (bus + HTTP server) must still be fully usable afterward.
      expect((await t.app.inject({ method: 'GET', url: '/api/terminals' })).statusCode).toBe(200);
      expect(threw).toBe(true);
    },
  );

  // Regression test for the PTY chunk-boundary redaction gap: a secret split across two
  // separate `onData` deliveries (simulated here with a `sleep` between two `printf`s, which
  // reliably forces node-pty to deliver them as two distinct chunks) must still be fully
  // redacted — neither half alone matches, so per-chunk redaction would otherwise leak both
  // fragments verbatim into scrollback/broadcast.
  it.skipIf(process.platform === 'win32')(
    'redacts a known secret even when the pty splits it across two output chunks',
    async () => {
      const secret = 'ultra-rare-split-secret-98765'; // gforge:allow — fake secret for the test
      t.ctx.secrets.set('test:split', secret);
      const half1 = secret.slice(0, 14);
      const half2 = secret.slice(14);
      const term = t.ctx.terminals.create({
        kind: 'shell',
        title: 'split',
        cwd: t.home,
        command: 'sh',
        args: [
          '-c',
          `printf '%s' 'leaked=${half1}'; sleep 0.05; printf '%s\\n' '${half2}marker-end'`,
        ],
      });
      await until(() =>
        events.some((e) => e.type === 'terminal.exit' && e.payload.terminalId === term.id),
      );
      const out = t.ctx.terminals.get(term.id).scrollback;
      expect(out).not.toContain(secret);
      expect(out).not.toContain(half1);
      expect(out).not.toContain(half2);
      expect(out).toContain('leaked=[REDACTED]marker-end');
    },
  );

  it('reports spawn failures', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/terminals/term_missing' });
    expect(res.statusCode).toBe(404);
    expect(() =>
      t.ctx.terminals.create({
        kind: 'shell',
        title: 'x',
        cwd: '/definitely/not/here',
        command: 'bash',
        args: [],
      }),
    ).toThrow();
  });
});

/**
 * Drives `TerminalService`'s private redaction carry-buffer pipeline (`ingest`/`maybeFlushCarry`/
 * `forceFlushCarry`) directly, through a synthetic session rather than a real spawned process —
 * sidesteps node-pty's own Windows flakiness under vitest (see the `skipIf` above) and the
 * platform-dependent timing of a real shell, while exercising the exact mechanism the Windows CI
 * run showed leaking `token=abcdefghijkl123` raw: a `key=` prefix released by the 200ms idle
 * flush before its value chunk arrived, each half innocuous redacted on its own.
 */
describe('redaction carry buffer (dangling credential assignment)', () => {
  // Mirrors terminals.ts's own REDACT_CARRY_IDLE_MS / REDACT_DANGLING_MAX_MS: not exported,
  // since only this test needs to know them, to advance fake timers past them precisely.
  const IDLE_MS = 200;
  const MAX_DANGLE_MS = 2000;

  interface SyntheticSession {
    info: { id: string };
    proc: null;
    scrollback: string;
    pending: string;
    flushTimer: unknown;
    redactCarry: string;
    carryTimer: unknown;
    carryDanglingSince: number | null;
  }
  const session = (): SyntheticSession => ({
    info: { id: 'synthetic' },
    proc: null,
    scrollback: '',
    pending: '',
    flushTimer: null,
    redactCarry: '',
    carryTimer: null,
    carryDanglingSince: null,
  });
  const svc = () =>
    t.ctx.terminals as unknown as {
      ingest(s: SyntheticSession, chunk: string): void;
      forceFlushCarry(s: SyntheticSession): void;
    };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // A short carry (under the 512-byte window) is never committed by `ingest` alone — only once
  // it's flushed (idle timeout or process exit) does it reach `scrollback`. Each test below drives
  // that explicitly, matching how `proc.onExit` always ends a real session.

  it('redacts a key split from its value by more than the idle flush (the CI failure)', () => {
    const s = session();
    svc().ingest(s, 'token=');
    vi.advanceTimersByTime(IDLE_MS + 50); // past the idle flush — still dangling, so held, not released
    svc().ingest(s, 'abcdefghijkl123\n');
    svc().forceFlushCarry(s); // simulate the session ending, same as proc.onExit
    expect(s.scrollback).toContain('token=[REDACTED]');
    expect(s.scrollback).not.toContain('abcdefghijkl123');
  });

  it('redacts api_key= split across chunks with no delay (no regression vs. before this fix)', () => {
    const s = session();
    svc().ingest(s, 'api_key=');
    svc().ingest(s, 'zzzzzzzzzzzzzzzz\n');
    svc().forceFlushCarry(s);
    expect(s.scrollback).toContain('api_key=[REDACTED]');
    expect(s.scrollback).not.toContain('zzzzzzzzzzzzzzzz');
  });

  it('redacts key and value arriving together in one chunk', () => {
    const s = session();
    svc().ingest(s, 'password=hunter2hunter2\n');
    svc().forceFlushCarry(s);
    expect(s.scrollback).toContain('password=[REDACTED]');
  });

  it('redacts a known secret split across chunks', () => {
    t.ctx.secrets.set('test:dangle-split', 'sup3r-s3cret-split-value');
    const s = session();
    svc().ingest(s, 'leaked=sup3r-s3cret-sp');
    svc().ingest(s, 'lit-value\n');
    svc().forceFlushCarry(s);
    expect(s.scrollback).toContain('leaked=[REDACTED]');
    expect(s.scrollback).not.toContain('sup3r-s3cret-split-value');
  });

  // Previously a known, documented gap (`it.fails`): `ASSIGNMENT` / `OPEN_ASSIGNMENT_RE` reject a
  // key directly adjacent to a preceding alphanumeric character, to avoid treating `mypassword=`
  // as a `password=` match — but a CSI sequence whose final byte happens to be a letter
  // (`\x1b[?25h`, "show cursor") sits directly against a following key with zero separator in
  // real shell output, defeating that same lookbehind for a real key. `redact.ts`'s `KEY_BOUNDARY`
  // now also recognizes "immediately preceded by a complete ANSI/CSI/OSC control sequence" as a
  // valid boundary, so this is a normal passing test.
  it('redacts a key directly glued to a preceding CSI sequence (the exact Windows CI bytes)', () => {
    const s = session();
    svc().ingest(s, '\x1b[?25htoken=');
    vi.advanceTimersByTime(IDLE_MS + 50); // past the idle flush — still dangling, so held
    svc().ingest(s, 'abcdefghijkl123\n');
    svc().forceFlushCarry(s);
    expect(s.scrollback).toContain('\x1b[?25htoken=[REDACTED]');
    expect(s.scrollback).not.toContain('abcdefghijkl123');
  });

  it('redacts a key directly glued to a preceding OSC title-set sequence', () => {
    const s = session();
    svc().ingest(s, '\x1b]0;cmd.exe\x07token=');
    vi.advanceTimersByTime(IDLE_MS + 50);
    svc().ingest(s, 'abcdefghijkl123\n');
    svc().forceFlushCarry(s);
    expect(s.scrollback).toContain('\x1b]0;cmd.exe\x07token=[REDACTED]');
    expect(s.scrollback).not.toContain('abcdefghijkl123');
  });

  it('redacts a dangling key preceded by control-sequence noise split across chunks', () => {
    const s = session();
    // Mirrors the Windows CI log shape byte-for-byte: a prior redacted line, cmd.exe's OSC
    // window-title sequence, the CSI "show cursor" sequence glued directly to the key with zero
    // separator, split across two `ingest()` calls right in the middle of the CSI sequence itself
    // (`\x1b[?25` ends chunk 1, `h` begins chunk 2) — the carry buffer reassembles it before the
    // idle-flush decision is made, so the split doesn't matter.
    svc().ingest(s, 'leaked=[REDACTED]\r\n\x1b]0;cmd.exe\x07\x1b[?25');
    svc().ingest(s, 'htoken=');
    vi.advanceTimersByTime(IDLE_MS + 50);
    svc().ingest(s, 'abcdefghijkl123\n');
    svc().forceFlushCarry(s);
    expect(s.scrollback).toContain('\x1b[?25htoken=[REDACTED]');
    expect(s.scrollback).not.toContain('abcdefghijkl123');
  });

  it('still flushes a dangling key eventually if no value ever arrives (bounded, not held forever)', () => {
    const s = session();
    svc().ingest(s, 'token=');
    vi.advanceTimersByTime(MAX_DANGLE_MS + IDLE_MS + 50); // cascades through repeated re-arms
    expect(s.scrollback).toBe('token='); // nothing to redact — no value ever arrived
    expect(s.redactCarry).toBe('');
  });

  it('commits held-back output through a final redaction pass on simulated process exit', () => {
    const s = session();
    svc().ingest(s, 'token=abcdefghijkl123\n'); // key and value arrive together
    expect(s.scrollback).toBe(''); // still only in carry — nothing committed yet
    svc().forceFlushCarry(s); // the same call proc.onExit makes when nothing more is ever coming
    expect(s.scrollback).toContain('token=[REDACTED]');
    expect(s.scrollback).not.toContain('abcdefghijkl123');
    expect(s.redactCarry).toBe('');
  });

  it('leaves ordinary non-sensitive output unredacted, flushed at the normal idle timing', () => {
    const s = session();
    svc().ingest(s, 'hello world\n');
    vi.advanceTimersByTime(IDLE_MS + 50); // not dangling, so the normal 200ms idle flush applies
    expect(s.scrollback).toBe('hello world\n');
  });
});
