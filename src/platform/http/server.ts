// HTTP server (PADR-055 F, 069 item 3: Fastify). Health routes sit outside /v1 and carry no tenant, token
// or cookie. Shutdown order: readiness goes down, the listener stops, in-flight requests finish (bounded),
// then the database pools close. There is no HTTP shutdown endpoint.
import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from '../config/index.ts';
import type { Database } from '../db/index.ts';
import type { BoundLogger } from '../log/index.ts';
import { checkReadiness } from './health.ts';

export const LIVENESS_PATH = '/livez';
export const READINESS_PATH = '/readyz';

export interface ApiServer {
  readonly app: FastifyInstance;
  /** start listening; resolves to the bound port */
  listen(): Promise<number>;
  shutdown(): Promise<void>;
}

export function buildServer(deps: { db: Database; config: Config['http']; log: BoundLogger }): ApiServer {
  const { db, config, log } = deps;
  // Fastify's own logger stays off: every line goes through the platform logger.
  const app = Fastify({ logger: false });
  let shuttingDown = false;

  // While stopping, tell clients to drop the connection after each response so keep-alive sockets cannot
  // hold shutdown open.
  app.addHook('onSend', async (_req, reply) => {
    if (shuttingDown) reply.header('connection', 'close');
  });

  app.get(LIVENESS_PATH, async (_req, reply) =>
    reply.header('cache-control', 'no-store').send({ status: 'ok' }),
  );

  app.get(READINESS_PATH, async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    const result = shuttingDown
      ? ({ ready: false, code: 'shutting_down' } as const)
      : await checkReadiness(db, config.readinessTimeoutMs);
    if (result.ready) return reply.send({ status: 'ready' });
    if (!shuttingDown) log.warn('http.not_ready', { reason_code: result.code, status_code: 503 });
    return reply
      .code(503)
      .type('application/problem+json')
      .send({ type: 'about:blank', title: 'Service not ready', status: 503, code: result.code });
  });

  let stopped: Promise<void> | undefined;
  return {
    app,
    async listen() {
      await app.listen({ host: config.host, port: config.port });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : config.port;
      log.info('http.listening', { count: port });
      return port;
    },
    shutdown() {
      stopped ??= (async () => {
        shuttingDown = true;
        log.info('http.shutdown_started');
        let outcome = 'drained';
        const timer = setTimeout(() => {
          outcome = 'timeout';
          app.server.closeAllConnections();
        }, config.shutdownTimeoutMs);
        try {
          await app.close(); // stops accepting; resolves when in-flight requests are done
        } finally {
          clearTimeout(timer);
          await db.close();
        }
        log.info('http.shutdown_finished', { outcome });
      })();
      return stopped;
    },
  };
}
