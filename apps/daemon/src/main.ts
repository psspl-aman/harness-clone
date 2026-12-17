import type { FastifyInstance } from 'fastify';
import { buildApp } from './app';
import { loadConfig, type DaemonConfig } from './config';
import { buildRecoveryApp } from './recovery';

function closeOnSignal(app: FastifyInstance) {
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Answers with the error instead of the app, so the web app can show what went wrong. */
async function recover(config: DaemonConfig, err: unknown) {
  console.error('[ai-harness] failed to start:', err);
  const app = await buildRecoveryApp(config, err);
  closeOnSignal(app);
  await app.listen({ host: config.host, port: config.port });
  console.error('[ai-harness] Not running. The web app shows this error; fix it and restart.');
}

async function main() {
  const config = loadConfig();
  // Only for failures while setting up: nothing (agents, schedulers) has started yet.
  const built = await buildApp(config).catch((err: unknown) => recover(config, err));
  if (!built) return;
  const { app, dbHandle } = built;
  closeOnSignal(app);
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`AI Harness daemon ${config.version} · data dir ${config.home}`);
  if (dbHandle.backup) app.log.info(`Database updated · backup in ${dbHandle.backup}`);
  for (const notice of config.deprecations) app.log.warn(notice);
}

main().catch((err) => {
  console.error('[ai-harness] failed to start:', err);
  process.exit(1);
});
