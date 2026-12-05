CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  password_salt TEXT,
  password_hash TEXT,
  expires_at BIGINT NOT NULL,
  max_downloads INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS share_links_user_id_idx ON share_links(user_id);
CREATE INDEX IF NOT EXISTS share_links_token_hash_idx ON share_links(token_hash);

CREATE TABLE IF NOT EXISTS api_activity (
  id TEXT PRIMARY KEY,
  api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  method TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS api_activity_user_created_idx ON api_activity(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS api_activity_key_created_idx ON api_activity(api_key_id, created_at DESC);

CREATE TABLE IF NOT EXISTS starred_items (
  user_id TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('file','folder')),
  item_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(user_id,item_type,item_id)
);
CREATE INDEX IF NOT EXISTS starred_items_user_created_idx ON starred_items(user_id,created_at DESC);
