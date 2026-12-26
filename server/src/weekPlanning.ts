import { setTimeout as sleep } from 'node:timers/promises';
import { addDays, currentMonday, today, weekdayIndex } from './dates.ts';
import { lockHousehold, pool, tx } from './db.ts';
import type { Db } from './db.ts';
import { syncGroceryLists } from './grocery.ts';
import { callImporter } from './http.ts';
import type { HouseholdProfile, Importer, ProposedMeal, WeekProposal, WeekRequest } from './import/types.ts';
import { addSide, insertMeal, listMeals, listTemplateRows, loadPlannerContext, weekTemplate } from './meals.ts';
import type { MealRow, Slot } from './meals.ts';
import { eligibleMains, eligibleSides, openSlots, planWeek, weeksFromNearest } from './planner.ts';
import type { PlannedSlot, PlannerContext, PlanningRecipe, TemplateSlot, Week } from './planner.ts';
import { getHousehold } from './routes/account.ts';
import { loadProfile } from './routes/recipes.ts';
import { choiceSlots, reviewProposal } from './weekReview.ts';

export const planningLimits = { modelMs: 40_000, minRetryMs: 10_000, pollMs: 250 };

const DAYS_BEFORE = 28;
const DAYS_AFTER = 14;
const WEEKS_PLANNED = 3;
const REQUESTED_AI_PLANS_PER_MONTH = 20;
const MAX_RECIPES_SHOWN = 200;
const LEASE_GRACE_MS = 20_000;
const SHOWN_TAGS = ['protein', 'cuisine', 'method', 'effort'];

type Mode = 'automatic' | 'requested';

type LoadedWeek = { week: Week; replaced: MealRow[] };

type Draft = { proposal: ProposedMeal[]; note: string | null; stats: Record<string, number> };

async function loadWeek(db: Db, householdId: number, monday: string, mode: Mode): Promise<LoadedWeek> {
  const { mealTypes } = await getHousehold(db, householdId);
  const templateRows = await listTemplateRows(db, householdId);
  const meals = await listMeals(db, householdId, monday, addDays(monday, 6));
  const isReplaced = (meal: MealRow) =>
    mode === 'requested' && (meal.auto || meal.fromTemplate) && meal.status === 'planned' && meal.date >= today();
  const cleared = await db.query<Slot>(
    `SELECT date, meal_type AS "mealType" FROM cleared_slots
     WHERE household_id = $1 AND date BETWEEN $2 AND $3`,
    [householdId, monday, addDays(monday, 6)],
  );
  const kept = meals.filter((meal) => !isReplaced(meal));
  const emptied = cleared.rows.map((slot) => ({ ...slot, recipeId: null, sideRecipeIds: [], offReason: 'Left empty' }));
  return {
    week: {
      monday,
      mealTypes,
      template: Object.fromEntries(
        mealTypes.map((mealType) => [mealType, weekTemplate(templateRows, mealType) as TemplateSlot[]]),
      ),
      existing: [...kept, ...emptied],
      from: today(),
    },
    replaced: meals.filter(isReplaced),
  };
}

function withFixedSlots(context: PlannerContext, week: Week): { fixed: PlannedSlot[]; settled: Week } {
  const fixed = planWeek(context, { ...week, kinds: ['off', 'recipe'] });
  const existing = [...week.existing, ...fixed];
  const template = { ...week.template };
  for (const { date, mealType } of openSlots({ ...week, existing, kinds: ['recipe'] })) {
    template[mealType] = template[mealType]!.with(weekdayIndex(date), { kind: 'free' });
  }
  return { fixed, settled: { ...week, template, existing } };
}

