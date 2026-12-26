import type { Db } from './db.ts';
import { isSafeFor } from './planner.ts';
import type { Eater } from './planner.ts';
import { availableName, listSharedRecipes } from './recipes.ts';
import type { RecipeSummary, SharedRecipe } from './recipes.ts';

const MAX_LISTED = 30;
const MIN_RATERS_TO_SHOW_AVERAGE = 2;

type SharedListing = RecipeSummary & { households: number };

export function recipeIdentity({ sourceUrl, name }: { sourceUrl: string | null; name: string }): string {
  return JSON.stringify(sourceUrl ? ['url', sourceUrl] : ['name', name.toLowerCase()]);
}

function withoutHouseholdJudgment(recipe: SharedRecipe): SharedRecipe {
  return {
    ...recipe,
    tags: recipe.tags
      .filter((tag) => !(tag.kind === 'diet' && tag.value === 'household_ok'))
      .map((tag) => ({ ...tag, verified: false })),
  };
}

function averageRating(copies: SharedRecipe[]): number | null {
  const ratings = copies.flatMap((copy) => copy.rating ?? []);
  if (new Set(copies.filter((copy) => copy.rating !== null).map((copy) => copy.householdId)).size < MIN_RATERS_TO_SHOW_AVERAGE) {
    return null;
  }
  return Math.round((ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length) * 10) / 10;
}

type Caller = { householdId: number; members: Eater[]; cuisines: string[]; ownRecipes: RecipeSummary[] };

export async function findShared(
  db: Db,
  caller: Caller,
): Promise<{ recipe: SharedRecipe; listing: SharedListing }[]> {
  const owned = new Set(caller.ownRecipes.map(recipeIdentity));
  const groups = Map.groupBy(await listSharedRecipes(db, caller.householdId), recipeIdentity);
  const listings = [...groups].flatMap(([identity, copies]) => {
    const safe = copies.map(withoutHouseholdJudgment).find((copy) => isSafeFor(copy, caller.members));
    if (owned.has(identity) || !safe) return [];
    const listing: SharedListing = {
      id: safe.id,
      name: safe.name,
      sourceUrl: safe.sourceUrl,
      servings: safe.servings,
      rating: averageRating(copies),
      active: true,
      completeMeal: safe.completeMeal,
      mealTypes: safe.mealTypes,
      course: safe.course,
      provides: safe.provides,
      shared: true,
      generated: safe.generated,
      filler: false,
      weekly: false,
      lastCooked: null,
      nutrition: safe.nutrition,
      tags: safe.tags,
      households: new Set(copies.map((copy) => copy.householdId)).size,
    };
    return [{ recipe: safe, listing }];
  });
  const matchesTaste = (listing: SharedListing) =>
    Number(listing.tags.some((tag) => tag.kind === 'cuisine' && caller.cuisines.includes(tag.value)));
  return listings.sort(
    ({ listing: a }, { listing: b }) =>
      b.households - a.households ||
      (b.rating ?? 0) - (a.rating ?? 0) ||
      matchesTaste(b) - matchesTaste(a) ||
      a.id - b.id,
  );
}

export async function listSharedWith(db: Db, caller: Caller): Promise<SharedListing[]> {
  return (await findShared(db, caller)).slice(0, MAX_LISTED).map(({ listing }) => listing);
}

export async function copyRecipe(db: Db, householdId: number, source: { id: number; name: string }): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO recipes
       (household_id, name, source_url, servings, instructions, prep_steps, tips, provides, shared, generated, meal_types, course, provides_checked_at, nutrition)
     SELECT $1, $3, source_url, servings, instructions, prep_steps, tips, provides, true, generated, meal_types, course, provides_checked_at, nutrition
     FROM recipes WHERE id = $2
     RETURNING id`,
    [householdId, source.id, await availableName(db, householdId, source.name)],
  );
  const copyId = rows[0]!.id;
  await db.query(
    `INSERT INTO recipe_ingredients
       (recipe_id, ingredient_id, quantity, unit, original, optional, position, allergens)
     SELECT $1, ingredient_id, quantity, unit, original, optional, position, allergens
     FROM recipe_ingredients WHERE recipe_id = $2 ORDER BY position, id`,
    [copyId, source.id],
  );
  await db.query(
    `INSERT INTO recipe_tags (recipe_id, kind, value, confidence)
     SELECT $1, kind, value, confidence FROM recipe_tags
     WHERE recipe_id = $2 AND NOT (kind = 'diet' AND value = 'household_ok')`,
    [copyId, source.id],
  );
  return copyId;
}
