import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyBaseLogger, FastifyInstance, RawServerDefault } from 'fastify';
import { errorBody } from './errors';

export const SERVER_BUSY_MESSAGE = 'The server is busy and did not answer in time. Try again in a minute.';

/**
 * Answers 503 `server_busy` to any request still unanswered after `ms`.
 *
 * The web container proxies /api through Next.js, which gives up after about 30 seconds and returns a bare 500
 * ("socket hang up"). When the database stalls (slow disk under Docker Desktop, for example) the browser then shows
 * "Request failed (500)" with nothing to act on. Answering first, with a reason and Retry-After, keeps the message
 * honest. A handler that finishes later is ignored by Fastify (logged as "Reply was already sent").
 * WebSocket upgrades are long lived by design and never get a deadline. `ms` 0 disables it.
 */
export function installRequestDeadline<L extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, L>,
  ms: number,
): void {
  if (!ms) return;
  app.addHook('onRequest', async (req, reply) => {
    if (req.headers.upgrade) return;
    const timer = setTimeout(() => {
      if (reply.sent) return;
      req.log.warn({ route: req.routeOptions?.url, ms }, 'request deadline reached, answered 503');
      void reply.code(503).header('retry-after', '30').send(errorBody('server_busy', SERVER_BUSY_MESSAGE));
    }, ms);
    timer.unref?.();
    reply.raw.once('close', () => clearTimeout(timer)); // the response finished or the client went away
  });
}

/** postgres.js and socket error codes that mean "the database is not answering", as opposed to a bug in a query. */
const DB_UNAVAILABLE = new Set([
  'CONNECT_TIMEOUT', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  '57P01', '57P03', '53300', // admin_shutdown, cannot_connect_now, too_many_connections
]);

export function isDatabaseUnavailable(err: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (!err) return false;
  if (typeof err.code === 'string' && DB_UNAVAILABLE.has(err.code)) return true;
  return typeof err.message === 'string' && /\bCONNECT_TIMEOUT\b|connection (?:terminated|refused)/i.test(err.message);
}
