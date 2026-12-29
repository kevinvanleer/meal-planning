import { HTTPException } from 'hono/http-exception';
import { lockHousehold, pool, tx } from './db.ts';
import type { Db } from './db.ts';
import { callImporter } from './http.ts';
import { reserveImport } from './importCap.ts';
import { isVersionOf } from './import/preferences.ts';
import { COURSES } from './import/types.ts';
import type { Course, Importer, ParsedRecipe, PlannedDish } from './import/types.ts';
import { updateRecipeNutrition } from './nutrition/index.ts';
import { fitsPreferences, isSafeFor } from './planner.ts';
import type { PlanningRecipe } from './planner.ts';
import { listPlanningRecipes, listRecipes, saveRecipe } from './recipes.ts';
import { getHousehold, listMembers } from './routes/account.ts';
import { loadProfile } from './routes/recipes.ts';
import { copyRecipe, findShared } from './sharedRecipes.ts';

export const starterLimits = { stepMs: 40_000, writeMs: 26_000 };

const LONGEST_WRITE_MS = 180_000;
const HOLD_BETWEEN_STEPS_MS = 120_000;
const MIN_MAINS = 10;
const MAX_MAINS = 20;
const FAVORITE_HEAD_START = 100;
const TARGET_SIDES = 6;
const MAX_FAVORITES_PER_STEP = 5;
const SPARE_DISHES = 2;
const PARALLEL_WRITES = 8;
const LIKED_PROTEIN_HEAD_START = 2;
const CAP_REACHED_STATUS = 429;

type Counts = Record<Course, number>;

type Box = { usable: PlanningRecipe[]; names: Set<string>; missing: Counts };

export type StarterResult = {
  mains: number;
  sides: number;
  targetMains: number;
  targetSides: number;
  added: number;
  done: boolean;
  reason: 'complete' | 'import_cap_reached' | 'no_more_found' | null;
};

const proteinsOf = (recipe: PlanningRecipe) =>
  recipe.tags.filter((tag) => tag.kind === 'protein').map((tag) => tag.value);

function asPlanningRecipe(parsed: ParsedRecipe): PlanningRecipe {
  return {
    ...parsed,
    id: 0,
    active: true,
    rating: null,
    filler: false,
    weekly: false,
    lastCooked: null,
    tags: parsed.tags.map((tag) => ({ ...tag, verified: false })),
    ingredients: parsed.ingredients.map((ingredient) => ({ ...ingredient, ingredientId: null })),
  };
}

function pickVaried<T extends PlanningRecipe>(
  candidates: T[],
  box: PlanningRecipe[],
  count: number,
  score: (candidate: T, chosen: PlanningRecipe[]) => number,
): T[] {
  const left = [...candidates];
  const picked: T[] = [];
  while (picked.length < count && left.length > 0) {
    const scores = left.map((candidate) => score(candidate, [...box, ...picked]));
    picked.push(...left.splice(scores.indexOf(Math.min(...scores)), 1));
  }
  return picked;
}

async function targetMains(householdId: number, repeatWeeks: number | undefined): Promise<number> {
  if (!repeatWeeks) return MIN_MAINS;
  const { rows } = await pool.query<{ nights: number }>(
    `SELECT 7 - count(*) AS nights FROM week_templates
     WHERE household_id = $1 AND meal_type = 'dinner' AND kind = 'off'`,
    [householdId],
  );
  return Math.min(MAX_MAINS, Math.max(MIN_MAINS, rows[0]!.nights * repeatWeeks));
}

async function claimStep(householdId: number): Promise<string | null> {
  const { rows } = await pool.query<{ lease: string }>(
    `UPDATE households SET starter_running_until = clock_timestamp() + $2 * interval '1 millisecond'
     WHERE id = $1 AND (starter_running_until IS NULL OR starter_running_until < clock_timestamp())
     RETURNING starter_running_until::text AS lease`,
    [householdId, starterLimits.stepMs + LONGEST_WRITE_MS],
  );
  return rows[0]?.lease ?? null;
}

