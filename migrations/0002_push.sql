-- Push notification subscriptions ("alerts"), one per device per booking.
-- Deleted automatically with the lift or request they belong to.
CREATE TABLE IF NOT EXISTS push_subs (
  id TEXT PRIMARY KEY,
  offer_id TEXT REFERENCES offers(id) ON DELETE CASCADE,
  request_id TEXT REFERENCES requests(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,             -- AES-256-GCM ciphertext of the push service URL
  endpoint_hmac TEXT NOT NULL,        -- keyed hash, to avoid duplicates
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((offer_id IS NULL) <> (request_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS push_subs_one ON push_subs(endpoint_hmac, COALESCE(offer_id, ''), COALESCE(request_id, ''));
CREATE INDEX IF NOT EXISTS push_subs_offer ON push_subs(offer_id);
CREATE INDEX IF NOT EXISTS push_subs_request ON push_subs(request_id);
