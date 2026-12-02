import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBrowserChecker,
  launchChromium,
  type CheckBrowser,
  type LaunchBrowser,
} from '../src/services/orchestrator/browser-check';
import { tempDir } from './helpers';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

/** A tiny app: serves `html` on $PORT and prints its URL like a dev server would. */
function app(html: string): { cwd: string; command: string; shot: string } {
  const cwd = tempDir('af-browser-');
  dirs.push(cwd);
  writeFileSync(join(cwd, 'index.html'), html);
  writeFileSync(
    join(cwd, 'server.js'),
    `const fs = require('fs');
require('http').createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(fs.readFileSync('index.html')); })
  .listen(process.env.PORT, () => console.log('  Local: http://localhost:' + process.env.PORT + '/'));`,
  );
  return { cwd, command: 'node server.js', shot: join(cwd, 'out', 'shot.png') };
}

/** A browser that "loads" the page with the given status and reports nothing wrong. */
const fakeBrowser =
  (status = 200, blank = false): LaunchBrowser =>
  async (): Promise<CheckBrowser> => ({
    newPage: async () => ({
      on: () => {},
      goto: async () => ({ status: () => status }),
      waitForTimeout: async () => {},
      evaluate: async <T>() => blank as T,
      screenshot: async () => undefined,
    }),
    close: async () => {},
  });

const portClosed = (url: string) =>
  new Promise<boolean>((resolve) => {
    const s = connect({ port: Number(new URL(url).port), host: '127.0.0.1' }, () => {
      s.destroy();
      resolve(false);
    });
    s.once('error', () => resolve(true));
  });

describe('browser check', () => {
  it('passes a page that loads, then stops the app', async () => {
    const a = app('<h1>Tic tac toe</h1>');
    const r = await createBrowserChecker(fakeBrowser())({
      cwd: a.cwd,
      command: a.command,
      screenshotPath: a.shot,
    });
    expect(r).toMatchObject({ status: 'passed', httpStatus: 200, errors: [] });
    expect(r.status !== 'skipped' && (await portClosed(r.url))).toBe(true);
  });

  it('fails on HTTP errors, blank pages and an app that exits before serving', async () => {
    const a = app('<h1>x</h1>');
    const http = await createBrowserChecker(fakeBrowser(500))({ ...a, screenshotPath: a.shot });
    expect(http).toMatchObject({ status: 'failed', errors: ['The page answered HTTP 500.'] });
    const blank = await createBrowserChecker(fakeBrowser(200, true))({
      ...a,
      screenshotPath: a.shot,
    });
    expect(blank).toMatchObject({
      status: 'failed',
      errors: ['The page rendered nothing (blank body).'],
    });
    const crashed = await createBrowserChecker(fakeBrowser())({
      cwd: a.cwd,
      command: 'echo "Error: Cannot find module express" && exit 1',
      screenshotPath: a.shot,
    });
    expect(crashed.status).toBe('failed');
    expect(crashed.status === 'failed' && crashed.errors[0]).toMatch(
      /exited before serving.*express/s,
    );
  });

  it('skips when no browser is installed or the app never comes up', async () => {
    const a = app('<h1>x</h1>');
    const none = await createBrowserChecker(async () => {
      throw new Error('Executable doesn’t exist');
    })({ cwd: a.cwd, command: a.command, screenshotPath: a.shot });
    expect(none).toMatchObject({
      status: 'skipped',
      reason: expect.stringMatching(/playwright install/),
    });
    const silent = await createBrowserChecker(fakeBrowser())({
      cwd: a.cwd,
      command: 'sleep 5',
      screenshotPath: a.shot,
      startTimeoutMs: 300,
    });
    expect(silent).toMatchObject({ status: 'skipped' });
  });

  it('catches an uncaught page error in real headless Chromium', async (ctx) => {
    try {
      await (await launchChromium()).close();
    } catch {
      ctx.skip(); // no Chromium on this machine
    }
    const a = app(
      '<h1>Board</h1><script>window.addEventListener("load", () => { throw new Error("board is undefined") })</script>',
    );
    const r = await createBrowserChecker()({
      cwd: a.cwd,
      command: a.command,
      screenshotPath: a.shot,
    });
    expect(r.status).toBe('failed');
    expect(r.status === 'failed' && r.errors.join(' ')).toContain('board is undefined');
    expect(existsSync(a.shot)).toBe(true);
  }, 60_000);
});
