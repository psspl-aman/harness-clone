import type {
  AndroidDeviceDto,
  AndroidDevicesDto,
  AndroidEmulatorDto,
  AndroidInput,
  AndroidKey,
  IosPhysicalDeviceDto,
  MobileDevicesDto,
  SimulatorDto,
} from '@ai-harness/shared';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { which } from '../../engines/binary';
import { badRequest, AppError } from '../../http/errors';
import { shellCommand } from '../../lib/platform';
import { parseDevices, parseEmulators } from './flutter';
import { bootSimulator, listPhysicalDevices, listSimulators, screenshot as iosScreenshot } from './ios';

/** Android key codes for the mirrored screen's hardware buttons. */
const KEYCODES: Record<AndroidKey, number> = {
  home: 3,
  back: 4,
  power: 26,
  enter: 66,
  delete: 67,
  recents: 187,
};

function androidSdkRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const h = homedir();
  return [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    join(h, 'Android', 'Sdk'), // Linux (Android Studio default)
    join(h, 'Library', 'Android', 'sdk'), // macOS
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Android', 'Sdk') : undefined, // Windows
  ].filter((r): r is string => !!r);
}

/** Where the Android SDK's platform-tools (adb) usually live, besides the PATH. */
export function platformToolsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return androidSdkRoots(env).map((r) => join(r, 'platform-tools'));
}

/** Where the Android SDK's emulator binary usually lives, besides the PATH. */
export function emulatorDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return androidSdkRoots(env).map((r) => join(r, 'emulator'));
}

/** Parse AVD names printed by `emulator -list-avds` (ignoring diagnostic INFO/WARN/ERROR lines). */
export function parseEmulatorAvds(stdout: string): AndroidEmulatorDto[] {
  const seen = new Set<string>();
  const out: AndroidEmulatorDto[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^(?:INFO|WARN(?:ING)?|ERROR|DEBUG)\b/i.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push({ name: line });
  }
  return out;
}

/**
 * `adb devices -l` (header line, one device per line after it: `<serial> <state> [key:value…]`).
 * Only `device` (authorized and ready) entries are runnable; `unauthorized`/`offline` are
 * dropped, same as Flutter's own device list only showing usable targets.
 */
export function parseAdbDevicesL(stdout: string): AndroidDeviceDto[] {
  const out: AndroidDeviceDto[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\S+)\s+(device|unauthorized|offline)\b(.*)$/.exec(line.trim());
    if (!m || m[2] !== 'device') continue;
    const serial = m[1]!;
    const model = /\bmodel:(\S+)/.exec(m[3] ?? '')?.[1]?.replace(/_/g, ' ') ?? null;
    out.push({ serial, model, emulator: /^emulator-\d+$/.test(serial) });
  }
  return out;
}

/**
 * Characters `adb shell input text` would hand to the device's shell: escape them, and
 * send spaces as `%s` (input text's own encoding). Only ASCII can be typed this way.
 */
