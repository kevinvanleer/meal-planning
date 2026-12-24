ALTER TABLE households ADD COLUMN meal_components TEXT[] NOT NULL DEFAULT '{protein,carb,veg}'
    CHECK (meal_components <@ ARRAY['protein', 'carb', 'veg'] AND cardinality(meal_components) > 0);

ALTER TABLE recipes
    ADD COLUMN course TEXT NOT NULL DEFAULT 'main' CHECK (course IN ('main', 'side')),
    ADD COLUMN provides TEXT[] NOT NULL DEFAULT '{}' CHECK (provides <@ ARRAY['protein', 'carb', 'veg']),
    ADD COLUMN provides_checked_at TIMESTAMPTZ;

UPDATE recipes r SET provides = array_remove(ARRAY[
    CASE WHEN NOT EXISTS (
        SELECT 1 FROM recipe_tags t
        WHERE t.recipe_id = r.id AND t.kind = 'protein' AND t.value IN ('vegetarian', 'vegan')
    ) THEN 'protein' END,
    CASE WHEN complete_meal THEN 'veg' END
], NULL);

ALTER TABLE recipes DROP COLUMN complete_meal;
ALTER TABLE recipes ADD COLUMN complete_meal BOOLEAN NOT NULL
    GENERATED ALWAYS AS ('veg' = ANY(provides)) STORED;

CREATE TABLE meal_sides (
    meal_id   BIGINT NOT NULL REFERENCES meals(id) ON DELETE CASCADE,
    recipe_id BIGINT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    position  INTEGER NOT NULL,
    auto      BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (meal_id, recipe_id)
);
CREATE INDEX idx_meal_sides_recipe ON meal_sides(recipe_id);
