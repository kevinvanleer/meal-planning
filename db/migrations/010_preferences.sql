ALTER TABLE households
    ADD COLUMN preferences JSONB NOT NULL DEFAULT '{}',
    ADD COLUMN starter_running_until TIMESTAMPTZ;

ALTER TABLE recipes
    ADD COLUMN filler BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN weekly BOOLEAN NOT NULL DEFAULT false;
