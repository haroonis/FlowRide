// Node host for FlowRide (Docker, a VM, or local testing). Cloudflare uses worker/index.ts instead.
// Both run the same API from server/core/app.ts.
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createApi, configFromEnv } from './core/app.ts';
import { createVault, fromBase64 } from './core/crypto.ts';
import { purgeExpired, type Db, type Value } from './core/db.ts';
import { SECURITY_HEADERS } from './core/headers.ts';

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
for (const f of fs.readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) sqlite.exec(fs.readFileSync(path.join(migrations, f), 'utf8'));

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

const config = configFromEnv(process.env);
const vault = await createVault(loadKey());
const trustProxy = !!process.env.TRUST_PROXY;

const api = createApi({
  db, vault, config,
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
const purge = async () => {
  const n = await purgeExpired(db, config.retentionDays);
  if (n) console.log(`Privacy purge: erased personal data for ${n} past event(s)`);
};
await purge();
setInterval(() => { purge().catch(e => console.error('Purge failed:', e.message)); }, 3600_000).unref();

const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '0.0.0.0' }, () => {
  console.log(`FlowRide running on http://localhost:${port}`);
  if (!config.adminToken) console.log('Note: ADMIN_TOKEN is not set, so the organiser dashboard is disabled.');
});
const shutdown = () => server.close(() => { sqlite.close(); process.exit(0); });
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
