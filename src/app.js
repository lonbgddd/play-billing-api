import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { OAuth2Client } from 'google-auth-library';
import { HttpError, toStatus } from './service.js';
import { isValidDeviceId } from './token.js';

/** Default Pub/Sub push authenticator: verifies the OIDC token Google attaches to each push. */
export function createPushVerifier({ audience, serviceAccount }) {
  const oauth = new OAuth2Client();
  return async (authHeader) => {
    const idToken = (authHeader || '').replace(/^Bearer /i, '');
    if (!idToken) return false;
    try {
      const ticket = await oauth.verifyIdToken({ idToken, audience });
      const p = ticket.getPayload();
      return !!p?.email_verified && p.email === serviceAccount;
    } catch {
      return false;
    }
  };
}

export function buildApp({ cfg, service, tokens, verifyPush, logger = true }) {
  const app = Fastify({ logger, bodyLimit: 16 * 1024, trustProxy: true });
  app.register(rateLimit, { global: false });

  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof HttpError ? err.status : err.statusCode || 500;
    if (status >= 500) app.log.error({ err, upstreamStatus: err.cause?.status });
    reply.code(status).send({ error: status >= 500 && !(err instanceof HttpError) ? 'internal_error' : err.message });
  });

  // Bearer <accessToken>  ->  req.userId   (decrypted from the token, no DB / no cache lookup)
  const auth = async (req) => {
    const t = (req.headers.authorization || '').replace(/^Bearer /i, '');
    if (!t) throw new HttpError(401, 'unauthorized');
    try {
      req.userId = await tokens.verify(t);
    } catch (e) {
      throw new HttpError(401, e.expired ? 'token_expired' : 'unauthorized');
    }
  };
  const byUser = (r) => r.userId || r.ip;

  app.get('/healthz', async () => ({ ok: true }));

  // ── Device login: client only sends its device id, gets a 7-day encrypted token back.
  app.post(
    '/v1/auth/device',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['deviceId'],
          properties: { deviceId: { type: 'string', maxLength: 128 } },
        },
      },
    },
    async (req, reply) => {
      const { deviceId } = req.body;
      if (!isValidDeviceId(deviceId)) throw new HttpError(400, 'invalid deviceId');
      const { token, expiresAt } = await tokens.issue(deviceId);
      reply.header('Cache-Control', 'no-store');
      return {
        accessToken: token,
        tokenType: 'Bearer',
        expiresIn: tokens.ttlSec,
        expiresAt,
        status: toStatus(await service.getRow(deviceId)), // saves the client a second round trip
      };
    },
  );

  // ── Client confirms a purchase right after Google Play Billing returns it
  app.post(
    '/v1/purchases/verify',
    {
      preHandler: auth,
      config: { rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: byUser } },
      schema: {
        body: {
          type: 'object',
          required: ['purchaseToken'],
          properties: {
            purchaseToken: { type: 'string', maxLength: 2048 },
            productId: { type: 'string', maxLength: 12000 },
            kind: { enum: ['sub', 'inapp'] },
          },
        },
      },
    },
    async (req, reply) => {
      const status = await service.verify(req.userId, req.body);
      reply.header('Cache-Control', 'no-store');
      return status;
    },
  );

  // ── Current entitlement. Served from RAM; ETag => 304 with an empty body.
  app.get(
    '/v1/me/status',
    {
      preHandler: auth,
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: byUser } },
    },
    async (req, reply) => {
      const now = Date.now();
      const row = await service.getRow(req.userId);
      const status = toStatus(row, now);

      const etag = `W/"${row ? row.updated_at : 0}-${status.entitled ? 1 : 0}"`;
      // never let a client cache past the moment access ends
      const untilExpiry = status.entitled && status.expiresAt ? Math.floor((status.expiresAt - now) / 1000) : 60;
      reply.header('ETag', etag);
      reply.header('Cache-Control', `private, max-age=${Math.max(0, Math.min(60, untilExpiry))}`);
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      return status;
    },
  );

  // ── Google Play Real-time developer notifications (Pub/Sub push)
  app.post('/v1/google/rtdn', { schema: { body: { type: 'object' } } }, async (req, reply) => {
    if (!(await verifyPush(req.headers.authorization))) throw new HttpError(401, 'unauthorized');
    const m = req.body?.message;
    if (!m?.data) throw new HttpError(400, 'bad message');
    let payload;
    try {
      payload = JSON.parse(Buffer.from(m.data, 'base64').toString('utf8'));
    } catch {
      return reply.code(204).send(); // malformed: ack, retrying will not help
    }
    await service.handleNotification(payload, m.messageId);
    return reply.code(204).send();
  });

  return app;
}
