import type { Household, MealType, Member, Preferences, Provides, TemplateDay, Variety } from './types.ts';

export const PROTEINS = ['chicken', 'beef', 'pork', 'turkey', 'fish', 'shellfish', 'vegetarian'];
export const EFFORTS = [
  { value: 2, title: 'Quick', detail: 'In and out of the kitchen fast' },
  { value: 3, title: 'Some effort', detail: 'A normal weeknight dinner' },
  { value: 5, title: 'Anything', detail: 'Happy to spend the time' },
];
export const VARIETIES: { value: Variety; title: string; detail: string }[] = [
  { value: 'familiar', title: 'Familiar', detail: 'Mostly dishes we already know' },
  { value: 'mix', title: 'A mix', detail: 'Favorites with something new now and then' },
  { value: 'adventurous', title: 'Adventurous', detail: 'Keep surprising us' },
];
const REPEATS = [
  { value: 2, title: 'Every couple of weeks', detail: 'We are happy to see favorites often' },
  { value: 4, title: 'About once a month', detail: 'A good rotation' },
  { value: 8, title: 'Rarely', detail: 'Keep repeats far apart' },
];
const DEFAULT_REPEAT_WEEKS = 4;

export const repeatOptions = (current: number) =>
  REPEATS.some((option) => option.value === current)
    ? REPEATS
    : [...REPEATS, { value: current, title: current === 1 ? 'Every week' : `Every ${current} weeks`, detail: 'Your current setting' }];

export const repeatWeeksOf = (preferences: Preferences | undefined) => preferences?.repeatWeeks ?? DEFAULT_REPEAT_WEEKS;

export const COMMON_DISLIKES = ['mushrooms', 'olives', 'onions', 'cilantro', 'tomatoes', 'spicy food', 'blue cheese', 'eggplant'];
export const COMMON_FAVORITES = ['tacos', 'spaghetti', 'burgers', 'stir fry', 'chili', 'rice bowls', 'fettuccine alfredo', 'roast chicken'];

const ALL_NIGHTS = [0, 1, 2, 3, 4, 5, 6];
const DEFAULT_SERVINGS = 3;
const OFF_REASON = 'Not cooking';

export type Person = { id?: number; name: string; restrictions: string[]; usuallyEats: boolean };

export type Answers = {
  name: string;
  people: Person[];
  cuisines: string[];
  loved: string[];
  never: string[];
  dislikes: string[];
  favorites: string[];
  mealTypes: MealType[];
  nights: number[];
  effort: number;
  methods: string[];
  components: Provides[];
  variety: Variety;
  repeatWeeks: number;
};

export type StarterStep = {
  mains: number;
  sides: number;
  targetMains: number;
  targetSides: number;
  added: number;
  done: boolean;
  reason: 'complete' | 'import_cap_reached' | 'no_more_found' | null;
};

export const emptyPerson: Person = { name: '', restrictions: [], usuallyEats: true };

export function defaultAnswers(): Answers {
  return {
    name: '',
    people: [emptyPerson],
    cuisines: [],
    loved: [],
    never: [],
    dislikes: [],
    favorites: [],
    mealTypes: ['dinner'],
    nights: ALL_NIGHTS,
    effort: 3,
    methods: [],
    components: ['protein', 'carb', 'veg'],
    variety: 'mix',
    repeatWeeks: DEFAULT_REPEAT_WEEKS,
  };
}

export const nightMealTypes = (mealTypes: MealType[]): MealType[] => (mealTypes.includes('dinner') ? ['dinner'] : mealTypes);

const effortChoice = (effort: number) => (effort <= 2 ? 2 : effort === 3 ? 3 : 5);

export function answersFrom(household: Household, members: Member[], template: TemplateDay[]): Answers {
  const defaults = defaultAnswers();
  const preferences = household.preferences ?? {};
  return {
    name: household.name,
    people: members.length ? members : defaults.people,
    cuisines: household.cuisines,
    loved: preferences.proteins ?? [],
    never: preferences.avoidProteins ?? [],
    dislikes: preferences.dislikes ?? [],
    favorites: preferences.favorites ?? [],
    mealTypes: household.mealTypes,
    nights: ALL_NIGHTS.filter((night) => !template.some((day) => day.weekday === night && day.kind === 'off')),
    effort: effortChoice(preferences.maxWeeknightEffort ?? defaults.effort),
    methods: preferences.methods ?? [],
    components: household.mealComponents,
    variety: preferences.variety ?? defaults.variety,
    repeatWeeks: repeatWeeksOf(preferences),
  };
}

export const namedPeople = ({ people }: Answers) =>
  people.map((person) => ({ ...person, name: person.name.trim() })).filter((person) => person.name);

export function servings(answers: Answers, fallback = DEFAULT_SERVINGS): number {
  const people = namedPeople(answers);
  if (!people.length) return fallback;
  return Math.max(1, people.filter((person) => person.usuallyEats).length);
}

export function preferencesPayload(answers: Answers): Preferences {
  const { loved, never, dislikes, favorites, methods } = answers;
  return {
    ...(loved.length && { proteins: loved }),
    ...(never.length && { avoidProteins: never }),
    ...(dislikes.length && { dislikes }),
    ...(favorites.length && { favorites }),
    ...(methods.length && { methods }),
    maxWeeknightEffort: answers.effort,
    variety: answers.variety,
    repeatWeeks: answers.repeatWeeks,
  };
}

export function householdPayload(answers: Answers, currentServings?: number) {
  return {
    ...(answers.name.trim() && { name: answers.name.trim() }),
    defaultServings: servings(answers, currentServings),
    cuisines: answers.cuisines,
    mealTypes: answers.mealTypes,
    mealComponents: answers.components,
    preferences: preferencesPayload(answers),
  };
}

export function memberChanges(current: Member[], answers: Answers, retake: boolean) {
  const kept = new Set<number>();
  const create: Person[] = [];
  const update: Member[] = [];
  for (const { id, name, restrictions, usuallyEats } of namedPeople(answers)) {
    const match =
      current.find((member) => member.id === id) ??
      current.find((member) => !kept.has(member.id) && member.name === name);
    if (match) {
      kept.add(match.id);
      update.push({ id: match.id, name, restrictions, usuallyEats });
    } else {
      create.push({ name, restrictions, usuallyEats });
    }
  }
  const remove = retake && kept.size + create.length > 0 ? current.filter((member) => !kept.has(member.id)) : [];
  return { create, update, remove: remove.map((member) => member.id) };
}

export function templateChanges(template: TemplateDay[], nights: number[], mealType: MealType) {
  return ALL_NIGHTS.flatMap((weekday) => {
    const off = template.some((day) => day.weekday === weekday && day.kind === 'off');
    const cooking = nights.includes(weekday);
    if (cooking !== off) return [];
    const body = cooking ? { kind: 'free' } : { kind: 'off', offReason: OFF_REASON };
    return [{ path: `/template/${weekday}?mealType=${mealType}`, body }];
  });
}

export function starterProgress({ mains, sides, targetMains, targetSides }: StarterStep): string {
  const target = targetMains + targetSides;
  return `Writing and choosing recipes for your family… ${Math.min(mains + sides, target)} of ${target}`;
}
