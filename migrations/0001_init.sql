-- FlowRide schema. Shared by Cloudflare D1 (applied with `wrangler d1 migrations apply`)
-- and the Node server (applied at start-up). Every statement is idempotent.

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  venue TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  starts_at TEXT NOT NULL,            -- ISO 8601, UTC
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  purged_at TEXT                      -- set once personal data has been erased
);

-- A driver offering seats for an event.
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  area TEXT NOT NULL,                 -- postcode district / neighbourhood only
  depart_time TEXT NOT NULL,          -- HH:MM, local time
  seats INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 8),
  notes TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL,                -- AES-256-GCM ciphertext; shown only to accepted riders
  phone_hmac TEXT NOT NULL,           -- keyed hash, for duplicate checks without decrypting
  whatsapp INTEGER NOT NULL DEFAULT 1,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- A rider asking for a seat in a specific offer.
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  offer_id TEXT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  area TEXT NOT NULL,
  passengers INTEGER NOT NULL CHECK (passengers BETWEEN 1 AND 8),
  message TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL,                -- AES-256-GCM ciphertext; shown to the driver only after they accept
  phone_hmac TEXT NOT NULL,
  whatsapp INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','accepted','declined','cancelled')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS offers_event ON offers(event_id);
CREATE INDEX IF NOT EXISTS requests_offer ON requests(offer_id);
-- One live request per person per car (also stops double-tapped duplicates).
CREATE UNIQUE INDEX IF NOT EXISTS requests_one_live ON requests(offer_id, phone_hmac)
  WHERE status IN ('pending','accepted');

-- Rate-limit and lock-out counters. Keys are keyed hashes of IP addresses, never raw IPs.
CREATE TABLE IF NOT EXISTS limits (
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  reset INTEGER NOT NULL              -- epoch ms
);

-- Small key/value store, e.g. whether demo events were already created.
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
