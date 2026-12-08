import { AndroidInputSchema, DeviceIdSchema, type HostCapabilitiesDto } from '@ai-harness/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';
import { detectHostCapabilities } from '../lib/host-capabilities';

const Serial = z.object({ serial: DeviceIdSchema });

/** Flutter devices/emulators and Android screen mirroring for the Preview tab. */
export function registerMobileRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/mobile/devices', async () => ctx.mobile.devices());

  // Native Android/React Native device list — reads adb directly, not `flutter devices`
  // (Flutter may not even be installed for a native project).
  app.get('/api/mobile/android/devices', async () => ctx.mobile.androidDevices());

  app.post('/api/mobile/android/emulators/:name/launch', async (req) => {
    const { name } = z.object({ name: DeviceIdSchema }).parse(req.params);
    return ctx.mobile.launchAndroidAvd(name);
  });

  // Checked once per daemon start (not per request): a mobile build/run/test's tooling
  // doesn't change while the daemon is up, and probing it is several subprocess spawns.
  let hostCapabilities: Promise<HostCapabilitiesDto> | null = null;
  app.get('/api/mobile/host-capabilities', async () => {
    hostCapabilities ??= detectHostCapabilities();
    return hostCapabilities;
  });

  app.post('/api/mobile/emulators/:id/launch', async (req) => {
    const { id } = z.object({ id: DeviceIdSchema }).parse(req.params);
    return ctx.mobile.launchEmulator(id);
  });

  // One frame of the device's screen; the Preview tab requests the next as each one loads.
  app.get('/api/mobile/android/:serial/screen', async (req, reply) => {
    const png = await ctx.mobile.screen(Serial.parse(req.params).serial);
    return reply.header('content-type', 'image/png').header('cache-control', 'no-store').send(png);
  });

  app.post('/api/mobile/android/:serial/input', async (req) =>
    ctx.mobile.input(Serial.parse(req.params).serial, AndroidInputSchema.parse(req.body)),
  );

  // iOS Simulators for the Preview tab's device list and mirroring.
  app.get('/api/mobile/ios/simulators', async () => ctx.mobile.iosSimulators());

  app.post('/api/mobile/ios/simulators/:udid/boot', async (req) => {
    const { udid } = z.object({ udid: DeviceIdSchema }).parse(req.params);
    return ctx.mobile.bootIosSimulator(udid);
  });

  app.get('/api/mobile/ios/:serial/screen', async (req, reply) => {
    const png = await ctx.mobile.iosScreen(Serial.parse(req.params).serial);
    return reply.header('content-type', 'image/png').header('cache-control', 'no-store').send(png);
  });

  // Physical iPhones/iPads via `devicectl` — a separate list from the simulators above; no
  // mirroring endpoint exists for these yet (screen mirroring/input forwarding are unimplemented).
  app.get('/api/mobile/ios/physical-devices', async () => ctx.mobile.iosPhysicalDevices());
}