function describeWeek(
  context: PlannerContext,
  week: Week,
  slots: ReturnType<typeof choiceSlots>,
): Pick<WeekRequest, 'slots' | 'planned' | 'recipes'> {
  const nameOf = (id: number) => context.recipes.find((recipe) => recipe.id === id)?.name ?? [];
  const weekRecipeIds = week.existing.flatMap((meal) => meal.recipeId ?? []);
  const usable = new Set<PlanningRecipe>(
    slots.flatMap((slot) => [
      ...eligibleMains(context, { ...slot, weekRecipeIds }),
      ...eligibleSides(context, slot.mealType),
    ]),
  );
  const restOf = (recipe: PlanningRecipe) => weeksFromNearest(context, recipe, week.monday);
  return {
    slots: slots.map(({ date, mealType, slot }) => ({
      date,
      mealType,
      tag: slot.kind === 'tag' ? { kind: slot.tagKind, value: slot.tagValue } : null,
    })),
    planned: (week.existing as (PlannedSlot & { recipeId: number | null })[]).map((meal) => ({
      date: meal.date,
      mealType: meal.mealType,
      dishes: [meal.recipeId ?? -1, ...meal.sideRecipeIds].flatMap(nameOf),
      offReason: meal.offReason,
    })),
    recipes: [...usable]
      .sort((a, b) => Number(b.weekly) - Number(a.weekly) || (restOf(a) === restOf(b) ? 0 : restOf(b) - restOf(a)))
      .slice(0, MAX_RECIPES_SHOWN)
      .map((recipe) => ({
        id: recipe.id,
        name: recipe.name,
        course: recipe.course,
        mealTypes: recipe.mealTypes,
        provides: recipe.provides,
        tags: recipe.tags.filter((tag) => SHOWN_TAGS.includes(tag.kind)).map((tag) => `${tag.kind}:${tag.value}`),
        rating: recipe.rating,
        weeksFromNearest: Number.isFinite(restOf(recipe)) ? restOf(recipe) : null,
        filler: recipe.filler,
        weekly: recipe.weekly,
      })),
  };
}

async function askModel(
  importer: Importer,
  profile: HouseholdProfile,
  request: WeekRequest,
  timeoutMs: number,
): Promise<WeekProposal | null> {
  const giveUp = new AbortController();
  try {
    return await Promise.race([
      callImporter(() => importer.proposeWeek(profile, request, timeoutMs)),
      sleep(timeoutMs, null, { signal: giveUp.signal }),
    ]);
  } catch {
    return null;
  } finally {
    giveUp.abort();
  }
}

async function draftWeek(householdId: number, monday: string, importer: Importer, mode: Mode): Promise<Draft> {
  const context = await loadPlannerContext(pool, householdId, monday);
  const { week, replaced } = await loadWeek(pool, householdId, monday, mode);
  const { settled } = withFixedSlots(context, week);
  const open = choiceSlots(settled);
  const description = describeWeek(context, settled, open);
  const stats = { modelMs: 0, slots: open.length, invalidFirst: open.length, invalidRetry: 0, modelFailed: 0, inputTokens: 0, outputTokens: 0 };
  if (!description.recipes.some((recipe) => recipe.course === 'main')) {
    return { proposal: [], note: null, stats: { ...stats, invalidFirst: 0 } };
  }
  if (!(await reserveModelCall(householdId, monday, mode))) return { proposal: [], note: null, stats };

  const profile = await loadProfile(householdId);
  const names = new Map(context.recipes.map((recipe) => [recipe.id, recipe.name]));
  const nearby = await listMeals(pool, householdId, addDays(monday, -DAYS_BEFORE), addDays(monday, 6 + DAYS_AFTER));
  const history = nearby
    .filter(({ date }) => date < monday || date > addDays(monday, 6))
    .flatMap(({ date, mealType, recipeId }) => {
      const dish = names.get(recipeId ?? -1);
      return dish ? [{ date, mealType, dish }] : [];
    });
  const background = { history, replacing: replaced.flatMap((meal) => (meal.auto && names.get(meal.recipeId ?? -1)) || []) };
  const started = Date.now();
  const timeLeft = () => started + planningLimits.modelMs - Date.now();
  const spend = (proposal: WeekProposal | null) => {
    stats.inputTokens += proposal?.usage.inputTokens ?? 0;
    stats.outputTokens += proposal?.usage.outputTokens ?? 0;
  };
  const first = await askModel(importer, profile, { ...description, ...background, problems: [] }, timeLeft());
  stats.modelMs = Date.now() - started;
  spend(first);
  if (!first) return { proposal: [], note: null, stats: { ...stats, modelFailed: 1 } };

  const review = reviewProposal(context, settled, first.meals);
  stats.invalidFirst = review.invalid.length;
  const accepted = review.accepted.map(({ date, mealType, recipeId, sideRecipeIds }) => ({
    date,
    mealType,
    mainId: recipeId!,
    sideIds: sideRecipeIds,
  }));
  const note = first.note || null;
  if (review.invalid.length === 0 || timeLeft() < planningLimits.minRetryMs) return { proposal: accepted, note, stats };

  const partial = { ...settled, existing: [...settled.existing, ...review.accepted] };
  const retry = await askModel(
    importer,
    profile,
    { ...describeWeek(context, partial, review.invalid), ...background, problems: review.problems },
    timeLeft(),
  );
  stats.modelMs = Date.now() - started;
  spend(retry);
  const proposal = [...accepted, ...(retry?.meals ?? [])];
  stats.invalidRetry = reviewProposal(context, settled, proposal).invalid.length;
  return { proposal, note, stats: { ...stats, modelFailed: retry ? 0 : 1 } };
}

