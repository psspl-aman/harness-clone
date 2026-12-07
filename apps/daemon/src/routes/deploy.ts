import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';

const ProjectId = z.object({ id: z.string().max(64) });
const DeploymentParams = z.object({
  id: z.string().max(64),
  deploymentId: z.string().regex(/^dep_[a-z0-9]{1,40}$/),
});

/** Deploying a project: its target config, manual deploys, rollbacks, history and logs. */
export function registerDeployRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/projects/:id/deploy', async (req) =>
    ctx.deploys.overview(ProjectId.parse(req.params).id),
  );
  app.put('/api/projects/:id/deploy/config', async (req) =>
    ctx.deploys.saveConfig(ProjectId.parse(req.params).id, req.body ?? {}),
  );
  app.delete('/api/projects/:id/deploy/config', async (req) =>
    ctx.deploys.removeConfig(ProjectId.parse(req.params).id),
  );
  app.post('/api/projects/:id/deploy', async (req) =>
    ctx.deploys.deploy(ProjectId.parse(req.params).id, 'manual'),
  );
  app.post('/api/projects/:id/deploy/:deploymentId/rollback', async (req) => {
    const { id, deploymentId } = DeploymentParams.parse(req.params);
    return ctx.deploys.rollback(id, deploymentId);
  });
  app.post('/api/projects/:id/deploy/:deploymentId/cancel', async (req) => {
    const { id, deploymentId } = DeploymentParams.parse(req.params);
    return ctx.deploys.cancel(id, deploymentId);
  });
  app.get('/api/projects/:id/deploy/:deploymentId/log', async (req) => {
    const { deploymentId } = DeploymentParams.parse(req.params);
    return ctx.deploys.log(deploymentId);
  });
}
