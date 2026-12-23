ALTER TABLE recipe_ingredients ADD COLUMN allergens TEXT[] NOT NULL DEFAULT '{}';

UPDATE recipe_ingredients ri SET allergens = i.allergens
FROM ingredients i WHERE i.id = ri.ingredient_id;

ALTER TABLE ingredients DROP COLUMN allergens;

ALTER TABLE import_log DROP CONSTRAINT import_log_source_kind_check;
ALTER TABLE import_log ADD CONSTRAINT import_log_source_kind_check
    CHECK (source_kind IN ('url', 'file', 'suggest', 'manual', 'taste'));
