import cors from '@fastify/cors';
import type { ApiError, StartupFailure } from '@ai-harness/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DaemonConfig } from './config';
import { DatabaseStartupError } from './db/client';
import { originChecker, registerLocalOnlyGuard } from './http/security';

export function describeFailure(err: unknown, config: DaemonConfig): StartupFailure {
  return {
    message: err instanceof Error ? err.message : String(err),
    homeDir: config.home,
    dbPath: config.dbPath,
    backup: err instanceof DatabaseStartupError ? err.backup : null,
  };
}

/**
 * Stands in for the daemon when it can't start: every request answers 503 with the reason, so
 * the web app can show what's wrong instead of "unreachable". Runs nothing else, and keeps the
 * same local-only guard as the real app.
 */
export async function buildRecoveryApp(
  config: DaemonConfig,
  err: unknown,
): Promise<FastifyInstance> {
  const details = describeFailure(err, config);
  const body: ApiError = {
    error: { code: 'STARTUP_FAILED', message: details.message, details },
  };
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: config.allowedOrigins });
  registerLocalOnlyGuard(app, {
    bindHost: config.host,
    isOriginAllowed: originChecker(config.allowedOrigins),
  });
  app.setNotFoundHandler((_req, reply) => reply.status(503).send(body));
  return app;
}
