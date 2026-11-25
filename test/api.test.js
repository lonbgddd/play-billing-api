import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createCache } from '../src/cache.js';
import { createService } from '../src/service.js';
import { buildApp } from '../src/app.js';
import { GoogleError } from '../src/google.js';
import { createTokens } from '../src/token.js';
import { randomBytes } from 'node:crypto';

const cfg = {
  packageName: 'com.x.app', lifetimeProducts: new Set(['lifetime']),
  cacheMax: 100, cacheTtlMs: 60_000, verifyThrottleMs: 30_000,
};

async function setup(overrides = {}) {
  const calls = { get: 0, ack: 0 };
  let sub = {
    kind: 'sub', productId: 'pro_month', state: 'ACTIVE', expiresAt: Date.now() + 30 * 864e5,
    autoRenew: true, acked: false, orderId: 'GPA.1', accountId: 'u1', linkedToken: null, test: false,
  };
  const google = {
    set: (v) => (sub = { ...sub, ...v }),
    async getSubscription() { calls.get++; if (overrides.fail) throw overrides.fail; return { ...sub }; },
    async getProduct() { calls.get++; return { kind: 'inapp', productId: 'lifetime', state: 'ACTIVE', expiresAt: 0, acked: true, accountId: 'u1', test: false }; },
    async acknowledge() { calls.ack++; },
  };
  const db = openDb(':memory:');
  const cache = createCache({ max: 100, ttl: 60_000 });
  const service = createService({ cfg, db, cache, google, log: {} });
  const tokens = createTokens({ keyBase64: randomBytes(32).toString('base64') });
  const app = buildApp({ cfg, service, tokens, verifyPush: async (h) => h === 'Bearer ok', logger: false });
  await app.ready();
  const tok = (sub) => tokens.issue(sub).then((r) => r.token);
  return { app, google, calls, db, tok, service, tokens };
}
const auth = (t) => ({ authorization: `Bearer ${t}` });

test('verify -> acknowledge -> status (cached + ETag/304)', async () => {
  const { app, calls, tok } = await setup();
  const h = auth(await tok('u1'));
  const v = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: h, payload: { purchaseToken: 'T1' } });
  assert.equal(v.statusCode, 200);
  assert.equal(v.json().entitled, true);
  assert.equal(calls.ack, 1);

  const s1 = await app.inject({ method: 'GET', url: '/v1/me/status', headers: h });
  assert.equal(s1.json().state, 'ACTIVE');
  const etag = s1.headers.etag;
  const s2 = await app.inject({ method: 'GET', url: '/v1/me/status', headers: { ...h, 'if-none-match': etag } });
  assert.equal(s2.statusCode, 304);

  // re-verify within throttle window -> no extra Google call
  await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: h, payload: { purchaseToken: 'T1' } });
  assert.equal(calls.get, 1);
});

test('token cannot be claimed by another user', async () => {
  const { app, google, tok } = await setup();
  google.set({ accountId: null });
  await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: auth(await tok('u1')), payload: { purchaseToken: 'T1' } });
  const r = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: auth(await tok('u2')), payload: { purchaseToken: 'T1' } });
  assert.equal(r.statusCode, 409);
});

test('obfuscated account mismatch is rejected', async () => {
  const { app, tok } = await setup();
  const r = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: auth(await tok('someone-else')), payload: { purchaseToken: 'T9' } });
  assert.equal(r.statusCode, 403);
});

test('RTDN renewal updates expiry and busts the cache; refund revokes', async () => {
  const { app, google, tok } = await setup();
  const h = auth(await tok('u1'));
  await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: h, payload: { purchaseToken: 'T1' } });
  const before = (await app.inject({ method: 'GET', url: '/v1/me/status', headers: h })).json().expiresAt;

  google.set({ expiresAt: before + 30 * 864e5 });
  const push = (payload, id) => app.inject({
    method: 'POST', url: '/v1/google/rtdn', headers: { authorization: 'Bearer ok' },
    payload: { message: { messageId: id, data: Buffer.from(JSON.stringify(payload)).toString('base64') } },
  });
  let r = await push({ packageName: 'com.x.app', subscriptionNotification: { notificationType: 2, purchaseToken: 'T1', subscriptionId: 'pro_month' } }, 'm1');
  assert.equal(r.statusCode, 204);
  const after = (await app.inject({ method: 'GET', url: '/v1/me/status', headers: h })).json().expiresAt;
  assert.equal(after, before + 30 * 864e5);

  r = await push({ packageName: 'com.x.app', voidedPurchaseNotification: { purchaseToken: 'T1' } }, 'm2');
  const st = (await app.inject({ method: 'GET', url: '/v1/me/status', headers: h })).json();
  assert.equal(st.entitled, false);
  assert.equal(st.state, 'REVOKED');
});

