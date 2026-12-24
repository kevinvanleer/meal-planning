ALTER TABLE recipes ADD COLUMN shared BOOLEAN NOT NULL DEFAULT false;

UPDATE recipes SET shared = true;
