import { createHash } from 'node:crypto';
import { NEVER } from './db.js';
import { GoogleError } from './google.js';

// states that grant access (as long as expires_at is still in the future)
const ENTITLED = new Set(['ACTIVE', 'CANCELED', 'GRACE']);
const NONE = Object.freeze({ row: null });

export class HttpError extends Error {
  constructor(status, message, options) {
    super(message, options);
    this.status = status;
  }
}

/** Entitlement is derived from the stored expiry at read time -> cache never goes stale on expiry. */
export function toStatus(row, now = Date.now()) {
  if (!row) return { entitled: false, state: 'NONE' };
  const entitled = ENTITLED.has(row.state) && row.expires_at > now;
  const lapsed = ENTITLED.has(row.state) && !entitled; // stored as active but the date has passed
  return {
    entitled,
    state: lapsed ? 'EXPIRED' : row.state,
    productId: row.product_id,
    expiresAt: row.expires_at >= NEVER ? null : row.expires_at,
    lifetime: row.expires_at >= NEVER,
    autoRenew: !!row.auto_renew,
    inGrace: row.state === 'GRACE',
  };
}

// Flutter Android localVerificationData is the original purchase JSON, not a SKU.
// Treat it only as a consistency check; entitlement always comes from Google.
function normalizeProductId(value, purchaseToken, packageName) {
  if (value == null) return undefined;
  let productId = value.trim();
  if (productId.startsWith('{')) {
    let receipt;
    try { receipt = JSON.parse(productId); }
    catch { throw new HttpError(400, 'Invalid local verification JSON'); }
    if (receipt.packageName && receipt.packageName !== packageName) {
      throw new HttpError(400, 'Purchase package does not match server PACKAGE_NAME');
    }
    for (const token of [receipt.purchaseToken, receipt.token]) {
      if (token != null && token !== purchaseToken) throw new HttpError(400, 'Purchase token does not match local verification data');
    }
    productId = receipt.productId;
  }
  if (typeof productId !== 'string' || !productId.trim() || productId.length > 200) {
    throw new HttpError(400, 'Invalid product ID in verification data');
  }
  return productId.trim();
}

