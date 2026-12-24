ALTER TABLE recipes ADD COLUMN generated BOOLEAN NOT NULL DEFAULT false;

UPDATE recipes SET generated = true WHERE source_url IS NULL;

ALTER TABLE import_log DROP CONSTRAINT import_log_source_kind_check;
ALTER TABLE import_log ADD CONSTRAINT import_log_source_kind_check
    CHECK (source_kind IN ('url', 'file', 'suggest', 'manual', 'taste', 'generated'));
