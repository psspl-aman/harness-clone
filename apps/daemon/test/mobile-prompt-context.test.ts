import type { MobileProjectInfo, TaskDto } from '@ai-harness/shared';
import { describe, expect, it } from 'vitest';
import { developerPrompt, type RoleContext } from '../src/services/orchestrator/prompts';
import { buildPlannerPrompt, type PlannerContext } from '../src/services/planner/prompt';
import { mobileGuidanceBlock } from '../src/services/mobile/prompt-context';

const mobile = (over: Partial<MobileProjectInfo>): MobileProjectInfo => ({
  path: '.',
  framework: 'Flutter',
  projectType: 'app',
  targetPlatforms: ['android'],
  targetPlatformsVerified: true,
  ...over,
});

describe('mobileGuidanceBlock', () => {
  it('is empty with no mobile project at the repo root', () => {
    expect(mobileGuidanceBlock(undefined)).toBe('');
    expect(mobileGuidanceBlock(null)).toBe('');
    expect(mobileGuidanceBlock([])).toBe('');
    // A nested mobile project with nothing at the root isn't "the project" to the agent.
    expect(mobileGuidanceBlock([mobile({ path: 'apps/widget' })])).toBe('');
  });

  it('describes a Flutter app vs. a Flutter package differently', () => {
    expect(mobileGuidanceBlock([mobile({ framework: 'Flutter', projectType: 'app' })])).toContain(
      'flutter` CLI',
    );
    expect(
      mobileGuidanceBlock([mobile({ framework: 'Flutter', projectType: 'library' })]),
    ).toContain('no device/screen to run it on');
  });

  it('gives Android/iOS/RN/Expo/SwiftPackage their own framework-specific note', () => {
    expect(mobileGuidanceBlock([mobile({ framework: 'Android', projectType: 'app' })])).toContain(
      'project’s own',
    );
    expect(
      mobileGuidanceBlock([mobile({ framework: 'Android', projectType: 'library' })]),
    ).toContain('no app to launch');
    expect(
      mobileGuidanceBlock([mobile({ framework: 'iOS (Xcode)', projectType: 'app' })]),
    ).toContain('macOS host');
    expect(mobileGuidanceBlock([mobile({ framework: 'Swift Package' })])).toContain('swift build');
    expect(
      mobileGuidanceBlock([mobile({ framework: 'React Native', projectType: 'app' })]),
    ).toContain('Metro alone isn’t enough');
    expect(mobileGuidanceBlock([mobile({ framework: 'Expo', projectType: 'app' })])).toContain(
      'expo prebuild',
    );
  });

  it('notes other mobile projects elsewhere in the repo, only when there are any', () => {
    const root = mobile({});
    expect(mobileGuidanceBlock([root])).not.toContain('more mobile project');
    expect(
      mobileGuidanceBlock([root, mobile({ path: 'packages/plugin', framework: 'Android' })]),
    ).toContain('1 more mobile project(s)');
  });
});

function task(over: Partial<TaskDto> = {}): TaskDto {
  return {
    id: 't1',
    projectId: 'p1',
    planId: null,
    requirementId: null,
    key: 'T-1',
    title: 'Do the thing',
    description: 'Make it work',
    type: 'feature',
    priority: 'medium',
    complexity: 's',
    status: 'IN_PROGRESS',
    statusReason: null,
    acceptanceCriteria: ['It works'],
    affectedAreas: [],
    roleEngines: {},
    roleModels: {} as TaskDto['roleModels'],
    effort: null,
    orderIndex: 0,
    dependsOn: [],
    subtasks: [],
    origin: 'planner',
    external: null,
    openErrors: 0,
    pipeline: {} as TaskDto['pipeline'],
    timing: {} as TaskDto['timing'],
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as TaskDto;
}

function roleContext(mobileProjects?: MobileProjectInfo[]): RoleContext {
  return {
    project: {
      name: 'Demo',
      description: null,
      stack: [],
      commands: {},
      conventions: [],
      mobileProjects,
    },
    memory: [],
    memoryBudget: 4000,
    task: task(),
    dependencies: [],
    branch: 'task/t1',
    workingBranch: 'main',
    notes: [],
  };
}

describe('orchestrator prompts — mobile awareness', () => {
  it('is byte-identical whether mobileProjects is omitted, undefined or an empty array', () => {
    const baseline = developerPrompt(roleContext(undefined));
    expect(developerPrompt({ ...roleContext(undefined) })).toBe(baseline);
    expect(developerPrompt(roleContext([]))).toBe(baseline);
    expect(baseline).not.toContain('## Mobile project');
  });

  it('includes framework guidance for the Developer (and, by the same contextBlock, every other role)', () => {
    const text = developerPrompt(roleContext([mobile({ framework: 'Expo', projectType: 'app' })]));
    expect(text).toContain('## Mobile project: Expo (app)');
    expect(text).toContain('expo prebuild');
  });
});

function plannerContext(mobileProjects?: MobileProjectInfo[]): PlannerContext {
  return {
    mode: 'generate_plan',
    project: {
      name: 'Demo',
      description: null,
      localPath: '/tmp/demo',
      origin: 'existing',
      stack: [],
      stackPreferences: null,
      commands: {},
    },
    report: {
      languages: [],
      frameworks: [],
      packageManagers: [],
      monorepo: null,
      conventions: [],
      structure: '',
      stats: { files: 1, loc: 1 },
      notes: [],
      mobileProjects,
    } as unknown as PlannerContext['report'],
    memory: [],
    memoryBudget: 4000,
    plan: null,
    tasks: [],
    history: [],
    requirement: 'Add a thing',
    referencedFiles: [],
    referencedTasks: [],
    referencedTickets: [],
    attachments: [],
    engines: ['claude-code'],
    allowQuestions: true,
  };
}

describe('planner prompt — mobile awareness', () => {
  it('is unchanged when there is no mobile project', () => {
    expect(buildPlannerPrompt(plannerContext(undefined))).not.toContain('## Mobile project');
  });

  it('surfaces framework guidance in the codebase summary', () => {
    const text = buildPlannerPrompt(
      plannerContext([mobile({ framework: 'Android', projectType: 'library' })]),
    );
    expect(text).toContain('## Mobile project: Android (library)');
    expect(text).toContain('no app to launch');
  });
});
