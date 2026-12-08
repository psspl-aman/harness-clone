import type { MobileProjectInfo, OnboardingReport } from '@ai-harness/shared';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMobileContext,
  prompt,
  type PromptMobileContext,
} from '../src/services/onboarding/command-advisor';
import { tempDir, writeTree } from './helpers';

const RESERVED = [4317, 4318];
const noopLog = { warn: () => {} };

const dirs: string[] = [];
const fixture = (files: Record<string, string> = {}) => {
  const d = tempDir();
  dirs.push(d);
  if (Object.keys(files).length) writeTree(d, files);
  return d;
};
afterEach(() =>
  dirs
    .splice(0)
    .forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
);

/** Temporarily overrides `process.platform` for a (possibly async) check. */
async function withPlatform<T>(platformName: string, fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platformName, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

function mobileInfo(overrides: Partial<MobileProjectInfo>): MobileProjectInfo {
  return {
    path: '.',
    framework: 'Flutter',
    projectType: 'app',
    targetPlatforms: [],
    targetPlatformsVerified: true,
    ...overrides,
  };
}

const report = (mobileProjects: MobileProjectInfo[]): OnboardingReport =>
  ({ mobileProjects }) as OnboardingReport;

describe('prompt() — web/backend regression', () => {
  const baseline = prompt(RESERVED);

  it('is unchanged with no mobile context', () => {
    expect(prompt(RESERVED, null)).toBe(baseline);
    expect(baseline).not.toContain('Mobile-specific guidance');
  });
});

describe('prompt() — mobile guidance', () => {
  const ctx = (info: Partial<MobileProjectInfo>, extra: Partial<PromptMobileContext> = {}) =>
    prompt(RESERVED, { root: mobileInfo(info), nestedCount: 0, ...extra });

  it('iOS app: mentions both xcodeproj and xcworkspace schemes, and simulator building', () => {
    const text = ctx({ framework: 'iOS (Xcode)', projectType: 'app', targetPlatforms: ['ios'] });
    expect(text).toContain('xcshareddata/xcschemes');
    expect(text).toContain('.xcworkspace');
    expect(text).toContain('does not by itself guarantee');
    expect(text).toContain('macOS + Xcode');
  });

  it('iOS library: no simulator app-launch assumptions', () => {
    const text = ctx({
      framework: 'iOS (Xcode)',
      projectType: 'library',
      targetPlatforms: ['ios'],
    });
    expect(text).toContain('not a standalone app');
    expect(text).toContain("Do not set 'run' or mention simulator/device launching");
    // The app-only simulator-install destination must not appear for a library.
    expect(text).not.toContain('generic/platform=iOS Simulator');
  });

  it('iOS unknown: conservative, no invented commands', () => {
    const text = ctx({
      framework: 'iOS (Xcode)',
      projectType: 'unknown',
      targetPlatforms: ['ios'],
    });
    expect(text).toContain('could not be determined automatically');
    expect(text).toContain('leave build, test and run null');
  });

  it('Android app with a Unix wrapper: no bare gradle, build+test but no run', () => {
    const text = ctx(
      { framework: 'Android', projectType: 'app', targetPlatforms: ['android'] },
      { gradlewCommand: './gradlew' },
    );
    expect(text).toContain('./gradlew assembleDebug');
    expect(text).toContain('./gradlew testDebugUnitTest');
    expect(text).toContain("never a bare 'gradle' command");
    expect(text).toContain("leave 'run' null");
  });

  it('Android app with a Windows wrapper: uses gradlew.bat, not ./gradlew', () => {
    const text = ctx(
      { framework: 'Android', projectType: 'app', targetPlatforms: ['android'] },
      { gradlewCommand: 'gradlew.bat' },
    );
    expect(text).toContain('gradlew.bat assembleDebug');
    expect(text).toContain('gradlew.bat testDebugUnitTest');
    expect(text).not.toContain('./gradlew');
  });

  it('Android app without a usable wrapper: no ./gradlew commands and no invented bare gradle', () => {
    const text = ctx(
      { framework: 'Android', projectType: 'app', targetPlatforms: ['android'] },
      { gradlewCommand: null },
    );
    expect(text).not.toContain('assembleDebug');
    expect(text).not.toContain('testDebugUnitTest');
    expect(text).not.toMatch(/\bgradle assembleDebug\b/);
    expect(text).toContain('No usable Gradle wrapper was found for this host');
    expect(text).toContain("do not invent a bare 'gradle' command");
  });

  it('Android library with a wrapper: no install/launch instructions', () => {
    const text = ctx(
      { framework: 'Android', projectType: 'library', targetPlatforms: ['android'] },
      { gradlewCommand: './gradlew' },
    );
    expect(text).toContain('produces an AAR');
    expect(text).toContain('./gradlew assembleDebug');
    expect(text).toContain('Do not suggest install/launch instructions');
  });

  it('Android library without a usable wrapper: no ./gradlew commands', () => {
    const text = ctx(
      { framework: 'Android', projectType: 'library', targetPlatforms: ['android'] },
      { gradlewCommand: null },
    );
    expect(text).toContain('produces an AAR');
    expect(text).not.toContain('assembleDebug');
    expect(text).not.toContain('testDebugUnitTest');
    expect(text).toContain('No usable Gradle wrapper was found for this host');
  });

  it('Android unknown without a usable wrapper: conservative about both ambiguities', () => {
    const text = ctx(
      { framework: 'Android', projectType: 'unknown', targetPlatforms: ['android'] },
      { gradlewCommand: null },
    );
    expect(text).not.toContain('assembleDebug');
    expect(text).toContain('no usable Gradle wrapper was found for this host either');
  });

  it('Flutter with both platforms: does not silently choose Android', () => {
    const text = ctx({
      framework: 'Flutter',
      projectType: 'app',
      targetPlatforms: ['ios', 'android'],
    });
    expect(text).toContain('do not silently pick one');
    expect(text).toContain('flutter build apk');
    expect(text).toContain('flutter build ios');
    expect(text).toContain("'build' null");
  });

  it('Flutter Android-only: sets a single build command', () => {
    const text = ctx({ framework: 'Flutter', projectType: 'app', targetPlatforms: ['android'] });
    expect(text).toContain("set build to 'flutter build apk'");
  });

  it('Flutter package (library): no run/build, only install/test', () => {
    const text = ctx({ framework: 'Flutter', projectType: 'library', targetPlatforms: [] });
    expect(text).toContain("leave 'run' and 'build' null");
  });

  it('React Native: separates Metro from native build/install/launch', () => {
    const text = ctx(
      { framework: 'React Native', projectType: 'app', targetPlatforms: ['ios', 'android'] },
      { nativeFolders: { ios: true, android: true } },
    );
    expect(text).toContain('does NOT by itself build, install, or launch');
    expect(text).toContain('a separate, manual step');
    expect(text).not.toMatch(/set (run|build) to `npx react-native/);
  });

  it('React Native library: no run command suggested, and no contradictory Metro instruction', () => {
    const text = ctx(
      { framework: 'React Native', projectType: 'library', targetPlatforms: [] },
      { nativeFolders: { ios: false, android: false } },
    );
    expect(text).toContain('only a peer dependency');
    expect(text).toContain("Don't suggest a 'run' command");
    // Must not also tell the agent to set 'run' to the Metro bundler script.
    expect(text).not.toMatch(/Set 'run' to/);
    expect(text).not.toContain('Metro bundler/dev server');
  });

  it('React Native unknown: conservative', () => {
    const text = ctx(
      { framework: 'React Native', projectType: 'unknown', targetPlatforms: [] },
      { nativeFolders: { ios: false, android: false } },
    );
    expect(text).toContain('could not be determined automatically');
    expect(text).toContain("only set 'install'");
  });

  it('Expo library: no run command suggested, and no contradictory Metro instruction', () => {
    const text = ctx(
      { framework: 'Expo', projectType: 'library', targetPlatforms: [] },
      { nativeFolders: { ios: false, android: false } },
    );
    expect(text).toContain('only a peer dependency');
    expect(text).toContain("Don't suggest a 'run' command");
    expect(text).not.toMatch(/Set 'run' to/);
    expect(text).not.toContain('Expo/Metro dev server');
  });

  it('Expo unknown: conservative', () => {
    const text = ctx(
      { framework: 'Expo', projectType: 'unknown', targetPlatforms: [] },
      { nativeFolders: { ios: false, android: false } },
    );
    expect(text).toContain('could not be determined automatically');
    expect(text).toContain("only set 'install'");
  });

  it('Expo managed (no native folders): mentions EAS Build, no local native commands', () => {
    const text = ctx(
      { framework: 'Expo', projectType: 'app', targetPlatforms: ['ios', 'android'] },
      { nativeFolders: { ios: false, android: false } },
    );
    expect(text).toContain('managed Expo project');
    expect(text).toContain('EAS Build');
  });

  it('Expo with a partial native folder (ios only): mentions only Xcode', () => {
    const text = ctx(
      { framework: 'Expo', projectType: 'app', targetPlatforms: ['ios'] },
      { nativeFolders: { ios: true, android: false } },
    );
    expect(text).toContain('an ios/');
    expect(text).not.toContain('an android/');
    expect(text).toContain('Xcode');
    expect(text).not.toContain('Android SDK');
  });

  it('Swift Package with an executable product: may suggest swift run', () => {
    const text = ctx(
      { framework: 'Swift Package', projectType: 'library', targetPlatforms: ['ios'] },
      { swiftProductKind: 'executable' },
    );
    expect(text).toContain('swift run <target>');
  });

  it('Swift Package without a reliable executable product: no run suggested', () => {
    const text = ctx(
      { framework: 'Swift Package', projectType: 'library', targetPlatforms: ['ios'] },
      { swiftProductKind: 'unknown' },
    );
    expect(text).toContain("leave 'run' null");
  });

  it('mentions nested mobile apps as metadata-only, never as commands', () => {
    const text = ctx(
      { framework: 'Flutter', projectType: 'app', targetPlatforms: ['android'] },
      { nestedCount: 2 },
    );
    expect(text).toContain('2 other mobile app(s) elsewhere');
    expect(text).toContain('do not produce install/run/build/test commands for them');
  });
});

describe('buildMobileContext()', () => {
  it('returns null when there is no mobileProjects metadata', async () => {
    const dir = fixture();
    expect(await buildMobileContext(dir, undefined, noopLog)).toBeNull();
    expect(await buildMobileContext(dir, report([]), noopLog)).toBeNull();
  });

  it('returns null when no entry is at the repository root', async () => {
    const dir = fixture();
    const r = report([mobileInfo({ path: 'mobile', framework: 'Flutter' })]);
    expect(await buildMobileContext(dir, r, noopLog)).toBeNull();
  });

  it('counts nested entries without including the root', async () => {
    const dir = fixture();
    const r = report([
      mobileInfo({ path: '.', framework: 'Flutter' }),
      mobileInfo({ path: 'extra', framework: 'Android' }),
    ]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx).toMatchObject({ nestedCount: 1 });
  });

  it('detects fully native React Native folders live from disk', async () => {
    const dir = fixture({
      'ios/MyApp.xcodeproj/project.pbxproj': '',
      'android/app/build.gradle': '',
    });
    const r = report([mobileInfo({ path: '.', framework: 'React Native' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.nativeFolders).toEqual({ ios: true, android: true });
  });

  it('detects a partially generated Expo project (ios only)', async () => {
    const dir = fixture({ 'ios/MyApp.xcodeproj/project.pbxproj': '' });
    const r = report([mobileInfo({ path: '.', framework: 'Expo' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.nativeFolders).toEqual({ ios: true, android: false });
  });

  it('treats a managed Expo project (no native folders) as neither platform present', async () => {
    const dir = fixture({ 'package.json': '{}' });
    const r = report([mobileInfo({ path: '.', framework: 'Expo' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.nativeFolders).toEqual({ ios: false, android: false });
  });

  it('never throws for a missing or inaccessible project directory', async () => {
    const missing = `${fixture()}/does-not-exist`;
    const r = report([mobileInfo({ path: '.', framework: 'React Native' })]);
    await expect(buildMobileContext(missing, r, noopLog)).resolves.toMatchObject({
      nativeFolders: { ios: false, android: false },
    });
    const swiftR = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    await expect(buildMobileContext(missing, swiftR, noopLog)).resolves.toMatchObject({
      swiftProductKind: 'unknown',
    });
  });

  it('identifies an executable Swift Package product, scoped to the real products array', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        '// example only, not real: .executable(name: "Ignored")\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .executable(name: "foo-cli", targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('executable');
  });

  it('does not match an executable mention outside the products array or inside a comment', async () => {
    const dir = fixture({
      'Package.swift':
        '// .executable(name: "Ignored") — just a comment\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: "Foo", targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('reports unknown when Package.swift is missing', async () => {
    const dir = fixture();
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('unknown');
  });

  it('does not mistake ".executable(" text inside a single-line string argument for a real product', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: "fake .executable( marker", targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not mistake ".executable(" text inside a multiline string argument for a real product', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: """\n' +
        '        fake .executable( marker\n' +
        '        spanning multiple lines\n' +
        '        """, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not mistake ".executable(" text inside a single-line raw string (#"..."#) for a real product', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: #"fake .executable( marker"#, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not mistake ".executable(" text inside a multi-hash raw string (##"..."##) for a real product', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: ##"a raw "# with embedded quote and .executable( marker"##, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not mistake ".executable(" text inside a multiline raw string (#"""..."""#) for a real product', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: #"""\n' +
        '        fake .executable( marker, with a bracket ] too\n' +
        '        """#, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not let a bracket character inside a string argument truncate the products array early', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: "Foo]Bar", targets: ["Foo"]),\n' +
        '        .executable(name: "foo-cli", targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('executable');
  });

  it('still identifies a genuine executable product in a normal multiline products array with comments', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        // the CLI tool\n' +
        '        .executable(\n' +
        '            name: "foo-cli",\n' +
        '            targets: ["Foo"]\n' +
        '        ),\n' +
        '        // the library other packages depend on\n' +
        '        .library(name: "FooKit", targets: ["FooKit"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('executable');
  });

  it('does not treat "//" inside a raw string as the start of a real comment', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: #"see https://example.com and .executable( marker"#, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not treat "/* ... */" inside a raw string as the start of a real block comment', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: #"a /* comment-looking */ text and .executable( marker"#, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not treat comment-like text inside ordinary and multiline strings as real comments', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: "has // and /* */ text plus .executable( marker", targets: ["Foo"]),\n' +
        '        .library(name: """\n' +
        '        has // and /* */ text plus .executable( marker\n' +
        '        """, targets: ["FooKit"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('correctly skips a nested block comment containing a fake .executable() declaration', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        /* outer /* nested */ .executable(name: "fake-leaked", targets: []) still outer */\n' +
        '        .library(name: "Foo", targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('still identifies a genuine executable declaration after tricky strings and nested comments', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        /* outer /* nested */ .executable(name: "fake-leaked", targets: []) still outer */\n' +
        '        .library(name: #"see https://example.com and /* fake */ .executable( marker"#, targets: ["Foo"]),\n' +
        '        .executable(name: "real-cli", targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('executable');
  });

  it('does not let an escaped quote in a raw string (\\#") hide a fake .executable() that follows it', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: #"escaped \\#"#fake .executable( marker"#, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('does not let an escaped quote in a multiline string (\\") hide a fake .executable() that follows it', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: """\n' +
        '        line one\n' +
        '        ends with \\""" then fake .executable( marker\n' +
        '        """, targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('library');
  });

  it('still identifies a genuine executable declaration after an escaped-delimiter string', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\n' +
        'let package = Package(\n' +
        '    name: "Foo",\n' +
        '    products: [\n' +
        '        .library(name: #"escaped \\#"#fake .executable( marker"#, targets: ["Foo"]),\n' +
        '        .library(name: """\n' +
        '        ends with \\""" then fake .executable( marker\n' +
        '        """, targets: ["FooKit"]),\n' +
        '        .executable(name: "real-cli", targets: ["Foo"]),\n' +
        '    ]\n' +
        ')\n',
    });
    const r = report([mobileInfo({ path: '.', framework: 'Swift Package' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.swiftProductKind).toBe('executable');
  });

  it('detects a Unix Gradle wrapper for an Android project, computed only for Android', async () => {
    const dir = fixture({ gradlew: '#!/bin/sh\nexec gradle "$@"\n' });
    const r = report([mobileInfo({ path: '.', framework: 'Android', projectType: 'app' })]);
    const ctx = await withPlatform('linux', () => buildMobileContext(dir, r, noopLog));
    expect(ctx?.gradlewCommand).toBe('./gradlew');
    expect(ctx?.nativeFolders).toBeUndefined();
    expect(ctx?.swiftProductKind).toBeUndefined();
  });

  it('does not treat a directory named "gradlew" as a usable wrapper', async () => {
    const dir = fixture();
    mkdirSync(join(dir, 'gradlew'));
    const r = report([mobileInfo({ path: '.', framework: 'Android', projectType: 'app' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.gradlewCommand).toBeNull();
  });

  it('detects a Windows Gradle wrapper (gradlew.bat) when the host is Windows', async () => {
    const dir = fixture({ 'gradlew.bat': '@echo off\r\ngradle %*\r\n' });
    const r = report([mobileInfo({ path: '.', framework: 'Android', projectType: 'app' })]);
    const ctx = await withPlatform('win32', () => buildMobileContext(dir, r, noopLog));
    expect(ctx?.gradlewCommand).toBe('gradlew.bat');
  });

  it('does not pick a Unix-only wrapper when the host is Windows', async () => {
    const dir = fixture({ gradlew: '#!/bin/sh\nexec gradle "$@"\n' });
    const r = report([mobileInfo({ path: '.', framework: 'Android', projectType: 'app' })]);
    const ctx = await withPlatform('win32', () => buildMobileContext(dir, r, noopLog));
    expect(ctx?.gradlewCommand).toBeNull();
  });

  it('does not pick a Windows-only wrapper when the host is not Windows', async () => {
    const dir = fixture({ 'gradlew.bat': '@echo off\r\ngradle %*\r\n' });
    const r = report([mobileInfo({ path: '.', framework: 'Android', projectType: 'app' })]);
    const ctx = await withPlatform('linux', () => buildMobileContext(dir, r, noopLog));
    expect(ctx?.gradlewCommand).toBeNull();
  });

  it('detects a missing Gradle wrapper for an Android project', async () => {
    const dir = fixture({ 'build.gradle': '' });
    const r = report([mobileInfo({ path: '.', framework: 'Android', projectType: 'app' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.gradlewCommand).toBeNull();
  });

  it('does not compute gradlewCommand for a non-Android framework', async () => {
    const dir = fixture({ gradlew: '' });
    const r = report([mobileInfo({ path: '.', framework: 'Flutter' })]);
    const ctx = await buildMobileContext(dir, r, noopLog);
    expect(ctx?.gradlewCommand).toBeUndefined();
  });
});
