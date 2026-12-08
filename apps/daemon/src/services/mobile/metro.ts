/**
 * Confirms a Metro bundler is actually serving on a given port — via Metro's own documented
 * self-check endpoint (`GET /status` → the literal body `packager-status:running`), the same
 * one `@react-native-community/cli-tools`' `isPackagerRunning()` uses to tell a real, already-
 * running Metro apart from an unrelated process that merely happens to hold the port. Never a
 * bare "something is listening on this port" check, and never a guessed startup-banner regex.
 */
import { request } from 'node:http';

const METRO_STATUS_PATH = '/status';
const METRO_READY_BODY = 'packager-status:running';

function fetchMetroStatus(
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ body: string } | null> {
  return new Promise((done) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: METRO_STATUS_PATH,
        method: 'GET',
        timeout: timeoutMs,
        signal,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk));
        res.on('end', () => done({ body }));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null));
    req.end();
  });
}

export interface WaitForMetroOptions {
  port: number;
  /** Total time budget to wait for Metro to come up. */
  timeoutMs?: number;
  /** Delay between polls. */
  intervalMs?: number;
  /** Aborts an in-flight poll and stops retrying immediately — used when the service this is
   *  waiting for gets torn down (a deliberate stop, or a sibling failure) before it resolves,
   *  so nothing keeps probing a port in the background after the run has already ended. */
  signal?: AbortSignal;
}

/**
 * Polls `port`'s `/status` endpoint until it answers with Metro's own ready marker, or gives up.
 * A response that isn't Metro's own marker is treated as a hard failure, not kept-on-polling —
 * whatever answered isn't a Metro instance AI Harness started, so it's never silently adopted.
 */
export async function waitForMetroReady(
  opts: WaitForMetroOptions,
): Promise<{ ok: true } | { error: string }> {
  const { port, timeoutMs = 60_000, intervalMs = 500, signal } = opts;
  const deadline = Date.now() + timeoutMs;
  while (!signal?.aborted) {
    const res = await fetchMetroStatus(
      port,
      Math.min(intervalMs, 5_000),
      signal ?? new AbortController().signal,
    );
    if (signal?.aborted) break;
    if (res) {
      if (res.body.trim() === METRO_READY_BODY) return { ok: true };
      return {
        error:
          `Something other than Metro answered on port ${port} (expected "${METRO_READY_BODY}") — ` +
          `AI Harness won't connect to an unrecognized bundler.`,
      };
    }
    if (Date.now() > deadline)
      return {
        error: `Metro didn’t become ready on port ${port} within ${Math.round(timeoutMs / 1000)}s — check the “metro” terminal for its own error output.`,
      };
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { error: `Stopped waiting for Metro on port ${port} — the run ended first.` };
}
