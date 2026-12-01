// Web Crypto only, so the same code runs on Cloudflare Workers and Node 22.
const enc = new TextEncoder();
const subtle = crypto.subtle;

const b64url = (bytes: Uint8Array) => {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64url = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
};
export const fromBase64 = (s: string) => Uint8Array.from(atob(s.trim()), c => c.charCodeAt(0));
const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');

export const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
export const sha256Hex = async (s: string) => hex(await subtle.digest('SHA-256', enc.encode(s)));

/** Constant-time comparison of two strings (compares SHA-256 digests, so length doesn't leak). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(v => subtle.digest('SHA-256', enc.encode(v))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0; for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
export const newId = (len = 10) => Array.from(randomBytes(len), (b: number) => ALPHABET[b % ALPHABET.length]).join('');
export const newToken = (kind: 'o' | 'r') => `${kind}.${b64url(randomBytes(24))}`;

/**
 * Field-level encryption for phone numbers (UK GDPR Art. 32). A copy of the database
 * is useless without the key, which is kept as a secret outside the database.
 */
export interface Vault {
  encrypt(plain: string): Promise<string>;
  decrypt(stored: string): Promise<string>;
  /** Deterministic keyed hash: spot duplicates and rate-limit without storing the value. */
  blindIndex(plain: string): Promise<string>;
}

export async function createVault(masterKey: Uint8Array): Promise<Vault> {
  if (masterKey.length !== 32) throw new Error('DATA_KEY must be 32 bytes (base64-encoded)');
  const base = await subtle.importKey('raw', masterKey, 'HKDF', false, ['deriveKey']);
  // Algorithm params typed loosely so this compiles against both Node and Workers type definitions.
  const derive = (info: string, alg: any, usages: ('encrypt' | 'decrypt' | 'sign')[]) =>
    subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) }, base, alg, false, usages);
  const encKey = await derive('flowride:enc:v1', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']);
  const macKey = await derive('flowride:mac:v1', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']);
  return {
    async encrypt(plain) {
      const iv = randomBytes(12);
      const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, encKey, enc.encode(plain)));
      const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
      return 'v1.' + b64url(out);
    },
    async decrypt(stored) {
      if (!stored.startsWith('v1.')) throw new Error('Unknown ciphertext format');
      const buf = unb64url(stored.slice(3));
      const pt = await subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12) }, encKey, buf.subarray(12));
      return new TextDecoder().decode(pt);
    },
    async blindIndex(plain) {
      return hex(await subtle.sign('HMAC', macKey, enc.encode(plain)));
    },
  };
}
