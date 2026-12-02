ALTER TABLE stock_picks ADD COLUMN arrange_batch_id TEXT;
CREATE INDEX IF NOT EXISTS stock_picks_arrange_batch_idx ON stock_picks(arrange_batch_id, id);
CREATE TABLE IF NOT EXISTS arrange_tag_batches (
  id TEXT PRIMARY KEY NOT NULL,
  stock_tag_id INTEGER NOT NULL,
  last_pick_id INTEGER NOT NULL,
  owner_code TEXT NOT NULL,
  labels_json TEXT NOT NULL,
  issued_at TEXT NOT NULL
);
