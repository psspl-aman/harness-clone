import type { ImportProjectSecretsResult, ProjectSecretDto } from '@ai-harness/shared';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectSecrets, secrets } from '../src/db/schema';
import { parseDotenv } from '../src/lib/dotenv';
import { createRedactor } from '../src/safety/redact';
import { runCheck } from '../src/services/orchestrator/verify';
import { FIXTURES } from './fake-cli';
import { createTestApp, installFakeEngine, tempDir, type TestApp } from './helpers';

let t: TestApp;
let root: string;
let a: string;
let b: string;

const createProject = async (name: string): Promise<string> => {
  const r = await t.app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: {
      mode: 'scratch',
      name,
      location: { kind: 'local', parentDir: root, folderName: name.toLowerCase() },
    },
  });
  expect(r.statusCode).toBe(201);
  return r.json().id;
};
const put = (projectId: string, key: string, payload: object) =>
  t.app.inject({ method: 'PUT', url: `/api/projects/${projectId}/secrets/${key}`, payload });
const list = async (projectId: string) =>
  (await t.app.inject({ url: `/api/projects/${projectId}/secrets` })).json() as ProjectSecretDto[];

beforeEach(async () => {
  root = tempDir('af-psec-');
  t = await createTestApp({}, { orchestrator: { autoStart: false } });
  a = await createProject('Alpha');
  b = await createProject('Beta');
});
afterEach(async () => {
  await t.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('project secrets API', () => {
  it('stores values encrypted and never returns them', async () => {
    const r = await put(a, 'DATABASE_URL', {
      value: 'postgres://user:hunter2-very-secret@db/app',
      description: 'Main DB',
    });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('hunter2');
    expect(r.json()).toMatchObject({
      key: 'DATABASE_URL',
      description: 'Main DB',
      targets: ['run', 'checks', 'terminal'], // agents are opt-in
    });
    const listed = await t.app.inject({ url: `/api/projects/${a}/secrets` });
    expect(listed.body).not.toContain('hunter2');
    expect(JSON.stringify(t.ctx.db.select().from(secrets).all())).not.toContain('hunter2');
    expect(t.ctx.projectSecrets.envFor(a, 'run')).toEqual({
      DATABASE_URL: 'postgres://user:hunter2-very-secret@db/app',
    });
  });

  it('updates metadata without a value and rotates the value when given', async () => {
    await put(a, 'TOKEN', { value: 'first-value-1234' });
    const r = await put(a, 'TOKEN', { targets: ['agent'], description: 'x' });
    expect(r.json()).toMatchObject({ targets: ['agent'], description: 'x' });
    expect(t.ctx.projectSecrets.envFor(a, 'agent')).toEqual({ TOKEN: 'first-value-1234' });
    await put(a, 'TOKEN', { value: 'second-value-5678' });
    expect(t.ctx.projectSecrets.envFor(a, 'agent')).toEqual({ TOKEN: 'second-value-5678' });
  });

  it('validates names and values', async () => {
    expect((await put(a, 'lower_case', { value: 'v' })).statusCode).toBe(400);
    expect((await put(a, '1ABC', { value: 'v' })).statusCode).toBe(400);
    const reserved = await put(a, 'PATH', { value: '/evil' });
    expect(reserved.statusCode).toBe(400);
    expect(reserved.json().error.message).toContain('reserved');
    expect((await put(a, 'GIT_SSH_COMMAND', { value: 'x' })).statusCode).toBe(400);
    expect((await put(a, 'NEW_KEY', {})).statusCode).toBe(400); // a new secret needs a value
    expect((await put(a, 'EMPTY', { value: '' })).statusCode).toBe(400);
    expect((await put(a, 'BAD_TARGET', { value: 'v', targets: ['nope'] })).statusCode).toBe(400);
  });

  it('deletes a secret and its encrypted value', async () => {
    await put(a, 'TOKEN', { value: 'value-to-delete-123' });
    const r = await t.app.inject({ method: 'DELETE', url: `/api/projects/${a}/secrets/TOKEN` });
    expect(r.statusCode).toBe(204);
    expect(await list(a)).toEqual([]);
    expect(t.ctx.secrets.has(`project:${a}:TOKEN`)).toBe(false);
    const again = await t.app.inject({ method: 'DELETE', url: `/api/projects/${a}/secrets/TOKEN` });
    expect(again.statusCode).toBe(404);
  });

  it('404s for an unknown project', async () => {
    expect((await t.app.inject({ url: '/api/projects/proj_nope/secrets' })).statusCode).toBe(404);
    expect((await put('proj_nope', 'KEY', { value: 'v' })).statusCode).toBe(404);
  });

  it('imports a .env file, skipping invalid and reserved entries', async () => {
    await put(a, 'KEEP_TARGETS', { value: 'old-value', targets: ['agent'] });
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${a}/secrets/import`,
      payload: {
        dotenv: [
          '# comment',
          'export API_URL="https://api.example.com" # API endpoint',
          "STRIPE_KEY='sk_test_abc' # test credential",
          'KEEP_TARGETS=new-value # inline comment',
          'PATH=/evil',
          'EMPTY=',
          'not a valid line',
        ].join('\n'),
        targets: ['run'],
      },
    });
    const body = r.json() as ImportProjectSecretsResult;
    expect(body.imported.sort()).toEqual(['API_URL', 'KEEP_TARGETS', 'STRIPE_KEY']);
    expect(body.skipped.map((s) => s.key).sort()).toEqual(['EMPTY', 'PATH', 'line 7']);
    expect(t.ctx.projectSecrets.envFor(a, 'run')).toEqual({
      API_URL: 'https://api.example.com',
      STRIPE_KEY: 'sk_test_abc',
    });
    // Existing secrets get the new value but keep their targets.
    expect(t.ctx.projectSecrets.envFor(a, 'agent')).toEqual({ KEEP_TARGETS: 'new-value' });
  });
});

describe('project isolation', () => {
  it('keeps the same key separate per project', async () => {
    await put(a, 'API_KEY_X', { value: 'alpha-value-0001' });
    await put(b, 'API_KEY_X', { value: 'beta-value-00002' });
    expect(t.ctx.projectSecrets.envFor(a, 'run')).toEqual({ API_KEY_X: 'alpha-value-0001' });
    expect(t.ctx.projectSecrets.envFor(b, 'run')).toEqual({ API_KEY_X: 'beta-value-00002' });
    expect((await list(b)).map((s) => s.key)).toEqual(['API_KEY_X']);
  });

  it("can't decrypt a value moved into another project", async () => {
    await put(a, 'MOVED', { value: 'alpha-only-value' });
    // Simulate a tampered DB: point B's metadata at A's ciphertext under B's name.
    t.ctx.db
      .update(secrets)
      .set({ name: `project:${b}:MOVED` })
      .run();
    t.ctx.db
      .insert(projectSecrets)
      .values({ id: 'psec_tamper', projectId: b, key: 'MOVED', targets: ['run'] })
      .run();
    expect(t.ctx.projectSecrets.envFor(b, 'run')).toEqual({}); // skipped, not leaked or thrown
  });

  it('purges encrypted values when the project is deleted', async () => {
    await put(a, 'TOKEN', { value: 'alpha-token-value' });
    await put(b, 'TOKEN', { value: 'beta-token-value!' });
    t.ctx.projects.delete(a);
    expect(t.ctx.secrets.has(`project:${a}:TOKEN`)).toBe(false);
    expect(t.ctx.secrets.has(`project:${b}:TOKEN`)).toBe(true);
    expect(
      t.ctx.db
        .select()
        .from(projectSecrets)
        .all()
        .map((r) => r.projectId),
    ).toEqual([b]);
  });
});

describe('injection', () => {
  it('filters by target', async () => {
    await put(a, 'FOR_RUN', { value: 'run-value-12345', targets: ['run'] });
    await put(a, 'FOR_AGENT', { value: 'agent-value-1234', targets: ['agent', 'checks'] });
    expect(Object.keys(t.ctx.projectSecrets.envFor(a, 'run'))).toEqual(['FOR_RUN']);
    expect(Object.keys(t.ctx.projectSecrets.envFor(a, 'agent'))).toEqual(['FOR_AGENT']);
    expect(Object.keys(t.ctx.projectSecrets.envFor(a, 'checks'))).toEqual(['FOR_AGENT']);
    expect(t.ctx.projectSecrets.envFor(a, 'terminal')).toEqual({});
  });

  it('gives agent runs only the secrets opted in for agents', async () => {
    const codex = await installFakeEngine(t, 'codex', [
      { match: 'exec', stdoutFile: join(FIXTURES, 'codex-success.jsonl') },
    ]);
    const cwd = tempDir('af-psec-run-');
    const run = (projectId: string) =>
      t.ctx.engines.run(
        'codex',
        { prompt: 'x', cwd, permission: 'readonly', context: { projectId } },
        () => {},
      );
    await put(a, 'HARNESS_TEST_SECRET', { value: 'not-for-agents-1' });
    await run(a);
    expect(codex.calls().at(-1)!.env.HARNESS_TEST_SECRET).toBeUndefined();

    await put(a, 'HARNESS_TEST_SECRET', { targets: ['agent'] });
    await run(a);
    expect(codex.calls().at(-1)!.env.HARNESS_TEST_SECRET).toBe('not-for-agents-1');
    await run(b); // another project's run never sees it
    expect(codex.calls().at(-1)!.env.HARNESS_TEST_SECRET).toBeUndefined();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('runs checks with the env, keeps CI vars authoritative and masks output', async () => {
    const cwd = tempDir('af-psec-check-');
    const step = await runCheck(
      cwd,
      'test',
      'node -e "console.log(process.env.MY_SECRET, process.env.CI)"',
      {
        env: { MY_SECRET: 'check-secret-value-42', CI: 'false' },
        redact: createRedactor(() => ['check-secret-value-42']),
      },
    );
    expect(step.exitCode).toBe(0);
    expect(step.output).toContain('[REDACTED] 1');
    expect(step.output).not.toContain('check-secret-value-42');
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('masks project secret values in logs via the shared redactor', async () => {
    await put(a, 'LONG_SECRET', { value: 'redact-me-please-123' });
    expect(t.ctx.secrets.values()).toContain('redact-me-please-123');
  });
});

describe('parseDotenv', () => {
  it.each([
    ['"value # inside" # trailing comment', 'value # inside'],
    ["'value # inside' # trailing comment", 'value # inside'],
    ['"value"#trailing comment', 'value'],
    ['"line\\nbreak\\" # inside" # trailing comment', 'line\nbreak" # inside'],
    ["'raw\\n # inside' # trailing comment", 'raw\\n # inside'],
  ])('preserves the quoted value in %j', (value, expected) => {
    expect(parseDotenv(`KEY=${value}\r\n`)).toEqual({
      entries: [{ key: 'KEY', value: expected }],
      invalidLines: [],
    });
  });

  it('handles quotes, escapes, export and duplicates', () => {
    const { entries, invalidLines } = parseDotenv(
      'A=1\nexport B="line\\nbreak"\nC=\'raw\\n\'\nA=2\n\n#x\nbad line\nD=x #c',
    );
    expect(Object.fromEntries(entries.map((e) => [e.key, e.value]))).toEqual({
      A: '2',
      B: 'line\nbreak',
      C: 'raw\\n',
      D: 'x',
    });
    expect(invalidLines).toEqual([7]);
  });
});
