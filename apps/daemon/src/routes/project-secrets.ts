import {
  SECRET_DESCRIPTION_MAX,
  SECRET_KEY_MAX,
  SECRET_TARGETS,
  SECRET_VALUE_MAX,
} from '@ai-harness/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';

const Id = z.object({ id: z.string().min(1).max(64) });
const IdKey = Id.extend({ key: z.string().min(1).max(SECRET_KEY_MAX) });
const Targets = z.array(z.enum(SECRET_TARGETS)).max(SECRET_TARGETS.length);
const Upsert = z.object({
  value: z.string().max(SECRET_VALUE_MAX).optional(),
  description: z.string().trim().max(SECRET_DESCRIPTION_MAX).nullable().optional(),
  targets: Targets.optional(),
});
const Import = z.object({
  dotenv: z.string().max(SECRET_VALUE_MAX * 8),
  targets: Targets.optional(),
});

/** Per-project secrets. Values are write-only: no route ever returns one. */
export function registerProjectSecretRoutes(app: FastifyInstance, ctx: AppContext): void {
  const project = (params: unknown) => {
    const { id } = Id.parse(params);
    ctx.projects.get(id); // 404 for an unknown project
    return id;
  };

  app.get('/api/projects/:id/secrets', async (req) => ctx.projectSecrets.list(project(req.params)));

  app.put('/api/projects/:id/secrets/:key', async (req) => {
    const id = project(req.params);
    const { key } = IdKey.parse(req.params);
    return ctx.projectSecrets.upsert(id, key, Upsert.parse(req.body));
  });

  app.delete('/api/projects/:id/secrets/:key', async (req, reply) => {
    const id = project(req.params);
    ctx.projectSecrets.remove(id, IdKey.parse(req.params).key);
    return reply.status(204).send();
  });

  app.post('/api/projects/:id/secrets/import', async (req) => {
    const id = project(req.params);
    const body = Import.parse(req.body);
    return ctx.projectSecrets.importDotenv(id, body.dotenv, body.targets);
  });
}
