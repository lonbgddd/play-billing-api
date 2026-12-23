import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createCache } from './cache.js';
import { createGoogleClient } from './google.js';
import { createService } from './service.js';
import { buildApp, createPushVerifier } from './app.js';
import { createTokens } from './token.js';

import { startTelegramWorker } from './telegram.js';

const cfg = loadConfig();
const db = openDb(cfg.dbPath, cfg.databaseUrl);
if (db.ready) await db.ready;
const cache = createCache({ max: cfg.cacheMax, ttl: cfg.cacheTtlMs });
const google = createGoogleClient({ packageName: cfg.packageName });

if (!cfg.pubsubAudience || !cfg.pubsubServiceAccount) {
  console.warn('WARNING: PUBSUB_AUDIENCE / PUBSUB_SA_EMAIL is empty -> every RTDN push will be rejected with 401');
}

let app;
const log = { error: (...a) => app.log.error(...a), warn: (...a) => app.log.warn(...a) };
const service = createService({ cfg, db, cache, google, log });
app = buildApp({
  cfg,
  service,
  tokens: createTokens({ keyBase64: cfg.tokenKey }),
  verifyPush: createPushVerifier({ audience: cfg.pubsubAudience, serviceAccount: cfg.pubsubServiceAccount }),
});

// Daily-ish safety net; unref so it never blocks shutdown
const timer = setInterval(() => service.reconcile().catch((e) => app.log.error(e)), cfg.reconcileEveryMs);
timer.unref();
const stopTelegram = startTelegramWorker(cfg, db.q, app.log);

const stop = async () => {
  clearInterval(timer);
  await stopTelegram();
  await app.close();
  db.db.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

await app.listen({ port: cfg.port, host: '0.0.0.0' });
