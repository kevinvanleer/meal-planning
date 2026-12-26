CREATE TABLE planned_weeks (
    household_id   BIGINT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    week_start     DATE NOT NULL,
    planned_at     TIMESTAMPTZ,
    planning_until TIMESTAMPTZ,
    note           TEXT,
    PRIMARY KEY (household_id, week_start)
);

INSERT INTO planned_weeks (household_id, week_start, planned_at)
SELECT DISTINCT household_id, date_trunc('week', date)::date, now()
FROM meals;
