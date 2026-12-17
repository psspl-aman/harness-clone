import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { DatabaseStartupError } from '../src/db/client';
import { buildRecoveryApp } from '../src/recovery';

const config = loadConfig({ NODE_ENV: 'test', AI_HARNESS_HOME: '/tmp/af-recovery' });
const origin = config.allowedOrigins[0]!;
let app: Awaited<ReturnType<typeof buildRecoveryApp>>;
afterEach(() => app.close());

describe('recovery mode', () => {
  it('answers every request with why the daemon could not start', async () => {
    const err = new DatabaseStartupError(new Error('duplicate column name: x'), '/d/a.db', '/d/b');
    app = await buildRecoveryApp(config, err);
    for (const [method, url] of [
      ['GET', '/api/health'],
      ['GET', '/api/system'],
      ['POST', '/api/projects'],
    ] as const) {
      const res = await app.inject({ method, url, headers: { origin } });
      expect(res.statusCode).toBe(503);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(res.json().error).toMatchObject({
        code: 'STARTUP_FAILED',
        message: expect.stringContaining('duplicate column name: x'),
        details: { backup: '/d/b', dbPath: config.dbPath },
      });
    }
  });

  it('keeps the local-only guard', async () => {
    app = await buildRecoveryApp(config, new Error('x'));
    const other = { url: '/api/system', headers: { origin: 'https://evil.example' } };
    expect((await app.inject(other)).statusCode).toBe(403);
    const rebound = { url: '/api/system', headers: { host: 'evil.example' } };
    expect((await app.inject(rebound)).statusCode).toBe(403);
  });
});
