// FlowRide API: every rule about lifts, privacy and security lives here, once.
// It runs unchanged on Cloudflare Workers (worker/index.ts) and on Node (server/node.ts).
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Db } from './db.ts';
import { purgeExpired } from './db.ts';
import { newId, newToken, safeEqual, sha256Hex, type Vault } from './crypto.ts';
import { normalisePhone } from './phone.ts';
import { SECURITY_HEADERS } from './headers.ts';
import { checkEndpoint, createPusher } from './push.ts';

export interface Config {
  adminToken: string | null;
  retentionDays: number;
  controllerName: string;
  privacyEmail: string;
  securityEmail: string;
  publicUrl: string | null;  // null → use the address the request came in on
  rateLimit: number;         // sign-ups per IP per 10 minutes
  adminMaxFails: number;     // wrong organiser passwords per IP per 15 minutes
  linkMaxFails: number;      // unknown private links per IP per 15 minutes
  seedDemo: boolean;
  hosting: string | null;    // named in the privacy notice, e.g. 'Cloudflare, Inc. (data stored in the EU)'
  pushTestHost: string | null; // automated tests only: lets alerts go to a local fake push service
}

export interface Deps {
  db: Db;
  vault: Vault;
  config: Config;
  /** The visitor's IP address, as seen by the host. Only ever stored as a keyed hash. */
  clientIp: (c: Context) => string;
  /** Runs work after the reply is sent (Workers: waitUntil). */
  background?: (c: Context, work: Promise<unknown>) => void;
}

/** Reads settings from environment variables (Node) or Worker vars/secrets (Cloudflare). */
export function configFromEnv(env: Record<string, unknown>): Config {
  const s = (k: string) => (typeof env[k] === 'string' && env[k] !== '' ? (env[k] as string) : undefined);
  let adminToken = s('ADMIN_TOKEN') ?? null;
  if (adminToken && adminToken.length < 16) {
    console.warn('Security: ADMIN_TOKEN is shorter than 16 characters, so the organiser dashboard is disabled. Use e.g. `openssl rand -base64 24`.');
    adminToken = null;
  }
  const privacyEmail = s('PRIVACY_EMAIL') ?? 'privacy@example.org (set PRIVACY_EMAIL)';
  return {
    adminToken,
    retentionDays: Number(s('RETENTION_DAYS') ?? 7),
    controllerName: s('CONTROLLER_NAME') ?? 'FlowRide (set CONTROLLER_NAME)',
    privacyEmail,
    securityEmail: s('SECURITY_EMAIL') ?? privacyEmail.split(' ')[0],
    publicUrl: s('PUBLIC_URL') ?? null,
    rateLimit: Number(s('RATE_LIMIT') ?? 30),
    adminMaxFails: Number(s('ADMIN_MAX_FAILS') ?? 10),
    linkMaxFails: Number(s('LINK_MAX_FAILS') ?? 30),
    seedDemo: s('SEED_DEMO') !== '0',
    hosting: s('HOSTING_PROVIDER') ?? null,
    pushTestHost: s('PUSH_TEST_HOST') ?? null,
  };
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---------- input checks ----------

// Invisible and direction-changing characters can disguise names (e.g. U+202E flips text).
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F­​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
function text(v: unknown, field: string, { min = 1, max = 80 } = {}): string {
  const s = typeof v === 'string' ? v.normalize('NFC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim() : '';
  if (s.length < min) throw new HttpError(400, `${field} is required`);
  if (s.length > max) throw new HttpError(400, `${field} must be ${max} characters or fewer`);
  return s;
}
const optionalText = (v: unknown, field: string, max: number) => (v == null || v === '' ? '' : text(v, field, { min: 0, max }));
function int(v: unknown, field: string, min: number, max: number): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max)
    throw new HttpError(400, `${field} must be a whole number from ${min} to ${max}`);
  return n;
}
function phone(v: unknown): string {
  const p = normalisePhone(v);
  if (!p) throw new HttpError(400, 'Enter a valid mobile number, e.g. 07700 900123');
  return p;
}
const requireTrue = (v: unknown, message: string) => { if (v !== true) throw new HttpError(400, message); };
const firstName = (name: string) => name.split(' ')[0];
const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

// ---------- rows ----------

