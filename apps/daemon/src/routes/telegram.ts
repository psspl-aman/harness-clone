import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';

/** The Telegram bot: connect it, link phones, pick which notifications are sent. */
export function registerTelegramRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/telegram', async () => ctx.telegram.status());
  app.put('/api/telegram', async (req) => ctx.telegram.configure(req.body ?? {}));
  app.post('/api/telegram/link', async () => ctx.telegram.createLink());
  app.post('/api/telegram/test', async () => ctx.telegram.test());
  app.delete('/api/telegram/chats/:chatId', async (req) =>
    ctx.telegram.unlink(
      z.object({ chatId: z.string().regex(/^-?\d{1,20}$/) }).parse(req.params).chatId,
    ),
  );
}
