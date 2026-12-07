-- Migration 005: repair older API-key scope columns and ensure stars exist.
-- Safe to run more than once. Preserves existing text[] scope entries.
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'api_keys'
      AND column_name = 'file_ids' AND data_type = 'ARRAY'
  ) THEN
    ALTER TABLE api_keys ALTER COLUMN file_ids DROP DEFAULT;
    ALTER TABLE api_keys ALTER COLUMN file_ids TYPE JSONB USING to_jsonb(file_ids);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'api_keys'
      AND column_name = 'folder_ids' AND data_type = 'ARRAY'
  ) THEN
    ALTER TABLE api_keys ALTER COLUMN folder_ids DROP DEFAULT;
    ALTER TABLE api_keys ALTER COLUMN folder_ids TYPE JSONB USING to_jsonb(folder_ids);
  END IF;
END $$;

ALTER TABLE api_keys ALTER COLUMN file_ids SET DEFAULT '[]'::jsonb;
ALTER TABLE api_keys ALTER COLUMN folder_ids SET DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS starred_items (
  user_id TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('file','folder')),
  item_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, item_type, item_id)
);
CREATE INDEX IF NOT EXISTS starred_items_user_created_idx
  ON starred_items(user_id, created_at DESC);

COMMIT;