async function reserveModelCall(householdId: number, monday: string, mode: Mode): Promise<boolean> {
  if (mode === 'automatic') {
    const { rowCount } = await pool.query(
      `UPDATE planned_weeks SET model_asked_at = now()
       WHERE household_id = $1 AND week_start = $2 AND model_asked_at IS NULL`,
      [householdId, monday],
    );
    return rowCount === 1;
  }
  return tx(async (client) => {
    await lockHousehold(client, householdId);
    const { rowCount } = await client.query(
      `INSERT INTO plan_log (household_id)
       SELECT $1 WHERE $2 > (
         SELECT count(*) FROM plan_log WHERE household_id = $1 AND created_at >= date_trunc('month', now()))`,
      [householdId, REQUESTED_AI_PLANS_PER_MONTH],
    );
    return rowCount === 1;
  });
}

async function savePlan(
  householdId: number,
  monday: string,
  { mode, lease, draft }: { mode: Mode; lease: string; draft: Draft },
): Promise<number> {
  return tx(async (client) => {
    await lockHousehold(client, householdId);
    const claim = await client.query(
      'SELECT 1 FROM planned_weeks WHERE household_id = $1 AND week_start = $2 AND planning_until::text = $3',
      [householdId, monday, lease],
    );
    if (claim.rowCount === 0) return 0;
    const context = await loadPlannerContext(client, householdId, monday);
    const { week, replaced } = await loadWeek(client, householdId, monday, mode);
    await client.query('DELETE FROM meals WHERE id = ANY($1::bigint[])', [replaced.map((meal) => meal.id)]);
    const { fixed, settled } = withFixedSlots(context, week);
    const { accepted } = reviewProposal(context, settled, draft.proposal);
    const filled = planWeek(context, { ...settled, existing: [...settled.existing, ...accepted] });
    const slots = [
      ...fixed.map((slot) => ({ ...slot, auto: false, fromTemplate: true })),
      ...[...accepted, ...filled].map((slot) => ({ ...slot, auto: true, fromTemplate: false })),
    ];
    for (const slot of slots) {
      const mealId = await insertMeal(client, householdId, { ...slot, status: 'planned', notes: null, headcount: null });
      for (const sideId of slot.sideRecipeIds) await addSide(client, mealId, sideId, { auto: true });
    }
    await syncGroceryLists(client, householdId, [monday]);
    if (slots.length > 0 || choiceSlots(settled).length === 0) {
      await client.query(
        `INSERT INTO planned_weeks AS w (household_id, week_start, planned_at, note) VALUES ($1, $2, now(), $3)
         ON CONFLICT (household_id, week_start) DO UPDATE SET planned_at = now(),
           note = CASE WHEN $4 THEN EXCLUDED.note ELSE w.note END`,
        [householdId, monday, accepted.length > 0 ? draft.note : null, slots.length > 0],
      );
    }
    return filled.length;
  });
}

