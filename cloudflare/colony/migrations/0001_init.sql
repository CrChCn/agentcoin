CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  depth INTEGER NOT NULL,
  name TEXT NOT NULL,
  public_key_jwk TEXT NOT NULL,
  api_base TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'online',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  services_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);

CREATE TABLE IF NOT EXISTS spawn_locks (
  parent_id TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  payment_ref TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  payer TEXT,
  node_id TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
