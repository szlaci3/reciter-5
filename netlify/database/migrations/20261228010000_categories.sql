CREATE TABLE IF NOT EXISTS reciter_sync_categories (
  account_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  parent_id TEXT NULL,
  deleted BOOLEAN NOT NULL DEFAULT FALSE,
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision >= 1),
  mutation_id TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, category_id),
  CONSTRAINT reciter_sync_categories_no_self_parent CHECK (parent_id IS NULL OR parent_id <> category_id),
  CONSTRAINT reciter_sync_categories_parent_fk
    FOREIGN KEY (account_id, parent_id)
    REFERENCES reciter_sync_categories (account_id, category_id)
    ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS reciter_sync_categories_unique_name
  ON reciter_sync_categories (account_id, COALESCE(parent_id, ''), lower(btrim(name)))
  WHERE deleted = FALSE;

CREATE INDEX IF NOT EXISTS reciter_sync_categories_account_parent_idx
  ON reciter_sync_categories (account_id, parent_id)
  WHERE deleted = FALSE;

CREATE TABLE IF NOT EXISTS reciter_sync_category_assignments (
  account_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  category_id TEXT NULL,
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision >= 1),
  mutation_id TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, document_id),
  CONSTRAINT reciter_sync_category_assignments_category_fk
    FOREIGN KEY (account_id, category_id)
    REFERENCES reciter_sync_categories (account_id, category_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS reciter_sync_category_assignments_category_idx
  ON reciter_sync_category_assignments (account_id, category_id)
  WHERE category_id IS NOT NULL;