test('RTDN rejects unauthenticated pushes', async () => {
  const { app } = await setup();
  const r = await app.inject({ method: 'POST', url: '/v1/google/rtdn', payload: { message: { data: 'e30=' } } });
  assert.equal(r.statusCode, 401);
});

test('expired subscription is not entitled; unknown user is NONE', async () => {
  const { app, google, tok } = await setup();
  google.set({ state: 'EXPIRED', expiresAt: Date.now() - 1000 });
  const h = auth(await tok('u1'));
  await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: h, payload: { purchaseToken: 'T1' } });
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me/status', headers: h })).json().entitled, false);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me/status', headers: auth(await tok('nobody')) })).json().state, 'NONE');
});

test('google outage -> 502, invalid token -> 422, no auth -> 401', async () => {
  let s = await setup({ fail: new GoogleError(503, 'down') });
  let r = await s.app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: auth(await s.tok('u1')), payload: { purchaseToken: 'T' } });
  assert.equal(r.statusCode, 502);
  s = await setup({ fail: new GoogleError(404, 'nf') });
  r = await s.app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: auth(await s.tok('u1')), payload: { purchaseToken: 'T' } });
  assert.equal(r.statusCode, 422);
  r = await s.app.inject({ method: 'GET', url: '/v1/me/status' });
  assert.equal(r.statusCode, 401);
});

test('verification preserves Google failure diagnostics without exposing them to clients', async () => {
  for (const status of [401, 403, 429, 503]) {
    const cause = new GoogleError(status, 'upstream diagnostic');
    const { service, app, tok, db } = await setup({ fail: cause });
    try {
      await assert.rejects(service.verify('u1', { purchaseToken: 'T' }), (err) => {
        assert.equal(err.status, 502);
        assert.equal(err.cause, cause);
        assert.equal(err.cause.status, status);
        assert.match(err.message, status === 401 || status === 403 ? /authentication or permissions/ : /temporarily unavailable/);
        return true;
      });
      const response = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: auth(await tok('u1')), payload: { purchaseToken: 'T' } });
      assert.equal(response.statusCode, 502);
      assert.match(response.json().error, status === 401 || status === 403 ? /authentication or permissions/ : /temporarily unavailable/);
      assert.ok(!response.body.includes('upstream diagnostic'));
      assert.equal(await db.q.byToken.get('T'), undefined);
    } finally {
      await app.close();
      db.db.close();
    }
  }
});

test('lifetime one-time product', async () => {
  const { app, tok } = await setup();
  const h = auth(await tok('u1'));
  const r = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: h, payload: { purchaseToken: 'L1', kind: 'inapp', productId: 'lifetime' } });
  assert.equal(r.json().lifetime, true);
  assert.equal(r.json().entitled, true);
});

test('reconcile refreshes stale rows', async () => {
  const { app, google, tok, service, db } = await setup();
  const h = auth(await tok('u1'));
  await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: h, payload: { purchaseToken: 'T1' } });
  // simulate: expiry passed locally, renewal RTDN was missed
  db.db.prepare('UPDATE purchases SET expires_at = ?, checked_at = 0').run(Date.now() - 1000);
  google.set({ expiresAt: Date.now() + 30 * 864e5 });
  assert.equal(await service.reconcile(), 1);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me/status', headers: h })).json().entitled, true);
});

