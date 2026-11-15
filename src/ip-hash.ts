/**
 * Keyed hashing of client IP addresses.
 *
 * A deployment that sets IP_HASH_SECRET stores, next to each download, an
 * HMAC-SHA-256 of the client address. Two downloads from the same address get
 * the same hash, so unique clients can be counted on it exactly, and the raw
 * address can be removed once it is no longer needed. The hash cannot be turned
 * back into an address without the secret; with it, a given address can still
 * be tested against a hash, so this is pseudonymisation, not anonymisation.
 */

const HASH_BYTES = 16;

const keys = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    keys.set(secret, key);
  }
  return key;
}

/** The secret IP addresses are hashed with, or null when the deployment has not set one. */
export function getIpHashSecret(env: { IP_HASH_SECRET?: unknown }): string | null {
  const secret = env.IP_HASH_SECRET;
  return typeof secret === 'string' && secret.length > 0 ? secret : null;
}

/** HMAC-SHA-256 of an IP address under the secret, as 32 hexadecimal characters. */
export async function hashIp(secret: string, ip: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await importKey(secret), new TextEncoder().encode(ip));
  return Array.from(new Uint8Array(signature, 0, HASH_BYTES), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * DOWNLOADS_IP_RETENTION_DAYS as a number of days: null when unset, so
 * addresses are kept; undefined when it is not a whole number of days.
 */
export function parseIpRetentionDays(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' && /^\d{1,5}$/.test(value) ? parseInt(value, 10) : undefined;
}

/**
 * Whether a new download is stored with its IP address. It is not when the
 * deployment hashes addresses and keeps them for zero days: the hash alone is
 * then written, and the address never reaches the database. Without a secret
 * the address is the only thing that tells clients apart, so it is always kept.
 */
export function storesIpAddress(env: { IP_HASH_SECRET?: unknown; DOWNLOADS_IP_RETENTION_DAYS?: unknown }): boolean {
  return getIpHashSecret(env) === null || parseIpRetentionDays(env.DOWNLOADS_IP_RETENTION_DAYS) !== 0;
}

/** The hash of an address for this deployment, or null when hashing is not configured. */
export async function hashIpFor(env: { IP_HASH_SECRET?: unknown }, ip: string): Promise<string | null> {
  const secret = getIpHashSecret(env);
  return secret === null ? null : hashIp(secret, ip);
}
