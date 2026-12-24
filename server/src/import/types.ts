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

export type HouseholdProfile = {
  cuisines: string[];
  restrictions: string[];
  tasteText: string | null;
  excludeNames: string[];
  defaultServings?: number;
  mealComponents?: Provides[];
};

export type Importer = {
  importFromUrl(url: string): Promise<ParsedRecipe>;
  importFromFile(bytes: Uint8Array, mimeType: string): Promise<ParsedRecipe>;
  enrich(raw: RawRecipe): Promise<ParsedRecipe>;
  findRecipes(profile: HouseholdProfile, count: number): Promise<Candidate[]>;
  tasteToCuisines(text: string): Promise<string[]>;
  generateRecipe(request: string, profile: HouseholdProfile, course?: Course): Promise<ParsedRecipe>;
  classify(recipes: ClassifyInput[]): Promise<Classification[]>;
};
