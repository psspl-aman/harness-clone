import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeProject, stackFromReport } from '../src/services/onboarding/analyzer';
import { FLUTTER_WEB_RUN } from '../src/services/mobile/flutter';
import { GIT_ID, tempDir, writeTree } from './helpers';

const dirs: string[] = [];
const fixture = (files: Record<string, string>) => {
  const d = tempDir();
  dirs.push(d);
  writeTree(d, files);
  return d;
};
afterEach(() =>
  dirs
    .splice(0)
    .forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
);

describe('onboarding analyzer', () => {
  it('detects a pnpm Next.js monorepo with commands, conventions and env files', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        name: 'shop',
        packageManager: 'pnpm@10.0.0',
        scripts: { dev: 'next dev', build: 'next build', test: 'vitest run', lint: 'eslint .' },
        dependencies: { next: '16', react: '19' },
        devDependencies: { typescript: '5', vitest: '3', tailwindcss: '4' },
      }),
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n  - "packages/*"\n',
      'pnpm-lock.yaml': '',
      'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
      'eslint.config.mjs': 'export default []',
      '.prettierrc': '{}',
      '.env': 'SECRET=should-never-be-read', // gforge:allow — fake fixture
      '.env.example': 'SECRET=',
      'apps/web/package.json': JSON.stringify({ dependencies: { 'framer-motion': '1' } }),
      'apps/web/src/page.tsx': 'export default 1',
      'apps/web/src/page.test.tsx': 'test',
      'packages/ui/package.json': JSON.stringify({ dependencies: { fastify: '5' } }),
      'packages/ui/index.ts': 'export {}',
      'node_modules/next/index.js': 'ignored',
      '.github/workflows/ci.yml': 'on: push',
      'README.md': '# shop',
    });
    const r = await analyzeProject(dir);
    expect(r.packageManagers).toEqual(['pnpm']);
    expect(r.frameworks).toEqual(
      expect.arrayContaining([
        'Next.js',
        'React',
        'TypeScript',
        'Tailwind CSS',
        'Vitest',
        'Fastify',
      ]),
    );
    expect(r.commands).toMatchObject({
      install: { command: 'pnpm install --frozen-lockfile' },
      run: { command: 'pnpm dev', source: 'package.json scripts.dev' },
      build: { command: 'pnpm build' },
      test: { command: 'pnpm test' },
      lint: { command: 'pnpm lint' },
    });
    expect(r.monorepo).toEqual({ tool: 'pnpm workspaces', packages: ['apps/web', 'packages/ui'] });
    expect(r.envFiles).toEqual(['.env', '.env.example']);
    expect(JSON.stringify(r)).not.toContain('should-never-be-read');
    expect(r.conventions).toEqual(
      expect.arrayContaining([
        'TypeScript strict mode is enabled',
        'ESLint is configured',
        'Prettier is configured',
        'CI via GitHub Actions',
        'README present',
      ]),
    );
    expect(r.stats.files).toBeLessThan(20); // node_modules skipped
    expect(r.structure).toContain('apps/');
    expect(r.languages[0]?.name).toBe('TypeScript');
    expect(stackFromReport(r)).toEqual(expect.arrayContaining(['Next.js', 'React', 'TypeScript']));
  });

  it('ignores the npm placeholder test script and uses npm run for scripts', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        scripts: {
          start: 'node index.js',
          test: 'echo "Error: no test specified" && exit 1',
          build: 'tsc',
        },
        dependencies: { express: '5' },
      }),
      'package-lock.json': '{}',
      'index.js': '',
    });
    const r = await analyzeProject(dir);
    expect(r.commands.install?.command).toBe('npm ci'); // installs from the lockfile as-is
    expect(r.commands.run?.command).toBe('npm start');
    expect(r.commands.build?.command).toBe('npm run build');
    expect(r.commands.test).toBeUndefined();
    expect(r.frameworks).toContain('Express');
  });

  it('installs from the lockfile without rewriting it, and plainly when there is none', async () => {
    const pkg = JSON.stringify({ scripts: { dev: 'vite' } });
    const install = async (files: Record<string, string>) =>
      (await analyzeProject(fixture({ 'package.json': pkg, ...files }))).commands.install?.command;
    expect(await install({ 'pnpm-lock.yaml': '' })).toBe('pnpm install --frozen-lockfile');
    expect(await install({ 'yarn.lock': '' })).toBe('yarn install --frozen-lockfile');
    expect(await install({ 'yarn.lock': '', '.yarnrc.yml': '' })).toBe('yarn install --immutable');
    expect(await install({ 'bun.lock': '' })).toBe('bun install --frozen-lockfile');
    expect(await install({})).toBe('npm install');
  });

  it('detects Django with pytest via poetry', async () => {
    const dir = fixture({
      'pyproject.toml':
        '[tool.poetry]\nname="x"\n[tool.poetry.dependencies]\ndjango = "^5"\npytest = "^8"\nruff = "*"\n',
      'poetry.lock': '',
      'manage.py': '',
      'app/models.py': '',
      'tests/test_models.py': '',
    });
    const r = await analyzeProject(dir);
    expect(r.packageManagers).toEqual(['poetry']);
    expect(r.frameworks).toEqual(expect.arrayContaining(['Django', 'pytest']));
    expect(r.commands.install?.command).toBe('poetry install');
    expect(r.commands.run?.command).toBe('poetry run python manage.py runserver');
    expect(r.commands.test?.command).toBe('poetry run python manage.py test');
    expect(r.commands.lint?.command).toBe('poetry run ruff check .');
  });

  it('detects Go and Makefile fallbacks', async () => {
    const dir = fixture({
      'go.mod': 'module x\nrequire github.com/gin-gonic/gin v1.10.0\n',
      'main.go': 'package main',
      Makefile: 'lint:\n\tgolangci-lint run\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Gin');
    expect(r.commands.run?.command).toBe('go run .');
    expect(r.commands.test?.command).toBe('go test ./...');
    expect(r.commands.lint?.command).toBe('go vet ./...'); // first detection wins over Makefile
  });

  it('reports an empty folder and git details with a redacted remote', async () => {
    const empty = fixture({});
    const r0 = await analyzeProject(empty);
    expect(r0.stats.files).toBe(0);
    expect(r0.notes.join(' ')).toMatch(/empty/);
    expect(r0.git.isRepo).toBe(false);

    const repo = fixture({ 'a.py': 'print(1)', 'requirements.txt': 'flask\n' });
    execFileSync('git', ['init', '-q', '-b', 'trunk'], { cwd: repo });
    const remoteWithCreds = 'https://user:ghp_secret@github.com/o/r.git'; // gforge:allow — fake fixture (tests redaction)
    execFileSync('git', ['remote', 'add', 'origin', remoteWithCreds], { cwd: repo });
    execFileSync('git', [...GIT_ID, 'add', '-A'], { cwd: repo });
    execFileSync('git', [...GIT_ID, 'commit', '-qm', 'first'], { cwd: repo });
    const r = await analyzeProject(repo);
    expect(r.git).toMatchObject({
      isRepo: true,
      branch: 'trunk',
      remote: 'https://github.com/o/r.git',
      dirty: false,
    });
    expect(r.git.lastCommit?.message).toBe('first');
    expect(r.commands.run?.command).toBe('flask run --debug');
  });
});