interface EventRow { id: string; title: string; venue: string; address: string; starts_at: string; description: string; purged_at: string | null }
interface OfferRow { id: string; event_id: string; name: string; area: string; depart_time: string; seats: number; notes: string; phone: string; phone_hmac: string; token_hash: string; whatsapp: number; created_at: string }
interface RequestRow { id: string; offer_id: string; name: string; area: string; passengers: number; message: string; phone: string; phone_hmac: string; token_hash: string; whatsapp: number; status: string; created_at: string; updated_at: string }

const publicEvent = (e: EventRow) => ({
  id: e.id, title: e.title, venue: e.venue, address: e.address, starts_at: e.starts_at, description: e.description,
});

// ---------- demo events ----------

/** A Europe/London wall-clock time on the given day, as UTC ISO. */
function london(date: Date, hh: number, mm: number) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hh, mm));
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const offset = Number(parts.find(p => p.type === 'hour')!.value) - hh;
  return new Date(d.getTime() - offset * 3600_000).toISOString();
}

/** Creates sample events once, dated in the coming week, so a new site isn't empty. */
export async function seedDemoOnce(db: Db) {
  if (await db.first(`SELECT 1 FROM meta WHERE k = 'demo_seeded'`)) return;
  const day = (n: number) => new Date(Date.now() + n * 86400_000);
  const next = (dow: number) => { for (let i = 1; i <= 7; i++) if (day(i).getUTCDay() === dow) return day(i); return day(7); };
  const fri = next(5), sat = next(6);
  const ins = `INSERT INTO events (id,title,venue,address,starts_at,description) VALUES (?,?,?,?,?,?)`;
  await db.batch([
    { sql: `INSERT OR IGNORE INTO meta (k, v) VALUES ('demo_seeded', ?)`, params: [new Date().toISOString()] },
    { sql: ins, params: [newId(8), "Jumu'ah at Manchester Central Mosque", 'Manchester Central Mosque', 'Victoria Park, M14 5RU', london(fri, 13, 0), 'Weekly Friday prayer. Share a lift from South Manchester and save on parking.'] },
    { sql: ins, params: [newId(8), "Jumu'ah at Didsbury Mosque", 'Didsbury Mosque', '271 Burton Rd, M20 2WA', london(fri, 13, 15), 'Friday prayer. Drivers from Didsbury, Chorlton and Withington welcome.'] },
    { sql: ins, params: [newId(8), 'Platt Fields community garden day', 'Platt Fields Park', 'Fallowfield, M14 6LA', london(sat, 10, 0), 'Helping out at the community garden. Bring gloves!'] },
  ]);
}

// ---------- the API ----------

