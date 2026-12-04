import type { MobileFramework, MobileProjectInfo, ProjectOrigin } from '@ai-harness/shared';

export interface ScratchMobileHint {
  origin: ProjectOrigin;
  stackPreferences: string | null;
}

const SCRATCH_FRAMEWORK_PATTERNS: [re: RegExp, framework: MobileFramework, extra: string[]][] = [
  [
    /\bexpo\b/i,
    'Expo',
    [
      'If local native Android execution is needed in AI Harness, include native folders via `npx expo prebuild` (or bare workflow) and a working JS test script in `package.json`.',
    ],
  ],
  [
    /\breact[\s-]*native\b/i,
    'React Native',
    [
      'Scaffold a bare React Native project with native `android/` (including a committed Gradle wrapper) and a working JS/TS unit test script in `package.json`.',
    ],
  ],
  [
    /\bflutter\b/i,
    'Flutter',
    [
      'Include `pubspec.yaml`, `lib/main.dart`, and Dart unit/widget tests runnable via `flutter test`.',
    ],
  ],
  [
    /\b(?:android|jetpack\s+compose)\b/i,
    'Android',
    [
      'Include a committed Gradle wrapper (`./gradlew` / `gradlew.bat`) and JUnit tests runnable via `./gradlew testDebugUnitTest`.',
    ],
  ],
  [
    /\b(?:ios|swiftui|xcode)\b/i,
    'iOS (Xcode)',
    ['Include a shared Xcode scheme in `.xcodeproj/xcshareddata/xcschemes/` so `xcodebuild` can discover it cleanly.'],
  ],
];

function scratchMobileFramework(
  stackPreferences: string,
): { framework: MobileFramework; extra: string[] } | null {
  for (const [re, framework, extra] of SCRATCH_FRAMEWORK_PATTERNS) {
    if (re.test(stackPreferences)) return { framework, extra };
  }
  return null;
}

/**
 * Framework-aware guidance for the Planner/Developer/Reviewer/Tester/Fixer/Documenter
 * prompts, built from the project's own onboarding-detected mobile metadata (the same
 * `mobileProjects` analyzer.ts produces for CommandAdvisor), with a scratch-only fallback
 * from `stackPreferences` before Task 1 has scaffolded files on disk.
 * Returns '' for non-mobile projects so non-mobile prompts stay byte-identical.
 */
export function mobileGuidanceBlock(
  mobileProjects: MobileProjectInfo[] | null | undefined,
  scratch?: ScratchMobileHint,
): string {
  const root = mobileProjects?.find((m) => m.path === '.');
  if (!root) {
    if (
      (scratch?.origin !== 'scratch' && scratch?.origin !== 'rebuild') ||
      !scratch.stackPreferences?.trim()
    )
      return '';
    const inferred = scratchMobileFramework(scratch.stackPreferences);
    if (!inferred) return '';
    return [
      `## Mobile project: ${inferred.framework} (app, planned from stack preferences)`,
      ...frameworkNote({
        path: '.',
        framework: inferred.framework,
        projectType: 'app',
        targetPlatforms: [],
        targetPlatformsVerified: false,
      }),
      ...inferred.extra,
    ].join('\n');
  }
  const nested = mobileProjects!.filter((m) => m.path !== '.').length;
  const lines = [
    `## Mobile project: ${root.framework} (${root.projectType})`,
    ...frameworkNote(root),
  ];
  if (nested)
    lines.push(
      `${nested} more mobile project(s) exist elsewhere in this repo — check before assuming this is the only one.`,
    );
  return lines.join('\n');
}

function frameworkNote(m: MobileProjectInfo): string[] {
  const isApp = m.projectType === 'app';
  switch (m.framework) {
    case 'Flutter':
      return isApp
        ? [
            'Built, tested and run with the `flutter` CLI, not npm/node tooling. Tests are Dart (`flutter test`), not Jest/Vitest.',
          ]
        : [
            'This is a Flutter package/plugin, not a runnable app — there is no device/screen to run it on.',
          ];
    case 'Android':
      return isApp
        ? [
            'Built and tested with Gradle — prefer the project’s own `./gradlew`/`gradlew.bat` wrapper, never assume a global `gradle` is installed. Written in Kotlin or Java; tests are JUnit, not Jest/Vitest.',
          ]
        : [
            'This is an Android library module — there is no app to launch, only `assemble`/`test` targets.',
          ];
    case 'iOS (Xcode)':
      return isApp
        ? [
            'Built and tested with `xcodebuild`/Xcode, in Swift or Objective-C. Tests are XCTest. Building requires a macOS host with Xcode — don’t assume that’s available here.',
          ]
        : ['This is an iOS framework/library target, not a runnable app.'];
    case 'Swift Package':
      return [
        'A Swift package (SwiftPM) — build/test with `swift build`/`swift test`, in Swift, unless it also has its own Xcode project.',
      ];
    case 'React Native':
      return isApp
        ? [
            'A bare React Native app: JS/TS tests still run through the project’s own npm/Vitest/Jest setup, but a device or simulator run needs the native Android (Gradle) or iOS (Xcode) toolchain underneath — Metro alone isn’t enough.',
          ]
        : ['This is a React Native library — there is no app to run, only its own test suite.'];
    case 'Expo':
      return isApp
        ? [
            'An Expo app. In the managed workflow there is no native Android/iOS project to build directly — native changes go through `expo prebuild`/EAS Build, not a local Gradle/Xcode invocation. Don’t invent a native build command unless native folders are actually present.',
          ]
        : ['This is an Expo library/module — there is no app to run.'];
  }
}