describe('emptiness', () => {
  it('treats a folder holding only git housekeeping files as empty', async () => {
    const dir = fixture({ '.gitignore': '.env\n' });
    const r = await analyzeProject(dir);
    expect(r.notes.join(' ')).toMatch(/folder is empty/);
    expect(r.notes.join(' ')).not.toMatch(/No run command/);
  });
});

/** Minimal-but-regex-matchable `project.pbxproj` text (not a real plist). */
function pbxproj(opts: { sdk?: 'iphoneos' | 'macosx'; productType?: string }): string {
  const sdkLine = opts.sdk ? `				SDKROOT = ${opts.sdk};\n` : '';
  const productTypeLine = opts.productType ? `			productType = "${opts.productType}";\n` : '';
  return (
    `// !$*UTF8*$!\n{\n\tobjects = {\n` +
    `\t\tABC1 /* Target */ = {\n\t\t\tisa = PBXNativeTarget;\n${productTypeLine}\t\t};\n` +
    `\t\tDEF2 /* Debug */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n${sdkLine}\t\t\t};\n\t\t};\n` +
    `\t};\n}\n`
  );
}

describe('mobile project detection', () => {
  it('detects an Android app module via the Android Gradle Plugin, not just build.gradle', async () => {
    const dir = fixture({
      'build.gradle.kts':
        'plugins {\n    id("com.android.application") version "8.2.0" apply false\n}\n',
      'app/build.gradle.kts': 'plugins {\n    id("com.android.application")\n}\n',
      'app/src/main/AndroidManifest.xml': '<manifest package="com.example.app" />',
      gradlew: '#!/bin/sh\nexec gradle "$@"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Android');
    expect(r.frameworks).not.toContain('Spring Boot');
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'Android',
        projectType: 'app',
        targetPlatforms: ['android'],
        targetPlatformsVerified: true,
      },
    ]);
    expect(r.commands.build?.command).toBe('./gradlew assembleDebug');
    expect(r.commands.test?.command).toBe('./gradlew testDebugUnitTest');
    expect(r.commands.run).toBeUndefined();
    expect(r.commands.install).toBeUndefined();
  });

  it('detects an Android library module separately from an app module', async () => {
    const dir = fixture({
      'build.gradle.kts': 'plugins {\n    id("com.android.library")\n}\n',
      gradlew: '#!/bin/sh\nexec gradle "$@"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Android');
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Android',
      projectType: 'library',
    });
    expect(r.commands.build?.command).toBe('./gradlew assembleDebug');
  });

  it('preserves generic Spring Boot/Gradle detection for a non-Android Gradle project', async () => {
    const dir = fixture({
      'build.gradle.kts':
        'plugins {\n    id("org.springframework.boot") version "3.2.0"\n}\ndependencies {\n    implementation("org.springframework.boot:spring-boot-starter-web")\n}\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Spring Boot');
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
    expect(r.commands.run?.command).toBe('gradle bootRun');
    expect(r.commands.build?.command).toBe('gradle build');
  });

  it('preserves generic Gradle detection (no Spring, no Android)', async () => {
    const dir = fixture({
      'build.gradle':
        'dependencies {\n    implementation("com.google.guava:guava:32.0.0-jre")\n}\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Spring Boot');
    expect(r.frameworks).not.toContain('Android');
    expect(r.commands.run?.command).toBe('gradle run');
    expect(r.commands.build?.command).toBe('gradle build');
    expect(r.commands.test?.command).toBe('gradle test');
  });

  it('detects an iOS app with CocoaPods', async () => {
    const dir = fixture({
      'MyApp.xcodeproj/project.pbxproj': pbxproj({
        sdk: 'iphoneos',
        productType: 'com.apple.product-type.application',
      }),
      Podfile: "platform :ios, '15.0'\n",
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('iOS (Xcode)');
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'iOS (Xcode)',
        projectType: 'app',
        targetPlatforms: ['ios'],
        targetPlatformsVerified: true,
      },
    ]);
    expect(r.commands.install?.command).toBe('pod install');
    expect(r.commands.build).toBeUndefined();
    expect(r.commands.run).toBeUndefined();
  });

  it('does not classify a macOS-only Xcode project as iOS, and flags an unresolvable workspace reference', async () => {
    const dir = fixture({
      'MyMacApp.xcodeproj/project.pbxproj': pbxproj({
        sdk: 'macosx',
        productType: 'com.apple.product-type.application',
      }),
      'Workspace.xcworkspace/contents.xcworkspacedata':
        '<?xml version="1.0" encoding="UTF-8"?>\n<Workspace version = "1.0">\n   <FileRef location = "group:Missing.xcodeproj"> </FileRef>\n</Workspace>\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('iOS (Xcode)');
    expect(r.mobileProjects).toBeUndefined();
    expect(r.notes.join(' ')).toMatch(/could not confirm an iOS target/);
  });

  it('distinguishes an iOS framework/library target from an app', async () => {
    const dir = fixture({
      'Framework.xcodeproj/project.pbxproj': pbxproj({
        sdk: 'iphoneos',
        productType: 'com.apple.product-type.framework',
      }),
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('iOS (Xcode)');
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'iOS (Xcode)',
      projectType: 'library',
    });
  });

  it('detects a Swift Package as a library, not an iOS app', async () => {
    const dir = fixture({
      'Package.swift':
        '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(\n    name: "Foo",\n    platforms: [.iOS(.v15)],\n    products: [.library(name: "Foo", targets: ["Foo"])]\n)\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Swift Package');
    expect(r.frameworks).not.toContain('iOS (Xcode)');
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'Swift Package',
        projectType: 'library',
        targetPlatforms: ['ios'],
        targetPlatformsVerified: true,
      },
    ]);
    expect(r.commands.test?.command).toBe('swift test');
  });

  it('detects a Flutter app targeting both iOS and Android, without inventing a build command', async () => {
    const dir = fixture({
      'pubspec.yaml': 'name: myapp\nflutter:\n  uses-material-design: true\n',
      'lib/main.dart': 'void main() {}',
      'ios/Runner.xcodeproj/project.pbxproj': pbxproj({ sdk: 'iphoneos' }),
      'android/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toEqual(['Flutter']);
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'Flutter',
        projectType: 'app',
        targetPlatforms: ['ios', 'android'],
        targetPlatformsVerified: true,
      },
    ]);
    expect(r.commands.install?.command).toBe('flutter pub get');
    expect(r.commands.test?.command).toBe('flutter test');
    // Defaults to the web-server device (dev's Flutter-web-preview integration) so the
    // Preview tab works with zero devices configured; a picked device retargets this
    // via run-service.ts's withDevice(), which only ever rewrites the '-d' flag.
    expect(r.commands.run?.command).toBe(FLUTTER_WEB_RUN);
    expect(r.commands.build).toBeUndefined();
  });

  it("defaults a Flutter app's run command to the web-server device, never a bare 'flutter run'", async () => {
    const dir = fixture({
      'pubspec.yaml': 'name: myapp\nflutter:\n  uses-material-design: true\n',
      'lib/main.dart': 'void main() {}',
      'android/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Flutter',
      projectType: 'app',
    });
    expect(r.commands.run?.command).toBe(FLUTTER_WEB_RUN);
  });

  it('does not make a Flutter package (library, no entrypoint) runnable — no web-server default either', async () => {
    const dir = fixture({
      'pubspec.yaml': 'name: mypkg\nflutter:\n  plugin:\n    platforms:\n',
      'lib/foo.dart': 'class Foo {}',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Flutter',
      projectType: 'library',
    });
    expect(r.commands.run).toBeUndefined();
  });

  it('sets a Flutter build command only when exactly one platform is present', async () => {
    const dir = fixture({
      'pubspec.yaml': 'name: myapp\nflutter:\n  uses-material-design: true\n',
      'lib/main.dart': 'void main() {}',
      'android/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]?.targetPlatforms).toEqual(['android']);
    expect(r.commands.build?.command).toBe('flutter build apk');
  });

  it('treats a Flutter project with no entrypoint as a package, not an app', async () => {
    const dir = fixture({
      'pubspec.yaml': 'name: mypkg\nflutter:\n  plugin:\n    platforms:\n',
      'lib/foo.dart': 'class Foo {}',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Flutter',
      projectType: 'library',
    });
    expect(r.commands.run).toBeUndefined();
    expect(r.commands.install?.command).toBe('flutter pub get');
  });

  it('detects a bare React Native app without inventing native build commands', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        dependencies: { 'react-native': '0.74.0' },
        scripts: { start: 'react-native start' },
      }),
      'package-lock.json': '{}',
      'ios/MyApp.xcodeproj/project.pbxproj': pbxproj({ sdk: 'iphoneos' }),
      'android/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('React Native');
    expect(r.frameworks).not.toContain('iOS (Xcode)');
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'React Native',
        projectType: 'app',
        targetPlatforms: ['ios', 'android'],
        targetPlatformsVerified: true,
      },
    ]);
    expect(r.commands.run?.command).toBe('npm start');
    expect(r.commands.build).toBeUndefined();
  });

  it("marks a managed Expo app's default platform support as unverified", async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        dependencies: { expo: '~50.0.0', 'react-native': '0.74.0' },
        scripts: { start: 'expo start' },
      }),
      'package-lock.json': '{}',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Expo');
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'Expo',
        projectType: 'app',
        targetPlatforms: ['ios', 'android'],
        targetPlatformsVerified: false,
        nativeFolders: { ios: false, android: false },
      },
    ]);
    expect(r.commands.run?.command).toBe('npm start');
  });

  it('reports no native folders for a managed Expo app even when app.json lists platforms', async () => {
    // app.json explicitly listing platforms makes `targetPlatformsVerified` true — the same
    // as a prebuilt app — so `nativeFolders` is what actually distinguishes the two.
    const dir = fixture({
      'package.json': JSON.stringify({
        dependencies: { expo: '~50.0.0', 'react-native': '0.74.0' },
        scripts: { start: 'expo start' },
      }),
      'package-lock.json': '{}',
      'app.json': JSON.stringify({ expo: { platforms: ['ios', 'android'] } }),
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'Expo',
        projectType: 'app',
        targetPlatforms: ['ios', 'android'],
        targetPlatformsVerified: true,
        nativeFolders: { ios: false, android: false },
      },
    ]);
  });

  it('reports native folders for a prebuilt Expo app', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        dependencies: { expo: '~50.0.0', 'react-native': '0.74.0', 'expo-dev-client': '~4.0.0' },
        scripts: { start: 'expo start --dev-client' },
      }),
      'package-lock.json': '{}',
      'ios/MyApp.xcodeproj/project.pbxproj': pbxproj({ sdk: 'iphoneos' }),
      'android/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'Expo',
        projectType: 'app',
        targetPlatforms: ['ios', 'android'],
        targetPlatformsVerified: true,
        nativeFolders: { ios: true, android: true },
      },
    ]);
  });

  it('reports a partially prebuilt Expo app (android/ only) accurately', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        dependencies: { expo: '~50.0.0', 'react-native': '0.74.0' },
        scripts: { start: 'expo start' },
      }),
      'package-lock.json': '{}',
      'android/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects).toEqual([
      {
        path: '.',
        framework: 'Expo',
        projectType: 'app',
        targetPlatforms: ['android'],
        targetPlatformsVerified: true,
        nativeFolders: { ios: false, android: true },
      },
    ]);
  });

  it('detects a nested Flutter app in a non-JS monorepo without touching the root commands', async () => {
    const dir = fixture({
      'go.mod': 'module api\n',
      'main.go': 'package main',
      'mobile/pubspec.yaml': 'name: mobile\nflutter:\n  uses-material-design: true\n',
      'mobile/lib/main.dart': 'void main() {}',
    });
    const r = await analyzeProject(dir);
    expect(r.commands.run?.command).toBe('go run .');
    expect(r.mobileProjects).toEqual([
      {
        path: 'mobile',
        framework: 'Flutter',
        projectType: 'app',
        targetPlatforms: [],
        targetPlatformsVerified: false,
      },
    ]);
  });

  it('detects a nested React Native app in a pnpm workspace without touching the root commands', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({ packageManager: 'pnpm@10.0.0' }),
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n',
      'pnpm-lock.yaml': '',
      'apps/web/package.json': JSON.stringify({ dependencies: { next: '16' } }),
      'apps/mobile/package.json': JSON.stringify({ dependencies: { 'react-native': '0.74.0' } }),
      'apps/mobile/ios/MobileApp.xcodeproj/project.pbxproj': pbxproj({ sdk: 'iphoneos' }),
      'apps/mobile/android/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toEqual(expect.arrayContaining(['Next.js', 'React Native']));
    expect(r.mobileProjects).toEqual([
      {
        path: 'apps/mobile',
        framework: 'React Native',
        projectType: 'app',
        targetPlatforms: ['ios', 'android'],
        targetPlatformsVerified: true,
      },
    ]);
    expect(r.commands.run).toBeUndefined();
  });

  it('reports two independent sibling mobile apps separately when there is no root manifest', async () => {
    const dir = fixture({
      'README.md': '# apps',
      'apps/ios-app/MyApp.xcodeproj/project.pbxproj': pbxproj({
        sdk: 'iphoneos',
        productType: 'com.apple.product-type.application',
      }),
      'apps/android-app/app/build.gradle': 'apply plugin: "com.android.application"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects).toHaveLength(2);
    expect(r.mobileProjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'apps/ios-app',
          framework: 'iOS (Xcode)',
          projectType: 'app',
        }),
        expect.objectContaining({
          path: 'apps/android-app',
          framework: 'Android',
          projectType: 'app',
        }),
      ]),
    );
  });

  it('ignores SwiftPM build caches and Carthage checkouts', async () => {
    const dir = fixture({
      '.build/checkouts/SomeDep/Package.swift':
        '// swift-tools-version:5.9\nlet package = Package(name: "SomeDep", platforms: [.iOS(.v15)])\n',
      'Carthage/Checkouts/Foo/Foo.xcodeproj/project.pbxproj': pbxproj({ sdk: 'iphoneos' }),
      'README.md': '# app',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Swift Package');
    expect(r.frameworks).not.toContain('iOS (Xcode)');
    expect(r.mobileProjects).toBeUndefined();
  });

  it('classifies a React Native package as a library when react-native is a peer dependency only', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        name: 'react-native-foo',
        main: 'lib/commonjs/index.js',
        module: 'lib/module/index.js',
        peerDependencies: { 'react-native': '>=0.70.0' },
        devDependencies: { 'react-native': '0.74.0' },
      }),
      'package-lock.json': '{}',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('React Native');
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'React Native',
      projectType: 'library',
    });
  });

  it('classifies a React Native package as unknown without app or peer-dependency evidence', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({ devDependencies: { 'react-native': '0.74.0' } }),
      'package-lock.json': '{}',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]).toMatchObject({ path: '.', projectType: 'unknown' });
  });

  it('marks a root Flutter project with no native platform folders as unverified', async () => {
    const dir = fixture({
      'pubspec.yaml': 'name: mypkg\nflutter:\n  uses-material-design: true\n',
      'lib/main.dart': 'void main() {}',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]).toMatchObject({
      targetPlatforms: [],
      targetPlatformsVerified: false,
    });
  });

  it('does not classify a root Gradle project as Android from a Kotlin DSL "apply false" declaration alone', async () => {
    const dir = fixture({
      'build.gradle.kts':
        'plugins {\n    id("com.android.application") version "8.2.0" apply false\n}\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
    expect(r.commands.run?.command).toBe('gradle run');
  });

  it('does not classify a root Gradle project as Android from a Groovy DSL "apply false" declaration alone', async () => {
    const dir = fixture({
      'build.gradle':
        "plugins {\n    id 'com.android.application' version '8.2.0' apply false\n}\n",
      gradlew: '#!/bin/sh\nexec gradle "$@"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
    expect(r.commands.run?.command).toBe('./gradlew run');
  });

  it('does not classify Android from a plugin id mentioned only in a comment', async () => {
    const dir = fixture({
      'build.gradle.kts': '// id("com.android.application") - removed, no longer used\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.frameworks).not.toContain('Spring Boot');
    expect(r.mobileProjects).toBeUndefined();
  });

  it('detects a root-level Android app declared with the legacy Groovy "apply plugin" syntax', async () => {
    const dir = fixture({
      'build.gradle': "apply plugin: 'com.android.application'\n",
      gradlew: '#!/bin/sh\nexec gradle "$@"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Android');
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Android',
      projectType: 'app',
    });
    expect(r.commands.build?.command).toBe('./gradlew assembleDebug');
  });

  it('detects an Android app applied via a version-catalog alias, ignoring the root "apply false" declaration', async () => {
    const dir = fixture({
      'gradle/libs.versions.toml':
        '[versions]\nagp = "8.2.0"\n\n[plugins]\nandroid-application = { id = "com.android.application", version.ref = "agp" }\n',
      'build.gradle.kts': 'plugins {\n    alias(libs.plugins.android.application) apply false\n}\n',
      'app/build.gradle.kts': 'plugins {\n    alias(libs.plugins.android.application)\n}\n',
      'app/src/main/AndroidManifest.xml': '<manifest package="com.example.app" />',
      gradlew: '#!/bin/sh\nexec gradle "$@"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Android');
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Android',
      projectType: 'app',
    });
    expect(r.commands.build?.command).toBe('./gradlew assembleDebug');
  });

  it('detects an Android library applied via a version-catalog alias', async () => {
    const dir = fixture({
      'gradle/libs.versions.toml':
        '[versions]\nagp = "8.2.0"\n\n[plugins]\nandroid-library = { id = "com.android.library", version.ref = "agp" }\n',
      'build.gradle.kts': 'plugins {\n    alias(libs.plugins.android.library)\n}\n',
      gradlew: '#!/bin/sh\nexec gradle "$@"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Android');
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Android',
      projectType: 'library',
    });
  });

  it('does not classify a root version-catalog alias with "apply false" alone as Android', async () => {
    const dir = fixture({
      'gradle/libs.versions.toml':
        '[versions]\nagp = "8.2.0"\n\n[plugins]\nandroid-application = { id = "com.android.application", version.ref = "agp" }\n',
      'build.gradle.kts': 'plugins {\n    alias(libs.plugins.android.application) apply false\n}\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
  });

  it('does not classify Android from a plugin id referenced outside any plugins block', async () => {
    const dir = fixture({
      'build.gradle.kts':
        'plugins {\n    id("java-library")\n}\n\ntasks.register("checkAndroid") {\n    doLast {\n        if (project.plugins.hasPlugin("com.android.application")) {\n            println("found")\n        }\n    }\n}\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
  });

  it("resolves a nested Android project's version-catalog alias from its own catalog, not the repository root's", async () => {
    const dir = fixture({
      'README.md': '# apps',
      'apps/android-app/gradle/libs.versions.toml':
        '[versions]\nagp = "8.2.0"\n\n[plugins]\nandroid-application = { id = "com.android.application", version.ref = "agp" }\n',
      'apps/android-app/app/build.gradle.kts':
        'plugins {\n    alias(libs.plugins.android.application)\n}\n',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: 'apps/android-app',
      framework: 'Android',
      projectType: 'app',
    });
  });

  it('does not classify Android from a legacy "apply plugin" string logged inside an unrelated task', async () => {
    const dir = fixture({
      'build.gradle':
        'tasks.register("printExample") {\n    doLast {\n        println("Example: apply plugin: \'com.android.application\'")\n    }\n}\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
  });

  it('does not classify Android from a legacy "apply plugin" declaration inside a triple-double-quoted string', async () => {
    const dir = fixture({
      'build.gradle': 'def example = """\napply plugin: \'com.android.application\'\n"""\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
  });

  it('does not classify Android from a legacy "apply plugin" declaration inside a triple-single-quoted string', async () => {
    const dir = fixture({
      'build.gradle': "def example = '''\napply plugin: 'com.android.application'\n'''\n",
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).not.toContain('Android');
    expect(r.mobileProjects).toBeUndefined();
  });

  it('still detects a genuine standalone legacy "apply plugin" declaration alongside an unrelated triple-quoted string', async () => {
    const dir = fixture({
      'build.gradle':
        'def notes = """\nsome multi-line\ndocumentation text\n"""\napply plugin: \'com.android.application\'\n',
      gradlew: '#!/bin/sh\nexec gradle "$@"\n',
    });
    const r = await analyzeProject(dir);
    expect(r.frameworks).toContain('Android');
    expect(r.mobileProjects?.[0]).toMatchObject({
      path: '.',
      framework: 'Android',
      projectType: 'app',
    });
  });
});

describe('unsupported mobile project detection', () => {
  it('detects a real Cordova project via config.xml and cordova dependencies', async () => {
    const dir = fixture({
      'config.xml':
        '<?xml version="1.0" encoding="UTF-8"?><widget id="com.example.app" version="1.0.0"></widget>',
      'package.json': JSON.stringify({
        dependencies: { cordova: '^11.0.0', 'cordova-android': '^12.0.0' },
      }),
      'www/index.html': '<html></html>',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects).toBeUndefined();
    expect(r.unsupportedMobileProjects).toEqual([
      {
        path: '.',
        framework: 'Cordova',
        evidence: expect.arrayContaining(['config.xml', 'cordova', 'cordova-android']),
      },
    ]);
  });

  it('detects a real Ionic project via @ionic/* and capacitor.config + @capacitor/* dependencies', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        dependencies: {
          '@ionic/angular': '^7.0.0',
          '@capacitor/core': '^5.0.0',
          '@capacitor/android': '^5.0.0',
        },
      }),
      'capacitor.config.ts': 'export default { appId: "com.example.app" };',
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects).toBeUndefined();
    expect(r.unsupportedMobileProjects).toEqual([
      {
        path: '.',
        framework: 'Ionic',
        evidence: expect.arrayContaining([
          '@ionic/angular',
          '@capacitor/core',
          '@capacitor/android',
          'capacitor.config',
        ]),
      },
    ]);
  });

  it('detects a nested Ionic workspace package separately from the root', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        packageManager: 'pnpm@10.0.0',
        workspaces: ['apps/*'],
        dependencies: { next: '16' },
      }),
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n',
      'pnpm-lock.yaml': '',
      'apps/web/package.json': JSON.stringify({ dependencies: { next: '16' } }),
      'apps/mobile-app/package.json': JSON.stringify({
        dependencies: { '@ionic/react': '^7.0.0' },
      }),
    });
    const r = await analyzeProject(dir);
    expect(r.unsupportedMobileProjects).toEqual([
      {
        path: 'apps/mobile-app',
        framework: 'Ionic',
        evidence: expect.arrayContaining(['@ionic/react']),
      },
    ]);
  });

  it('does not flag an ordinary React/Vite web project', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({
        dependencies: { react: '19', 'react-dom': '19' },
        devDependencies: { vite: '6' },
      }),
      'src/main.tsx': 'export {}',
    });
    const r = await analyzeProject(dir);
    expect(r.unsupportedMobileProjects).toBeUndefined();
  });

  it('does not flag a single ambiguous signal alone: a bare @capacitor dependency without capacitor.config, or the config file without any capacitor dependency', async () => {
    const depOnly = await analyzeProject(
      fixture({
        'package.json': JSON.stringify({ dependencies: { '@capacitor/core': '^5.0.0' } }),
      }),
    );
    expect(depOnly.unsupportedMobileProjects).toBeUndefined();

    const configOnly = await analyzeProject(
      fixture({
        'package.json': JSON.stringify({ dependencies: { react: '19' } }),
        'capacitor.config.ts': 'export default {};',
      }),
    );
    expect(configOnly.unsupportedMobileProjects).toBeUndefined();
  });

  it('leaves existing supported React Native/Expo detection unaffected', async () => {
    const dir = fixture({
      'package.json': JSON.stringify({ dependencies: { 'react-native': '0.74.0' } }),
    });
    const r = await analyzeProject(dir);
    expect(r.mobileProjects?.[0]).toMatchObject({ path: '.', framework: 'React Native' });
    expect(r.unsupportedMobileProjects).toBeUndefined();
  });
});
