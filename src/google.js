import { GoogleAuth } from 'google-auth-library';

const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

export class GoogleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
  /** token invalid / not found / gone -> never worth retrying */
  get permanent() {
    return this.status === 400 || this.status === 404 || this.status === 410;
  }
}

/**
 * Thin REST client (no `googleapis` package: it costs ~100 MB of RAM on import).
 * Credentials come from GOOGLE_APPLICATION_CREDENTIALS (service account JSON).
 */
export function createGoogleClient({ packageName }) {
  let credentials;
  const rawCredentials = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawCredentials) {
    try {
      // Accept either the JSON document itself or a base64-encoded document.
      const json = rawCredentials.startsWith('{')
        ? rawCredentials
        : Buffer.from(rawCredentials.replace(/\s/g, ''), 'base64').toString('utf8');
      credentials = JSON.parse(json);
      if (credentials.type !== 'service_account' || !credentials.client_email || !credentials.private_key) {
        throw new Error('missing service-account fields');
      }
    } catch (e) {
      throw new Error(
        `Invalid GOOGLE_SERVICE_ACCOUNT_JSON: set the complete service-account JSON or its base64 value (${e.message})`,
      );
    }
  }
  const auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/androidpublisher'],
    ...(credentials ? { credentials } : {}),
  });
  let client;

  async function call(method, url, data) {
    client ??= await auth.getClient();
    try {
      const res = await client.request({ method, url, data, timeout: 10_000 });
      return res.data;
    } catch (e) {
      throw new GoogleError(e.response?.status ?? 502, e.message);
    }
  }
  const enc = encodeURIComponent;

  return {
    async getSubscription(token) {
      const r = await call('GET', `${BASE}/${packageName}/purchases/subscriptionsv2/tokens/${enc(token)}`);
      const li = r.lineItems?.[0] ?? {};
      const state = String(r.subscriptionState || '').replace('SUBSCRIPTION_STATE_', '');
      return {
        kind: 'sub',
        productId: li.productId,
        state: state === 'IN_GRACE_PERIOD' ? 'GRACE' : state,
        expiresAt: li.expiryTime ? Date.parse(li.expiryTime) : 0,
        autoRenew: !!li.autoRenewingPlan?.autoRenewEnabled,
        acked: r.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
        orderId: r.latestOrderId ?? null,
        accountId: r.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
        linkedToken: r.linkedPurchaseToken ?? null,
        test: !!r.testPurchase,
      };
    },

    async getProduct(productId, token) {
      const r = await call('GET', `${BASE}/${packageName}/purchases/products/${enc(productId)}/tokens/${enc(token)}`);
      return {
        kind: 'inapp',
        productId,
        state: r.purchaseState === 0 ? 'ACTIVE' : r.purchaseState === 2 ? 'PENDING' : 'REVOKED',
        expiresAt: 0, // filled by service (lifetime)
        autoRenew: false,
        acked: r.acknowledgementState === 1,
        orderId: r.orderId ?? null,
        accountId: r.obfuscatedExternalAccountId ?? null,
        linkedToken: null,
        test: r.purchaseType === 0,
      };
    },

    async acknowledge(kind, productId, token) {
      const path = kind === 'sub' ? 'subscriptions' : 'products';
      await call('POST', `${BASE}/${packageName}/purchases/${path}/${enc(productId)}/tokens/${enc(token)}:acknowledge`, {});
    },
  };
}
