/**
 * The few database calls FlowRide needs. Implemented by Cloudflare D1 (worker/index.ts)
 * and by better-sqlite3 on Node (server/node.ts). All values are bound parameters.
 */
export type Value = string | number | null;
export interface Db {
  first<T = Record<string, unknown>>(sql: string, ...params: Value[]): Promise<T | null>;
  all<T = Record<string, unknown>>(sql: string, ...params: Value[]): Promise<T[]>;
  run(sql: string, ...params: Value[]): Promise<{ changes: number }>;
  /** Runs statements atomically, in order. */
  batch(statements: { sql: string; params: Value[] }[]): Promise<void>;
}

/** Erase all personal data for events that started more than `days` ago. Returns events purged. */
export async function purgeExpired(db: Db, days: number, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - days * 86400_000).toISOString();
  const rows = await db.all<{ id: string }>(`SELECT id FROM events WHERE starts_at < ? AND purged_at IS NULL`, cutoff);
  if (rows.length) {
    await db.batch(rows.flatMap(({ id }) => [
      { sql: `DELETE FROM requests WHERE offer_id IN (SELECT id FROM offers WHERE event_id = ?)`, params: [id] },
      { sql: `DELETE FROM offers WHERE event_id = ?`, params: [id] },
      { sql: `UPDATE events SET purged_at = ? WHERE id = ?`, params: [now.toISOString(), id] },
    ]));
  }
  await db.run(`DELETE FROM limits WHERE reset < ?`, now.getTime());
  return rows.length;
}
