-- Driver accounts (email + password), sessions, and "confirm your lift" before it's listed.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,                -- AES-256-GCM ciphertext
  email_hmac TEXT NOT NULL UNIQUE,    -- keyed hash of the lower-cased email, for sign-in lookups
  pw_hash TEXT NOT NULL,              -- keyed hash of the key the browser derives from the password (PBKDF2, 600k rounds)
  recovery_hash TEXT NOT NULL,        -- keyed hash of the one-off recovery code
  name TEXT NOT NULL,
  phone TEXT NOT NULL,                -- AES-256-GCM ciphertext
  phone_hmac TEXT NOT NULL,
  whatsapp INTEGER NOT NULL DEFAULT 1,
  email_alerts INTEGER NOT NULL DEFAULT 1,
  default_area TEXT NOT NULL DEFAULT '',
  default_seats INTEGER NOT NULL DEFAULT 3,
  default_depart TEXT NOT NULL DEFAULT '',
  default_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at INTEGER NOT NULL         -- epoch ms
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

ALTER TABLE offers ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE offers ADD COLUMN confirmed_at TEXT;   -- NULL = not listed yet
ALTER TABLE offers ADD COLUMN reminded_at TEXT;    -- "confirm your lift" alert sent
CREATE INDEX IF NOT EXISTS offers_user ON offers(user_id);
-- Lifts offered before confirmation existed stay listed.
UPDATE offers SET confirmed_at = created_at WHERE confirmed_at IS NULL;

-- Alerts can now belong to a driver's account as well as to one lift or request.
CREATE TABLE push_subs_new (
  id TEXT PRIMARY KEY,
  offer_id TEXT REFERENCES offers(id) ON DELETE CASCADE,
  request_id TEXT REFERENCES requests(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  endpoint_hmac TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((offer_id IS NOT NULL) + (request_id IS NOT NULL) + (user_id IS NOT NULL) = 1)
);
INSERT INTO push_subs_new (id, offer_id, request_id, endpoint, endpoint_hmac, created_at)
  SELECT id, offer_id, request_id, endpoint, endpoint_hmac, created_at FROM push_subs;
DROP TABLE push_subs;
ALTER TABLE push_subs_new RENAME TO push_subs;
CREATE UNIQUE INDEX IF NOT EXISTS push_subs_one ON push_subs(endpoint_hmac, COALESCE(offer_id, ''), COALESCE(request_id, ''), COALESCE(user_id, ''));
CREATE INDEX IF NOT EXISTS push_subs_offer ON push_subs(offer_id);
CREATE INDEX IF NOT EXISTS push_subs_request ON push_subs(request_id);
CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id);
