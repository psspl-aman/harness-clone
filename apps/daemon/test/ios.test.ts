import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bootSimulator,
  buildCommandFor,
  buildCommandForPhysicalDevice,
  installAndLaunch,
  installAndLaunchPhysical,
  isKnownPhysicalDevice,
  isKnownSimulator,
  listPhysicalDevices,
  listSimulators,
  locateBuiltApp,
  physicalDevicePreflight,
  physicalSigningConfig,
  resolveBuildPlan,
  resolveSigningIdentifiers,
  screenshot,
} from '../src/services/mobile/ios';
import { tempDir } from './helpers';

const SIMCTL_DEVICES_JSON = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
      {
        udid: 'AAAA1111-0000-0000-0000-000000000000',
        name: 'iPhone 15',
        state: 'Shutdown',
        isAvailable: true,
      },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-10-2': [
      { udid: 'WWWW0000-0000-0000-0000-000000000000', name: 'Apple Watch', state: 'Shutdown' },
    ],
  },
});

// Only runs on a real macOS host with a real toolchain shape — the fake binaries below stand
// in for xcodebuild/xcrun/PlistBuddy so the parsing/resolution logic is tested without a real
// Xcode project, the same technique used for gradlew/adb/aapt2 in android.test.ts.
describe.skipIf(process.platform !== 'darwin')('iOS runner primitives', () => {
  let dir: string;
  const path = process.env.PATH;
  const fakeBin = (binDir: string, name: string, script: string) => {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };

  beforeEach(() => {
    dir = tempDir('af-ios-');
  });
  afterEach(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  describe('resolveBuildPlan', () => {
    it('errors clearly when Xcode isn’t installed', async () => {
      process.env.PATH = '';
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('Xcode command-line tools not found');
    });

    it('prefers a single .xcworkspace over a .xcodeproj (CocoaPods convention)', async () => {
      const bin = join(dir, 'bin');
      mkdirSync(join(dir, 'App.xcodeproj'));
      mkdirSync(join(dir, 'App.xcworkspace'));
      fakeBin(
        bin,
        'xcodebuild',
        `echo '{"workspace":{"name":"App","schemes":["App"],"configurations":["Debug","Release"]}}'`,
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r).toMatchObject({
        ok: true,
        value: { scheme: 'App', configuration: 'Debug', target: { kind: 'workspace' } },
      });
    });

    it('falls back to a single .xcodeproj with no workspace present', async () => {
      const bin = join(dir, 'bin');
      mkdirSync(join(dir, 'App.xcodeproj'));
      fakeBin(
        bin,
        'xcodebuild',
        `echo '{"project":{"name":"App","schemes":["App"],"configurations":["Debug"]}}'`,
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r).toMatchObject({ ok: true, value: { target: { kind: 'project' } } });
    });

    it('errors instead of guessing with several .xcodeproj files and no workspace', async () => {
      mkdirSync(join(dir, 'App.xcodeproj'));
      mkdirSync(join(dir, 'Other.xcodeproj'));
      const bin = join(dir, 'bin');
      fakeBin(bin, 'xcodebuild', 'echo "{}"');
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('Several .xcodeproj files were found');
    });

    it('errors instead of guessing with several schemes', async () => {
      const bin = join(dir, 'bin');
      mkdirSync(join(dir, 'App.xcodeproj'));
      fakeBin(
        bin,
        'xcodebuild',
        `echo '{"project":{"schemes":["App","AppTests"],"configurations":["Debug"]}}'`,
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('Several schemes were found');
    });

    it('errors instead of guessing when there is no Debug configuration', async () => {
      const bin = join(dir, 'bin');
      mkdirSync(join(dir, 'App.xcodeproj'));
      fakeBin(
        bin,
        'xcodebuild',
        `echo '{"project":{"schemes":["App"],"configurations":["Staging","Release"]}}'`,
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain("No 'Debug' configuration was found");
    });

    it('errors when no project or workspace exists at all', async () => {
      const bin = join(dir, 'bin');
      fakeBin(bin, 'xcodebuild', 'echo "{}"');
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('No .xcodeproj or .xcworkspace was found');
    });

    it('requires pod install when Podfile exists without Pods/Manifest.lock or .xcworkspace', async () => {
      const bin = join(dir, 'bin');
      fakeBin(bin, 'xcodebuild', 'echo "{}"');
      process.env.PATH = `${bin}${delimiter}${path}`;
      mkdirSync(join(dir, 'App.xcodeproj'));
      writeFileSync(join(dir, 'Podfile'), 'platform :ios, "15.0"\n');
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('pod install');
    });

    it('reads schemes & Debug configuration from sibling .xcodeproj while building CocoaPods .xcworkspace', async () => {
      const bin = join(dir, 'bin');
      mkdirSync(join(dir, 'App.xcodeproj'));
      mkdirSync(join(dir, 'App.xcworkspace'));
      mkdirSync(join(dir, 'Pods'), { recursive: true });
      writeFileSync(join(dir, 'Podfile'), 'platform :ios, "15.0"\n');
      writeFileSync(join(dir, 'Pods', 'Manifest.lock'), 'PODS:\n');
      // Only return Debug configuration for `-project`, while `-workspace` omits configurations!
      fakeBin(
        bin,
        'xcodebuild',
        [
          'if [ "$3" = "-workspace" ]; then echo \'{"workspace":{"name":"App","schemes":["Pods-App","App"]}}\'; exit 0; fi',
          'echo \'{"project":{"name":"App","schemes":["App"],"configurations":["Debug","Release"]}}\'',
        ].join('\n'),
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r).toMatchObject({
        ok: true,
        value: {
          scheme: 'App',
          configuration: 'Debug',
          target: { kind: 'workspace', file: join(dir, 'App.xcworkspace') },
        },
      });
    });

    it('errors instead of guessing when CocoaPods workspace sibling .xcodeproj exposes multiple non-Pod schemes', async () => {
      const bin = join(dir, 'bin');
      mkdirSync(join(dir, 'App.xcodeproj'));
      mkdirSync(join(dir, 'App.xcworkspace'));
      mkdirSync(join(dir, 'Pods'), { recursive: true });
      writeFileSync(join(dir, 'Podfile'), 'platform :ios, "15.0"\n');
      writeFileSync(join(dir, 'Pods', 'Manifest.lock'), 'PODS:\n');
      fakeBin(
        bin,
        'xcodebuild',
        [
          'if [ "$3" = "-workspace" ]; then echo \'{"workspace":{"name":"App","schemes":["Pods-App","App","App-tvOS"]}}\'; exit 0; fi',
          'echo \'{"project":{"name":"App","schemes":["App","App-tvOS"],"configurations":["Debug","Release"]}}\'',
        ].join('\n'),
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('Several schemes were found');
    });

    it('filters Pods-* schemes directly on a workspace without sibling .xcodeproj and refuses multiple app schemes', async () => {
      const bin = join(dir, 'bin');
      mkdirSync(join(dir, 'App.xcworkspace'));
      mkdirSync(join(dir, 'Pods'), { recursive: true });
      writeFileSync(join(dir, 'Podfile'), 'platform :ios, "15.0"\n');
      writeFileSync(join(dir, 'Pods', 'Manifest.lock'), 'PODS:\n');
      fakeBin(
        bin,
        'xcodebuild',
        `echo '{"workspace":{"name":"App","schemes":["Pods-App","Pods-AppTests","App"],"configurations":["Debug","Release"]}}'`,
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const okPlan = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(okPlan).toMatchObject({
        ok: true,
        value: {
          scheme: 'App',
          configuration: 'Debug',
          target: { kind: 'workspace', file: join(dir, 'App.xcworkspace') },
        },
      });

      fakeBin(
        bin,
        'xcodebuild',
        `echo '{"workspace":{"name":"App","schemes":["Pods-App","App","App-tvOS"],"configurations":["Debug"]}}'`,
      );
      const ambiguousPlan = await resolveBuildPlan(dir, { path: '.' } as never);
      expect(ambiguousPlan.ok).toBe(false);
      expect((ambiguousPlan as { error: string }).error).toContain('Several schemes were found');
    });
  });

  it('builds the xcodebuild command with scheme, Debug config and the simulator destination', async () => {
    const plan = {
      target: { file: '/tmp/App.xcodeproj', kind: 'project' as const },
      scheme: 'App',
      configuration: 'Debug',
      derivedDataPath: '/tmp/dd',
    };
    const built = buildCommandFor(plan, 'AAAA1111-0000-0000-0000-000000000000');
    const cmd = built.command;
    expect(cmd).toContain('-project "/tmp/App.xcodeproj"');
    expect(cmd).toContain('-scheme "App"');
    expect(cmd).toContain('-configuration Debug');
    expect(cmd).toContain(
      '-destination "platform=iOS Simulator,id=AAAA1111-0000-0000-0000-000000000000"',
    );
    expect(cmd).toContain('-derivedDataPath "/tmp/dd"');
    // The real invocation is structured argv, never shell text — a workspace/project path or
    // scheme name containing shell metacharacters can't be interpreted, since no shell runs it.
    expect(built.exec).toEqual({
      command: 'xcodebuild',
      args: [
        '-project',
        '/tmp/App.xcodeproj',
        '-scheme',
        'App',
        '-configuration',
        'Debug',
        '-destination',
        'platform=iOS Simulator,id=AAAA1111-0000-0000-0000-000000000000',
        '-derivedDataPath',
        '/tmp/dd',
        'build',
      ],
    });
  });

  it('never lets a workspace/project path or scheme name reach a shell, even with shell metacharacters', async () => {
    const evil = '$(touch /tmp/pwned)`id`; rm -rf /tmp/x';
    const plan = {
      target: { file: `/tmp/${evil}.xcodeproj`, kind: 'project' as const },
      scheme: evil,
      configuration: 'Debug',
      derivedDataPath: '/tmp/dd',
    };
    const built = buildCommandFor(plan, 'AAAA1111-0000-0000-0000-000000000000');
    // The payload survives untouched as single, literal argv elements — never split, never
    // substituted, because `exec.args` is passed straight to a structured spawn, no shell.
    expect(built.exec.args).toContain(`/tmp/${evil}.xcodeproj`);
    expect(built.exec.args).toContain(evil);
    const physical = buildCommandForPhysicalDevice(plan, '00008150-001660320207801C', {
      developmentTeam: evil,
      bundleIdentifier: evil,
    });
    expect(physical.exec.args).toContain(`/tmp/${evil}.xcodeproj`);
    expect(physical.exec.args).toContain(evil);
    expect(physical.exec.args).toContain(`DEVELOPMENT_TEAM=${evil}`);
    expect(physical.exec.args).toContain(`PRODUCT_BUNDLE_IDENTIFIER=${evil}`);
  });

  describe('listSimulators / isKnownSimulator', () => {
    it('parses real simctl JSON, keeping only iOS (not watchOS) devices', async () => {
      const bin = join(dir, 'bin');
      fakeBin(bin, 'xcrun', `echo '${SIMCTL_DEVICES_JSON.replace(/'/g, "'\\''")}'`);
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await listSimulators();
      expect(r).toEqual({
        ok: true,
        value: [
          {
            udid: 'AAAA1111-0000-0000-0000-000000000000',
            name: 'iPhone 15',
            state: 'Shutdown',
            runtime: 'iOS.18.0',
          },
        ],
      });
      expect(await isKnownSimulator('AAAA1111-0000-0000-0000-000000000000')).toBe(true);
      expect(await isKnownSimulator('not-a-real-udid')).toBe(false);
      // A watchOS udid is never treated as a usable simulator either.
      expect(await isKnownSimulator('WWWW0000-0000-0000-0000-000000000000')).toBe(false);
    });
  });

  describe('locateBuiltApp', () => {
    const plan = (derivedDataPath: string) => ({
      target: { file: 'x', kind: 'project' as const },
      scheme: 'App',
      configuration: 'Debug',
      derivedDataPath,
    });

    // PlistBuddy lives at a fixed system path (/usr/libexec/PlistBuddy) on any macOS with
    // Xcode CLT, so this calls the real tool against a real Info.plist rather than faking it.
    it('finds the built .app and reads its real bundle id via PlistBuddy', async () => {
      const products = join(dir, 'Build', 'Products', 'Debug-iphonesimulator');
      const appPath = join(products, 'App.app');
      mkdirSync(appPath, { recursive: true });
      writeFileSync(
        join(appPath, 'Info.plist'),
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
          '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.app</string></dict></plist>',
      );
      const r = await locateBuiltApp(plan(dir));
      expect(r).toEqual({ ok: true, value: { appPath, bundleId: 'com.example.app' } });
    });

    it('errors instead of guessing with several .app bundles', async () => {
      const products = join(dir, 'Build', 'Products', 'Debug-iphonesimulator');
      mkdirSync(join(products, 'App.app'), { recursive: true });
      mkdirSync(join(products, 'Other.app'), { recursive: true });
      const r = await locateBuiltApp(plan(dir));
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('Several .app bundles were found');
    });

    it('errors when the build products folder has no .app at all', async () => {
      mkdirSync(join(dir, 'Build', 'Products', 'Debug-iphonesimulator'), { recursive: true });
      const r = await locateBuiltApp(plan(dir));
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('no .app was found');
    });

    it('errors when the build products folder itself is missing', async () => {
      const r = await locateBuiltApp(plan(dir));
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('no products folder was found');
    });

    it('rejects non-directory .app artifacts and invalid bundle identifiers', async () => {
      const products = join(dir, 'Build', 'Products', 'Debug-iphonesimulator');
      mkdirSync(products, { recursive: true });
      writeFileSync(join(products, 'Fake.app'), 'not a directory');
      const nonDir = await locateBuiltApp(plan(dir));
      expect(nonDir.ok).toBe(false);
      expect((nonDir as { error: string }).error).toContain('not a .app bundle directory');

      rmSync(join(products, 'Fake.app'));
      const appDir = join(products, 'App.app');
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, 'Info.plist'),
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<plist><dict><key>CFBundleIdentifier</key><string>invalid bundle id with spaces</string></dict></plist>',
      );
      const badBundle = await locateBuiltApp(plan(dir));
      expect(badBundle.ok).toBe(false);
    });

    it('rejects a symlinked .app bundle that resolves outside DerivedData', async () => {
      const derived = join(dir, 'DerivedData');
      const products = join(derived, 'Build', 'Products', 'Debug-iphonesimulator');
      const outside = join(dir, 'outside');
      const realApp = join(outside, 'Evil.app');
      mkdirSync(products, { recursive: true });
      mkdirSync(realApp, { recursive: true });
      symlinkSync(realApp, join(products, 'Evil.app'), 'dir');
      const r = await locateBuiltApp(plan(derived));
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toContain('resolved outside DerivedData');
    });
  });

  describe('installAndLaunch', () => {
    it('refuses an unknown (non-simulator) id before touching simctl at all', async () => {
      const bin = join(dir, 'bin');
      const log = join(dir, 'simctl.log');
      fakeBin(bin, 'xcrun', `echo "$*" >> "${log}"; echo '{"devices":{}}'`);
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await installAndLaunch('/tmp/App.app', 'com.example.app', 'not-a-real-udid');
      expect(r).toMatchObject({ error: expect.stringContaining('not a known simulator') });
    });

    it('bootSimulator validates UDID, skips already-booted or booting sims, handles boot races, and boots shutdown sims', async () => {
      const bin = join(dir, 'bin');
      const log = join(dir, 'simctl-boot.log');
      const sims = JSON.stringify({
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
            { udid: 'SHUT-1', name: 'iPhone 15', state: 'Shutdown' },
            { udid: 'BOOTING-1', name: 'iPhone 15 Pro', state: 'Booting' },
            { udid: 'BOOT-1', name: 'iPhone 16', state: 'Booted' },
          ],
        },
      });
      fakeBin(
        bin,
        'xcrun',
        [
          `if [ "$2" = "list" ]; then echo '${sims}'; exit 0; fi`,
          `echo "$*" >> "${log}"`,
        ].join('\n'),
      );
      process.env.PATH = `${bin}${delimiter}${path}`;

      expect((await bootSimulator('UNKNOWN')).ok).toBe(false);
      expect(await bootSimulator('BOOT-1')).toEqual({
        ok: true,
        value: { booted: true, alreadyBooted: true },
      });
      expect(await bootSimulator('BOOTING-1')).toEqual({
        ok: true,
        value: { booted: true, alreadyBooted: true },
      });
      expect(await bootSimulator('SHUT-1')).toEqual({
        ok: true,
        value: { booted: true, alreadyBooted: false },
      });
      expect(readFileSync(log, 'utf8').trim()).toBe('simctl boot SHUT-1');

      // Concurrent boot race reported by simctl boot error message
      const simsWithRace = JSON.stringify({
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
            { udid: 'RACE-1', name: 'iPhone SE', state: 'Shutdown' },
          ],
        },
      });
      fakeBin(
        bin,
        'xcrun',
        [
          `if [ "$2" = "list" ]; then echo '${simsWithRace}'; exit 0; fi`,
          'echo "Unable to boot device in current state: Booting" >&2; exit 149',
        ].join('\n'),
      );
      expect(await bootSimulator('RACE-1')).toEqual({
        ok: true,
        value: { booted: true, alreadyBooted: true },
      });
    });

    it('boots a shutdown simulator, then installs and launches, in that order', async () => {
      const bin = join(dir, 'bin');
      const log = join(dir, 'simctl.log');
      fakeBin(
        bin,
        'xcrun',
        [
          `if [ "$2" = "list" ]; then echo '${SIMCTL_DEVICES_JSON.replace(/'/g, "'\\''")}'; exit 0; fi`,
          `echo "$*" >> "${log}"`,
        ].join('\n'),
      );
      process.env.PATH = `${bin}${delimiter}${path}`;
      const r = await installAndLaunch(
        '/tmp/App.app',
        'com.example.app',
        'AAAA1111-0000-0000-0000-000000000000',
      );
      expect(r).toEqual({ ok: true });
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      expect(calls[0]).toContain('boot AAAA1111-0000-0000-0000-000000000000');
      expect(calls[1]).toContain('install AAAA1111-0000-0000-0000-000000000000 /tmp/App.app');
      expect(calls[2]).toContain('launch AAAA1111-0000-0000-0000-000000000000 com.example.app');
    });
  });

  it('screenshot errors clearly when simctl itself fails', async () => {
    const bin = join(dir, 'bin');
    fakeBin(bin, 'xcrun', 'echo "No devices are booted." >&2; exit 1');
    process.env.PATH = `${bin}${delimiter}${path}`;
    const r = await screenshot('AAAA1111-0000-0000-0000-000000000000');
    expect(r.ok).toBe(false);
  });

  describe('physical iOS devices (devicectl)', () => {
    const PHYSICAL_ID = 'A2C505EE-3C35-5C90-BF2B-DC7396326EBF';
    const PHYSICAL_UDID = '00008150-001660320207801C';

    const devicectlListJson = (
      opts: {
        connected?: boolean;
        paired?: boolean;
        devMode?: boolean;
      } = {},
    ) =>
      JSON.stringify({
        result: {
          devices: [
            {
              identifier: PHYSICAL_ID,
              hardwareProperties: {
                platform: 'iOS',
                udid: PHYSICAL_UDID,
                marketingName: 'iPhone 17 Pro',
              },
              deviceProperties: {
                name: 'iPhone 17 Pro',
                osVersionNumber: '26.4',
                developerModeStatus: opts.devMode === false ? 'disabled' : 'enabled',
              },
              connectionProperties: {
                pairingState: opts.paired === false ? 'unpaired' : 'paired',
                tunnelState: opts.connected === false ? 'disconnected' : 'connected',
              },
            },
            // A paired Apple Watch in the same `devicectl list devices` output — never iOS,
            // never treated as a candidate physical device.
            {
              identifier: 'WATCH000-0000-0000-0000-000000000000',
              hardwareProperties: {
                platform: 'watchOS',
                udid: '00008301-000000000000000',
                marketingName: 'Apple Watch',
              },
              deviceProperties: { name: 'Watch', developerModeStatus: 'enabled' },
              connectionProperties: { pairingState: 'paired', tunnelState: 'unavailable' },
            },
          ],
        },
      });

    /** A fake `xcrun` dispatching on its first real argument — `simctl` or `devicectl` — since
     *  both tools are invoked through the same `xcrun` binary. `-j <path>` calls (devicectl's
     *  only supported scripting interface) write their JSON to that last argument. */
    const fakeXcrun = (
      binDir: string,
      opts: {
        list?: string;
        lockState?: string;
        installExit?: number;
        launchExit?: number;
        log?: string;
      },
    ) => {
      const log = opts.log;
      fakeBin(
        binDir,
        'xcrun',
        [
          'last=""',
          'for a; do last="$a"; done',
          log ? `echo "$*" >> "${log}"` : '',
          'if [ "$1" = "devicectl" ] && [ "$2" = "list" ] && [ "$3" = "devices" ]; then',
          `  echo '${(opts.list ?? devicectlListJson()).replace(/'/g, "'\\''")}' > "$last"; exit 0`,
          'fi',
          'if [ "$1" = "devicectl" ] && [ "$2" = "device" ] && [ "$3" = "info" ] && [ "$4" = "lockState" ]; then',
          `  echo '${(opts.lockState ?? JSON.stringify({ result: { passcodeRequired: false, unlockedSinceBoot: true } })).replace(/'/g, "'\\''")}' > "$last"; exit 0`,
          'fi',
          'if [ "$1" = "devicectl" ] && [ "$2" = "device" ] && [ "$3" = "install" ]; then',
          `  exit ${opts.installExit ?? 0}`,
          'fi',
          'if [ "$1" = "devicectl" ] && [ "$2" = "device" ] && [ "$3" = "process" ] && [ "$4" = "launch" ]; then',
          `  exit ${opts.launchExit ?? 0}`,
          'fi',
          'exit 0',
        ].join('\n'),
      );
    };

    describe('listPhysicalDevices / isKnownPhysicalDevice', () => {
      it('parses real devicectl JSON, keeping only iOS (not watchOS) devices', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, {});
        process.env.PATH = `${bin}${delimiter}${path}`;
        const r = await listPhysicalDevices();
        expect(r).toEqual({
          ok: true,
          value: [
            {
              identifier: PHYSICAL_ID,
              udid: PHYSICAL_UDID,
              name: 'iPhone 17 Pro',
              osVersion: '26.4',
              connected: true,
              paired: true,
              developerModeEnabled: true,
            },
          ],
        });
        expect(await isKnownPhysicalDevice(PHYSICAL_ID)).toBe(true);
        expect(await isKnownPhysicalDevice('not-a-real-id')).toBe(false);
        // A watchOS identifier is never treated as a usable physical device either.
        expect(await isKnownPhysicalDevice('WATCH000-0000-0000-0000-000000000000')).toBe(false);
      });

      it('never overlaps with isKnownSimulator — a physical id is not a known simulator', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, {});
        process.env.PATH = `${bin}${delimiter}${path}`;
        expect(await isKnownSimulator(PHYSICAL_ID)).toBe(false);
      });
    });

    describe('physicalDevicePreflight', () => {
      it('passes when paired, connected, Developer Mode enabled and unlocked', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, {});
        process.env.PATH = `${bin}${delimiter}${path}`;
        expect(await physicalDevicePreflight(PHYSICAL_ID)).toBeNull();
      });

      it('reports an unknown device id without guessing', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, {});
        process.env.PATH = `${bin}${delimiter}${path}`;
        expect(await physicalDevicePreflight('not-a-real-id')).toContain('not a known, paired');
      });

      it('reports an unpaired device', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, { list: devicectlListJson({ paired: false }) });
        process.env.PATH = `${bin}${delimiter}${path}`;
        expect(await physicalDevicePreflight(PHYSICAL_ID)).toContain('isn’t paired');
      });

      it('reports a disconnected device', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, { list: devicectlListJson({ connected: false }) });
        process.env.PATH = `${bin}${delimiter}${path}`;
        expect(await physicalDevicePreflight(PHYSICAL_ID)).toContain('isn’t currently connected');
      });

      it('reports Developer Mode disabled', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, { list: devicectlListJson({ devMode: false }) });
        process.env.PATH = `${bin}${delimiter}${path}`;
        expect(await physicalDevicePreflight(PHYSICAL_ID)).toContain('Developer Mode');
      });

      it('reports a locked device', async () => {
        const bin = join(dir, 'bin');
        fakeXcrun(bin, {
          lockState: JSON.stringify({
            result: { passcodeRequired: true, unlockedSinceBoot: false },
          }),
        });
        process.env.PATH = `${bin}${delimiter}${path}`;
        expect(await physicalDevicePreflight(PHYSICAL_ID)).toContain('is locked');
      });
    });

    describe('physicalSigningConfig', () => {
      it('errors when either the Team ID or bundle id is missing, naming both env vars', () => {
        expect(physicalSigningConfig({})).toMatchObject({
          ok: false,
          error: expect.stringContaining('AI_HARNESS_IOS_DEVELOPMENT_TEAM'),
        });
        expect(
          physicalSigningConfig({ AI_HARNESS_IOS_DEVELOPMENT_TEAM: 'ZUAXG9X8S4' }),
        ).toMatchObject({ ok: false });
      });

      it('reads both values when present, never guessing or defaulting either', () => {
        expect(
          physicalSigningConfig({
            AI_HARNESS_IOS_DEVELOPMENT_TEAM: 'ZUAXG9X8S4',
            AI_HARNESS_IOS_BUNDLE_ID: 'com.psspl.AIHarness',
          }),
        ).toEqual({
          ok: true,
          value: { developmentTeam: 'ZUAXG9X8S4', bundleIdentifier: 'com.psspl.AIHarness' },
        });
      });
    });

    it('builds the xcodebuild command with Automatic Signing, Team ID, bundle id and the device destination', () => {
      const plan = {
        target: { file: '/tmp/App.xcodeproj', kind: 'project' as const },
        scheme: 'App',
        configuration: 'Debug',
        derivedDataPath: '/tmp/dd',
      };
      const built = buildCommandForPhysicalDevice(plan, PHYSICAL_UDID, {
        developmentTeam: 'ZUAXG9X8S4',
        bundleIdentifier: 'com.psspl.AIHarness',
      });
      const cmd = built.command;
      expect(cmd).toContain(`-destination "platform=iOS,id=${PHYSICAL_UDID}"`);
      expect(cmd).toContain('-allowProvisioningUpdates');
      expect(cmd).toContain('CODE_SIGN_STYLE=Automatic');
      expect(cmd).toContain('DEVELOPMENT_TEAM=ZUAXG9X8S4');
      expect(cmd).toContain('PRODUCT_BUNDLE_IDENTIFIER=com.psspl.AIHarness');
      // Never the simulator's destination syntax.
      expect(cmd).not.toContain('iOS Simulator');
      // Structured argv again, including the xcodebuild KEY=VALUE build-setting overrides —
      // each is one argv element, never shell-interpolated.
      expect(built.exec.args).toEqual(
        expect.arrayContaining([
          '-destination',
          `platform=iOS,id=${PHYSICAL_UDID}`,
          '-allowProvisioningUpdates',
          'CODE_SIGN_STYLE=Automatic',
          'DEVELOPMENT_TEAM=ZUAXG9X8S4',
          'PRODUCT_BUNDLE_IDENTIFIER=com.psspl.AIHarness',
        ]),
      );
    });

    describe('resolveSigningIdentifiers (never overriding an arbitrary project’s own bundle id or signing team)', () => {
      const plan = {
        target: { file: '/tmp/App.xcodeproj', kind: 'project' as const },
        scheme: 'App',
        configuration: 'Debug',
        derivedDataPath: '/tmp/dd',
      };
      const signing = { developmentTeam: 'ZUAXG9X8S4', bundleIdentifier: 'com.psspl.AIHarness' };

      const fakeShowBuildSettings = (opts: { bundleId?: string; team?: string } = {}) => {
        const bin = join(dir, 'bin');
        const lines = [
          opts.bundleId ? `echo "    PRODUCT_BUNDLE_IDENTIFIER = ${opts.bundleId}"` : '',
          opts.team ? `echo "    DEVELOPMENT_TEAM = ${opts.team}"` : '',
          !opts.bundleId && !opts.team ? 'echo "    SOME_OTHER_SETTING = x"' : '',
        ].filter(Boolean);
        fakeBin(bin, 'xcodebuild', lines.join('\n'));
        process.env.PATH = `${bin}${delimiter}${path}`;
      };

      it('uses the configured env values when the project has neither of its own yet', async () => {
        fakeShowBuildSettings();
        const r = await resolveSigningIdentifiers(plan, signing);
        expect(r).toEqual({ ok: true, value: signing });
      });

      it('passes through when the project’s own bundle id and team already match (no-op)', async () => {
        fakeShowBuildSettings({ bundleId: 'com.psspl.AIHarness', team: 'ZUAXG9X8S4' });
        const r = await resolveSigningIdentifiers(plan, signing);
        expect(r).toEqual({ ok: true, value: signing });
      });

      it('refuses to override a different, already-configured bundle identifier', async () => {
        fakeShowBuildSettings({ bundleId: 'com.someoneelse.ArbitraryApp' });
        const r = await resolveSigningIdentifiers(plan, signing);
        expect(r.ok).toBe(false);
        expect((r as { error: string }).error).toContain('com.someoneelse.ArbitraryApp');
        expect((r as { error: string }).error).toContain(
          "AI Harness won't override an existing project's app identity",
        );
      });

      // The Team ID counterpart of the bundle-id fix above: many real Xcode projects already
      // carry their own, genuinely different DEVELOPMENT_TEAM (a different Apple Developer
      // account entirely) — the daemon's single AI_HARNESS_IOS_DEVELOPMENT_TEAM must never
      // silently reassign that to whichever team it happens to be configured for.
      it('refuses to override a different, already-configured signing team', async () => {
        fakeShowBuildSettings({ team: 'BZX8XYR2Q3' });
        const r = await resolveSigningIdentifiers(plan, signing);
        expect(r.ok).toBe(false);
        expect((r as { error: string }).error).toContain('BZX8XYR2Q3');
        expect((r as { error: string }).error).toContain(
          "AI Harness won't override an existing project's signing team",
        );
      });

      it('checks the bundle id before the team — reports whichever conflict exists first, deterministically', async () => {
        fakeShowBuildSettings({ bundleId: 'com.someoneelse.ArbitraryApp', team: 'BZX8XYR2Q3' });
        const r = await resolveSigningIdentifiers(plan, signing);
        expect(r.ok).toBe(false);
        expect((r as { error: string }).error).toContain('com.someoneelse.ArbitraryApp');
      });
    });

    describe('locateBuiltApp (physical/device SDK products folder)', () => {
      const plan = (derivedDataPath: string) => ({
        target: { file: 'x', kind: 'project' as const },
        scheme: 'App',
        configuration: 'Debug',
        derivedDataPath,
      });

      it('finds the built .app under the -iphoneos products folder, not -iphonesimulator', async () => {
        const products = join(dir, 'Build', 'Products', 'Debug-iphoneos');
        const appPath = join(products, 'App.app');
        mkdirSync(appPath, { recursive: true });
        writeFileSync(
          join(appPath, 'Info.plist'),
          '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
            '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.psspl.AIHarness</string></dict></plist>',
        );
        const r = await locateBuiltApp(plan(dir), 'iphoneos');
        expect(r).toEqual({ ok: true, value: { appPath, bundleId: 'com.psspl.AIHarness' } });
      });

      it('refuses to install when the built bundle id doesn’t match the configured one', async () => {
        const products = join(dir, 'Build', 'Products', 'Debug-iphoneos');
        const appPath = join(products, 'App.app');
        mkdirSync(appPath, { recursive: true });
        writeFileSync(
          join(appPath, 'Info.plist'),
          '<?xml version="1.0" encoding="UTF-8"?>' +
            '<plist><dict><key>CFBundleIdentifier</key><string>com.other.app</string></dict></plist>',
        );
        const r = await locateBuiltApp(plan(dir), 'iphoneos', 'com.psspl.AIHarness');
        expect(r.ok).toBe(false);
        expect((r as { error: string }).error).toContain("doesn't match the configured");
      });
    });

    describe('installAndLaunchPhysical', () => {
      it('refuses a disconnected device before ever calling devicectl install', async () => {
        const bin = join(dir, 'bin');
        const log = join(dir, 'devicectl.log');
        fakeXcrun(bin, { list: devicectlListJson({ connected: false }), log });
        process.env.PATH = `${bin}${delimiter}${path}`;
        const r = await installAndLaunchPhysical(
          '/tmp/App.app',
          'com.psspl.AIHarness',
          PHYSICAL_ID,
        );
        expect(r).toMatchObject({ error: expect.stringContaining('isn’t currently connected') });
        const calls = readFileSync(log, 'utf8');
        expect(calls).not.toContain('install');
      });

      it('installs then launches, in that order, once preflight passes', async () => {
        const bin = join(dir, 'bin');
        const log = join(dir, 'devicectl.log');
        fakeXcrun(bin, { log });
        process.env.PATH = `${bin}${delimiter}${path}`;
        const r = await installAndLaunchPhysical(
          '/tmp/App.app',
          'com.psspl.AIHarness',
          PHYSICAL_ID,
        );
        expect(r).toEqual({ ok: true });
        const calls = readFileSync(log, 'utf8').trim().split('\n');
        // The preflight's own `list devices`/`lockState` calls are logged too — find the actual
        // install/launch ones among them, in order.
        const install = calls.find((c) => c.includes('device install app'));
        const launch = calls.find((c) => c.includes('device process launch'));
        expect(install).toContain(`--device ${PHYSICAL_ID} /tmp/App.app`);
        expect(launch).toContain(`--device ${PHYSICAL_ID} com.psspl.AIHarness`);
        expect(calls.indexOf(install!)).toBeLessThan(calls.indexOf(launch!));
      });

      it('surfaces a devicectl install failure clearly, without attempting launch', async () => {
        const bin = join(dir, 'bin');
        const log = join(dir, 'devicectl.log');
        fakeXcrun(bin, { installExit: 1, log });
        process.env.PATH = `${bin}${delimiter}${path}`;
        const r = await installAndLaunchPhysical(
          '/tmp/App.app',
          'com.psspl.AIHarness',
          PHYSICAL_ID,
        );
        expect(r).toMatchObject({ error: expect.stringContaining('Install failed') });
        const calls = readFileSync(log, 'utf8');
        expect(calls).not.toContain('process launch');
      });
    });
  });
});
