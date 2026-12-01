import type { MobileProjectInfo } from '@ai-harness/shared';

/**
 * Framework-aware guidance for the Planner/Developer/Reviewer/Tester/Fixer/Documenter
 * prompts, built from the project's own onboarding-detected mobile metadata (the same
 * `mobileProjects` analyzer.ts produces for CommandAdvisor) — not live filesystem probes
 * like CommandAdvisor's suggest-time context, since these prompts build from a project's
 * stored row, not a cwd being probed at the moment of asking. Returns '' when the root of
 * the project isn't a detected mobile project, so callers that `.filter(Boolean)` their
 * prompt sections stay byte-identical to before this existed.
 */
export function mobileGuidanceBlock(
  mobileProjects: MobileProjectInfo[] | null | undefined,
): string {
  const root = mobileProjects?.find((m) => m.path === '.');
  if (!root) return '';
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