async function isPlanned(db: Db, householdId: number, monday: string): Promise<boolean> {
  const { rowCount } = await db.query(
    'SELECT 1 FROM planned_weeks WHERE household_id = $1 AND week_start = $2 AND planned_at IS NOT NULL',
    [householdId, monday],
  );
  return rowCount === 1;
}

async function claimWeek(householdId: number, monday: string, mode: Mode): Promise<string | null> {
  const { rows } = await pool.query<{ lease: string }>(
    `INSERT INTO planned_weeks AS w (household_id, week_start, planning_until)
     VALUES ($1, $2, clock_timestamp() + $3 * interval '1 millisecond')
     ON CONFLICT (household_id, week_start) DO UPDATE SET planning_until = EXCLUDED.planning_until
       WHERE (w.planning_until IS NULL OR w.planning_until < clock_timestamp()) AND ($4 OR w.planned_at IS NULL)
     RETURNING planning_until::text AS lease`,
    [householdId, monday, planningLimits.modelMs + LEASE_GRACE_MS, mode === 'requested'],
  );
  return rows[0]?.lease ?? null;
}

export async function planOpenSlots(
  householdId: number,
  monday: string,
  importer: Importer,
  mode: Mode,
): Promise<void> {
  const giveUpAt = Date.now() + planningLimits.modelMs + LEASE_GRACE_MS;
  let lease = await claimWeek(householdId, monday, mode);
  while (lease === null) {
    if (mode === 'automatic' && (await isPlanned(pool, householdId, monday))) return;
    if (Date.now() >= giveUpAt) throw new Error('another planning run did not finish');
    await sleep(planningLimits.pollMs);
    lease = await claimWeek(householdId, monday, mode);
  }
  try {
    const draft = await draftWeek(householdId, monday, importer, mode);
    const filledByRules = await savePlan(householdId, monday, { mode, lease, draft });
    const numbers = Object.entries({ ...draft.stats, filledByRules }).map(([name, value]) => `${name}=${value}`);
    console.log(`planWeek ${numbers.join(' ')}`);
  } finally {
    await pool.query(
      `UPDATE planned_weeks SET planning_until = NULL
       WHERE household_id = $1 AND week_start = $2 AND planning_until::text = $3`,
      [householdId, monday, lease],
    );
  }
}

export async function clearOwnPicks(householdId: number, monday: string): Promise<void> {
  await tx(async (client) => {
    await lockHousehold(client, householdId);
    await client.query(
      `DELETE FROM meals
       WHERE household_id = $1 AND date BETWEEN greatest($2::date, $3::date) AND $2::date + 6
         AND status = 'planned' AND auto`,
      [householdId, monday, today()],
    );
    await client.query(
      `INSERT INTO planned_weeks (household_id, week_start, planned_at) VALUES ($1, $2, now())
       ON CONFLICT (household_id, week_start) DO UPDATE SET
         planned_at = now(), planning_until = NULL, note = NULL`,
      [householdId, monday],
    );
    await syncGroceryLists(client, householdId, [monday]);
  });
}

async function canPlanAutomatically(householdId: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM households h
     WHERE h.id = $1 AND COALESCE(greatest(h.starter_running_until, h.starter_hold_until) < now(), true)
       AND EXISTS (SELECT 1 FROM recipes r WHERE r.household_id = h.id AND r.active AND r.course = 'main')`,
    [householdId],
  );
  return rowCount === 1;
}

export async function planBeforeReading(householdId: number, monday: string, importer: Importer): Promise<void> {
  const upcoming = Array.from({ length: WEEKS_PLANNED }, (_, index) => addDays(currentMonday(), index * 7));
  if (!upcoming.includes(monday)) return;
  try {
    for (const week of upcoming.slice(0, upcoming.indexOf(monday) + 1)) {
      if (await isPlanned(pool, householdId, week)) continue;
      if (!(await canPlanAutomatically(householdId))) return;
      await planOpenSlots(householdId, week, importer, 'automatic');
    }
  } catch (error) {
    console.error('automatic planning failed', error);
  }
}
