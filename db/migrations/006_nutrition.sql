CREATE TABLE usda_foods (
    fdc_id      BIGINT PRIMARY KEY,
    data_type   TEXT NOT NULL,
    description TEXT NOT NULL,
    kcal        DOUBLE PRECISION,
    protein_g   DOUBLE PRECISION,
    fat_g       DOUBLE PRECISION,
    carbs_g     DOUBLE PRECISION,
    fiber_g     DOUBLE PRECISION,
    sodium_mg   DOUBLE PRECISION,
    search      TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', description)) STORED
);
CREATE INDEX idx_usda_foods_search ON usda_foods USING GIN (search);

CREATE TABLE usda_portions (
    id          BIGSERIAL PRIMARY KEY,
    fdc_id      BIGINT NOT NULL REFERENCES usda_foods(fdc_id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    gram_weight DOUBLE PRECISION NOT NULL CHECK (gram_weight > 0)
);
CREATE INDEX idx_usda_portions_food ON usda_portions(fdc_id);

ALTER TABLE ingredients
    ADD COLUMN usda_fdc_id BIGINT REFERENCES usda_foods(fdc_id),
    ADD COLUMN grams_per_each DOUBLE PRECISION CHECK (grams_per_each > 0),
    ADD COLUMN nutrition_matched_at TIMESTAMPTZ;
