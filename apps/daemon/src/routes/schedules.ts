import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';

const Id = z.object({ id: z.string().min(1).max(64) });
const id = (req: FastifyRequest) => Id.parse(req.params).id;

/** Recurring work of a project: tasks created on a timetable, and scheduled checks. */
export function registerScheduleRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/projects/:id/schedules', async (req) => {
    ctx.projects.get(id(req)); // 404 if missing
    return ctx.schedules.list(id(req));
  });
  app.post('/api/projects/:id/schedules', async (req, reply) =>
    reply.status(201).send(ctx.schedules.create(id(req), req.body)),
  );
  app.patch('/api/schedules/:id', async (req) => ctx.schedules.update(id(req), req.body));
  app.delete('/api/schedules/:id', async (req, reply) => {
    ctx.schedules.remove(id(req));
    return reply.status(204).send();
  });
  app.post('/api/schedules/:id/run', async (req, reply) =>
    reply.status(202).send(ctx.schedules.runNow(id(req))),
  );
}
