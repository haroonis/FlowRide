// Cloudflare Workers host for FlowRide. Website files are served by Cloudflare directly
// (free, not counted as Worker requests); only the API and the app's page addresses reach this code.
import type { Hono } from 'hono';
import { createApi, configFromEnv } from '../server/core/app.ts';
import { createVault, fromBase64 } from '../server/core/crypto.ts';
import { purgeExpired, type Db } from '../server/core/db.ts';
import { SECURITY_HEADERS } from '../server/core/headers.ts';

// The app's own page addresses; the browser app works out what to show.
const APP_ROUTE = /^\/(e\/[\w-]+\/?|m\/[\w.-]+|me|privacy|organisers)$/;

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

// Built once per Worker instance and reused for later requests.
let api: Hono | undefined;
async function getApi(env: Env): Promise<Hono> {
  if (!api) {
    if (!env.DATA_KEY) throw new Error('DATA_KEY secret is not set');
    api = createApi({
      db: d1(env.DB),
      vault: await createVault(fromBase64(env.DATA_KEY)),
      config: configFromEnv(env),
      clientIp: c => c.req.header('CF-Connecting-IP') ?? 'unknown', // set by Cloudflare; can't be spoofed
      background: (c, work) => c.executionCtx.waitUntil(work),       // finish alerts after replying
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

  // Hourly: erase personal data for events that ended more than RETENTION_DAYS ago.
  async scheduled(_event, env) {
    const n = await purgeExpired(d1(env.DB), configFromEnv(env).retentionDays);
    if (n) console.log(`Privacy purge: erased personal data for ${n} past event(s)`);
  },
} satisfies ExportedHandler<Env>;