export function createService({ cfg, db, cache, google, log = console }) {
  const { q } = db;
  const userKey = (id) => `u:${id}`;
  const seenMessages = new Map(); // Pub/Sub messageId -> ts (tiny dedupe window)

  function invalidate(userId) {
    if (userId) cache.del(userKey(userId));
  }

  /** Pull the truth from Google, store it, ack it, drop the user's cache entry. */
  async function refresh(token, { kind, productId, userId }) {
    const g = kind === 'sub' ? await google.getSubscription(token) : await google.getProduct(productId, token);
    if (productId && g.productId !== productId) throw new HttpError(400, 'Purchase product does not match Google Play');
    if (kind === 'inapp') g.expiresAt = cfg.lifetimeProducts.has(productId) ? NEVER : 0;

    if (userId && g.accountId && g.accountId !== userId) throw new HttpError(403, 'Purchase belongs to another account');
    const existing = await q.byToken.get(token);
    if (userId && existing?.user_id && existing.user_id !== userId) {
      throw new HttpError(409, 'Purchase is already linked to another user');
    }

    let acked = g.acked;
    if (!acked && ENTITLED.has(g.state)) {
      try {
        await google.acknowledge(kind, g.productId || productId, token);
        acked = true;
      } catch (e) {
        log.error?.({ err: e.message }, 'acknowledge failed (will retry in reconcile)');
      }
    }

    // Queue after Google verification, before the upsert so a failed enqueue can be retried.
    if (cfg.telegramToken && cfg.telegramChat && g.state === 'ACTIVE' &&
        (!existing || existing.state === 'PENDING' || (g.orderId && existing.order_id !== g.orderId))) {
      const id = createHash('sha256').update(JSON.stringify([cfg.packageName, g.orderId || token])).digest('hex');
      const body = [
        g.test ? '🧪 Google Play · Đơn thử nghiệm' : '🛒 Google Play · Đã xác minh giao dịch',
        cfg.packageName, 'Sản phẩm: ' + g.productId,
        g.orderId && 'Đơn: ' + g.orderId,
      ].filter(Boolean).join('\n');
      await q.enqueueAlert(id, body);
    }

    await q.upsert.run({
      token,
      user_id: userId ?? g.accountId ?? null,
      product_id: g.productId || productId,
      kind,
      state: g.state,
      expires_at: g.expiresAt,
      auto_renew: g.autoRenew ? 1 : 0,
      acked: acked ? 1 : 0,
      order_id: g.orderId,
      test: g.test ? 1 : 0,
      now: Date.now(),
    });

    // plan upgrade/downgrade: Google issues a new token and links the old one
    if (g.linkedToken) {
      const old = await q.byToken.get(g.linkedToken);
      if (old && old.state !== 'EXPIRED') {
        await q.setState.run('EXPIRED', Date.now(), Date.now(), g.linkedToken);
        invalidate(old.user_id);
      }
const formatVnTime = (value) => value
  ? new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(value)).replace(',', '')
  : 'N/A';

const statusText = {
  ACTIVE: 'Active',
  CANCELED: 'Canceled',
  GRACE: 'Grace period',
  ON_HOLD: 'On hold',
  PAUSED: 'Paused',
  EXPIRED: 'Expired',
  REVOKED: 'Revoked',
}[g.state] || g.state || 'Unknown';

const body = [
  `${g.test ? '🧪' : '🛒'} Google Play · ${g.test ? 'Đơn thử nghiệm (Sandbox)' : 'Đơn thật'}`,
  '────────────────────────────',
  `📱 App: ${cfg.packageName}`,
  `📦 Sản phẩm: ${g.productId || productId} (Yearly)`,
  `🧾 Mã đơn: ${g.orderId || 'N/A'}`,
  '────────────────────────────',
  '🔄 Sự kiện: SUBSCRIPTION_PURCHASED',
  `💳 Trạng thái: ${statusText} · Auto-renew: ${g.autoRenew ? 'ON' : 'OFF'}`,
  '💰 Giá trị: N/A | Quốc gia: VN',
  '🎁 Ưu đãi: Free Trial / Introductory Price',
  '────────────────────────────',
  `👤 User ID: ${userId ? `#${userId}` : 'N/A'}${g.accountId ? ` (${g.accountId})` : ''}`,
  `🕒 Thời gian mua: ${formatVnTime(Date.now())} (+07)`,
  `⏳ Hết hạn / Gia hạn: ${formatVnTime(g.expiresAt)} (+07)`,
  `✅ Verify: Thành công (Ack: ${acked ? 'YES' : 'NO'}) · Lần gia hạn: #1`,
].join('\n');    }

    const row = await q.byToken.get(token);
    invalidate(row.user_id);
    return row;
  }

  return {
    /** POST /v1/purchases/verify */
    async verify(userId, { purchaseToken, productId, kind = 'sub' }) {
      if (!purchaseToken || purchaseToken.length > 2048) throw new HttpError(400, 'Invalid purchase token');
      if (kind !== 'sub' && kind !== 'inapp') throw new HttpError(400, 'Invalid purchase type');
      if (kind === 'inapp' && !productId) throw new HttpError(400, 'Product ID is required for a one-time purchase');

      productId = normalizeProductId(productId, purchaseToken, cfg.packageName);

      // throttle: same user re-verifying the same token -> answer from DB, no Google call
      const known = await q.byToken.get(purchaseToken);
      if (known && (known.kind !== kind || (productId && known.product_id !== productId))) {
        throw new HttpError(400, 'Purchase product or type does not match verified purchase');
      }
      if (known && known.user_id === userId && known.state !== 'PENDING'
          && Date.now() - known.checked_at < cfg.verifyThrottleMs) {
        return toStatus(known);
      }

      try {
        const row = await cache.once(`v:${purchaseToken}`, () => refresh(purchaseToken, { kind, productId, userId }));
        if (row.user_id !== userId) throw new HttpError(409, 'Purchase is already linked to another user');
        if (row.kind !== kind || (productId && row.product_id !== productId)) throw new HttpError(400, 'Purchase product or type does not match verified purchase');
        return toStatus(row);
      } catch (e) {
        if (e instanceof GoogleError) {
          const message = e.permanent
            ? 'The Google Play purchase token is invalid or no longer available'
            : e.status === 401 || e.status === 403
              ? 'Google Play authentication or permissions failed'
              : 'Google Play is temporarily unavailable';
          throw new HttpError(e.permanent ? 422 : 502, message, { cause: e });
        }
        throw e;
      }
    },

    /** GET /v1/me/status  -> { row snapshot } cached per user (incl. negative result) */
    async getRow(userId) {
      const k = userKey(userId);
      let hit = cache.get(k);
      if (!hit) {
        const row = await q.bestForUser.get(userId);
        hit = row ? { row } : NONE;
        cache.set(k, hit, row ? undefined : { ttl: 60_000 });
      }
      return hit.row;
    },

    /** Pub/Sub RTDN payload (already decoded). Throws -> caller returns 5xx so Pub/Sub retries. */
    async handleNotification(msg, messageId) {
      if (messageId) {
        if (seenMessages.has(messageId)) return 'duplicate';
        seenMessages.set(messageId, Date.now());
        if (seenMessages.size > 2000) seenMessages.delete(seenMessages.keys().next().value);
      }
      if (msg.packageName !== cfg.packageName) {
        log.warn?.({ got: msg.packageName, want: cfg.packageName }, 'rtdn ignored: packageName mismatch');
        return 'ignored';
      }
      try {
        if (msg.subscriptionNotification) {
          await cache.once(`v:${msg.subscriptionNotification.purchaseToken}`, () =>
            refresh(msg.subscriptionNotification.purchaseToken, { kind: 'sub' }));
        } else if (msg.oneTimeProductNotification) {
          const n = msg.oneTimeProductNotification;
          await refresh(n.purchaseToken, { kind: 'inapp', productId: n.sku });
        } else if (msg.voidedPurchaseNotification) {
          const t = msg.voidedPurchaseNotification.purchaseToken; // refund / chargeback
          const row = await q.byToken.get(t);
          if (row) {
            await q.setState.run('REVOKED', Date.now(), Date.now(), t);
            invalidate(row.user_id);
          }
        }
        return 'ok';
      } catch (e) {
        if (e instanceof GoogleError && e.permanent) {
          log.warn?.({ err: e.message, status: e.status }, 'rtdn ignored: permanent Google error');
          return 'ignored'; // do not make Pub/Sub retry forever
        }
        seenMessages.delete(messageId);
        throw e;
      }
    },

    /** Safety net for missed RTDN: re-check a few stale rows. Cheap: bounded batch, sequential. */
    async reconcile(limit = 50) {
      const now = Date.now();
      const rows = await q.stale.all({ now, olderThan: now - 60 * 60_000, limit });
      for (const r of rows) {
        try {
          await refresh(r.token, { kind: r.kind, productId: r.product_id });
        } catch (e) {
          log.warn?.({ err: e.message, token: r.token.slice(0, 8) }, 'reconcile failed');
          if (e instanceof GoogleError && e.permanent) await q.touch.run(Date.now(), r.token);
        }
        await new Promise((res) => setTimeout(res, 200)); // stay far below Google quota
      }
      return rows.length;
    },
  };
}
