import type { AnyAppEvent, PlannerTask } from '@ai-harness/shared';
import { eq } from 'drizzle-orm';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tasks as tasksTable } from '../src/db/schema';
import { createTestApp, tempDir, type TestApp } from './helpers';

let t: TestApp;
let root: string;
let projectId: string;
let planId: string;

beforeEach(async () => {
  root = tempDir('af-task-board-');
  t = await createTestApp({}, { orchestrator: { autoStart: false } });
  const project = await t.app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: {
      mode: 'scratch',
      name: 'Task board',
      location: { kind: 'local', parentDir: root, folderName: 'board' },
    },
  });
  expect(project.statusCode).toBe(201);
  projectId = project.json().id;
  planId = t.ctx.tasks.createPlan(projectId, null, {
    goal: 'Ship tasks',
    scope: '',
    outOfScope: '',
    architectureNotes: '',
    risks: [],
    assumptions: [],
  }).id;
});

afterEach(async () => {
  await t.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const seed = (count: number) =>
  t.ctx.tasks.createFromPlanner(
    projectId,
    planId,
    null,
    Array.from({ length: count }, (_, i): PlannerTask => ({
      ref: `T${i + 1}`,
      title: `Task ${i + 1}`,
      description: '',
      type: 'feature',
      priority: 'medium',
      complexity: 'm',
      acceptanceCriteria: [],
      affectedAreas: [],
      suggestedEngines: {},
      dependsOn: [],
      subtasks: [],
    })),
  );
const setPriority = (taskIds: string[], priority = 'high', project = projectId) =>
  t.app.inject({
    method: 'PATCH',
    url: `/api/projects/${project}/tasks/priority`,
    payload: { taskIds, priority },
  });

describe('splitting task settings', () => {
  it.each([
    { roleModels: { developer: 'opus', reviewer: 'sonnet' }, effort: 'high' as const },
    { roleModels: {}, effort: null },
  ])('preserves $effort effort and model settings in every part', async (settings) => {
    const [dependency] = seed(1);
    const task = t.ctx.tasks.create(projectId, planId, {
      title: 'Split this task',
      ...settings,
      dependsOn: [dependency!.id],
      priority: 'critical',
    });
    const response = await t.app.inject({
      method: 'POST',
      url: `/api/tasks/${task.id}/split`,
      payload: { parts: [{ title: 'First' }, { title: 'Second' }, { title: 'Third' }] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveLength(3);
    for (const part of response.json()) {
      expect(t.ctx.tasks.get(part.id)).toMatchObject({
        ...settings,
        dependsOn: [dependency!.id],
        priority: 'critical',
        status: 'DRAFT',
      });
    }
  });
});

describe('large task boards', () => {
  it('persists the full order of more than 200 tasks and broadcasts their new positions', async () => {
    const tasks = seed(250);
    const ids = tasks.map((task) => task.id).reverse();
    const events: AnyAppEvent[] = [];
    const unsubscribe = t.ctx.bus.subscribe((event) => events.push(event));
    const response = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/tasks/reorder`,
      payload: { taskIds: ids },
    });
    unsubscribe();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveLength(250);
    expect(t.ctx.tasks.board(projectId).tasks.map((task) => task.id)).toEqual(ids);
    expect(events.filter((event) => event.type === 'task.updated')).toHaveLength(250);
  });

  it('rejects an invalid reorder without saving any new positions', async () => {
    const tasks = seed(3);
    const before = t.ctx.tasks.board(projectId).tasks;
    for (const taskIds of [[], [tasks[2]!.id, 'tsk_missing', tasks[0]!.id]]) {
      const response = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/tasks/reorder`,
        payload: { taskIds },
      });
      expect(response.statusCode).toBe(400);
      expect(t.ctx.tasks.board(projectId).tasks).toEqual(before);
    }
  });
});

describe('bulk task priority', () => {
  it('updates selected tasks once, keeps their other fields and broadcasts committed values', async () => {
    const [first, second, untouched] = seed(3);
    t.ctx.tasks.approve(second!.id);
    const before = t.ctx.tasks.board(projectId).tasks;
    const events: AnyAppEvent[] = [];
    const unsubscribe = t.ctx.bus.subscribe((event) => events.push(event));
    const response = await setPriority([first!.id, second!.id, first!.id], 'critical');
    unsubscribe();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveLength(2);
    for (const task of before) {
      const after = t.ctx.tasks.get(task.id);
      expect(after).toMatchObject({
        ...task,
        updatedAt: expect.any(Number),
        priority: task.id === untouched!.id ? 'medium' : 'critical',
      });
    }
    const updates = events.filter((event) => event.type === 'task.updated');
    expect(updates).toHaveLength(2);
    for (const event of updates) {
      if (event.type === 'task.updated') {
        expect(event.payload.task.priority).toBe('critical');
        expect(event.payload.projectId).toBe(projectId);
      }
    }
    expect((await setPriority([first!.id, second!.id], 'critical')).statusCode).toBe(200);
  });

  it.each(['low', 'medium', 'high', 'critical'])('accepts %s priority', async (priority) => {
    const [task] = seed(1);
    const response = await setPriority([task!.id], priority);
    expect(response.statusCode).toBe(200);
    expect(t.ctx.tasks.get(task!.id).priority).toBe(priority);
  });

  it('updates a selection larger than 200 tasks', async () => {
    const tasks = seed(250);
    const response = await setPriority(tasks.map((task) => task.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveLength(250);
    expect(t.ctx.tasks.board(projectId).tasks.every((task) => task.priority === 'high')).toBe(true);
  });

  it('allows all editable statuses and keeps each task in its current status', async () => {
    const statuses = [
      'DRAFT',
      'APPROVED',
      'BLOCKED',
      'NEEDS_HUMAN',
      'FAILED',
      'CANCELLED',
    ] as const;
    const tasks = seed(statuses.length);
    tasks.forEach((task, i) =>
      t.ctx.db
        .update(tasksTable)
        .set({ status: statuses[i] })
        .where(eq(tasksTable.id, task.id))
        .run(),
    );
    expect((await setPriority(tasks.map((task) => task.id))).statusCode).toBe(200);
    tasks.forEach((task, i) =>
      expect(t.ctx.tasks.get(task.id)).toMatchObject({ status: statuses[i], priority: 'high' }),
    );
  });

  it.each(['QUEUED', 'IN_DEVELOPMENT', 'DONE', 'PAUSED_MANUAL'] as const)(
    'rejects a batch containing a %s task without partial changes',
    async (status) => {
      const [first, locked] = seed(2);
      t.ctx.db.update(tasksTable).set({ status }).where(eq(tasksTable.id, locked!.id)).run();
      const before = t.ctx.tasks.board(projectId).tasks;
      const startSeq = t.ctx.bus.currentSeq;
      const response = await setPriority([first!.id, locked!.id]);
      expect(response.statusCode).toBe(409);
      expect(t.ctx.tasks.board(projectId).tasks).toEqual(before);
      expect(t.ctx.bus.currentSeq).toBe(startSeq);
    },
  );

  it('rejects invalid priorities, empty selections and unknown tasks without partial changes', async () => {
    const [task] = seed(1);
    const before = t.ctx.tasks.get(task!.id);
    for (const [ids, priority] of [
      [[task!.id], 'urgent'],
      [[], 'high'],
      [[task!.id, 'tsk_missing'], 'high'],
    ] as [string[], string][]) {
      expect((await setPriority(ids, priority)).statusCode).toBe(400);
      expect(t.ctx.tasks.get(task!.id)).toEqual(before);
    }
    expect((await setPriority([task!.id], 'high', 'prj_missing')).statusCode).toBe(404);
  });

  it('rejects tasks belonging to another project without partial changes', async () => {
    const [task] = seed(1);
    const project = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Other board',
        location: { kind: 'local', parentDir: root, folderName: 'other' },
      },
    });
    const other = t.ctx.tasks.create(project.json().id, null, { title: 'Foreign task' });
    const before = t.ctx.tasks.get(task!.id);
    expect((await setPriority([task!.id, other.id])).statusCode).toBe(400);
    expect(t.ctx.tasks.get(task!.id)).toEqual(before);
    expect(t.ctx.tasks.get(other.id)).toEqual(other);
  });
});
