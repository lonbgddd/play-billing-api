const env = process.env;
const need = (k) => {
  const v = env[k];
  if (!v) throw new Error(`Missing env ${k}`);
  return v;
};

export function loadConfig() {
  return {
    port: Number(env.PORT || 3000),
    databaseUrl: env.DATABASE_URL || env.MYSQL_URL || '',
    dbPath: env.DB_PATH || './data/billing.db',
    tokenKey: need('TOKEN_KEY'), // base64, 32 bytes
    packageName: need('PACKAGE_NAME'),
    // one-time products that grant permanent access (comma separated)
    lifetimeProducts: new Set((env.LIFETIME_PRODUCTS || '').split(',').map((s) => s.trim()).filter(Boolean)),
    // Pub/Sub push auth (RTDN)
    pubsubAudience: env.PUBSUB_AUDIENCE || '',
    pubsubServiceAccount: env.PUBSUB_SA_EMAIL || '',
    telegramToken: env.TELEGRAM_BOT_TOKEN?.trim(),
    telegramChat: env.TELEGRAM_CHAT_ID?.trim(),
    // cache
    cacheMax: Number(env.CACHE_MAX || 20000),
    cacheTtlMs: Number(env.CACHE_TTL_SEC || 600) * 1000,
    // minimum gap between two Google calls for the same token
    verifyThrottleMs: Number(env.VERIFY_THROTTLE_SEC || 30) * 1000,
    reconcileEveryMs: Number(env.RECONCILE_MIN || 360) * 60_000,
  };
}
