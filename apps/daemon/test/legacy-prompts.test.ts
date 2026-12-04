import type { LegacyCodebase, OnboardingReport, TaskDto } from '@ai-harness/shared';
import { describe, expect, it } from 'vitest';
import { buildPlannerPrompt, type PlannerContext } from '../src/services/planner/prompt';
import { developerPrompt, type RoleContext } from '../src/services/orchestrator/prompts';

const COMMIT = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
const report = {
  stats: { files: 2, dirs: 1, truncated: false },
  notes: [],
  languages: [{ name: 'JavaScript', files: 2, share: 100 }],
  frameworks: ['Vite'],
  packageManagers: ['npm'],
  monorepo: null,
  conventions: [],
  structure: 'src/',
} as unknown as OnboardingReport;

function plannerCtx(origin: PlannerContext['project']['origin'], legacy: LegacyCodebase | null) {
  return {
    mode: 'generate_plan',
    project: {
      name: 'Shop',
      description: null,
      localPath: '/tmp/shop',
      origin,
      stack: [],
      stackPreferences: null,
      commands: {},
    },
    report: null,
    legacy,
    memory: [],
    memoryBudget: 4000,
    plan: null,
    tasks: [],
    history: [],
    requirement: 'Rebuild the shop',
    referencedFiles: [],
    referencedTasks: [],
    referencedTickets: [],
    attachments: [],
    engines: ['claude-code'],
    allowQuestions: false,
  } satisfies PlannerContext;
}

describe('rebuild prompts', () => {
  it('gives the Planner read-only access to the old code and its summary', () => {
    const prompt = buildPlannerPrompt(
      plannerCtx('rebuild', { access: 'reference', branch: 'main', commit: COMMIT, report }),
    );
    expect(prompt).toContain('new codebase replacing an existing one');
    expect(prompt).toContain(`git show ${COMMIT}:<path>`);
    expect(prompt).toContain('Frameworks/tools: Vite');
    expect(prompt).toContain("don't carry over the old code's stack");
    expect(prompt).not.toContain('Respect the existing stack, conventions and commands.');
  });

  it('tells the Planner to keep away from ignored old code', () => {
    const prompt = buildPlannerPrompt(
      plannerCtx('rebuild', { access: 'ignore', branch: 'main', commit: COMMIT }),
    );
    expect(prompt).toContain('do not read it');
    expect(prompt).not.toContain('git show');
  });

  it('leaves prompts of other projects unchanged', () => {
    const prompt = buildPlannerPrompt(plannerCtx('existing', null));
    expect(prompt).toContain('Origin: existing codebase');
    expect(prompt).toContain('Respect the existing stack, conventions and commands.');
    expect(prompt).not.toContain('Old codebase');
  });

  it('passes the old-code note to the agents building tasks', () => {
    const ctx: RoleContext = {
      project: {
        name: 'Shop',
        description: null,
        stack: [],
        commands: {},
        conventions: [],
        legacy: { access: 'reference', branch: null, commit: COMMIT, report: null },
      },
      memory: [],
      memoryBudget: 4000,
      task: {
        key: 'T-1',
        title: 'Scaffold',
        type: 'feature',
        priority: 'medium',
        complexity: 's',
        description: 'Set up the app',
        acceptanceCriteria: [],
        subtasks: [],
        affectedAreas: [],
      } as unknown as TaskDto,
      dependencies: [],
      branch: 'task/t-1',
      workingBranch: 'rebuild/main',
      notes: [],
    };
    const prompt = developerPrompt(ctx);
    expect(prompt).toContain('## Old codebase');
    expect(prompt).toContain(`commit ${COMMIT.slice(0, 12)}`);
  });
});