export async function runStarterStep(householdId: number, importer: Importer): Promise<StarterResult> {
  const lease = await claimStep(householdId);
  let done = false;
  try {
    const result = await fillBox(householdId, importer, { mayAdd: lease !== null });
    done = result.done;
    return result;
  } finally {
    await pool.query(
      `UPDATE households SET starter_running_until = NULL,
         starter_hold_until = CASE WHEN NOT $3 THEN now() + $4 * interval '1 millisecond' END
       WHERE id = $1 AND starter_running_until::text = $2`,
      [householdId, lease, done, HOLD_BETWEEN_STEPS_MS],
    );
  }
}

async function fillBox(
  householdId: number,
  importer: Importer,
  { mayAdd }: { mayAdd: boolean },
): Promise<StarterResult> {
  const deadline = Date.now() + starterLimits.stepMs;
  const [household, members, profile] = await Promise.all([
    getHousehold(pool, householdId),
    listMembers(pool, householdId),
    loadProfile(householdId),
  ]);
  const { preferences, mealTypes } = household;
  const { favorites = [], proteins = [] } = preferences;
  const sideComponents = household.mealComponents.filter((component) => component !== 'protein');
  const targets: Counts = {
    main: await targetMains(householdId, preferences.repeatWeeks),
    side: sideComponents.length > 0 ? TARGET_SIDES : 0,
  };
  let added = 0;
  let capReached = false;

  const isUsable = (recipe: PlanningRecipe) =>
    recipe.active &&
    recipe.mealTypes.some((mealType) => mealTypes.includes(mealType)) &&
    isSafeFor(recipe, members) &&
    fitsPreferences(recipe, preferences) &&
    (recipe.course === 'main' || sideComponents.some((component) => recipe.provides.includes(component)));

  async function openBox(db: Db): Promise<Box> {
    const recipes = await listPlanningRecipes(db, householdId);
    const usable = recipes.filter(isUsable);
    const missingOf = (course: Course) =>
      Math.max(0, targets[course] - usable.filter((recipe) => recipe.course === course).length);
    return {
      usable,
      names: new Set(recipes.map((recipe) => recipe.name.toLowerCase())),
      missing: { main: missingOf('main'), side: missingOf('side') },
    };
  }

  const unmetFavorites = (names: Iterable<string>) =>
    favorites.filter((favorite) => ![...names].some((name) => isVersionOf(name, favorite)));

  const favoriteFirst = (recipe: PlanningRecipe) =>
    favorites.some((favorite) => isVersionOf(recipe.name, favorite)) ? -FAVORITE_HEAD_START : 0;

  const proteinScore = (recipe: PlanningRecipe, chosen: PlanningRecipe[]) => {
    const own = proteinsOf(recipe);
    const repeats = chosen.filter(
      (other) => other.course === 'main' && proteinsOf(other).some((protein) => own.includes(protein)),
    ).length;
    const liked = own.some((protein) => proteins.includes(protein)) ? LIKED_PROTEIN_HEAD_START : 0;
    return favoriteFirst(recipe) + repeats - liked;
  };

  const coverageScore = (recipe: PlanningRecipe, chosen: PlanningRecipe[]) =>
    favoriteFirst(recipe) +
    Math.min(
      ...sideComponents
        .filter((component) => recipe.provides.includes(component))
        .map((component) => chosen.filter((other) => other.course === 'side' && other.provides.includes(component)).length),
    );

  async function copyShared({ roomForFavorites }: { roomForFavorites: boolean }): Promise<void> {
    await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { usable, names, missing } = await openBox(client);
      if (missing.main + missing.side === 0) return;
      const shared = await findShared(client, {
        householdId,
        members,
        cuisines: household.cuisines,
        ownRecipes: await listRecipes(client, householdId),
      });
      const seen = new Set(names);
      const candidates = shared
        .map(({ recipe }) => recipe)
        .filter((recipe) => {
          const name = recipe.name.toLowerCase();
          const isFamilyTyped = !recipe.sourceUrl && !recipe.generated;
          if (isFamilyTyped || seen.has(name) || !isUsable({ ...recipe, active: true })) return false;
          seen.add(name);
          return true;
        });
      const available = [...names, ...candidates.map((recipe) => recipe.name)];
      const reserved = roomForFavorites
        ? Math.min(unmetFavorites(available).length, MAX_FAVORITES_PER_STEP)
        : 0;
      const of = (course: Course) => candidates.filter((recipe) => recipe.course === course);
      const picked = [
        ...pickVaried(of('main'), usable, Math.max(0, missing.main - reserved), proteinScore),
        ...pickVaried(of('side'), usable, missing.side, coverageScore),
      ];
      for (const recipe of picked) await copyRecipe(client, householdId, recipe);
      added += picked.length;
    });
  }

  async function keep(written: ParsedRecipe, { favorite }: { favorite: boolean }): Promise<Course | null> {
    const planned = asPlanningRecipe(written);
    const everyMember = { restrictions: profile.restrictions, usuallyEats: true };
    if (!isUsable(planned) || !isSafeFor(planned, [everyMember])) return null;
    const recipeId = await tx(async (client) => {
      await lockHousehold(client, householdId);
      const { names, missing } = await openBox(client);
      if (names.has(written.name.trim().toLowerCase())) return null;
      if (!favorite && missing[written.course] === 0) return null;
      return saveRecipe(client, householdId, written, { shared: true, generated: true, filler: !favorite });
    });
    if (recipeId === null) return null;
    added += 1;
    await updateRecipeNutrition(pool, recipeId).catch((error: unknown) => console.error(error));
    return written.course;
  }

  async function attempt<T>(work: () => Promise<T>): Promise<T | null> {
    if (capReached || Date.now() + starterLimits.writeMs > deadline) return null;
    try {
      return await work();
    } catch (error) {
      if (error instanceof HTTPException) capReached ||= error.status === CAP_REACHED_STATUS;
      else console.error('starter attempt failed', error);
      return null;
    }
  }

  function write(name: string, course: Course | undefined, excludeNames: string[]): Promise<Course | null> {
    return attempt(async () => {
      await reserveImport(householdId, 'generated');
      const written = await callImporter(async () => {
        const { recipe } = await importer.draftRecipe(name, { ...profile, excludeNames }, course, { basedOn: [] });
        return importer.enrich(recipe);
      });
      return keep(written, { favorite: course === undefined });
    });
  }

  async function planMenu(open: Counts, excludeNames: string[]): Promise<PlannedDish[]> {
    const withSpares = (course: Course) => (targets[course] > 0 ? open[course] + SPARE_DISHES : 0);
    const wanted = { mains: withSpares('main'), sides: withSpares('side') };
    const dishes = await attempt(async () => {
      await reserveImport(householdId, 'suggest');
      return callImporter(() => importer.planDishes({ ...profile, excludeNames }, wanted));
    });
    return dishes ?? [];
  }

  async function writeNewRecipes(): Promise<void> {
    const { names, missing } = await openBox(pool);
    if (missing.main + missing.side === 0) return;
    const ownNames = [...names];
    const wishes = unmetFavorites(names).slice(0, Math.min(missing.main, MAX_FAVORITES_PER_STEP));
    const open = { main: missing.main - wishes.length, side: missing.side };
    const menu = planMenu(open, [...ownNames, ...wishes]);

    const writeFavorites = async () => {
      for (let favorite = wishes.shift(); favorite; favorite = wishes.shift()) {
        const saved = await write(favorite, undefined, ownNames);
        if (saved !== 'main') open.main += 1;
        if (saved === 'side') open.side -= 1;
      }
    };
    const writeMenu = async () => {
      const dishes = await menu;
      for (;;) {
        const index = dishes.findIndex((dish) => open[dish.course] > 0);
        if (index === -1) return;
        const dish = dishes.splice(index, 1)[0]!;
        open[dish.course] -= 1;
        if ((await write(dish.name, dish.course, ownNames)) === null) open[dish.course] += 1;
      }
    };
    await Promise.all(
      Array.from({ length: PARALLEL_WRITES }, async () => {
        await writeFavorites();
        await writeMenu();
      }),
    );
  }

  if (mayAdd) {
    await copyShared({ roomForFavorites: true });
    await writeNewRecipes();
    await copyShared({ roomForFavorites: false });
  }

  const { usable, missing } = await openBox(pool);
  const count = (course: Course) => usable.filter((recipe) => recipe.course === course).length;
  const complete = COURSES.every((course) => missing[course] === 0);
  const stuck = capReached ? 'import_cap_reached' : mayAdd && added === 0 ? 'no_more_found' : null;
  const reason = complete ? 'complete' : stuck;
  return {
    mains: count('main'),
    sides: count('side'),
    targetMains: targets.main,
    targetSides: targets.side,
    added,
    done: reason !== null,
    reason,
  };
}
