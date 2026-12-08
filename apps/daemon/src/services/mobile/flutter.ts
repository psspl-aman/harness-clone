import {
  deviceKind,
  type FlutterDeviceDto,
  type FlutterEmulatorDto,
  WEB_SERVER_DEVICE,
} from '@ai-harness/shared';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerStrategy } from './runner-strategy';

/** pubspec.yaml depends on the Flutter SDK (`flutter:` under dependencies, or a `flutter:` section). */
export function isFlutterProject(root: string): boolean {
  const pubspec = join(root, 'pubspec.yaml');
  if (!existsSync(pubspec)) return false;
  try {
    return /^\s*flutter:/m.test(readFileSync(pubspec, 'utf8'));
  } catch {
    return false;
  }
}

/** The default run command for a Flutter app: the web build on a local URL, for the Preview tab. */
export const FLUTTER_WEB_RUN = `flutter run -d ${WEB_SERVER_DEVICE}`;

const FLUTTER_RUN_RE = /^(\s*(?:fvm\s+)?flutter\s+run)\b/;
const DEVICE_FLAG_RE = /\s+(?:-d|--device-id)(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/g;

/** Is this a `flutter run …` command (optionally through fvm)? */
export const isFlutterRun = (command: string) => FLUTTER_RUN_RE.test(command);

/**
 * Point a `flutter run …` command at another device: drop its own `-d`/`--device-id` and
 * append `-d <id>`. Other flags (flavor, dart-defines, web port…) are kept.
 */
export function withDevice(command: string, deviceId: string): string {
  const m = FLUTTER_RUN_RE.exec(command);
  if (!m) return command;
  const rest = command.slice(m[0].length).replace(DEVICE_FLAG_RE, '').trimEnd();
  return `${m[1]} -d ${deviceId}${rest}`;
}

/** The JSON array `flutter devices --machine` prints (it may be preceded by banners/warnings). */
export function parseDevices(stdout: string): FlutterDeviceDto[] {
  const start = stdout.indexOf('[');
  const end = stdout.lastIndexOf(']');
  if (start < 0 || end < start) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: FlutterDeviceDto[] = [];
  for (const d of raw as Record<string, unknown>[]) {
    if (typeof d?.id !== 'string' || typeof d.name !== 'string') continue;
    if (d.isSupported === false) continue;
    const targetPlatform = typeof d.targetPlatform === 'string' ? d.targetPlatform : '';
    out.push({
      id: d.id,
      name: d.name,
      kind: deviceKind(targetPlatform),
      targetPlatform,
      emulator: d.emulator === true,
      sdk: typeof d.sdk === 'string' ? d.sdk : null,
    });
  }
  return out;
}

/**
 * `flutter emulators` prints a table ("Id • Name • Manufacturer • Platform"); there's no
 * --machine flag for it, so read the bullet-separated rows.
 */
export function parseEmulators(stdout: string): FlutterEmulatorDto[] {
  const out: FlutterEmulatorDto[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.split('•').map((c) => c.trim());
    if (cols.length < 4 || !cols[0] || cols[0] === 'Id') continue;
    out.push({ id: cols[0], name: cols[1] || cols[0], platform: cols[cols.length - 1]! });
  }
  return out;
}

/** `flutter run` on a phone/emulator/desktop is up once it prints its key commands. */
const FLUTTER_READY_RE = /Flutter run key commands|To hot reload changes|Syncing files to device/;

export const FLUTTER_STRATEGY: RunnerStrategy = {
  name: 'Flutter',
  exampleCommand: 'flutter run …',
  bareCommand: 'flutter run',
  readyPattern: FLUTTER_READY_RE,
  reloadKeys: { quick: 'r', full: 'R' },
  isProject: (ctx) => isFlutterProject(ctx.localPath),
  matches: isFlutterRun,
  withDevice,
};
