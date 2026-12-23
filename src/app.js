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

  // DEBUG_HTTP=1: log what clients / Pub/Sub send and what we answer (secrets masked)
  if (process.env.DEBUG_HTTP === '1') {
    const mask = (s) => (typeof s === 'string' && s.length > 12 ? `${s.slice(0, 6)}...${s.slice(-4)}` : s);
    app.addHook('preHandler', async (req) => {
      if (req.url === '/healthz') return;
      const body = req.body && typeof req.body === 'object' ? { ...req.body } : req.body;
      if (body?.purchaseToken) body.purchaseToken = mask(body.purchaseToken);
      let rtdn;
      if (body?.message?.data) {
        try {
          rtdn = JSON.parse(Buffer.from(body.message.data, 'base64').toString('utf8'));
          const n = rtdn?.subscriptionNotification || rtdn?.oneTimeProductNotification || rtdn?.voidedPurchaseNotification;
          if (n?.purchaseToken) n.purchaseToken = mask(n.purchaseToken);
        } catch { rtdn = 'undecodable'; }
        body.message = { ...body.message, data: '<base64>' };
      }
      req.log.info({ dbg: 'in', method: req.method, url: req.url, ip: req.ip, auth: mask(req.headers.authorization), body, rtdn }, 'DEBUG request');
    });
    app.addHook('onSend', async (req, reply, payload) => {
      if (req.url === '/healthz') return payload;
      const out = typeof payload === 'string'
        ? payload.replace(/("(?:accessToken|purchaseToken)":")([^"]{6})[^"]*([^"]{4})"/g, '$1$2...$3"').slice(0, 2000)
        : payload ? '<non-string payload>' : '';
      req.log.info({ dbg: 'out', url: req.url, status: reply.statusCode, body: out }, 'DEBUG response');
      return payload;
    });
  }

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
    if (!(await verifyPush(req.headers.authorization))) {
      req.log.warn('rtdn rejected: OIDC failed (check PUBSUB_AUDIENCE / PUBSUB_SA_EMAIL)');
      throw new HttpError(401, 'unauthorized');
    }
    const m = req.body?.message;
    if (!m?.data) throw new HttpError(400, 'bad message');
    let payload;
    try {
      payload = JSON.parse(Buffer.from(m.data, 'base64').toString('utf8'));
    } catch {
      return reply.code(204).send(); // malformed: ack, retrying will not help
    }
    const result = await service.handleNotification(payload, m.messageId);
    const n = payload.subscriptionNotification;
    req.log.info({ messageId: m.messageId, result, pkg: payload.packageName, type: n?.notificationType, sku: n?.subscriptionId, token: n?.purchaseToken?.slice(0, 8) }, 'rtdn handled');
    return reply.code(204).send();
  });

  return app;
}