test('device login: 7-day encrypted token, usable immediately, opaque to the client', async () => {
  const { app } = await setup();
  const r = await app.inject({ method: 'POST', url: '/v1/auth/device', payload: { deviceId: 'device-abc-123' } });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b.expiresIn, 7 * 24 * 3600);
  assert.ok(Math.abs(b.expiresAt - (Date.now() + 7 * 864e5)) < 5000);
  assert.equal(b.status.state, 'NONE');
  assert.equal(b.accessToken.split('.').length, 5); // JWE compact form
  const plain = Buffer.from(b.accessToken.split('.')[1] + b.accessToken.split('.')[3], 'base64url').toString('latin1');
  assert.ok(!b.accessToken.includes('device-abc-123') && !plain.includes('device-abc-123'));

  const s = await app.inject({ method: 'GET', url: '/v1/me/status', headers: auth(b.accessToken) });
  assert.equal(s.statusCode, 200);
});

test('expired / tampered / foreign tokens are rejected, bad deviceId is 400', async () => {
  const { app, tokens } = await setup();
  const { token: old } = await tokens.issue('device-abc-123', -60);
  let r = await app.inject({ method: 'GET', url: '/v1/me/status', headers: auth(old) });
  assert.equal(r.statusCode, 401);
  assert.equal(r.json().error, 'token_expired');

  const { token } = await tokens.issue('device-abc-123');
  const bad = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA');
  r = await app.inject({ method: 'GET', url: '/v1/me/status', headers: auth(bad) });
  assert.equal(r.statusCode, 401);
  assert.equal(r.json().error, 'unauthorized');

  const other = createTokens({ keyBase64: randomBytes(32).toString('base64') });
  r = await app.inject({ method: 'GET', url: '/v1/me/status', headers: auth((await other.issue('device-abc-123')).token) });
  assert.equal(r.statusCode, 401);

  r = await app.inject({ method: 'POST', url: '/v1/auth/device', payload: { deviceId: 'x y' } });
  assert.equal(r.statusCode, 400);
});

test('Flutter local verification JSON is accepted and Google determines entitlement', async () => {
  const { app, tok, calls, google, db } = await setup();
  try {
    const headers = auth(await tok('u1'));
    const productId = JSON.stringify({ packageName: cfg.packageName, productId: 'pro_month', purchaseToken: 'T1', orderId: 'GPA.' + '1'.repeat(250), purchaseState: 0 });
    const payload = { purchaseToken: 'T1', productId, kind: 'sub' };
    const response = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers, payload });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().productId, 'pro_month');
    assert.equal(response.json().entitled, true);
    assert.equal(calls.get, 1);
    assert.equal(calls.ack, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me/status', headers })).json().entitled, true);
    google.set({ state: 'EXPIRED', expiresAt: Date.now() - 1000 });
    const expired = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers, payload: { ...payload, purchaseToken: 'T2', productId: productId.replace('T1', 'T2') } });
    assert.equal(expired.json().entitled, false);
  } finally { await app.close(); db.db.close(); }
});

test('malformed and mismatched local verification data cannot grant access', async () => {
  const cases = [
    '{broken',
    JSON.stringify({ productId: 'pro_month', packageName: 'wrong.package' }),
    JSON.stringify({ productId: 'pro_month', purchaseToken: 'other' }),
    JSON.stringify({ productId: 'pro_month', token: 'other' }),
    JSON.stringify({ purchaseToken: 'T1' }),
    JSON.stringify({ productId: 'wrong_product' }),
  ];
  for (const productId of cases) {
    const { app, tok, db, calls } = await setup();
    try {
      const r = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers: auth(await tok('u1')), payload: { purchaseToken: 'T1', productId } });
      assert.equal(r.statusCode, 400, productId);
      assert.equal(calls.ack, 0);
      assert.equal(await db.q.byToken.get('T1'), undefined);
    } finally { await app.close(); db.db.close(); }
  }
});

test('cached verification still rejects a different product', async () => {
  const { app, tok, db } = await setup();
  try {
    const headers = auth(await tok('u1'));
    await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers, payload: { purchaseToken: 'T1', productId: 'pro_month' } });
    const r = await app.inject({ method: 'POST', url: '/v1/purchases/verify', headers, payload: { purchaseToken: 'T1', productId: 'different' } });
    assert.equal(r.statusCode, 400);
  } finally { await app.close(); db.db.close(); }
});
