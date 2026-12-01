// Web Push "alerts" (RFC 8030 + VAPID, RFC 8292) using only Web Crypto, so it runs on Workers and Node.
// Pushes carry no data at all: the phone shows a generic "you have an update" message and the app
// fetches the details itself. So no names or other details pass through Google/Apple/Mozilla
// push servers or appear on a locked screen.
import type { Db } from './db.ts';
import type { Vault } from './crypto.ts';

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array | ArrayBuffer) => {
  let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// Only real browser push services, so FlowRide can't be used to send requests to arbitrary sites (SSRF).
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /\.notify\.windows\.com$/];

/** Returns the endpoint if it's a genuine push service URL, otherwise null. `testHost` is for automated tests only. */
export function checkEndpoint(raw: unknown, testHost?: string | null): string | null {
  if (typeof raw !== 'string' || raw.length > 1000) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (testHost && u.protocol === 'http:' && u.host === testHost) return u.href;
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  return PUSH_HOSTS.some(re => re.test(u.hostname)) ? u.href : null;
}

export interface Pusher {
  /** Public key the browser needs to subscribe (base64url, uncompressed P-256 point). */
  publicKey(): Promise<string>;
  /** Sends an empty push. 'gone' means the subscription no longer exists and should be deleted. */
  send(endpoint: string): Promise<'ok' | 'gone' | 'error'>;
}

/** VAPID keys are created on first use and stored encrypted in the database: nothing to configure. */
export function createPusher(db: Db, vault: Vault, contact: string): Pusher {
  let keys: Promise<{ pub: string; priv: CryptoKey }> | undefined;
  const load = () => (keys ??= (async () => {
    let row = await db.first<{ v: string }>(`SELECT v FROM meta WHERE k = 'vapid'`);
    if (!row) {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
      const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
      await db.run(`INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid', ?)`, await vault.encrypt(JSON.stringify(jwk)));
      row = await db.first<{ v: string }>(`SELECT v FROM meta WHERE k = 'vapid'`); // another server may have won the race
    }
    const jwk = JSON.parse(await vault.decrypt(row!.v)) as JsonWebKey;
    const priv = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const pubKey = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
    return { pub: b64url(await crypto.subtle.exportKey('raw', pubKey) as ArrayBuffer), priv };
  })().catch(e => { keys = undefined; throw e; }));

  async function jwt(aud: string, priv: CryptoKey) {
    const part = (o: object) => b64url(enc.encode(JSON.stringify(o)));
    const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: `mailto:${contact}` })}`;
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(unsigned)); // raw r||s, as JWT needs
    return `${unsigned}.${b64url(sig)}`;
  }

  return {
    async publicKey() { return (await load()).pub; },
    async send(endpoint) {
      try {
        const { pub, priv } = await load();
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { TTL: '86400', Urgency: 'high', Authorization: `vapid t=${await jwt(new URL(endpoint).origin, priv)}, k=${pub}`, 'Content-Length': '0' },
        });
        if (res.status === 404 || res.status === 410) return 'gone';
        return res.ok ? 'ok' : 'error';
      } catch {
        return 'error';
      }
    },
  };
}
