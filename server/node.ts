// Node host for FlowRide (Docker, a VM, or local testing). Cloudflare uses worker/index.ts instead.
// Both run the same API from server/core/app.ts.
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createApi, configFromEnv } from './core/app.ts';
import { createVault, fromBase64 } from './core/crypto.ts';
import { type Db, type Value } from './core/db.ts';
import { SECURITY_HEADERS } from './core/headers.ts';
import { createSmtpMailer, smtpFromEnv, type Connect, type Transport } from './core/mail.ts';

// Source runs from server/; the bundled release runs from the folder that holds dist/.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.existsSync(path.join(HERE, 'dist')) ? HERE : path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist');
const port = Number(process.env.PORT ?? 3000);
const dbPath = process.env.DB_PATH ?? path.join(ROOT, 'flowride.db');

// ---------- database ----------
const sqlite = new Database(dbPath);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');
const migrations = [path.join(ROOT, 'migrations'), path.join(HERE, 'migrations')].find(d => fs.existsSync(d));
if (!migrations) throw new Error('migrations/ folder not found');
// Apply each migration once, in order (the same files Cloudflare D1 uses).
sqlite.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
for (const f of fs.readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
  if (sqlite.prepare(`SELECT 1 FROM _migrations WHERE name = ?`).get(f)) continue;
  sqlite.transaction(() => {
    sqlite.exec(fs.readFileSync(path.join(migrations, f), 'utf8'));
    sqlite.prepare(`INSERT INTO _migrations (name, applied_at) VALUES (?, ?)`).run(f, new Date().toISOString());
  })();
}

const db: Db = {
  async first(sql, ...p) { return (sqlite.prepare(sql).get(...p) as any) ?? null; },
  async all(sql, ...p) { return sqlite.prepare(sql).all(...p) as any[]; },
  async run(sql, ...p) {
    const st = sqlite.prepare(sql);
    return { changes: st.reader ? st.all(...p).length : st.run(...p).changes };
  },
  async batch(list) { sqlite.transaction((l: { sql: string; params: Value[] }[]) => { for (const s of l) sqlite.prepare(s.sql).run(...s.params); })(list); },
};

// ---------- encryption key: DATA_KEY, or a key file created once with owner-only permissions ----------
function loadKey(): Uint8Array {
  if (process.env.DATA_KEY) return fromBase64(process.env.DATA_KEY);
  const keyFile = process.env.DATA_KEY_FILE ?? dbPath + '.key';
  if (!fs.existsSync(keyFile)) {
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
    console.log(`Created encryption key at ${keyFile}. Back it up separately from the database.`);
  }
  return fromBase64(fs.readFileSync(keyFile, 'utf8'));
}

// ---------- email (optional): SMTP to your own relay, e.g. OCI Email Delivery ----------
const nodeConnect: Connect = (host, port, mode) => new Promise((resolve, reject) => {
  let sock: net.Socket = mode === 'implicit' ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
  const queue: Uint8Array[] = [];
  let waiter: ((v: Uint8Array | null) => void) | null = null, ended = false;
  const attach = (s: net.Socket) => {
    s.on('data', (d: Buffer) => { if (waiter) { const w = waiter; waiter = null; w(d); } else queue.push(d); });
    const stop = () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(null); } };
    s.on('end', stop); s.on('close', stop); s.on('error', stop);
    s.setTimeout(20_000, () => s.destroy());
  };
  attach(sock);
  const transport: Transport = {
    write: d => new Promise((ok, fail) => sock.write(d, e => (e ? fail(e) : ok()))),
    read: () => (queue.length ? Promise.resolve(queue.shift()!) : ended ? Promise.resolve(null) : new Promise(r => (waiter = r))),
    startTls: () => new Promise((ok, fail) => {
      sock.removeAllListeners('data'); sock.removeAllListeners('end'); sock.removeAllListeners('close');
      const t = tls.connect({ socket: sock, servername: host }, () => ok());
      t.once('error', fail); sock = t; attach(t);
    }),
    close: () => sock.destroy(),
  };
  sock.once(mode === 'implicit' ? 'secureConnect' : 'connect', () => resolve(transport));
  sock.once('error', reject);
});
const smtp = smtpFromEnv(process.env);

const config = configFromEnv(process.env);
const vault = await createVault(loadKey());
const trustProxy = !!process.env.TRUST_PROXY;

const api = createApi({
  db, vault, config,
  mailer: smtp ? createSmtpMailer(smtp, nodeConnect) : null,
  background: (_c, work) => { void work; }, // Node keeps running, so just let it finish
  clientIp: c => {
    const remote = getConnInfo(c).remote.address ?? 'unknown';
    // Behind Caddy/nginx on the same machine, the last X-Forwarded-For entry is the real visitor.
    if (trustProxy && /^(127\.|::1$|::ffff:127\.)/.test(remote)) {
      const xff = c.req.header('X-Forwarded-For')?.split(',').map(s => s.trim()).filter(Boolean);
      if (xff?.length) return xff[xff.length - 1];
    }
    return remote;
  },
});

// ---------- website files ----------
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
function file(p: string, cache: string) {
  return new Response(fs.readFileSync(p), { headers: { 'Content-Type': TYPES[path.extname(p)] ?? 'application/octet-stream', 'Cache-Control': cache } });
}

const app = new Hono();
app.route('/', api);
app.get('*', c => {
  let rel: string;
  try { rel = decodeURIComponent(new URL(c.req.url).pathname); } catch { return c.text('Bad request', 400); }
  const full = path.resolve(DIST, '.' + rel);
  const inside = full.startsWith(DIST + path.sep);
  const hidden = path.basename(full).startsWith('_') || path.basename(full).startsWith('.');
  let res: Response;
  if (inside && !hidden && fs.existsSync(full) && fs.statSync(full).isFile()) {
    res = file(full, rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
  } else if (rel.startsWith('/assets/') || !fs.existsSync(path.join(DIST, 'index.html'))) {
    res = new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  } else {
    res = file(path.join(DIST, 'index.html'), 'no-cache'); // the app handles its own routes
  }
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
});

// ---------- housekeeping ----------
// Every 15 minutes: privacy purge, unused-account clean-up, and "please confirm your lift" reminders.
const housekeeping = async () => {
  const r = await api.housekeeping();
  if (r.purged_events || r.deleted_accounts || r.reminders_sent) console.log('Housekeeping:', JSON.stringify(r));
};
await housekeeping();
setInterval(() => { housekeeping().catch(e => console.error('Housekeeping failed:', e.message)); }, 15 * 60_000).unref();

const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '0.0.0.0' }, () => {
  console.log(`FlowRide running on http://localhost:${port}`);
  if (!config.adminToken) console.log('Note: ADMIN_TOKEN is not set, so the organiser dashboard is disabled.');
  console.log(smtp ? `Email alerts: on, via ${smtp.host}:${smtp.port}` : 'Email alerts: off (set SMTP_HOST and MAIL_FROM to turn on)');
});
const shutdown = () => server.close(() => { sqlite.close(); process.exit(0); });
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
