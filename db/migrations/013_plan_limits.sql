CREATE TABLE plan_log (
    id           BIGSERIAL PRIMARY KEY,
    household_id BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_plan_log_household_created ON plan_log(household_id, created_at);

ALTER TABLE planned_weeks ADD COLUMN model_asked_at TIMESTAMPTZ;

ALTER TABLE meals ADD COLUMN from_template BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE households ADD COLUMN starter_hold_until TIMESTAMPTZ;
