import { AndroidInputSchema, DeviceIdSchema } from '@ai-harness/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';

const Serial = z.object({ serial: DeviceIdSchema });

/** Flutter devices/emulators and Android screen mirroring for the Preview tab. */
export function registerMobileRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/mobile/devices', async () => ctx.mobile.devices());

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
}
