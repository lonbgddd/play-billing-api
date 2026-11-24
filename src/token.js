import { EncryptJWT, jwtDecrypt, errors } from 'jose';

export const TOKEN_TTL_SEC = 7 * 24 * 3600; // 7 days

const DEVICE_ID_RX = /^[A-Za-z0-9._-]{8,128}$/;
export const isValidDeviceId = (v) => typeof v === 'string' && DEVICE_ID_RX.test(v);

/**
 * Stateless access tokens: an encrypted JWT (JWE, A256GCM).
 *  - everything (uid, device, iat, exp) lives INSIDE the token and is unreadable to clients
 *  - nothing is stored server-side, so there is nothing to clean up when a token expires
 *  - tampering fails authentication of the ciphertext
 * TOKEN_KEY = base64 of 32 random bytes:  openssl rand -base64 32
 */
export function createTokens({ keyBase64, ttlSec = TOKEN_TTL_SEC }) {
  const key = Buffer.from(keyBase64, 'base64');
  if (key.length !== 32) throw new Error('TOKEN_KEY must be base64 of exactly 32 bytes');

  return {
    ttlSec,
    async issue(deviceId, ttl = ttlSec) {
      const now = Math.floor(Date.now() / 1000);
      const token = await new EncryptJWT({ did: deviceId })
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setSubject(deviceId) // the user id == device id
        .setIssuedAt(now)
        .setExpirationTime(now + ttl)
        .encrypt(key);
      return { token, expiresAt: (now + ttl) * 1000 };
    },
    /** @returns {Promise<string>} userId  | throws {expired:boolean} */
    async verify(token) {
      try {
        const { payload } = await jwtDecrypt(token, key, { clockTolerance: 5 });
        if (!payload.sub) throw new Error('no sub');
        return payload.sub;
      } catch (e) {
        const err = new Error('invalid token');
        err.expired = e instanceof errors.JWTExpired;
        throw err;
      }
    },
  };
}
