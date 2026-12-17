import type { BrowserCheckDto, MobileProjectInfo, ProjectCommandsDto } from '@ai-harness/shared';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { connect, createServer } from 'node:net';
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
  /** Where to save the screenshot (JPEG). */
  screenshotPath: string;
  signal?: AbortSignal;
  /** How long to wait for the app to open its port. */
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
  ): Promise<{ status(): number; headers(): Record<string, string> } | null>;
  waitForTimeout(ms: number): Promise<void>;
  /** Runs a JS expression in the page (a string: the daemon has no DOM types). */
  evaluate<T>(expression: string): Promise<T>;
  screenshot(opts: { path: string; type: 'jpeg'; quality: number }): Promise<unknown>;
}
export interface CheckBrowser {
  newPage(opts: { viewport: { width: number; height: number } }): Promise<CheckPage>;
  close(): Promise<void>;
}
/** Opens a headless browser; throws when none is installed. */
export type LaunchBrowser = () => Promise<CheckBrowser>;

const URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(?:\/[^\s'"<>)]*)?/gi;
const ANSI = /\x1b\[[0-9;]*m/g; // eslint-disable-line no-control-regex
const PORT_TAKEN = /EADDRINUSE|address already in use|port \d+ is (already )?(in use|allocated)/i;
const VIEWPORT = { width: 1280, height: 800 };
const SETTLE_MS = 2_000;
const LOAD_TIMEOUT_MS = 60_000;
/** True when the page shows no text and no visual or interactive element. */
const BLANK_PAGE =
  "!document.body?.innerText.trim() && !document.querySelector('img, svg, canvas, video, input, button, iframe')";

/** Playwright's own Chromium when it's installed, else the Chrome or Edge already on this machine. */
export const launchBrowser: LaunchBrowser = async () => {
  const { chromium } = await import('playwright-core');
  let error: unknown;
  for (const channel of [undefined, 'chrome', 'msedge'])
    try {
      return await chromium.launch({ headless: true, channel });
    } catch (err) {
      error = err;
    }
  throw error;
};

const MOBILE_COMMAND = /\b(flutter|expo|react-native|gradlew?|xcodebuild|xcrun|adb)\b/i;
const WEB_TARGET = /--web\b|\bweb-server\b|\bexpo\b.*\bweb\b/i;

/** Why a project's app can't be judged by opening one page, or null when it can. */
export function notAWebPage(
  commands: ProjectCommandsDto,
  mobileProjects: MobileProjectInfo[] = [],
): string | null {
  if (commands.services?.length)
    return 'This project runs several servers, so there’s no single page to open.';
  const run = commands.run ?? '';
  const mobile = MOBILE_COMMAND.test(run) || mobileProjects.some((m) => m.path === '.');
  return mobile && !WEB_TARGET.test(run)
    ? 'This is a mobile app, so there’s no web page to open.'
    : null;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });

/** `localhost` rather than 127.0.0.1: some dev servers listen on ::1 only. */
const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect({ port, host: 'localhost', autoSelectFamily: true });
    const done = (open: boolean) => {
      s.destroy();
      resolve(open);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1_000, () => done(false));
  });

type Started =
  | { kind: 'up'; url: string }
  | { kind: 'exited'; code: number | null; output: string }
  | { kind: 'timeout' };

