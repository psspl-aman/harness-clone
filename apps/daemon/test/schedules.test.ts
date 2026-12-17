import type { AnyAppEvent, ScheduleDto, ScheduleInput, TaskDto } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { nextSlot } from '../src/services/schedules/next-slot';
import { runCheck } from '../src/services/orchestrator/verify';
import { createTestApp, GIT_ID, tempDir, writeTree, type TestApp } from './helpers';

const DAILY = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
/** A local date and time, as epoch ms. December 2026: the 14th is a Monday. */
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).getTime();

describe('next slot', () => {
  it('finds the next chosen day and time, strictly after now', () => {
    expect(nextSlot(DAILY, '09:00', at(14, 8))).toBe(at(14, 9));
    expect(nextSlot(DAILY, '09:00', at(14, 9))).toBe(at(15, 9));
    expect(nextSlot(WEEKDAYS, '09:00', at(18, 10))).toBe(at(21, 9)); // Friday → Monday
    expect(nextSlot([1], '09:00', at(14, 9, 1))).toBe(at(21, 9)); // a week later
    expect(nextSlot([3, 6], '23:59', at(17, 0))).toBe(at(19, 23, 59));
  });

  describe('across daylight-saving changes', () => {
    const tz = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = 'America/New_York';
    });
    afterAll(() => {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    });
    const utc = (s: string) => Date.parse(s);

    it('keeps the wall-clock time, and runs once when the clock skips or repeats it', () => {
      // Clocks go forward on 14 March 2027: 09:00 stays 09:00, only 23 hours later.
      const before = utc('2027-03-13T14:00:00Z'); // Saturday 09:00 EST
      expect(nextSlot(DAILY, '09:00', before)).toBe(utc('2027-03-14T13:00:00Z')); // 09:00 EDT
      // 02:30 doesn't exist that day: it runs at 03:30 EDT, then at 02:30 again the day after.
      const skipped = nextSlot(DAILY, '02:30', before);
      expect(skipped).toBe(utc('2027-03-14T07:30:00Z'));
      expect(nextSlot(DAILY, '02:30', skipped)).toBe(utc('2027-03-15T06:30:00Z'));
      // 01:30 happens twice on 7 November 2027: the first one counts, the second is ignored.
      const first = nextSlot(DAILY, '01:30', utc('2027-11-07T04:00:00Z'));
      expect(first).toBe(utc('2027-11-07T05:30:00Z'));
      expect(nextSlot(DAILY, '01:30', first)).toBe(utc('2027-11-08T06:30:00Z'));
    });
  });
});

