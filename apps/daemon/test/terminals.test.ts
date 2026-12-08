import type { AnyAppEvent } from '@ai-harness/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
