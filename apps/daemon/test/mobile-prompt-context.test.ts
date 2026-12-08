import type { MobileProjectInfo, TaskDto, UnsupportedMobileProjectInfo } from '@ai-harness/shared';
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

const unsupportedMobile = (
  over: Partial<UnsupportedMobileProjectInfo> = {},
): UnsupportedMobileProjectInfo => ({
  path: '.',
  framework: 'Cordova',
  evidence: ['config.xml'],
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

  it('infers scratch mobile guidance from stackPreferences only for scratch projects without detected mobile metadata', () => {
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Flutter + Firebase' }),
    ).toContain('flutter` CLI');
    expect(
      mobileGuidanceBlock([], {
        origin: 'scratch',
        stackPreferences: 'React Native Bare with TypeScript',
      }),
    ).toContain('Metro alone isn’t enough');
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Expo SDK 51' }),
    ).toContain('expo prebuild');
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Android + Kotlin' }),
    ).toContain('gradlew');
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Jetpack Compose' }),
    ).toContain('gradlew');
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Kotlin + Jetpack Compose' }),
    ).toContain('gradlew');
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'SwiftUI iOS Xcode' }),
    ).toContain('shared Xcode scheme');

    // Kotlin backend preferences, Web preferences, and existing repos remain empty.
    for (const nonMobile of [
      'Kotlin',
      'Kotlin + Ktor',
      'Spring Boot + Kotlin',
      'Next.js + Tailwind',
      null,
    ]) {
      expect(mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: nonMobile })).toBe('');
    }
    expect(mobileGuidanceBlock([], { origin: 'existing', stackPreferences: 'Flutter' })).toBe('');

    // Rebuild projects start on an empty orphan branch with fresh stackPreferences, so mobile
    // fallback applies cleanly there too, while Web/empty stackPreferences stay empty.
    expect(mobileGuidanceBlock([], { origin: 'rebuild', stackPreferences: 'Flutter' })).toContain(
      'flutter` CLI',
    );
    expect(
      mobileGuidanceBlock([], { origin: 'rebuild', stackPreferences: 'React Native + Expo' }),
    ).toContain('expo prebuild');
    expect(mobileGuidanceBlock([], { origin: 'rebuild', stackPreferences: null })).toBe('');
    expect(
      mobileGuidanceBlock([], { origin: 'rebuild', stackPreferences: 'Next.js + Tailwind' }),
    ).toBe('');

    // Detected mobileProjects always wins over conflicting stackPreferences.
    const resolved = mobileGuidanceBlock([mobile({ framework: 'Flutter', projectType: 'app' })], {
      origin: 'scratch',
      stackPreferences: 'React Native',
    });
    expect(resolved).toContain('## Mobile project: Flutter (app)');
    expect(resolved).not.toContain('React Native');
  });

  it('distinguishes Expo Managed from Expo Prebuilt scratch guidance, falling back to the generic note otherwise', () => {
    const managed = mobileGuidanceBlock([], {
      origin: 'scratch',
      stackPreferences: 'Expo (Managed)',
    });
    expect(managed).toContain('managed Expo app');
    expect(managed).toContain('do NOT generate native');
    expect(managed).not.toContain('scaffold native Android and iOS projects');

    const prebuilt = mobileGuidanceBlock([], {
      origin: 'scratch',
      stackPreferences: 'Expo (Prebuilt)',
    });
    expect(prebuilt).toContain('prebuilt/bare Expo app');
    expect(prebuilt).toContain('scaffold native Android and iOS projects');
    expect(prebuilt).not.toContain('do NOT generate native');

    // Alternate phrasing a user might type by hand, not just the wizard's own chip labels.
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'managed Expo app' }),
    ).toContain('do NOT generate native');
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'bare Expo workflow' }),
    ).toContain('scaffold native Android and iOS projects');
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Expo prebuild' }),
    ).toContain('scaffold native Android and iOS projects');

    // Plain "Expo" with neither qualifier still falls through to the generic, pre-existing note.
    const generic = mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Expo SDK 51' });
    expect(generic).toContain('If local native Android execution is needed');
    expect(generic).not.toContain('do NOT generate native');
    expect(generic).not.toContain('scaffold native Android and iOS projects');
  });

  it('gives every wizard mobile-stack-chip label its own distinct, correct guidance', () => {
    const cases: [stackPreferences: string, expectedSubstring: string][] = [
      ['Android (Kotlin / Jetpack Compose)', 'gradlew'],
      ['iOS (Swift / SwiftUI)', 'shared Xcode scheme'],
      ['Flutter', 'flutter` CLI'],
      ['React Native', 'committed Gradle wrapper'],
      ['Expo (Managed)', 'do NOT generate native'],
      ['Expo (Prebuilt)', 'scaffold native Android and iOS projects'],
    ];
    for (const [stackPreferences, expected] of cases) {
      expect(mobileGuidanceBlock([], { origin: 'scratch', stackPreferences })).toContain(expected);
    }
  });

  it('recognizes Jetpack Compose and SwiftUI as synonyms for Android and iOS respectively', () => {
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Jetpack Compose' }),
    ).toContain('gradlew');
    expect(mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'SwiftUI' })).toContain(
      'shared Xcode scheme',
    );
  });

  it('warns instead of scaffolding for a Cordova/Ionic stack preference, and never substitutes a supported framework', () => {
    const cordova = mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Cordova' });
    expect(cordova).toContain('## Mobile project: Cordova (unsupported)');
    expect(cordova).toContain('currently unsupported by Harness mobile orchestration');
    expect(cordova).toContain('Do not silently substitute React Native, Expo or Flutter');
    expect(cordova).toContain('Do not claim or imply native build/install/run capability');
    expect(cordova).toContain('ask whether they want to use a supported alternative');
    // Never the actual guidance for a real supported framework.
    expect(cordova).not.toContain('Gradle wrapper');
    expect(cordova).not.toContain('flutter` CLI');
    expect(cordova).not.toContain('expo prebuild');

    const ionic = mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Ionic' });
    expect(ionic).toContain('## Mobile project: Ionic (unsupported)');
    expect(ionic).toContain('Do not silently substitute React Native, Expo or Flutter');

    const ionicCapacitor = mobileGuidanceBlock([], {
      origin: 'scratch',
      stackPreferences: 'Ionic + Capacitor',
    });
    expect(ionicCapacitor).toContain('## Mobile project: Ionic (unsupported)');

    // Bare Capacitor (no Ionic keyword) is also treated as the Ionic/Capacitor hybrid case.
    const capacitorOnly = mobileGuidanceBlock([], {
      origin: 'scratch',
      stackPreferences: 'Capacitor',
    });
    expect(capacitorOnly).toContain('## Mobile project: Ionic (unsupported)');
  });

  it('warns for a real detected Cordova/Ionic project instead of falling through as a generic web project', () => {
    const cordova = mobileGuidanceBlock([], undefined, [
      unsupportedMobile({ framework: 'Cordova' }),
    ]);
    expect(cordova).toContain('## Mobile project: Cordova (unsupported)');
    expect(cordova).toContain('Do not silently substitute React Native, Expo or Flutter');

    const ionic = mobileGuidanceBlock([], undefined, [unsupportedMobile({ framework: 'Ionic' })]);
    expect(ionic).toContain('## Mobile project: Ionic (unsupported)');

    // A nested (non-root) unsupported project doesn't speak for the whole repo.
    expect(
      mobileGuidanceBlock([], undefined, [unsupportedMobile({ path: 'apps/legacy-app' })]),
    ).toBe('');
  });

  it('does not warn for an ordinary web stack, and existing supported-framework behavior is unaffected by the new parameter', () => {
    expect(
      mobileGuidanceBlock([], { origin: 'scratch', stackPreferences: 'Next.js + Tailwind' }),
    ).toBe('');
    expect(
      mobileGuidanceBlock([mobile({ framework: 'Android', projectType: 'app' })], undefined, []),
    ).toContain('## Mobile project: Android (app)');
    expect(
      mobileGuidanceBlock(
        [mobile({ framework: 'Android', projectType: 'app' })],
        undefined,
        undefined,
      ),
    ).toContain('## Mobile project: Android (app)');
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

  it('includes scratch mobile guidance for Developer before Task 1 and leaves Web prompts unchanged', () => {
    const webCtx: RoleContext = {
      ...roleContext([]),
      project: {
        ...roleContext([]).project,
        origin: 'scratch',
        stackPreferences: 'Fastify + SQLite',
      },
    };
    const withoutScratchHint = developerPrompt(roleContext([]));
    expect(developerPrompt(webCtx)).toBe(withoutScratchHint);

    const mobileCtx: RoleContext = {
      ...roleContext([]),
      project: {
        ...roleContext([]).project,
        origin: 'scratch',
        stackPreferences: 'React Native TypeScript',
      },
    };
    const out = developerPrompt(mobileCtx);
    expect(out).toContain('## Mobile project: React Native (app, planned from stack preferences)');
    expect(out).toContain('Gradle wrapper');
  });

  it('warns the Developer about an unsupported Cordova/Ionic project instead of silently substituting a supported one', () => {
    const scratchIonicCtx: RoleContext = {
      ...roleContext([]),
      project: {
        ...roleContext([]).project,
        origin: 'scratch',
        stackPreferences: 'Ionic + Capacitor',
      },
    };
    const scratchOut = developerPrompt(scratchIonicCtx);
    expect(scratchOut).toContain('## Mobile project: Ionic (unsupported)');
    expect(scratchOut).toContain('Do not silently substitute React Native, Expo or Flutter');
    expect(scratchOut).not.toContain('Gradle wrapper');

    const realCordovaCtx: RoleContext = {
      ...roleContext([]),
      project: {
        ...roleContext([]).project,
        unsupportedMobileProjects: [unsupportedMobile({ framework: 'Cordova' })],
      },
    };
    const realOut = developerPrompt(realCordovaCtx);
    expect(realOut).toContain('## Mobile project: Cordova (unsupported)');
    expect(realOut).not.toContain('flutter` CLI');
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
    legacy: null,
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

  it('surfaces scratch mobile guidance on an empty scratch repo while leaving Web scratch prompts identical', () => {
    const emptyWebBase = plannerContext(undefined);
    emptyWebBase.project.origin = 'scratch';
    emptyWebBase.project.stackPreferences = null;
    emptyWebBase.report = {
      ...emptyWebBase.report!,
      stats: { files: 0, loc: 0 },
      notes: ['This folder is empty.'],
    } as unknown as PlannerContext['report'];

    const emptyWebPrefs = plannerContext(undefined);
    emptyWebPrefs.project.origin = 'scratch';
    emptyWebPrefs.project.stackPreferences = 'Next.js + Tailwind';
    emptyWebPrefs.report = { ...emptyWebBase.report! };

    // Strip the single stackPreferences line difference to verify codebase summary stays identical.
    expect(buildPlannerPrompt(emptyWebBase)).not.toContain('## Mobile project');
    expect(buildPlannerPrompt(emptyWebPrefs)).not.toContain('## Mobile project');
    expect(buildPlannerPrompt(emptyWebPrefs)).toContain(
      'The repository is empty. The first tasks must scaffold the project.\n\n## Project memory',
    );

    const emptyRn = plannerContext(undefined);
    emptyRn.project.origin = 'scratch';
    emptyRn.project.stackPreferences = 'React Native Bare (TypeScript, Android)';
    emptyRn.report = { ...emptyWebBase.report! };
    const rnPrompt = buildPlannerPrompt(emptyRn);
    expect(rnPrompt).toContain(
      'The repository is empty. The first tasks must scaffold the project.',
    );
    expect(rnPrompt).toContain(
      '## Mobile project: React Native (app, planned from stack preferences)',
    );
    expect(rnPrompt).toContain('Gradle wrapper');

    const rebuildFlutter = plannerContext(undefined);
    rebuildFlutter.project.origin = 'rebuild';
    rebuildFlutter.project.stackPreferences = 'Flutter';
    rebuildFlutter.report = null;
    expect(buildPlannerPrompt(rebuildFlutter)).toContain(
      '## Mobile project: Flutter (app, planned from stack preferences)',
    );
  });

  it('warns the Planner about an unsupported Cordova/Ionic project instead of silently substituting a supported one', () => {
    const scratchCordova = plannerContext(undefined);
    scratchCordova.project.origin = 'scratch';
    scratchCordova.project.stackPreferences = 'Cordova';
    const scratchOut = buildPlannerPrompt(scratchCordova);
    expect(scratchOut).toContain('## Mobile project: Cordova (unsupported)');
    expect(scratchOut).toContain('Do not silently substitute React Native, Expo or Flutter');
    expect(scratchOut).not.toContain('Gradle wrapper');

    const realIonic = plannerContext(undefined);
    realIonic.report = {
      ...realIonic.report!,
      unsupportedMobileProjects: [unsupportedMobile({ framework: 'Ionic' })],
    } as unknown as PlannerContext['report'];
    const realOut = buildPlannerPrompt(realIonic);
    expect(realOut).toContain('## Mobile project: Ionic (unsupported)');
    expect(realOut).not.toContain('expo prebuild');
  });
});
