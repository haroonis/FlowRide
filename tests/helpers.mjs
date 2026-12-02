import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
export const Database = require('better-sqlite3');
export const ADMIN = 'test-admin-token';

export function loadPlaywright() {
  for (const base of [import.meta.url, (process.env.NODE_PATH ?? '') + '/', '/opt/node-tools/node_modules/']) {
    try { return createRequire(base)('playwright'); } catch {}
  }
  return null;
}

let nextPort = 3400 + Math.floor(Math.random() * 500);

/** 'node' (default) or 'worker' (Cloudflare Workers via `wrangler dev`, with a local D1 database). */
export const TARGET = process.env.FLOWRIDE_TARGET === 'worker' ? 'worker' : 'node';
export const onlyNode = TARGET === 'worker' ? 'Node-only behaviour' : false;

/** Start the real server on a free port with a throwaway database. */
export async function startServer(env = {}) {
  // Tests use a 10-day confirmation window so the sample events (within the next week) can be
  // confirmed. Tests of the window itself pass the real values.
  env = { CONFIRM_OPENS_HOURS: '240', ...env };
  return TARGET === 'worker' ? startWorker(env) : startNode(env);
}

/** A stand-in for the key the browser derives from a password (the server can't tell the difference). */
export const fakeKey = () => randomBytes(32).toString('base64url');

/** Signs up a driver (once per name + phone on this server) and returns their session token, or { error }. */
export async function driverSession(s, { name = 'Usman Farooq', phone = '07700 900111', consent = true, adult = true, whatsapp } = {}) {
  s._drivers ??= new Map();
  const k = `${name}|${phone}|${consent}|${adult}`;
  if (s._drivers.has(k)) return s._drivers.get(k);
  const r = await s.api('POST', '/api/auth/signup', { email: `d${randomBytes(6).toString('hex')}@example.org`, key: fakeKey(), name, phone, consent, adult, whatsapp });
  if (r.status !== 201) return { error: r };
  s._drivers.set(k, r.json.session);
  return r.json.session;
}

/** Offers a lift as the driver described by the body's name/phone (signing them up if needed). */
export async function postOffer(s, eventId, body) {
  const who = typeof body === 'string' ? {} : { name: body.name, phone: body.phone, consent: body.consent, adult: body.adult, whatsapp: body.whatsapp };
  for (const k of Object.keys(who)) if (who[k] === undefined) delete who[k];
  const session = await driverSession(s, who);
  if (session.error) return session.error;
  return s.api('POST', `/api/events/${eventId}/offers`, body, session);
}

async function startWorker(env) {
  const dir = mkdtempSync(path.join(tmpdir(), 'flowride-w-'));
  const port = nextPort++;
  const wrangler = path.join(ROOT, 'node_modules', '.bin', 'wrangler');
  const quiet = { cwd: ROOT, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } };
  execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', dir], quiet);
  const vars = { DATA_KEY: randomBytes(32).toString('base64'), ADMIN_TOKEN: ADMIN, ...env };
  const args = ['dev', '--local', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', dir, '--show-interactive-dev-session=false', '--log-level', 'log'];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  const proc = spawn(wrangler, args, { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: quiet.env });
  let out = '';
  proc.stdout.on('data', d => (out += d)); proc.stderr.on('data', d => (out += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300; i++) {
    if (proc.exitCode !== null) throw new Error('wrangler exited:\n' + out);
    try { if ((await fetch(base + '/api/config')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const d1Dir = path.join(dir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  const dbPath = path.join(d1Dir, readdirSync(d1Dir).find(f => f.endsWith('.sqlite') && f !== 'metadata.sqlite'));
  return {
    base, api: apiFor(base), output: () => out, dbPath,
    alive: () => proc.exitCode === null,
    db: () => new Database(dbPath),
    async stop() {
      try { process.kill(-proc.pid, 'SIGTERM'); } catch {}
      await new Promise(r => (proc.exitCode !== null ? r() : proc.on('exit', r)));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function apiFor(base) {
  return async (method, url, body, token) => {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
}

async function startNode(env) {
  const dir = mkdtempSync(path.join(tmpdir(), 'flowride-'));
  const port = nextPort++;
  const proc = spawn(path.join(ROOT, 'node_modules', '.bin', 'tsx'), [path.join(ROOT, 'server', 'node.ts')], {
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', DB_PATH: path.join(dir, 'test.db'), ADMIN_TOKEN: ADMIN, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', d => (out += d)); proc.stderr.on('data', d => (out += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error('server exited:\n' + out);
    try { if ((await fetch(base + '/api/config')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const api = async (method, url, body, token) => {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return {
    base, api, output: () => out, dbPath: path.join(dir, 'test.db'),
    alive: () => proc.exitCode === null,
    db: () => new Database(path.join(dir, 'test.db')),
    async stop() { proc.kill('SIGTERM'); await new Promise(r => proc.exitCode !== null ? r() : proc.on('exit', r)); rmSync(dir, { recursive: true, force: true }); },
  };
}

export const driver = (o = {}) => ({ name: 'Usman Farooq', area: 'Chorlton', depart_time: '12:40', seats: 3, phone: '07700 900111', consent: true, adult: true, ...o });
export const rider = (o = {}) => ({ name: 'Fatima Siddiqui', area: 'Withington', passengers: 1, phone: '07700 900222', consent: true, adult: true, ...o });
