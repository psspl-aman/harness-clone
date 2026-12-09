import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cocoaPodsStale,
  dartPackagesStale,
  installEcosystems,
  needsInstall,
} from '../src/services/dependency-check';
import { tempDir } from './helpers';

const dirs: string[] = [];
const makeDir = (prefix = 'af-depcheck-') => {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
};

const age = (path: string, secondsAgo: number) => {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, t, t);
};

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('Item 5 — command-aware Flutter & CocoaPods dependency staleness detection', () => {
  it('preserves 2-arg backward compatibility for needsInstall(root, dirs)', () => {
    const dir = makeDir();
    expect(needsInstall(dir, [])).toBe(false);
    writeFileSync(join(dir, 'package.json'), '{}');
    expect(needsInstall(dir, [])).toBe(true);
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', '.package-lock.json'), '{}');
    age(join(dir, 'package.json'), 60);
    age(join(dir, 'node_modules', '.package-lock.json'), 30);
    expect(needsInstall(dir, [])).toBe(false);
  });

  it('classifies direct and wrapped install commands per ecosystem without false positives', () => {
    expect([...installEcosystems('npm ci')]).toEqual(['node']);
    expect([...installEcosystems('corepack pnpm install')]).toEqual(['node']);
    expect([...installEcosystems('corepack pnpm install --frozen-lockfile')]).toEqual(['node']);
    expect([...installEcosystems('corepack yarn install --immutable')]).toEqual(['node']);
    expect([...installEcosystems('yarn install --immutable')]).toEqual(['node']);
    expect([...installEcosystems('yarn --immutable')]).toEqual(['node']);
    expect([...installEcosystems('yarn')]).toEqual(['node']);
    expect([...installEcosystems('bun install --frozen-lockfile')]).toEqual(['node']);

    expect([...installEcosystems('flutter pub get')]).toEqual(['dart']);
    expect([...installEcosystems('fvm flutter pub get')]).toEqual(['dart']);
    expect([...installEcosystems('dart pub get')]).toEqual(['dart']);

    expect([...installEcosystems('pod install')]).toEqual(['cocoapods']);
    expect([...installEcosystems('bundle exec pod install')]).toEqual(['cocoapods']);
    expect([...installEcosystems('cd ios && pod install')]).toEqual(['cocoapods']);
    expect([...installEcosystems('cd ios && bundle exec pod install')]).toEqual(['cocoapods']);

    expect(
      [...installEcosystems('corepack pnpm install && (cd ios && bundle exec pod install)')].sort(),
    ).toEqual(['cocoapods', 'node']);

    // Non-install commands never trigger installs.
    expect(installEcosystems('yarn test').size).toBe(0);
    expect(installEcosystems('yarn --silent test').size).toBe(0);
    expect(installEcosystems('yarn --cwd web build').size).toBe(0);
    expect(installEcosystems('pnpm build').size).toBe(0);
    expect(installEcosystems('flutter test').size).toBe(0);
    expect([...installEcosystems('pnpm --dir web install && pod install')].sort()).toEqual([
      'cocoapods',
      'node',
    ]);
    expect([...installEcosystems('pnpm --dir "apps/my web" install')]).toEqual(['node']);
    expect([...installEcosystems("pnpm --dir 'apps/my web' install")]).toEqual(['node']);
    expect([...installEcosystems('pnpm --dir apps/my\\ web install')]).toEqual(['node']);
    expect(installEcosystems('yarn --cwd "my app" build').size).toBe(0);
    expect(installEcosystems("yarn --cwd 'my app' test").size).toBe(0);
    expect([...installEcosystems("yarn --cwd 'my app'")]).toEqual(['node']);
    expect(
      [
        ...installEcosystems(
          'pnpm --dir "apps/my web" install && (cd "ios app" && bundle exec pod install)',
        ),
      ].sort(),
    ).toEqual(['cocoapods', 'node']);
  });

  it('handles quoted paths and escaped spaces accurately across ecosystems without triggering false installs', () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'package.json'), '{}');

    expect(needsInstall(dir, [], 'yarn --cwd "my app" build')).toBe(false);
    expect(needsInstall(dir, [], "yarn --cwd 'my app' test")).toBe(false);
    expect(needsInstall(dir, [], 'pnpm --dir "apps/my web" install')).toBe(true);
    expect(needsInstall(dir, [], "pnpm --dir 'apps/my web' install")).toBe(true);
    expect(needsInstall(dir, [], 'pnpm --dir apps/my\\ web install')).toBe(true);

    mkdirSync(join(dir, 'ios', 'Pods'), { recursive: true });
    writeFileSync(join(dir, 'ios', 'Podfile'), 'platform :ios\n');
    writeFileSync(join(dir, 'ios', 'Pods', 'Manifest.lock'), 'PODS:\n');
    age(join(dir, 'ios', 'Podfile'), 60);
    age(join(dir, 'ios', 'Pods', 'Manifest.lock'), 30);
    expect(
      needsInstall(
        dir,
        [],
        'pnpm --dir "apps/my web" install && (cd "ios app" && bundle exec pod install)',
        'darwin',
      ),
    ).toBe(true);

    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', '.modules.yaml'), '{}');
    age(join(dir, 'package.json'), 60);
    age(join(dir, 'node_modules', '.modules.yaml'), 30);
    expect(needsInstall(dir, [], 'pnpm --dir "apps/my web" install')).toBe(false);
    expect(
      needsInstall(
        dir,
        [],
        'pnpm --dir "apps/my web" install && (cd "ios app" && bundle exec pod install)',
        'darwin',
      ),
    ).toBe(false);
  });

  it('does not falsely trigger Node install for recognized non-install PM commands, while handling flag-prefixed installs and custom scripts', () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'package.json'), '{}');

    expect(needsInstall(dir, [], 'yarn test')).toBe(false);
    expect(needsInstall(dir, [], 'yarn --silent test')).toBe(false);
    expect(needsInstall(dir, [], 'yarn --cwd web build')).toBe(false);
    expect(needsInstall(dir, [], 'pnpm build')).toBe(false);

    // Flag-before-install Node command mixed with CocoaPods detects stale Node even if Pods is fresh.
    mkdirSync(join(dir, 'ios', 'Pods'), { recursive: true });
    writeFileSync(join(dir, 'ios', 'Podfile'), 'platform :ios\n');
    writeFileSync(join(dir, 'ios', 'Pods', 'Manifest.lock'), 'PODS:\n');
    age(join(dir, 'ios', 'Podfile'), 60);
    age(join(dir, 'ios', 'Pods', 'Manifest.lock'), 30);
    expect(needsInstall(dir, [], 'pnpm --dir web install && pod install', 'darwin')).toBe(true);

    // Opaque custom scripts preserve the Node fallback.
    expect(needsInstall(dir, [], 'make setup')).toBe(true);

    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', '.modules.yaml'), '{}');
    age(join(dir, 'package.json'), 60);
    age(join(dir, 'node_modules', '.modules.yaml'), 30);
    expect(needsInstall(dir, [], 'pnpm --dir web install && pod install', 'darwin')).toBe(false);
    expect(needsInstall(dir, [], 'make setup')).toBe(false);
  });

  it('checks Dart/Flutter pubspec.yaml and pubspec.lock against .dart_tool/package_config.json', () => {
    const dir = makeDir();
    expect(dartPackagesStale(dir)).toBeNull();

    writeFileSync(join(dir, 'pubspec.yaml'), 'name: app\n');
    expect(dartPackagesStale(dir)).toBe(true);
    expect(needsInstall(dir, [], 'flutter pub get')).toBe(true);
    expect(needsInstall(dir, [], 'fvm flutter pub get')).toBe(true);
    expect(needsInstall(dir, [], 'dart pub get')).toBe(true);
    // Unrelated Node install command does not fire on Dart staleness alone.
    expect(needsInstall(dir, [], 'npm ci')).toBe(false);

    mkdirSync(join(dir, '.dart_tool'), { recursive: true });
    writeFileSync(join(dir, '.dart_tool', 'package_config.json'), '{}');
    age(join(dir, 'pubspec.yaml'), 60);
    age(join(dir, '.dart_tool', 'package_config.json'), 30);
    expect(dartPackagesStale(dir)).toBe(false);
    expect(needsInstall(dir, [], 'flutter pub get')).toBe(false);

    writeFileSync(join(dir, 'pubspec.lock'), '# updated lock');
    expect(dartPackagesStale(dir)).toBe(true);
    expect(needsInstall(dir, [], 'flutter pub get')).toBe(true);
  });

  it('checks CocoaPods in both dir and ios/ subdir on darwin only', () => {
    const dir = makeDir();
    expect(cocoaPodsStale(dir, 'darwin')).toBeNull();

    mkdirSync(join(dir, 'ios'), { recursive: true });
    writeFileSync(join(dir, 'ios', 'Podfile'), 'platform :ios\n');
    expect(cocoaPodsStale(dir, 'darwin')).toBe(true);
    expect(cocoaPodsStale(dir, 'linux')).toBeNull();
    expect(cocoaPodsStale(dir, 'win32')).toBeNull();

    expect(needsInstall(dir, [], 'pod install', 'darwin')).toBe(true);
    expect(needsInstall(dir, [], 'bundle exec pod install', 'darwin')).toBe(true);
    expect(needsInstall(dir, [], 'cd ios && pod install', 'darwin')).toBe(true);
    expect(needsInstall(dir, [], 'pod install', 'linux')).toBe(false);

    // Cross-ecosystem isolation: stale ios/Podfile never triggers `npm install` or `corepack pnpm install`!
    expect(needsInstall(dir, [], 'npm install', 'darwin')).toBe(false);
    expect(needsInstall(dir, [], 'corepack pnpm install', 'darwin')).toBe(false);

    mkdirSync(join(dir, 'ios', 'Pods'), { recursive: true });
    writeFileSync(join(dir, 'ios', 'Pods', 'Manifest.lock'), 'PODS:\n');
    age(join(dir, 'ios', 'Podfile'), 60);
    age(join(dir, 'ios', 'Pods', 'Manifest.lock'), 30);
    expect(cocoaPodsStale(dir, 'darwin')).toBe(false);
    expect(needsInstall(dir, [], 'bundle exec pod install', 'darwin')).toBe(false);

    // Compound command triggers if either Node or CocoaPods is stale, and skips when both are fresh.
    writeFileSync(join(dir, 'package.json'), '{}');
    expect(
      needsInstall(
        dir,
        [],
        'corepack pnpm install && (cd ios && bundle exec pod install)',
        'darwin',
      ),
    ).toBe(true);
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', '.modules.yaml'), '{}');
    age(join(dir, 'package.json'), 60);
    age(join(dir, 'node_modules', '.modules.yaml'), 30);
    expect(
      needsInstall(
        dir,
        [],
        'corepack pnpm install && (cd ios && bundle exec pod install)',
        'darwin',
      ),
    ).toBe(false);
  });
});