export function createApi({ db, vault, config, clientIp, background }: Deps) {
  const app = new Hono();
  const pusher = createPusher(db, vault, config.securityEmail);
  const later = (c: Context, work: Promise<unknown>) => {
    const safe = work.catch(e => console.error('Alert failed:', (e as Error)?.message));
    if (background) background(c, safe);
  };

  // Alerts: an empty push to every device registered for the given lift(s) or request(s).
  async function alert(where: 'offer_id' | 'request_id', ids: string[]) {
    if (!ids.length) return;
    const subs = await db.all<{ id: string; endpoint: string }>(
      `SELECT id, endpoint FROM push_subs WHERE ${where} IN (${ids.map(() => '?').join(',')})`, ...ids);
    await Promise.all(subs.map(async sub => {
      if (await pusher.send(await vault.decrypt(sub.endpoint)) === 'gone') await db.run(`DELETE FROM push_subs WHERE id = ?`, sub.id);
    }));
  }

  app.use('*', async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(k, v);
    if (c.req.path.startsWith('/api/')) c.res.headers.set('Cache-Control', 'no-store');
  });
  app.use('/api/*', bodyLimit({ maxSize: 20 * 1024, onError: c => c.json({ error: 'Request too large' }, 413) }));

  // JSON replies with an ETag; unchanged data gets an empty "304 Not Modified".
  async function reply(c: Context, data: unknown, status: 200 | 201 = 200) {
    const body = JSON.stringify(data);
    if (c.req.method !== 'GET' || status !== 200) return c.body(body, status, { 'Content-Type': 'application/json; charset=utf-8' });
    const etag = `W/"${(await sha256Hex(body)).slice(0, 27)}"`;
    const inm = c.req.header('If-None-Match');
    if (inm && inm.split(/\s*,\s*/).includes(etag)) return c.body(null, 304, { ETag: etag });
    return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8', ETag: etag });
  }

  async function readJson(c: Context): Promise<Record<string, unknown>> {
    if (!(c.req.header('Content-Type') ?? '').toLowerCase().startsWith('application/json'))
      throw new HttpError(400, 'Send the data as JSON'); // also blocks cross-site form posts (CSRF)
    let b: unknown;
    try { b = await c.req.json(); } catch { throw new HttpError(400, 'Invalid JSON'); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'Invalid JSON');
    return b as Record<string, unknown>;
  }

  // Rate limits and lock-outs, counted in the database so they work across Cloudflare's servers.
  const ipKey = async (c: Context, kind: string) => `${kind}:${(await vault.blindIndex('ip:' + clientIp(c))).slice(0, 32)}`;
  async function count(key: string, windowMs: number): Promise<number> {
    const now = Date.now();
    const row = await db.first<{ n: number }>(
      `INSERT INTO limits (key, n, reset) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         n = CASE WHEN limits.reset < ? THEN 1 ELSE limits.n + 1 END,
         reset = CASE WHEN limits.reset < ? THEN excluded.reset ELSE limits.reset END
       RETURNING n`, key, now + windowMs, now, now);
    return row?.n ?? 1;
  }
  const peek = async (key: string) =>
    (await db.first<{ n: number }>(`SELECT n FROM limits WHERE key = ? AND reset > ?`, key, Date.now()))?.n ?? 0;
  const limitSignups = async (c: Context) => {
    if (await count(await ipKey(c, 'create'), 10 * 60_000) > config.rateLimit)
      throw new HttpError(429, 'Too many requests, please try again in a few minutes');
  };

  const getEvent = async (id: string) => {
    const e = await db.first<EventRow>(`SELECT * FROM events WHERE id = ?`, id);
    if (!e) throw new HttpError(404, 'Event not found');
    return e;
  };
  const assertOpen = (e: EventRow) => {
    if (new Date(e.starts_at).getTime() < Date.now()) throw new HttpError(409, 'This event has already started');
  };
  const SEATS_LEFT = `(o.seats - (SELECT COALESCE(SUM(r.passengers),0) FROM requests r WHERE r.offer_id = o.id AND r.status = 'accepted'))`;
  const offersFor = (eventId: string) =>
    db.all<OfferRow & { seats_left: number }>(`SELECT o.*, ${SEATS_LEFT} AS seats_left FROM offers o WHERE o.event_id = ? ORDER BY o.depart_time, o.created_at`, eventId);
  const seatsLeft = async (offerId: string) =>
    (await db.first<{ n: number }>(`SELECT ${SEATS_LEFT} AS n FROM offers o WHERE o.id = ?`, offerId))?.n ?? 0;
  const contact = async (row: { phone: string; whatsapp: number }) => ({ phone: '+' + await vault.decrypt(row.phone), whatsapp: !!row.whatsapp });

  // ---------- public ----------

  app.get('/api/config', async c => reply(c, {
    controllerName: config.controllerName, privacyEmail: config.privacyEmail,
    retentionDays: config.retentionDays, publicUrl: config.publicUrl ?? new URL(c.req.url).origin,
    hosting: config.hosting,
    pushKey: await pusher.publicKey().catch(() => null),
  }));

  app.get('/api/events', async c => {
    if (config.seedDemo) await seedDemoOnce(db);
    const since = new Date(Date.now() - 3 * 3600_000).toISOString(); // keep showing for 3h after start
    const rows = await db.all<EventRow & { drivers: number; seats_left: number }>(`
      SELECT e.*,
        (SELECT COUNT(*) FROM offers o WHERE o.event_id = e.id) AS drivers,
        (SELECT COALESCE(SUM(MAX(0, ${SEATS_LEFT})),0) FROM offers o WHERE o.event_id = e.id) AS seats_left
      FROM events e WHERE e.starts_at > ? ORDER BY e.starts_at`, since);
    return reply(c, rows.map(e => ({ ...publicEvent(e), drivers: e.drivers, seats_left: e.seats_left })));
  });

  app.get('/api/events/:id', async c => {
    const e = await getEvent(c.req.param('id'));
    const offers = (await offersFor(e.id)).map(o => ({
      id: o.id, name: firstName(o.name), area: o.area, depart_time: o.depart_time,
      seats: o.seats, seats_left: Math.max(0, o.seats_left), notes: o.notes,
    }));
    return reply(c, { ...publicEvent(e), offers });
  });

  app.post('/api/events/:id/offers', async c => {
    await limitSignups(c);
    const e = await getEvent(c.req.param('id'));
    assertOpen(e);
    const b = await readJson(c);
    requireTrue(b.consent, 'Please agree to share your number with riders you accept');
    requireTrue(b.adult, 'You must be 18 or over to offer a lift');
    const depart = text(b.depart_time, 'Departure time', { max: 5 });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(depart)) throw new HttpError(400, 'Departure time must look like 12:30');
    const name = text(b.name, 'Name', { max: 40 }), area = text(b.area, 'Area', { max: 40 });
    const seats = int(b.seats, 'Seats', 1, 8), notes = optionalText(b.notes, 'Notes', 200), p = phone(b.phone);
    const id = newId(), token = newToken('o');
    await db.run(`INSERT INTO offers (id,event_id,name,area,depart_time,seats,notes,phone,phone_hmac,whatsapp,token_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, e.id, name, area, depart, seats, notes,
      await vault.encrypt(p), await vault.blindIndex(p), b.whatsapp === false ? 0 : 1, await sha256Hex(token));
    return reply(c, { id, token }, 201);
  });

  app.post('/api/offers/:id/requests', async c => {
    await limitSignups(c);
    const o = await db.first<OfferRow>(`SELECT * FROM offers WHERE id = ?`, c.req.param('id'));
    if (!o) throw new HttpError(404, 'This lift is no longer available');
    assertOpen(await getEvent(o.event_id));
    const b = await readJson(c);
    requireTrue(b.consent, 'Please agree to share your number with the driver if they accept');
    requireTrue(b.adult, 'You must be 18 or over to request a lift');
    const passengers = int(b.passengers ?? 1, 'Passengers', 1, 8);
    const left = await seatsLeft(o.id);
    if (passengers > left) throw new HttpError(409, `Only ${Math.max(0, left)} seat(s) left in this car`);
    const p = phone(b.phone);
    const mac = await vault.blindIndex(p);
    if (mac === o.phone_hmac) throw new HttpError(400, "You can't request a seat in your own car");
    const name = text(b.name, 'Name', { max: 40 }), area = text(b.area, 'Area', { max: 40 });
    const message = optionalText(b.message, 'Message', 200);
    const id = newId(), token = newToken('r');
    try {
      await db.run(`INSERT INTO requests (id,offer_id,name,area,passengers,message,phone,phone_hmac,whatsapp,token_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, id, o.id, name, area, passengers, message,
        await vault.encrypt(p), mac, b.whatsapp === false ? 0 : 1, await sha256Hex(token));
    } catch (err) {
      // The unique index allows one live request per person per car (also catches double taps).
      if (/UNIQUE/i.test(String((err as Error)?.message))) throw new HttpError(409, 'You have already requested this lift');
      throw err;
    }
    later(c, alert('offer_id', [o.id]));
    return reply(c, { id, token }, 201);
  });

  // ---------- "my booking": authorised by the private link token ----------

  type Owner = { kind: 'offer'; row: OfferRow } | { kind: 'request'; row: RequestRow };
  async function owner(c: Context): Promise<Owner> {
    const key = await ipKey(c, 'link');
    if (await peek(key) >= config.linkMaxFails) throw new HttpError(429, 'Too many invalid links. Please wait 15 minutes.');
    const m = /^Bearer\s+(\S{1,200})$/.exec(c.req.header('Authorization') ?? '');
    if (!m) throw new HttpError(401, 'Missing link token');
    const h = await sha256Hex(m[1]);
    const offer = await db.first<OfferRow>(`SELECT * FROM offers WHERE token_hash = ?`, h);
    if (offer) return { kind: 'offer', row: offer };
    const request = await db.first<RequestRow>(`SELECT * FROM requests WHERE token_hash = ?`, h);
    if (request) return { kind: 'request', row: request };
    await count(key, 15 * 60_000); // slows down anyone guessing links
    throw new HttpError(404, 'This link has expired or the entry was deleted');
  }

  async function describe(o: Owner) {
    if (o.kind === 'offer') {
      const offer = o.row;
      const event = await getEvent(offer.event_id);
      const rows = await db.all<RequestRow>(`SELECT * FROM requests WHERE offer_id = ? ORDER BY created_at`, offer.id);
      const requests = await Promise.all(rows.map(async r => ({
        id: r.id, name: r.name, area: r.area, passengers: r.passengers, message: r.message,
        status: r.status, created_at: r.created_at,
        ...(r.status === 'accepted' ? { contact: await contact(r) } : {}),
      })));
      const { phone: ph, phone_hmac: _m, token_hash: _t, whatsapp, ...rest } = offer;
      return {
        kind: 'offer', event: publicEvent(event),
        offer: { ...rest, phone: '+' + await vault.decrypt(ph), whatsapp: !!whatsapp, seats_left: await seatsLeft(offer.id) },
        requests,
        alerts: (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM push_subs WHERE offer_id = ?`, offer.id))?.n ?? 0,
      };
    }
    const r = o.row;
    const offer = await db.first<OfferRow>(`SELECT * FROM offers WHERE id = ?`, r.offer_id);
    if (!offer) throw new HttpError(404, 'This link has expired or the entry was deleted');
    const event = await getEvent(offer.event_id);
    const { phone: ph, phone_hmac: _m, token_hash: _t, whatsapp, offer_id: _o, ...rest } = r;
    return {
      kind: 'request', event: publicEvent(event),
      request: { ...rest, phone: '+' + await vault.decrypt(ph), whatsapp: !!whatsapp },
      driver: {
        name: r.status === 'accepted' ? offer.name : firstName(offer.name),
        area: offer.area, depart_time: offer.depart_time, notes: offer.notes,
        seats_left: Math.max(0, await seatsLeft(offer.id)),
        ...(r.status === 'accepted' ? { contact: await contact(offer) } : {}),
      },
      alerts: (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM push_subs WHERE request_id = ?`, r.id))?.n ?? 0,
    };
  }

  app.get('/api/me', async c => reply(c, await describe(await owner(c))));

  app.get('/api/me/export', async c => {
    const o = await owner(c);
    c.header('Content-Disposition', 'attachment; filename="flowride-my-data.json"');
    return reply(c, { exported_at: new Date().toISOString(), note: 'All personal data FlowRide holds for this entry.', ...await describe(o) });
  });

  app.post('/api/me/requests/:id/:action{accept|decline}', async c => {
    const o = await owner(c);
    if (o.kind !== 'offer') throw new HttpError(403, 'Only the driver can do this');
    const id = c.req.param('id'), action = c.req.param('action');
    if (action === 'accept') {
      // One statement: checks the seats left at the moment it accepts, so two accepts at once can't over-fill a car.
      const { changes } = await db.run(`
        UPDATE requests SET status = 'accepted', updated_at = ${NOW_SQL}
        WHERE id = ? AND offer_id = ? AND status IN ('pending','declined')
          AND passengers <= (SELECT ${SEATS_LEFT} FROM offers o WHERE o.id = ?)`, id, o.row.id, o.row.id);
      if (!changes) {
        const r = await db.first<RequestRow>(`SELECT * FROM requests WHERE id = ? AND offer_id = ?`, id, o.row.id);
        if (!r) throw new HttpError(404, 'Request not found');
        if (r.status === 'cancelled') throw new HttpError(409, 'The rider cancelled this request');
        if (r.status !== 'accepted') throw new HttpError(409, 'Not enough seats left to accept this request');
      } else later(c, alert('request_id', [id]));
    } else {
      const { changes } = await db.run(`UPDATE requests SET status = 'declined', updated_at = ${NOW_SQL}
        WHERE id = ? AND offer_id = ? AND status IN ('pending','accepted')`, id, o.row.id);
      if (!changes) {
        const r = await db.first<RequestRow>(`SELECT status FROM requests WHERE id = ? AND offer_id = ?`, id, o.row.id);
        if (!r) throw new HttpError(404, 'Request not found');
        if (r.status === 'cancelled') throw new HttpError(409, 'The rider cancelled this request');
      } else later(c, alert('request_id', [id]));
    }
    return reply(c, await describe(o));
  });

  app.post('/api/me/cancel', async c => {
    const o = await owner(c);
    if (o.kind !== 'request') throw new HttpError(400, 'Drivers can withdraw by deleting their lift');
    const { changes } = await db.run(`UPDATE requests SET status = 'cancelled', updated_at = ${NOW_SQL} WHERE id = ? AND status IN ('pending','accepted')`, o.row.id);
    if (changes) later(c, alert('offer_id', [o.row.offer_id]));
    return reply(c, await describe(await owner(c)));
  });

  // Right to erasure: removes the entry and (for drivers) every request made to it.
  app.delete('/api/me', async c => {
    const o = await owner(c);
    if (o.kind === 'offer') {
      // Tell riders before their entries disappear; they'll see the lift has gone.
      const riders = await db.all<{ id: string }>(`SELECT id FROM requests WHERE offer_id = ? AND status IN ('pending','accepted')`, o.row.id);
      await alert('request_id', riders.map(r => r.id)).catch(() => {});
    }
    if (o.kind === 'offer') await db.batch([
      { sql: `DELETE FROM requests WHERE offer_id = ?`, params: [o.row.id] },
      { sql: `DELETE FROM offers WHERE id = ?`, params: [o.row.id] },
    ]);
    else await db.run(`DELETE FROM requests WHERE id = ?`, o.row.id);
    return reply(c, { deleted: true });
  });

  // Alerts on this device for this lift/request. Turned on by the person, with the browser's own permission prompt.
  app.post('/api/me/push', async c => {
    const o = await owner(c);
    const b = await readJson(c);
    const endpoint = checkEndpoint(b.endpoint, config.pushTestHost);
    if (!endpoint) throw new HttpError(400, 'That is not a browser push address');
    const mac = await vault.blindIndex(endpoint);
    const [offerId, requestId] = o.kind === 'offer' ? [o.row.id, null] : [null, o.row.id];
    const exists = await db.first(`SELECT 1 FROM push_subs WHERE endpoint_hmac = ? AND COALESCE(offer_id,'') = ? AND COALESCE(request_id,'') = ?`, mac, offerId ?? '', requestId ?? '');
    if (!exists) {
      const col = o.kind === 'offer' ? 'offer_id' : 'request_id';
      // At most 5 devices per booking: drop the oldest.
      await db.run(`DELETE FROM push_subs WHERE id IN (SELECT id FROM push_subs WHERE ${col} = ? ORDER BY created_at DESC LIMIT -1 OFFSET 4)`, o.row.id);
      await db.run(`INSERT OR IGNORE INTO push_subs (id, offer_id, request_id, endpoint, endpoint_hmac) VALUES (?,?,?,?,?)`,
        newId(), offerId, requestId, await vault.encrypt(endpoint), mac);
    }
    return reply(c, { alerts: true }, 201);
  });

  app.delete('/api/me/push', async c => {
    const o = await owner(c);
    await db.run(`DELETE FROM push_subs WHERE ${o.kind === 'offer' ? 'offer_id' : 'request_id'} = ?`, o.row.id);
    return reply(c, { alerts: false });
  });

  // ---------- organisers ----------

  app.use('/api/admin/*', async (c, next) => {
    if (!config.adminToken) throw new HttpError(503, 'Admin is disabled: set ADMIN_TOKEN on the server');
    const key = await ipKey(c, 'admin');
    if (await peek(key) >= config.adminMaxFails) throw new HttpError(429, 'Too many wrong passwords. Try again in 15 minutes.');
    const given = /^Bearer\s+(.+)$/.exec(c.req.header('Authorization') ?? '')?.[1] ?? '';
    if (!await safeEqual(given, config.adminToken)) {
      const n = await count(key, 15 * 60_000);
      if (n === config.adminMaxFails) console.warn(`Security: organiser login locked for 15 minutes after ${n} failed attempts`);
      throw new HttpError(401, 'Wrong admin password');
    }
    if (c.req.method !== 'GET') console.log(`Audit: organiser ${c.req.method} ${c.req.path}`); // ids only, no personal data
    await next();
  });

  app.get('/api/admin/events', async c => reply(c, await db.all(`
    SELECT e.*, (SELECT COUNT(*) FROM offers o WHERE o.event_id = e.id) AS drivers,
      (SELECT COUNT(*) FROM requests r JOIN offers o ON o.id = r.offer_id WHERE o.event_id = e.id) AS requests
    FROM events e ORDER BY starts_at DESC`)));

  app.post('/api/admin/events', async c => {
    const b = await readJson(c);
    const starts = new Date(text(b.starts_at, 'Start time', { max: 40 }));
    if (Number.isNaN(starts.getTime())) throw new HttpError(400, 'Start time is not a valid date');
    const id = newId(8);
    await db.run(`INSERT INTO events (id,title,venue,address,starts_at,description) VALUES (?,?,?,?,?,?)`,
      id, text(b.title, 'Title', { max: 100 }), text(b.venue, 'Venue', { max: 100 }),
      optionalText(b.address, 'Address', 200), starts.toISOString(), optionalText(b.description, 'Description', 1000));
    return reply(c, publicEvent(await getEvent(id)), 201);
  });

  app.delete('/api/admin/events/:id', async c => {
    const e = await getEvent(c.req.param('id'));
    await db.batch([
      { sql: `DELETE FROM requests WHERE offer_id IN (SELECT id FROM offers WHERE event_id = ?)`, params: [e.id] },
      { sql: `DELETE FROM offers WHERE event_id = ?`, params: [e.id] },
      { sql: `DELETE FROM events WHERE id = ?`, params: [e.id] },
    ]);
    return reply(c, { deleted: true });
  });

  // Organisers see who is travelling, but never phone numbers (data minimisation).
  app.get('/api/admin/events/:id', async c => {
    const e = await getEvent(c.req.param('id'));
    const offers = await Promise.all((await offersFor(e.id)).map(async o => ({
      id: o.id, name: o.name, area: o.area, depart_time: o.depart_time, seats: o.seats,
      seats_left: o.seats_left, notes: o.notes,
      requests: (await db.all<RequestRow>(`SELECT * FROM requests WHERE offer_id = ? ORDER BY created_at`, o.id)).map(r => ({
        id: r.id, name: r.name, area: r.area, passengers: r.passengers, status: r.status,
      })),
    })));
    return reply(c, { ...publicEvent(e), purged_at: e.purged_at, offers });
  });

  app.delete('/api/admin/offers/:id', async c => {
    const id = c.req.param('id');
    if (!await db.first(`SELECT 1 FROM offers WHERE id = ?`, id)) throw new HttpError(404, 'Not found');
    await db.batch([
      { sql: `DELETE FROM requests WHERE offer_id = ?`, params: [id] },
      { sql: `DELETE FROM offers WHERE id = ?`, params: [id] },
    ]);
    return reply(c, { deleted: true });
  });
  app.delete('/api/admin/requests/:id', async c => {
    const { changes } = await db.run(`DELETE FROM requests WHERE id = ?`, c.req.param('id'));
    if (!changes) throw new HttpError(404, 'Not found');
    return reply(c, { deleted: true });
  });
  app.post('/api/admin/purge', async c => reply(c, { purged_events: await purgeExpired(db, config.retentionDays) }));

  // Vulnerability disclosure contact (RFC 9116, recommended by the NCSC).
  app.get('/.well-known/security.txt', c => {
    const expires = new Date(Date.now() + 180 * 86400_000).toISOString();
    const base = config.publicUrl ?? new URL(c.req.url).origin;
    return c.text(`Contact: mailto:${config.securityEmail}\nExpires: ${expires}\nPreferred-Languages: en\nCanonical: ${base}/.well-known/security.txt\n`);
  });

  app.all('/api/*', () => { throw new HttpError(404, 'Not found'); });

  // JSON errors only; never echo request bodies (they contain personal data).
  app.onError((err, c) => {
    const res = err instanceof HttpError
      ? c.json({ error: err.message }, err.status as 400)
      : (console.error('Unexpected error:', (err as Error)?.message), c.json({ error: 'Something went wrong' }, 500));
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  });

  return app;
}
