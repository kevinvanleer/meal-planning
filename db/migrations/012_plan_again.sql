ALTER TABLE meals ADD COLUMN auto BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE cleared_slots (
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    date         DATE NOT NULL,
    meal_type    TEXT NOT NULL CHECK (meal_type IN ('breakfast', 'lunch', 'dinner')),
    PRIMARY KEY (household_id, date, meal_type)
);