describe('stopping a command', () => {
  it('ends at the time limit even when the shell started other processes', async () => {
    const cwd = tempDir('af-check-');
    const started = Date.now();
    const step = await runCheck(cwd, 'test', 'node -e "setTimeout(() => {}, 60000)" && node -v', {
      timeoutMs: 500,
    });
    expect(step.timedOut).toBe(true);
    expect(step.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
});

describe('schedules', () => {
  let t: TestApp;
  let root: string;
  let projectId: string;
  let repo: string;
  let now: number;
  const events: AnyAppEvent[] = [];

  const open = async (home?: string) => {
    t = await createTestApp(home ? { AI_HARNESS_HOME: home } : {}, {
      orchestrator: { autoStart: false },
      schedules: { now: () => now },
    });
    events.length = 0;
    t.ctx.bus.subscribe((e) => events.push(e));
  };
  const git = (...args: string[]) =>
    execFileSync('git', [...GIT_ID, ...args], { cwd: repo, encoding: 'utf8' }).trim();
  const commit = (files: Record<string, string>) => {
    writeTree(repo, files);
    git('add', '-A');
    git('commit', '-qm', 'Change');
  };
  const tasks = (): TaskDto[] => t.ctx.tasks.board(projectId).tasks;
  const create = async (v: Partial<ScheduleInput>): Promise<ScheduleDto> => {
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/schedules`,
      payload: { name: 'Nightly', kind: 'checks', days: DAILY, time: '02:00', ...v },
    });
    expect(res.statusCode).toBe(201);
    return res.json();
  };
  const weekly = (v: Partial<ScheduleInput> = {}) =>
    create({
      name: 'Deps',
      kind: 'task',
      days: [1],
      time: '09:00',
      task: { title: 'Update dependencies', description: 'Minor versions only', type: 'chore' },
      ...v,
    });
  const get = (id: string) => t.ctx.schedules.get(id);
  const patch = (url: string, payload: object) => t.app.inject({ method: 'PATCH', url, payload });
  const post = (url: string) => t.app.inject({ method: 'POST', url });
  const runDue = async () => {
    t.ctx.schedules.tick();
    await t.ctx.schedules.idle();
    await new Promise((r) => setImmediate(r));
  };
  const leftovers = () => {
    const dir = join(t.ctx.config.home, 'worktrees', projectId);
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  /** `node check.js` fails with the text in result.txt, or passes when it says "ok". */
  const useChecks = async (result: string) => {
    commit({
      'check.js': `const r = require('fs').readFileSync('result.txt', 'utf8'); require('fs').writeFileSync('made-by-check.txt', 'x'); console.log(r); process.exit(r === 'ok' ? 0 : 1);`,
      'result.txt': result,
    });
    await patch(`/api/projects/${projectId}`, { commands: { test: 'node check.js' } });
  };

  beforeEach(async () => {
    now = at(14, 8); // Monday 08:00
    root = tempDir('af-schedules-');
    await open();
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Shop App',
        location: { kind: 'local', parentDir: root, folderName: 'shop' },
      },
    });
    projectId = res.json().id;
    repo = res.json().localPath;
    await t.ctx.projects.runOnboarding(projectId);
  });
  afterEach(async () => {
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('creates a draft task at its time, once per slot', async () => {
    const s = await weekly();
    expect(s).toMatchObject({ nextRunAt: at(14, 9), lastResult: null, lastTask: null });
    await runDue();
    expect(tasks()).toHaveLength(0);

    now = at(14, 9);
    await runDue();
    await runDue();
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({
      title: 'Update dependencies',
      type: 'chore',
      status: 'DRAFT',
      origin: 'schedule',
    });
    expect(t.ctx.tasks.history(tasks()[0]!.id)[0]).toMatchObject({
      reason: 'Created by a schedule',
      actor: 'schedule',
    });
    expect(get(s.id)).toMatchObject({
      nextRunAt: at(21, 9),
      running: false,
      lastResult: { status: 'created', trigger: 'schedule', at: at(14, 9) },
      lastTask: { key: tasks()[0]!.key, status: 'DRAFT' },
    });
    expect(events.some((e) => e.type === 'schedule.updated')).toBe(true);
  });

  it('approves what it creates when asked to', async () => {
    await weekly({ autoApprove: true });
    now = at(14, 9);
    await runDue();
    expect(tasks()[0]!.status).toBe('APPROVED');
    expect(t.ctx.tasks.history(tasks()[0]!.id).at(-1)?.reason).toBe(
      'Approved automatically (schedule “Deps”)',
    );
  });

  it('doesn’t pile up tasks: waits until the last one is finished or deleted', async () => {
    const s = await weekly();
    now = at(14, 9);
    await runDue();
    now = at(21, 9);
    await runDue();
    expect(tasks()).toHaveLength(1);
    expect(get(s.id).lastResult).toMatchObject({ status: 'skipped' });
    expect(get(s.id).lastResult!.message).toContain(tasks()[0]!.key);

    t.ctx.tasks.transition(tasks()[0]!.id, 'CANCELLED', null, 'user');
    expect(events.at(-1)).toMatchObject({
      type: 'task.updated',
    });
    expect(
      events.some(
        (e) => e.type === 'schedule.updated' && e.payload.schedule.lastTask?.status === 'CANCELLED',
      ),
    ).toBe(true);
    now = at(28, 9);
    await runDue();
    expect(tasks()).toHaveLength(2);

    t.ctx.tasks.delete(get(s.id).lastTask!.id);
    expect(get(s.id).lastTask).toBeNull();
  });

  it('runs once after the daemon was off for several slots, and not again', async () => {
    const s = await create({ name: 'Daily', kind: 'task', task: { title: 'Look around' } });
    const home = t.home;
    await t.app.close();
    now = at(20, 12); // five 02:00 slots later
    await open(home);
    await runDue();
    expect(tasks()).toHaveLength(1);
    expect(get(s.id).nextRunAt).toBe(at(21, 2));
    // Restarting right after doesn't repeat it.
    t.ctx.tasks.transition(tasks()[0]!.id, 'CANCELLED', null, 'user');
    await t.app.close();
    await open(home);
    await runDue();
    expect(tasks()).toHaveLength(1);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('waits while building is paused or the project is archived', async () => {
    await weekly();
    await post(`/api/projects/${projectId}/pipeline/pause`);
    now = at(14, 9);
    await runDue();
    expect(tasks()).toHaveLength(0);
    await post(`/api/projects/${projectId}/pipeline/resume`);
    t.ctx.projects.archive(projectId);
    await runDue();
    expect(tasks()).toHaveLength(0);
    t.ctx.projects.restore(projectId);
    await runDue();
    expect(tasks()).toHaveLength(1);
  });

  it('can be edited, turned off and on, run by hand and deleted', async () => {
    const s = await weekly();
    const url = `/api/schedules/${s.id}`;
    expect((await patch(url, { enabled: false })).json().nextRunAt).toBeNull();
    now = at(16, 12);
    await runDue();
    // Turning it back on looks ahead only: Monday's slot isn't made up for.
    expect((await patch(url, { enabled: true })).json().nextRunAt).toBe(at(21, 9));
    expect((await patch(url, { days: WEEKDAYS, time: '18:30' })).json()).toMatchObject({
      nextRunAt: at(16, 18, 30),
      days: WEEKDAYS,
    });

    const run = await post(`${url}/run`);
    expect(run.statusCode).toBe(202);
    await runDue();
    expect(tasks()).toHaveLength(1);
    expect(get(s.id)).toMatchObject({
      nextRunAt: at(16, 18, 30),
      lastResult: { trigger: 'manual' },
    });

    expect((await t.app.inject({ method: 'DELETE', url })).statusCode).toBe(204);
    expect(t.ctx.schedules.list(projectId)).toEqual([]);
    expect(tasks()).toHaveLength(1);
    expect((await post(`${url}/run`)).statusCode).toBe(404);
  });

  it('rejects bad input', async () => {
    const bad = async (v: object) =>
      (
        await t.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/schedules`,
          payload: { name: 'X', kind: 'checks', days: [1], time: '02:00', ...v },
        })
      ).statusCode;
    expect(await bad({ time: '25:00' })).toBe(400);
    expect(await bad({ days: [] })).toBe(400);
    expect(await bad({ days: [7] })).toBe(400);
    expect(await bad({ kind: 'task' })).toBe(400);
    const s = await create({});
    expect((await patch(`/api/schedules/${s.id}`, { task: { title: 'x' } })).statusCode).toBe(400);
    expect((await patch(`/api/schedules/${s.id}`, { kind: 'task' })).statusCode).toBe(400);
  });

  it('runs the checks on the committed branch without touching the project folder', async () => {
    await useChecks('ok');
    // Uncommitted work in your checkout would fail the checks; it isn't what gets checked.
    writeFileSync(join(repo, 'result.txt'), 'half-finished');
    const before = git('status', '--porcelain');
    const s = await create({});
    now = at(15, 2);
    await runDue();
    expect(get(s.id).lastResult).toMatchObject({ status: 'passed' });
    expect(tasks()).toHaveLength(0);
    expect(git('status', '--porcelain')).toBe(before);
    expect(existsSync(join(repo, 'made-by-check.txt'))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('creates one bug task with the redacted output when the checks fail', async () => {
    // A project secret reaches the checks, and is masked in what they print.
    await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/secrets/SHOP_PASS`,
      payload: { value: 'correct-horse-battery', targets: ['checks'] },
    });
    commit({
      'check.js': `console.log('expected 2 to be 3, with ' + process.env.SHOP_PASS); process.exit(1);`,
    });
    await patch(`/api/projects/${projectId}`, { commands: { test: 'node check.js' } });
    const s = await create({});
    now = at(15, 2);
    await runDue();
    expect(tasks()).toHaveLength(1);
    const bug = tasks()[0]!;
    expect(bug).toMatchObject({ type: 'bug', priority: 'high', status: 'DRAFT' });
    expect(bug.title).toMatch(/^Fix the failing test on /);
    expect(bug.description).toContain('expected 2 to be 3');
    expect(bug.description).toContain('$ node check.js');
    expect(bug.description).not.toContain('correct-horse-battery');
    expect(bug.description).not.toContain('undefined');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'notification',
        payload: expect.objectContaining({ level: 'warning', taskId: bug.id }),
      }),
    );
    expect(leftovers()).toEqual([]);

    // Still failing the next night: the same task, not a second one.
    now = at(16, 2);
    await runDue();
    expect(tasks()).toHaveLength(1);
    expect(get(s.id).lastResult).toMatchObject({ status: 'failed' });
    expect(get(s.id).lastResult!.message).toContain(`${bug.key} is still open`);

    // Closed, and failing again: that's a new problem.
    t.ctx.tasks.transition(bug.id, 'CANCELLED', null, 'user');
    now = at(17, 2);
    await runDue();
    expect(tasks()).toHaveLength(2);
  });

  it('reports a failed install or missing commands without creating a task', async () => {
    const s = await create({});
    await patch(`/api/projects/${projectId}`, {
      commands: { install: null, build: null, test: null },
    });
    now = at(15, 2);
    await runDue();
    expect(get(s.id).lastResult).toMatchObject({ status: 'error' });
    await patch(`/api/projects/${projectId}`, {
      commands: { install: `node -e "console.log('no network');process.exit(1)"`, test: 'node -v' },
    });
    now = at(16, 2);
    await runDue();
    expect(get(s.id).lastResult!.message).toMatch(/Couldn’t install dependencies.*no network/);
    expect(tasks()).toHaveLength(0);
  });

  it('stops a running check when its schedule is deleted, and cleans up', async () => {
    commit({
      'slow.js': `require('fs').writeFileSync('started', ''); setTimeout(() => {}, 60000)`,
    });
    await patch(`/api/projects/${projectId}`, { commands: { test: 'node slow.js' } });
    const s = await create({});
    expect((await post(`/api/schedules/${s.id}/run`)).json().running).toBe(true);
    expect((await post(`/api/schedules/${s.id}/run`)).statusCode).toBe(409);
    const end = Date.now() + 10_000;
    const started = () =>
      leftovers().some((d) =>
        existsSync(join(t.ctx.config.home, 'worktrees', projectId, d, 'started')),
      );
    while (!started() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(started()).toBe(true);
    await t.app.inject({ method: 'DELETE', url: `/api/schedules/${s.id}` });
    await t.ctx.schedules.idle(); // the command is stopped, not waited for
    expect(leftovers()).toEqual([]);
    expect(tasks()).toHaveLength(0);
  });
});
