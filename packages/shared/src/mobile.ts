import { z } from 'zod';

/**
 * Flutter / mobile preview: the devices `flutter devices` reports (emulators, simulators,
 * plugged-in phones, the web server), the emulators that can be launched, and the
 * Android screen-mirroring input the Preview tab sends back to a device.
 */

/** What kind of target a device is, from Flutter's `targetPlatform`. */
export type DeviceKind = 'android' | 'ios' | 'web' | 'desktop';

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
  kind: z.enum(['android', 'ios', 'web', 'desktop']),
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