export function escapeInputText(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/[\\'"`$()<>|;&*~?[\]{}#!%]/g, '\\$&')
    .replace(/ /g, '%s');
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Flutter device discovery and Android screen mirroring for the Preview tab.
 *
 * `flutter` runs through the platform shell (it's a `.bat` on Windows and often only on a login
 * shell's PATH); `adb` is a native binary and is executed directly.
 */
export class MobileService {
  private adbPath: Promise<string | null> | null = null;
  private emulatorPath: Promise<string | null> | null = null;
  /** One screencap in flight per device; concurrent viewers share it. */
  private readonly frames = new Map<string, Promise<Buffer>>();

  private adb(): Promise<string | null> {
    // Re-resolve after a miss, so installing platform-tools doesn't need a daemon restart.
    if (!this.adbPath) {
      this.adbPath = which('adb', platformToolsDirs()).then((p) => {
        if (!p) this.adbPath = null;
        return p;
      });
    }
    return this.adbPath;
  }

  private emulator(): Promise<string | null> {
    if (!this.emulatorPath) {
      this.emulatorPath = which('emulator', emulatorDirs()).then((p) => {
        if (!p) this.emulatorPath = null;
        return p;
      });
    }
    return this.emulatorPath;
  }

  private flutter(args: string, timeoutMs: number): Promise<ExecResult> {
    const sh = shellCommand(`flutter ${args}`);
    return new Promise((done) => {
      execFile(
        sh.file,
        sh.args,
        {
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          windowsVerbatimArguments: sh.verbatim,
        },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
          done({ code, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  }

  /** Available Android Virtual Devices from `emulator -list-avds` (no shell). */
  async listAndroidAvds(): Promise<AndroidEmulatorDto[]> {
    const bin = await this.emulator();
    if (!bin) return [];
    return new Promise((done) => {
      execFile(
        bin,
        ['-list-avds'],
        { timeout: 15_000, windowsHide: true },
        (err, stdout) => {
          if (err) return done([]);
          done(parseEmulatorAvds(String(stdout)));
        },
      );
    });
  }

  /**
   * Android devices/emulators for native Android/React Native execution — reads `adb` and
   * `emulator -list-avds` directly (not `flutter`, which native projects can't rely on).
   */
  async androidDevices(): Promise<AndroidDevicesDto> {
    const [adb, emulators] = await Promise.all([this.adb(), this.listAndroidAvds()]);
    if (!adb)
      return {
        adb: false,
        devices: [],
        emulators,
        error:
          'Android platform-tools (adb) not found — install the Android SDK or set ANDROID_HOME.',
      };
    return new Promise((done) => {
      execFile(
        adb,
        ['devices', '-l'],
        { timeout: 15_000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err)
            return done({
              adb: true,
              devices: [],
              emulators,
              error: String(stderr).trim() || err.message,
            });
          done({ adb: true, devices: parseAdbDevicesL(String(stdout)), emulators, error: null });
        },
      );
    });
  }

  /** Launch a validated Android AVD directly via `emulator -avd <name>` (`shell: false`). */
  async launchAndroidAvd(name: string, opts?: { settleMs?: number }): Promise<{ launched: true }> {
    const bin = await this.emulator();
    if (!bin) {
      throw new AppError(
        412,
        'EMULATOR_MISSING',
        'Android emulator binary not found — install the Android Emulator or set ANDROID_HOME.',
      );
    }
    const avds = await this.listAndroidAvds();
    if (!avds.some((a) => a.name === name)) {
      throw badRequest(`Unknown Android AVD “${name}”.`);
    }
    // Use `stdio: 'ignore'` so long-lived emulator logs never trigger SIGPIPE after detaching.
    const child = spawn(bin, ['-avd', name], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    });
    return new Promise((done, fail) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        fail(badRequest(`Could not launch the Android emulator: ${err.message}`));
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (code === 0) return done({ launched: true });
        const detail =
          code !== null ? `exit ${code}` : signal ? `signal ${signal}` : 'exited unexpectedly';
        fail(badRequest(`Could not launch “${name}” (${detail}).`));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        // Guard against late async errors after detaching so Node never throws an unhandled error.
        child.on('error', () => {});
        child.unref();
        done({ launched: true });
      }, opts?.settleMs ?? 1500);
      timer.unref();
      child.once('error', onError);
      child.once('exit', onExit);
    });
  }

  async devices(): Promise<MobileDevicesDto> {
    const [devices, emulators, adb] = await Promise.all([
      this.flutter('devices --machine', 90_000),
      this.flutter('emulators', 60_000),
      this.adb(),
    ]);
    // 127: command not found (bash); 9009: not recognized (cmd.exe).
    const missing = (r: ExecResult) =>
      r.code === 127 ||
      r.code === 9009 ||
      /command not found|is not recognized/i.test(r.stderr + r.stdout);
    if (missing(devices)) {
      return {
        flutter: false,
        adb: !!adb,
        devices: [],
        emulators: [],
        error: 'The Flutter SDK wasn’t found on this machine — install it and add it to your PATH.',
      };
    }
    const list = parseDevices(devices.stdout);
    return {
      flutter: true,
      adb: !!adb,
      devices: list,
      emulators: parseEmulators(emulators.stdout),
      error:
        devices.code !== 0 && !list.length
          ? (devices.stderr || devices.stdout).trim().slice(-500) || 'flutter devices failed'
          : null,
    };
  }

  /**
   * Boot an emulator/simulator (`flutter emulators --launch`). The emulator outlives the
   * command, so it's started detached; an early failure (bad id, no system image) is reported.
   */
  launchEmulator(id: string): Promise<{ launched: true }> {
    const sh = shellCommand(`flutter emulators --launch ${id}`);
    const child = spawn(sh.file, sh.args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: sh.verbatim,
    });
    let output = '';
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        done({ launched: true });
      }, 15_000);
      timer.unref();
      child.once('error', (err) => {
        clearTimeout(timer);
        fail(badRequest(`Could not launch the emulator: ${err.message}`));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) return done({ launched: true });
        fail(
          badRequest(
            `Could not launch “${id}”${code !== null ? ` (exit ${code})` : ''}: ${output.trim().slice(-400) || 'no output'}`,
          ),
        );
      });
    });
  }

  private async adbExec(serial: string, args: string[]): Promise<Buffer> {
    const adb = await this.adb();
    if (!adb)
      throw new AppError(
        412,
        'ADB_MISSING',
        'adb (Android platform-tools) wasn’t found — install the Android SDK or set ANDROID_HOME.',
      );
    return new Promise((done, fail) => {
      execFile(
        adb,
        ['-s', serial, ...args],
        {
          encoding: 'buffer',
          timeout: 15_000,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (err) {
            const msg = Buffer.from(stderr).toString().trim() || err.message;
            return fail(new AppError(502, 'ADB_FAILED', `adb: ${msg}`));
          }
          done(stdout);
        },
      );
    });
  }

  /** The device's current screen as a PNG (`adb exec-out screencap -p`: binary-safe on every OS). */
  screen(serial: string): Promise<Buffer> {
    const pending = this.frames.get(serial);
    if (pending) return pending;
    const frame = this.adbExec(serial, ['exec-out', 'screencap', '-p']).finally(() =>
      this.frames.delete(serial),
    );
    this.frames.set(serial, frame);
    return frame;
  }

  /** Every known iOS Simulator, for the Preview tab's device list. */
  async iosSimulators(): Promise<SimulatorDto[]> {
    const r = await listSimulators();
    if (!r.ok) throw new AppError(412, 'XCODE_MISSING', r.error);
    return r.value;
  }

  /** Explicitly boot a known iOS Simulator by UDID. */
  async bootIosSimulator(udid: string): Promise<{ booted: true; alreadyBooted: boolean }> {
    const r = await bootSimulator(udid);
    if (!r.ok) {
      if (r.error.includes('Xcode command-line tools not found'))
        throw new AppError(412, 'XCODE_MISSING', r.error);
      throw badRequest(r.error);
    }
    return r.value;
  }

  /** Every physical iPhone/iPad known to `devicectl` (paired with this Mac, connected or not),
   *  for the Preview tab's device list — a completely separate list/tool from iosSimulators(). */
  async iosPhysicalDevices(): Promise<IosPhysicalDeviceDto[]> {
    const r = await listPhysicalDevices();
    if (!r.ok) throw new AppError(412, 'XCODE_MISSING', r.error);
    return r.value;
  }

  /** The simulator's current screen as a PNG (`simctl io screenshot`) — mirrors screen()'s
   *  one-in-flight-per-device dedup, since several Preview-tab polls can overlap. */
  iosScreen(udid: string): Promise<Buffer> {
    const key = `ios:${udid}`;
    const pending = this.frames.get(key);
    if (pending) return pending;
    const frame = iosScreenshot(udid)
      .then((r) => {
        if (!r.ok) throw new AppError(502, 'SIMCTL_FAILED', r.error);
        return r.value;
      })
      .finally(() => this.frames.delete(key));
    this.frames.set(key, frame);
    return frame;
  }

  /** Forward a tap, swipe, typed text or hardware key from the mirrored screen. */
  async input(serial: string, input: AndroidInput): Promise<{ ok: true }> {
    const args = ((): string[] => {
      switch (input.type) {
        case 'tap':
          return ['tap', String(input.x), String(input.y)];
        case 'swipe':
          return [
            'swipe',
            ...[input.x1, input.y1, input.x2, input.y2, input.durationMs].map(String),
          ];
        case 'text': {
          const text = escapeInputText(input.text);
          if (!text) throw badRequest('Only plain ASCII text can be typed on the device');
          return ['text', text];
        }
        case 'key':
          return ['keyevent', String(KEYCODES[input.key])];
      }
    })();
    await this.adbExec(serial, ['shell', 'input', ...args]);
    return { ok: true };
  }
}
