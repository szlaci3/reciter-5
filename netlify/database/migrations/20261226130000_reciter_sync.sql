CREATE TABLE IF NOT EXISTS reciter_sync_documents (
  account_id text NOT NULL,
  document_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 1),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (char_length(body) <= 100000),
  tags jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(tags) = 'array'),
  mutation_id text NOT NULL,
  input_fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, document_id, revision),
  CONSTRAINT reciter_sync_documents_account_mutation_unique UNIQUE (account_id, mutation_id)
);

CREATE INDEX IF NOT EXISTS reciter_sync_documents_latest_idx
  ON reciter_sync_documents (account_id, document_id, revision DESC);
