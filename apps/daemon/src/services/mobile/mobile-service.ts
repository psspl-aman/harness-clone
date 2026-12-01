import type { AndroidInput, AndroidKey, MobileDevicesDto } from '@ai-harness/shared';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { which } from '../../engines/binary';
import { badRequest, AppError } from '../../http/errors';
import { shellCommand } from '../../lib/platform';
import { parseDevices, parseEmulators } from './flutter';

/** Android key codes for the mirrored screen's hardware buttons. */
const KEYCODES: Record<AndroidKey, number> = {
  home: 3,
  back: 4,
  power: 26,
  enter: 66,
  delete: 67,
  recents: 187,
};

/** Where the Android SDK's platform-tools (adb) usually live, besides the PATH. */
export function platformToolsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const h = homedir();
  const roots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    join(h, 'Android', 'Sdk'), // Linux (Android Studio default)
    join(h, 'Library', 'Android', 'sdk'), // macOS
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Android', 'Sdk') : undefined, // Windows
  ];
  return roots.filter((r): r is string => !!r).map((r) => join(r, 'platform-tools'));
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

  private flutter(args: string, timeoutMs: number): Promise<ExecResult> {
    const sh = shellCommand(`flutter ${args}`);
    return new Promise((done) => {
      execFile(
        sh.file,
        sh.args,
        { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
          done({ code, stdout: String(stdout), stderr: String(stderr) });
        },
      );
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
