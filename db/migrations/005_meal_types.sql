ALTER TABLE households ADD COLUMN meal_types TEXT[] NOT NULL DEFAULT '{dinner}'
    CHECK (meal_types <@ ARRAY['breakfast', 'lunch', 'dinner'] AND cardinality(meal_types) > 0);

ALTER TABLE recipes ADD COLUMN meal_types TEXT[] NOT NULL DEFAULT '{dinner}'
    CHECK (meal_types <@ ARRAY['breakfast', 'lunch', 'dinner'] AND cardinality(meal_types) > 0);

ALTER TABLE week_templates ADD CONSTRAINT week_templates_meal_type_check
    CHECK (meal_type IN ('breakfast', 'lunch', 'dinner'));

ALTER TABLE meals ADD CONSTRAINT meals_meal_type_check
    CHECK (meal_type IN ('breakfast', 'lunch', 'dinner'));