/** Wait until the app opens the PORT it was given, or the port of a local URL it printed. */
async function waitForApp(
  child: ChildProcess,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Started> {
  let output = '';
  let exited = false;
  const onData = (b: Buffer) => {
    output = (output + b.toString()).slice(-8_000);
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.once('error', (err) => {
    output += `\n${err.message}`;
    exited = true;
  });
  // `close`, not `exit`: the last output has arrived by then.
  child.once('close', () => {
    exited = true;
  });
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const end = Date.now() + timeoutMs;
  for (;;) {
    const text = output.replace(ANSI, '');
    if (exited) return { kind: 'exited', code: child.exitCode, output: text.trim() };
    if (await portOpen(port)) return { kind: 'up', url: `http://localhost:${port}/` };
    for (const m of text.matchAll(URL_RE)) {
      if (!(await portOpen(Number(m[1])))) continue;
      // The port may belong to another program that this app is about to fail to bind next to.
      await pause(700);
      if (exited) break;
      return { kind: 'up', url: m[0].replace('0.0.0.0', 'localhost').replace(/[.,;]$/, '') };
    }
    if (exited) continue;
    if (Date.now() > end || signal?.aborted) return { kind: 'timeout' };
    await pause(250);
  }
}

const skipped = (reason: string): BrowserCheckDto => ({
  status: 'skipped',
  reason,
  at: Date.now(),
});

/**
 * Start the app with its run command, open it in a headless browser, take a screenshot and
 * report what broke. Fails on: the app crashing before it serves, an HTTP 5xx, an uncaught
 * page error, or a page that renders nothing. Console errors are reported but don't fail it.
 * Skips when there's nothing to judge: no browser, no web page, or the app isn't up in time.
 * One check at a time, so apps with a fixed port don't collide with each other.
 */
export function createBrowserChecker(launch: LaunchBrowser = launchBrowser): BrowserChecker {
  let queue: Promise<unknown> = Promise.resolve();
  return (input) => {
    const next = queue.then(() => runCheck(input, launch));
    queue = next.catch(() => {});
    return next;
  };
}

async function runCheck(input: BrowserCheckInput, launch: LaunchBrowser): Promise<BrowserCheckDto> {
  if (input.signal?.aborted) return skipped('Stopped.');
  let browser: CheckBrowser;
  try {
    browser = await launch();
  } catch {
    return skipped(
      'No browser found. Install Chrome or Edge, or run `npx playwright install chromium`.',
    );
  }
  let child: ChildProcess | null = null;
  const stop = () => {
    if (child) void killProcessTree(child);
  };
  input.signal?.addEventListener('abort', stop, { once: true });
  try {
    const port = await freePort();
    const sh = shellCommand(input.command);
    child = spawn(sh.file, sh.args, {
      cwd: input.cwd,
      env: {
        ...process.env,
        ...input.env,
        PORT: String(port),
        BROWSER: 'none',
        CI: 'true',
        FORCE_COLOR: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const started = await waitForApp(child, port, input.startTimeoutMs ?? 60_000, input.signal);
    if (started.kind === 'timeout') return skipped('The app didn’t open a local port in time.');
    if (started.kind === 'exited') {
      if (started.code === 0)
        return skipped('The run command finished without serving a page, so there’s none to open.');
      if (PORT_TAKEN.test(started.output))
        return skipped('The port the app uses is taken by another program.');
      return {
        status: 'failed',
        url: '',
        httpStatus: null,
        errors: [
          `The run command exited before serving the app.${started.output ? `\n${started.output.slice(-2_000)}` : ''}`,
        ],
        consoleErrors: [],
        screenshot: false,
        at: Date.now(),
      };
    }
    return await openPage(browser, started.url, input.screenshotPath);
  } finally {
    input.signal?.removeEventListener('abort', stop);
    await browser.close().catch(() => {});
    if (child) await killProcessTree(child);
  }
}

async function openPage(
  browser: CheckBrowser,
  url: string,
  screenshotPath: string,
): Promise<BrowserCheckDto> {
  const page = await browser.newPage({ viewport: VIEWPORT });
  const errors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => errors.push(`Uncaught error: ${err.message}`.slice(0, 2_000)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 500));
  });
  let httpStatus: number | null = null;
  try {
    const res = await page.goto(url, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS });
    httpStatus = res?.status() ?? null;
    if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500)
      return skipped(`The app has no page at ${url} (HTTP ${httpStatus}).`);
    const type = res?.headers()['content-type'];
    if (type && !/html/i.test(type) && (httpStatus ?? 200) < 400)
      return skipped(`${url} isn’t a web page (${type}).`);
  } catch (err) {
    errors.push(`The page didn’t load: ${(err as Error).message.split('\n')[0]}`);
  }
  if (httpStatus !== null && httpStatus >= 500)
    errors.push(`The page answered HTTP ${httpStatus}.`);
  await page.waitForTimeout(SETTLE_MS);
  const blank = await page.evaluate<boolean>(BLANK_PAGE).catch(() => false);
  if (blank && !errors.length) errors.push('The page rendered nothing (blank body).');
  mkdirSync(dirname(screenshotPath), { recursive: true });
  const screenshot =
    !blank &&
    (await page
      .screenshot({ path: screenshotPath, type: 'jpeg', quality: 80 })
      .then(() => true)
      .catch(() => false));
  return {
    status: errors.length ? 'failed' : 'passed',
    url,
    httpStatus,
    errors: errors.slice(0, 20),
    consoleErrors: consoleErrors.slice(0, 20),
    screenshot,
    at: Date.now(),
  };
}

/** The check as text: for the test log the Fixer reads, and the task report. */
export function formatBrowserCheck(r: BrowserCheckDto): string {
  if (r.status === 'skipped') return `## Browser check\nSkipped: ${r.reason}`;
  const lines = [
    `## Browser check\n${
      r.status === 'passed'
        ? 'Passed: the app loaded in a browser without errors.'
        : `Failed: ${r.url ? `the app has errors at ${r.url}` : 'the app never served a page'}.`
    }${r.httpStatus !== null ? ` (HTTP ${r.httpStatus})` : ''}`,
  ];
  if (r.errors.length) lines.push(`Errors:\n${r.errors.map((e) => `- ${e}`).join('\n')}`);
  if (r.consoleErrors.length)
    lines.push(`Console errors:\n${r.consoleErrors.map((e) => `- ${e}`).join('\n')}`);
  return lines.join('\n\n');
}
