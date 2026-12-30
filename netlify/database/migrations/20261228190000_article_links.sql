ALTER TABLE reciter_sync_documents
  ADD COLUMN IF NOT EXISTS links jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(links) = 'array');
