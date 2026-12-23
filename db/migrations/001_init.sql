CREATE TABLE households (
    id               BIGSERIAL PRIMARY KEY,
    name             TEXT NOT NULL,
    default_servings INTEGER NOT NULL DEFAULT 3 CHECK (default_servings > 0),
    cuisines         TEXT[] NOT NULL DEFAULT '{}',
    taste_text       TEXT,
    import_cap_monthly INTEGER NOT NULL DEFAULT 60,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
    id           BIGSERIAL PRIMARY KEY,
    email        TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
    firebase_uid TEXT UNIQUE,
    display_name TEXT,
    household_id BIGINT REFERENCES households(id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE invites (
    email        TEXT PRIMARY KEY CHECK (email = lower(email)),
    household_id BIGINT REFERENCES households(id) ON DELETE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE members (
    id           BIGSERIAL PRIMARY KEY,
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    restrictions TEXT[] NOT NULL DEFAULT '{}',
    usually_eats BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX idx_members_household ON members(household_id);

CREATE TABLE ingredients (
    id         BIGSERIAL PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE CHECK (name = lower(name)),
    aisle      TEXT NOT NULL DEFAULT 'other',
    perishable BOOLEAN NOT NULL DEFAULT false,
    allergens  TEXT[] NOT NULL DEFAULT '{}'
);

CREATE TABLE recipes (
    id            BIGSERIAL PRIMARY KEY,
    household_id  BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    source_url    TEXT,
    servings      INTEGER NOT NULL DEFAULT 3 CHECK (servings > 0),
    instructions  TEXT NOT NULL DEFAULT '',
    prep_steps    JSONB NOT NULL DEFAULT '[]',
    tips          JSONB NOT NULL DEFAULT '[]',
    rating        INTEGER CHECK (rating BETWEEN 1 AND 5),
    active        BOOLEAN NOT NULL DEFAULT true,
    complete_meal BOOLEAN NOT NULL DEFAULT true,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (household_id, name)
);

CREATE TABLE recipe_ingredients (
    id            BIGSERIAL PRIMARY KEY,
    recipe_id     BIGINT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    ingredient_id BIGINT REFERENCES ingredients(id),
    quantity      NUMERIC,
    unit          TEXT,
    original      TEXT NOT NULL,
    optional      BOOLEAN NOT NULL DEFAULT false,
    position      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_recipe_ingredients_recipe ON recipe_ingredients(recipe_id);
CREATE INDEX idx_recipe_ingredients_ingredient ON recipe_ingredients(ingredient_id);

CREATE TABLE recipe_tags (
    recipe_id  BIGINT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('cuisine', 'protein', 'method', 'effort', 'diet', 'allergen')),
    value      TEXT NOT NULL CHECK (value = lower(value)),
    confidence REAL,
    verified   BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (recipe_id, kind, value)
);

CREATE TABLE import_cache (
    key        TEXT PRIMARY KEY,
    payload    JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE import_log (
    id           BIGSERIAL PRIMARY KEY,
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    source_kind  TEXT NOT NULL CHECK (source_kind IN ('url', 'file', 'suggest')),
    used_llm     BOOLEAN NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_import_log_household_created ON import_log(household_id, created_at);

CREATE TABLE week_templates (
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    weekday      SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    meal_type    TEXT NOT NULL DEFAULT 'dinner',
    kind         TEXT NOT NULL CHECK (kind IN ('free', 'tag', 'recipe', 'off')),
    tag_kind     TEXT,
    tag_value    TEXT,
    recipe_id    BIGINT REFERENCES recipes(id) ON DELETE CASCADE,
    off_reason   TEXT,
    PRIMARY KEY (household_id, weekday, meal_type),
    CHECK ((kind = 'tag') = (tag_kind IS NOT NULL AND tag_value IS NOT NULL)),
    CHECK ((kind = 'recipe') = (recipe_id IS NOT NULL))
);

CREATE TABLE meals (
    id           BIGSERIAL PRIMARY KEY,
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    date         DATE NOT NULL,
    meal_type    TEXT NOT NULL DEFAULT 'dinner',
    recipe_id    BIGINT REFERENCES recipes(id) ON DELETE SET NULL,
    off_reason   TEXT,
    status       TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'made', 'deferred')),
    notes        TEXT,
    headcount    INTEGER CHECK (headcount > 0),
    CONSTRAINT meals_slot_unique UNIQUE (household_id, date, meal_type) DEFERRABLE INITIALLY IMMEDIATE,
    CHECK (recipe_id IS NULL OR off_reason IS NULL)
);

CREATE TABLE grocery_lists (
    id           BIGSERIAL PRIMARY KEY,
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    week_start   DATE NOT NULL,
    shopped_at   TIMESTAMPTZ,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (household_id, week_start)
);

CREATE TABLE grocery_list_items (
    id            BIGSERIAL PRIMARY KEY,
    list_id       BIGINT NOT NULL REFERENCES grocery_lists(id) ON DELETE CASCADE,
    ingredient_id BIGINT REFERENCES ingredients(id),
    label         TEXT NOT NULL,
    quantity      NUMERIC,
    unit          TEXT,
    aisle         TEXT NOT NULL DEFAULT 'other',
    manual        BOOLEAN NOT NULL DEFAULT false,
    meal_dates    DATE[] NOT NULL DEFAULT '{}',
    checked       BOOLEAN NOT NULL DEFAULT false,
    checked_by    BIGINT REFERENCES users(id) ON DELETE SET NULL,
    checked_at    TIMESTAMPTZ
);
CREATE INDEX idx_grocery_list_items_list ON grocery_list_items(list_id);

CREATE TABLE pantry_staples (
    household_id  BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    ingredient_id BIGINT NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
    PRIMARY KEY (household_id, ingredient_id)
);

CREATE TABLE on_hand_items (
    id             BIGSERIAL PRIMARY KEY,
    household_id   BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    ingredient_id  BIGINT NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
    from_meal_date DATE NOT NULL,
    used_at        TIMESTAMPTZ,
    UNIQUE (household_id, ingredient_id, from_meal_date)
);
