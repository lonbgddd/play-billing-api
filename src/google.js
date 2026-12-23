import { google } from 'googleapis';

const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

export class GoogleError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GoogleError';
    this.status = Number(status) || 502;
  }
  get permanent() { return this.status === 400 || this.status === 404 || this.status === 410; }
}

/** Official Google Node.js client for the Google Play Developer API. */
export function createGoogleClient({ packageName }) {
  let credentials;
  const rawCredentials = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawCredentials) {
    try {
      const json = rawCredentials.startsWith('{') ? rawCredentials : Buffer.from(rawCredentials.replace(/\s/g, ''), 'base64').toString('utf8');
      credentials = JSON.parse(json);
      if (credentials.type !== 'service_account' || !credentials.client_email || !credentials.private_key) throw new Error('missing service-account fields');
    } catch (e) {
      throw new Error(`Invalid GOOGLE_SERVICE_ACCOUNT_JSON: provide the complete service-account JSON or its base64 value (${e.message})`);
    }
  }
  const auth = new google.auth.GoogleAuth({ scopes: [PLAY_SCOPE], ...(credentials ? { credentials } : {}) });
  const androidPublisher = google.androidpublisher({ version: 'v3', auth });

  async function call(operation) {
    try { return (await operation()).data; } catch (e) {
      const status = e.response?.status ?? e.code ?? 502;
      const message = e.errors?.[0]?.message || e.response?.data?.error?.message || e.message;
      throw new GoogleError(status, `Google Play API request failed: ${message}`);
    }
  }

  return {
    async getSubscription(token) {
      const r = await call(() => androidPublisher.purchases.subscriptionsv2.get({ packageName, token }));
      if (process.env.DEBUG_HTTP === '1') {
        console.log(JSON.stringify({ dbg: 'google.subscriptionsv2.get', token: `${token.slice(0, 6)}...`, subscriptionState: r.subscriptionState, latestOrderId: r.latestOrderId, ack: r.acknowledgementState, test: r.testPurchase, linked: !!r.linkedPurchaseToken, lineItems: r.lineItems, account: r.externalAccountIdentifiers }));
      }
      const li = r.lineItems?.[0] ?? {};
      const state = String(r.subscriptionState || '').replace('SUBSCRIPTION_STATE_', '');
      return { kind: 'sub', productId: li.productId, state: state === 'IN_GRACE_PERIOD' ? 'GRACE' : state,
        expiresAt: li.expiryTime ? Date.parse(li.expiryTime) : 0, autoRenew: !!li.autoRenewingPlan?.autoRenewEnabled,
        acked: r.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED', orderId: r.latestOrderId ?? null,
        accountId: r.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null, linkedToken: r.linkedPurchaseToken ?? null, test: !!r.testPurchase };
    },
    async getProduct(productId, token) {
      const r = await call(() => androidPublisher.purchases.products.get({ packageName, productId, token }));
      return { kind: 'inapp', productId, state: r.purchaseState === 0 ? 'ACTIVE' : r.purchaseState === 2 ? 'PENDING' : 'REVOKED',
        expiresAt: 0, autoRenew: false, acked: r.acknowledgementState === 1, orderId: r.orderId ?? null,
        accountId: r.obfuscatedExternalAccountId ?? null, linkedToken: null, test: r.purchaseType === 0 };
    },
    async acknowledge(kind, productId, token) {
      await call(() => kind === 'sub'
        ? androidPublisher.purchases.subscriptions.acknowledge({ packageName, subscriptionId: productId, token, requestBody: {} })
        : androidPublisher.purchases.products.acknowledge({ packageName, productId, token, requestBody: {} }));
    },
  };
}
