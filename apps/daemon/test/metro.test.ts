import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { waitForMetroReady } from '../src/services/mobile/metro';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

describe('waitForMetroReady', () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  const listen = (handler: Handler): Promise<number> =>
    new Promise((resolve) => {
      server = createServer(handler);
      server.listen(0, '127.0.0.1', () => resolve((server!.address() as AddressInfo).port));
    });

  it('resolves once the real self-check endpoint answers with Metro’s own marker', async () => {
    const port = await listen((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200);
        res.end('packager-status:running');
      } else res.writeHead(404).end();
    });
    const r = await waitForMetroReady({ port, intervalMs: 20, timeoutMs: 2_000 });
    expect(r).toEqual({ ok: true });
  });

  it('waits out an initial connection refusal, then succeeds once the server comes up', async () => {
    // Nothing is listening yet on this port when the first poll(s) happen.
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const waiting = waitForMetroReady({ port, intervalMs: 30, timeoutMs: 3_000 });
    await new Promise((r) => setTimeout(r, 100));
    server = createServer((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200);
        res.end('packager-status:running');
      } else res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server!.listen(port, '127.0.0.1', () => resolve()));
    expect(await waiting).toEqual({ ok: true });
  });

  it('fails clearly instead of adopting whatever answered — never a different project’s server', async () => {
    const port = await listen((req, res) => {
      res.writeHead(200);
      res.end('hello from something else entirely');
    });
    const r = await waitForMetroReady({ port, intervalMs: 20, timeoutMs: 2_000 });
    expect(r).toMatchObject({
      error: expect.stringContaining('Something other than Metro answered'),
    });
  });

  it('times out with a clear error when nothing ever answers', async () => {
    const port = 20_000 + Math.floor(Math.random() * 10_000); // nothing listening
    const r = await waitForMetroReady({ port, intervalMs: 20, timeoutMs: 150 });
    expect(r).toMatchObject({ error: expect.stringContaining('didn’t become ready') });
  });
});
