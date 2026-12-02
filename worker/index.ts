// Cloudflare Workers host for FlowRide. Website files are served by Cloudflare directly
// (free, not counted as Worker requests); only the API and the app's page addresses reach this code.
import { connect as cfConnect } from 'cloudflare:sockets';
import { createApi, configFromEnv } from '../server/core/app.ts';
import { createVault, fromBase64 } from '../server/core/crypto.ts';
import type { Db } from '../server/core/db.ts';
import { createSmtpMailer, smtpFromEnv, type Connect } from '../server/core/mail.ts';
import { SECURITY_HEADERS } from '../server/core/headers.ts';

// The app's own page addresses; the browser app works out what to show.
const APP_ROUTE = /^\/(e\/[\w-]+\/?|m\/[\w.-]+|me|privacy|organisers|login|account)$/;

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  DATA_KEY?: string;
  [k: string]: unknown;
}

function d1(DB: D1Database): Db {
  return {
    first: (sql, ...p) => DB.prepare(sql).bind(...p).first() as Promise<any>,
    all: async (sql, ...p) => (await DB.prepare(sql).bind(...p).all()).results as any[],
    run: async (sql, ...p) => ({ changes: (await DB.prepare(sql).bind(...p).run()).meta.changes ?? 0 }),
    batch: async list => { await DB.batch(list.map(s => DB.prepare(s.sql).bind(...s.params))); },
  };
}

// Email (optional): SMTP to your own relay over Cloudflare's TCP sockets (port 25 is blocked; use 587 or 465).
const workerConnect: Connect = async (host, port, mode) => {
  let socket = cfConnect({ hostname: host, port }, { secureTransport: mode === 'implicit' ? 'on' : mode === 'starttls' ? 'starttls' : 'off', allowHalfOpen: false });
  await socket.opened;
  let writer = socket.writable.getWriter(), reader = socket.readable.getReader();
  return {
    write: d => writer.write(d),
    read: async () => { const r = await reader.read(); return r.done ? null : r.value; },
    startTls: async () => {
      writer.releaseLock(); reader.releaseLock();
      socket = socket.startTls();
      writer = socket.writable.getWriter(); reader = socket.readable.getReader();
    },
    close: () => { socket.close().catch(() => {}); },
  };
};

// Built once per Worker instance and reused for later requests.
let api: ReturnType<typeof createApi> | undefined;
async function getApi(env: Env) {
  if (!api) {
    if (!env.DATA_KEY) throw new Error('DATA_KEY secret is not set');
    api = createApi({
      db: d1(env.DB),
      vault: await createVault(fromBase64(env.DATA_KEY)),
      config: configFromEnv(env),
      clientIp: c => c.req.header('CF-Connecting-IP') ?? 'unknown', // set by Cloudflare; can't be spoofed
      background: (c, work) => c.executionCtx.waitUntil(work),       // finish alerts after replying
      mailer: (smtp => (smtp ? createSmtpMailer(smtp, workerConnect) : null))(smtpFromEnv(env)),
    });
  }
  return api;
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/') || path.startsWith('/.well-known/')) {
      try {
        return await (await getApi(env)).fetch(request, env, ctx);
      } catch (e) {
        console.error('Start-up error:', (e as Error).message);
        return Response.json({ error: 'FlowRide is not configured yet' }, { status: 503 });
      }
    }
    if (APP_ROUTE.test(path) && (request.method === 'GET' || request.method === 'HEAD')) {
      const shell = await env.ASSETS.fetch(new Request(new URL('/', request.url), request));
      const res = new Response(shell.body, shell);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
      res.headers.set('Cache-Control', 'no-cache');
      return res;
    }
    return env.ASSETS.fetch(request);
  },

  // Every 15 minutes: privacy purge, unused-account clean-up, and "please confirm your lift" reminders.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      const r = await (await getApi(env)).housekeeping();
      if (r.purged_events || r.deleted_accounts || r.reminders_sent) console.log('Housekeeping:', JSON.stringify(r));
    })());
  },
} satisfies ExportedHandler<Env>;
