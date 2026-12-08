import { z } from 'zod';

/**
 * Flutter / mobile preview: the devices `flutter devices` reports (emulators, simulators,
 * plugged-in phones, the web server), the emulators that can be launched, and the
 * Android screen-mirroring input the Preview tab sends back to a device.
 */

/**
 * What kind of target a device is. Flutter's `targetPlatform` only ever produces 'ios' (it
 * doesn't distinguish simulator from physical); native iOS execution does, via two completely
 * separate discovery/build/install paths — 'ios' stays simulator-only, 'ios-physical' is a real
 * connected iPhone/iPad via `devicectl`.
 */
export type DeviceKind = 'android' | 'ios' | 'ios-physical' | 'web' | 'desktop';

export function deviceKind(targetPlatform: string): DeviceKind {
  if (targetPlatform.startsWith('android')) return 'android';
  if (targetPlatform === 'ios') return 'ios';
  if (targetPlatform.startsWith('web')) return 'web';
  return 'desktop';
}

/** Flutter's built-in "Web Server" device: serves the app on a local URL for the iframe preview. */
export const WEB_SERVER_DEVICE = 'web-server';

/** A device id/serial safe to pass to `flutter run -d` and `adb -s` (no shell metacharacters). */
export const DeviceIdSchema = z.string().regex(/^[A-Za-z0-9._:@-]{1,128}$/, 'Invalid device id');

export const RunDeviceSchema = z.object({
  id: DeviceIdSchema,
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['android', 'ios', 'ios-physical', 'web', 'desktop']),
});
/** The device a Flutter project runs on (`flutter run -d <id>`). */
export type RunDeviceDto = z.infer<typeof RunDeviceSchema>;

export const StartRunInputSchema = z.object({
  /** Flutter projects: run on this device instead of the run command's own `-d`. */
  device: RunDeviceSchema.nullable().optional(),
});
export type StartRunInput = z.infer<typeof StartRunInputSchema>;

export interface FlutterDeviceDto {
  id: string;
  name: string;
  kind: DeviceKind;
  /** e.g. "android-x64", "ios", "web-javascript". */
  targetPlatform: string;
  emulator: boolean;
  /** e.g. "Android 14 (API 34)". */
  sdk: string | null;
}

export interface FlutterEmulatorDto {
  id: string;
  name: string;
  platform: string;
}

/** A real iOS Simulator — physical devices are a separate type below (`IosPhysicalDeviceDto`),
 *  with their own discovery/build/install path; never interchange the two. */
export interface SimulatorDto {
  udid: string;
  name: string;
  state: 'Booted' | 'Shutdown' | string;
  /** e.g. "iOS.18.0". */
  runtime: string;
}

/**
 * A physical iPhone/iPad discovered via `xcrun devicectl list devices` — paired with this Mac
 * at some point, not necessarily reachable right now (see `connected`). `identifier` and `udid`
 * are two different Apple identifier namespaces for the *same* device: `identifier` is what
 * every `devicectl device …` subcommand's `--device` flag needs; `udid` is the hardware UDID
 * xcodebuild's `-destination id=<udid>` needs instead. Never substitute one for the other.
 */
export interface IosPhysicalDeviceDto {
  identifier: string;
  udid: string;
  name: string;
  /** e.g. "26.4"; null when devicectl didn't report it. */
  osVersion: string | null;
  /** Currently reachable over a devicectl tunnel (wired or local network) — not just paired. */
  connected: boolean;
  paired: boolean;
  developerModeEnabled: boolean;
}

/**
 * An Android device/emulator from `adb devices -l` directly — used for native
 * Android/React Native execution, which can't rely on `flutter devices` (Flutter may not even
 * be installed). `emulator` is derived from Android's own universal `emulator-<port>` serial
 * naming convention, which a genuine physical device's serial never matches.
 */
export interface AndroidDeviceDto {
  serial: string;
  model: string | null;
  emulator: boolean;
}

export interface AndroidEmulatorDto {
  name: string;
}

export interface AndroidDevicesDto {
  /** `adb` (Android platform-tools) was found. */
  adb: boolean;
  devices: AndroidDeviceDto[];
  emulators?: AndroidEmulatorDto[];
  error: string | null;
}

export interface MobileDevicesDto {
  /** The Flutter SDK was found on the daemon's machine. */
  flutter: boolean;
  /** `adb` (Android platform-tools) was found: Android screens can be mirrored. */
  adb: boolean;
  devices: FlutterDeviceDto[];
  emulators: FlutterEmulatorDto[];
  /** Why the list may be incomplete (e.g. `flutter devices` failed). */
  error: string | null;
}

/** One host-level tool a mobile build/run/test might need (Flutter, adb, a JDK, Xcode…). */
export interface HostToolDto {
  available: boolean;
  /** First line of the tool's own version output, when available. */
  version: string | null;
  /** Actionable message explaining why it's missing/unusable; null when `available`. */
  detail: string | null;
}

/**
 * What this host can actually build/run/test for mobile, checked once per daemon start
 * (not per command) so CommandAdvisor/orchestrator guidance and the UI can warn before an
 * agent or the user attempts something the host can't do, instead of after it fails.
 */
export interface HostCapabilitiesDto {
  platform: 'darwin' | 'linux' | 'win32' | (string & {});
  flutter: HostToolDto;
  adb: HostToolDto;
  jdk: HostToolDto;
  /** macOS + Xcode command-line tools; always unavailable elsewhere — Apple's own constraint. */
  xcode: HostToolDto;
}

/** Android hardware keys the mirrored screen can press. */
export const ANDROID_KEYS = ['back', 'home', 'recents', 'enter', 'delete', 'power'] as const;
export type AndroidKey = (typeof ANDROID_KEYS)[number];

const coord = z.number().int().min(0).max(10_000);
export const AndroidInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tap'), x: coord, y: coord }),
  z.object({
    type: z.literal('swipe'),
    x1: coord,
    y1: coord,
    x2: coord,
    y2: coord,
    durationMs: z.number().int().min(50).max(5000).default(250),
  }),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(500) }),
  z.object({ type: z.literal('key'), key: z.enum(ANDROID_KEYS) }),
]);
export type AndroidInput = z.infer<typeof AndroidInputSchema>;
