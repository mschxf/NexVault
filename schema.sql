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
