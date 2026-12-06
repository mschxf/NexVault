CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size BIGINT NOT NULL DEFAULT 0,
    is_public BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL,
    uploaded BOOLEAN NOT NULL DEFAULT FALSE,
    is_vault BOOLEAN NOT NULL DEFAULT FALSE,
    folder_id TEXT
);

CREATE INDEX IF NOT EXISTS files_user_id_idx ON files(user_id);
CREATE INDEX IF NOT EXISTS files_public_id_idx ON files(id) WHERE is_public = TRUE;

CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
    expires_at BIGINT,
    revoked BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL,
    scope_all BOOLEAN NOT NULL DEFAULT TRUE,
    file_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    folder_ids JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX IF NOT EXISTS api_keys_user_id_idx ON api_keys(user_id);

ALTER TABLE api_keys
    ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT 'Unnamed key';

ALTER TABLE files ADD COLUMN IF NOT EXISTS is_vault BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS vault_credentials (
  user_id TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL
);


CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    parent_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
    created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS folders_user_id_idx ON folders(user_id);
ALTER TABLE files ADD COLUMN IF NOT EXISTS folder_id TEXT;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scope_all BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS file_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS folder_ids JSONB NOT NULL DEFAULT '[]'::jsonb;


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


CREATE TABLE IF NOT EXISTS user_legal_acceptances (
    user_id TEXT PRIMARY KEY,
    terms_version TEXT NOT NULL,
    privacy_version TEXT NOT NULL,
    accepted_at BIGINT NOT NULL
);
