export const AISLES = [
  'produce',
  'meat_seafood',
  'dairy',
  'bakery',
  'frozen',
  'canned_jarred',
  'pantry_dry',
  'spices',
  'beverages',
  'other',
] as const;
export type Aisle = (typeof AISLES)[number];

export const ALLERGENS = [
  'gluten',
  'dairy',
  'egg',
  'peanut',
  'tree_nut',
  'soy',
  'fish',
  'shellfish',
  'sesame',
] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const MEAL_TYPES = ['breakfast', 'lunch', 'dinner'] as const;
export type MealType = (typeof MEAL_TYPES)[number];

export const COURSES = ['main', 'side'] as const;
export type Course = (typeof COURSES)[number];

export const PROVIDES = ['protein', 'carb', 'veg'] as const;
export type Provides = (typeof PROVIDES)[number];

export const TAG_KINDS = ['cuisine', 'protein', 'method', 'effort', 'diet', 'allergen'] as const;
export type TagKind = (typeof TAG_KINDS)[number];

export type RecipeTag = { kind: TagKind; value: string; confidence: number | null };

export type ParsedIngredient = {
  original: string;
  quantity: number | null;
  unit: string | null;
  name: string;
  optional: boolean;
  aisle: Aisle;
  perishable: boolean;
  allergens: Allergen[];
};

export type ParsedRecipe = {
  name: string;
  sourceUrl: string | null;
  servings: number | null;
  instructions: string;
  prepSteps: string[];
  tips: string[];
  completeMeal: boolean;
  mealTypes: MealType[];
  course: Course;
  provides: Provides[];
  ingredients: ParsedIngredient[];
  tags: RecipeTag[];
  usedLlm: boolean;
};

export type RawRecipe = {
  name: string;
  sourceUrl: string | null;
  servings: number | null;
  instructions: string;
  prepSteps: string[];
  tips: string[];
  ingredientLines: string[];
  course?: Course;
};

export type Candidate = { title: string; url: string; summary: string; course: Course; provides: Provides[] };

export type ClassifyInput = { name: string; ingredients: string[] };

export type Classification = { course: Course; provides: Provides[]; mealTypes: MealType[] };

export const METHODS = ['crockpot', 'grill', 'oven', 'stovetop', 'sheet_pan', 'instant_pot', 'no_cook'] as const;
export type Method = (typeof METHODS)[number];

export const VARIETIES = ['familiar', 'mix', 'adventurous'] as const;
export type Variety = (typeof VARIETIES)[number];

export type Preferences = {
  proteins?: string[];
  avoidProteins?: string[];
  dislikes?: string[];
  favorites?: string[];
  maxWeeknightEffort?: number;
  methods?: Method[];
  variety?: Variety;
  repeatWeeks?: number;
};

export type HouseholdProfile = {
  cuisines: string[];
  restrictions: string[];
  tasteText: string | null;
  excludeNames: string[];
  defaultServings?: number;
  mealComponents?: Provides[];
  preferences?: Preferences;
};

export type WantedDishes = { mains: number; sides: number };

export type PlannedDish = { name: string; course: Course };

export type ProposedMeal = { date: string; mealType: MealType; mainId: number; sideIds: number[] };

export type ModelUsage = { inputTokens: number; outputTokens: number };

export type WeekProposal = { meals: ProposedMeal[]; note: string; usage: ModelUsage };

export type WeekRequest = {
  slots: { date: string; mealType: MealType; tag: { kind: string; value: string } | null }[];
  planned: { date: string; mealType: MealType; dishes: string[]; offReason: string | null }[];
  recipes: {
    id: number;
    name: string;
    course: Course;
    mealTypes: MealType[];
    provides: Provides[];
    tags: string[];
    rating: number | null;
    weeksFromNearest: number | null;
    filler: boolean;
    weekly: boolean;
  }[];
  history: { date: string; mealType: MealType; dish: string }[];
  replacing: string[];
  problems: string[];
};

export type BaseRecipe = { name: string; ingredientLines: string[]; instructions: string };
export type DraftContext = { current?: RawRecipe; basedOn: BaseRecipe[]; override?: boolean };

export type Importer = {
  importFromUrl(url: string): Promise<ParsedRecipe>;
  importFromFile(bytes: Uint8Array, mimeType: string): Promise<ParsedRecipe>;
  enrich(raw: RawRecipe): Promise<ParsedRecipe>;
  findRecipes(profile: HouseholdProfile, count: number): Promise<Candidate[]>;
  tasteToCuisines(text: string): Promise<string[]>;
  generateRecipe(request: string, profile: HouseholdProfile, course?: Course | 'either'): Promise<ParsedRecipe>;
  draftRecipe(
    request: string,
    profile: HouseholdProfile,
    course: Course | undefined,
    context: DraftContext,
  ): Promise<{ recipe: RawRecipe; note: string | null }>;
  planDishes(profile: HouseholdProfile, wanted: WantedDishes): Promise<PlannedDish[]>;
  proposeWeek(profile: HouseholdProfile, request: WeekRequest, timeoutMs: number): Promise<WeekProposal>;
  classify(recipes: ClassifyInput[]): Promise<Classification[]>;
};
