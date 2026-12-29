CREATE TABLE recipe_drafts (
    id           BIGSERIAL PRIMARY KEY,
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    recipe       JSONB NOT NULL,
    course       TEXT,
    amendments   INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_recipe_drafts_household_created ON recipe_drafts(household_id, created_at);
