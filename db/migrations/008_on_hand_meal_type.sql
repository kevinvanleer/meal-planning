ALTER TABLE on_hand_items ADD COLUMN from_meal_type TEXT NOT NULL DEFAULT 'dinner'
    CHECK (from_meal_type IN ('breakfast', 'lunch', 'dinner'));

ALTER TABLE on_hand_items DROP CONSTRAINT on_hand_items_household_id_ingredient_id_from_meal_date_key;
ALTER TABLE on_hand_items ADD CONSTRAINT on_hand_items_source_unique
    UNIQUE (household_id, ingredient_id, from_meal_date, from_meal_type);
