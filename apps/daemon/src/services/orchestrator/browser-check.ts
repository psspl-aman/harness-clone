import type { BrowserCheckDto } from '@ai-harness/shared';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { dirname } from 'node:path';
import { killProcessTree, shellCommand } from '../../lib/platform';

/** Everything the check needs; nothing here knows about tasks or projects. */
export interface BrowserCheckInput {
  /** Folder to start the app in (the task's worktree). */
  cwd: string;
  /** The project's run command. */
  command: string;
  /** Extra environment (the project's secrets); PORT and friends are set on top. */
  env?: Record<string, string>;
  /** Where to save the screenshot (PNG). */
  screenshotPath: string;
  signal?: AbortSignal;
  /** How long to wait for the app to print a URL or open its port. */
  startTimeoutMs?: number;
}

export type BrowserChecker = (input: BrowserCheckInput) => Promise<BrowserCheckDto>;

/** The slice of a Playwright page this check uses (so tests can pass a fake browser). */
export interface CheckPage {
  on(event: 'pageerror', fn: (err: Error) => void): void;
  on(event: 'console', fn: (msg: { type(): string; text(): string }) => void): void;
  goto(
    url: string,
    opts: { waitUntil: 'load'; timeout: number },
  ): Promise<{ status(): number } | null>;
  waitForTimeout(ms: number): Promise<void>;
  /** Runs a JS expression in the page (a string: the daemon has no DOM types). */
  evaluate<T>(expression: string): Promise<T>;
  screenshot(opts: { path: string }): Promise<unknown>;
}
export interface CheckBrowser {
  newPage(): Promise<CheckPage>;
  close(): Promise<void>;
}
/** Opens a headless browser; throws when none is installed. */
export type LaunchBrowser = () => Promise<CheckBrowser>;

const URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d{2,5})?(?:\/[^\s'"<>)]*)?/i;
const ANSI = /\x1b\[[0-9;]*m/g; // eslint-disable-line no-control-regex
const SETTLE_MS = 2_000;
/** True when the page shows no text and no visual or interactive element. */
const BLANK_PAGE =
  "!document.body?.innerText.trim() && !document.querySelector('img, svg, canvas, video, input, button, iframe')";
const LOAD_TIMEOUT_MS = 30_000;

/** Headless Chromium through playwright-core (the browser comes from `npx playwright install`). */
export const launchChromium: LaunchBrowser = async () => {
  const { chromium } = await import('playwright-core');
  return chromium.launch({ headless: true });
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });

const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect({ port, host: '127.0.0.1' }, () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });

type Started =
  { kind: 'up'; url: string } | { kind: 'exited'; output: string } | { kind: 'timeout' };

/** Wait for the app to print a local URL or open the PORT it was given, or to exit. */
function waitForApp(child: ChildProcess, port: number, timeoutMs: number): Promise<Started> {
  return new Promise((resolve) => {
    let output = '';
    let done = false;
    const finish = (r: Started) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve(r);
    };
    const onData = (b: Buffer) => {
      output = (output + b.toString()).slice(-8_000);
      const m = URL_RE.exec(output.replace(ANSI, ''));
      if (m)
        finish({ kind: 'up', url: m[0].replace('0.0.0.0', 'localhost').replace(/[.,;]$/, '') });
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', () => finish({ kind: 'exited', output: output.replace(ANSI, '').trim() }));
    // Servers that honour PORT but print nothing.
    const poll = setInterval(() => {
      void portOpen(port).then(
        (open) => open && finish({ kind: 'up', url: `http://localhost:${port}/` }),
      );
    }, 1_000);
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
  });
}

/**
 * Start the app with its run command, open it in a headless browser and report what broke.
 * Fails on: the app exiting before it serves, an HTTP error, an uncaught page error, or a
 * page that renders nothing. Console errors are reported but don't fail it on their own.
 * Skips (never fails) when there's no browser or the app doesn't come up in time.
 */
export function createBrowserChecker(launch: LaunchBrowser = launchChromium): BrowserChecker {
  return async (input) => {
    const at = Date.now();
    const port = await freePort();
    const sh = shellCommand(input.command);
    const child = spawn(sh.file, sh.args, {
      cwd: input.cwd,
      env: {
        ...process.env,
        ...input.env,
        PORT: String(port),
        BROWSER: 'none',
        CI: '1',
        FORCE_COLOR: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const stop = () => killProcessTree(child);
    input.signal?.addEventListener('abort', stop, { once: true });
    try {
      const started = await waitForApp(child, port, input.startTimeoutMs ?? 60_000);
      if (started.kind === 'timeout')
        return {
          status: 'skipped',
          reason: 'The app didn’t print a local URL or open its port within a minute.',
          at,
        };
      if (started.kind === 'exited')
        return {
          status: 'failed',
          url: '',
          httpStatus: null,
          errors: [
            `The run command exited before serving the app.${started.output ? `\n${started.output.slice(-2_000)}` : ''}`,
          ],
          consoleErrors: [],
          screenshot: false,
          at,
        };
      let browser: CheckBrowser;
      try {
        browser = await launch();
      } catch {
        return {
          status: 'skipped',
          reason:
            'No headless Chromium is installed — run `npx playwright install chromium` to enable browser checks.',
          at,
        };
      }
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        const consoleErrors: string[] = [];
        page.on('pageerror', (err) => errors.push(`Uncaught error: ${err.message}`));
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 500));
        });
        let httpStatus: number | null = null;
        try {
          httpStatus =
            (
              await page.goto(started.url, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS })
            )?.status() ?? null;
        } catch (err) {
          errors.push(`The page didn’t load: ${(err as Error).message.split('\n')[0]}`);
        }
        if (httpStatus !== null && httpStatus >= 400)
          errors.push(`The page answered HTTP ${httpStatus}.`);
        await page.waitForTimeout(SETTLE_MS);
        const empty = await page.evaluate<boolean>(BLANK_PAGE).catch(() => false);
        if (empty && !errors.length) errors.push('The page rendered nothing (blank body).');
        mkdirSync(dirname(input.screenshotPath), { recursive: true });
        const screenshot = await page
          .screenshot({ path: input.screenshotPath })
          .then(() => true)
          .catch(() => false);
        return {
          status: errors.length ? 'failed' : 'passed',
          url: started.url,
          httpStatus,
          errors,
          consoleErrors: consoleErrors.slice(0, 20),
          screenshot,
          at,
        };
      } finally {
        await browser.close().catch(() => {});
      }
    } finally {
      input.signal?.removeEventListener('abort', stop);
      stop();
    }
  };
}

/** The check as text for the test log the Fixer reads. */
export function formatBrowserCheck(r: BrowserCheckDto): string {
  if (r.status === 'skipped') return `## Browser check\nSkipped: ${r.reason}`;
  const lines = [
    `## Browser check\n${r.status === 'passed' ? 'Passed' : 'Failed'} — ${r.url || 'app never served'}`,
  ];
  if (r.httpStatus !== null) lines.push(`HTTP ${r.httpStatus}`);
  if (r.errors.length) lines.push('Errors:', ...r.errors.map((e) => `- ${e}`));
  if (r.consoleErrors.length)
    lines.push('Console errors:', ...r.consoleErrors.map((e) => `- ${e}`));
  return lines.join('\n');
}
