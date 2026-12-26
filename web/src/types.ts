export type User = { id: number; email: string; displayName: string | null; householdId: number | null };

export type MealType = 'breakfast' | 'lunch' | 'dinner';

export type Household = {
  id: number;
  name: string;
  defaultServings: number;
  cuisines: string[];
  tasteText: string | null;
  mealTypes: MealType[];
  mealComponents: Provides[];
  preferences?: Preferences;
};

export type Variety = 'familiar' | 'mix' | 'adventurous';

export type Preferences = {
  proteins?: string[];
  avoidProteins?: string[];
  dislikes?: string[];
  favorites?: string[];
  maxWeeknightEffort?: number;
  methods?: string[];
  variety?: Variety;
  repeatWeeks?: number;
};

export type Member = { id: number; name: string; restrictions: string[]; usuallyEats: boolean };

export type Account = { user: User; household: Household | null; members: Member[]; admin: boolean };

export type Tag = { kind: string; value: string; confidence: number | null; verified: boolean };

export type Course = 'main' | 'side';

export type Provides = 'protein' | 'carb' | 'veg';

export type Nutrition = {
  perServing: { kcal: number; proteinG: number; fatG: number; carbsG: number; fiberG: number; sodiumMg: number };
  coverage: number;
};

export type Recipe = {
  id: number;
  name: string;
  sourceUrl: string | null;
  servings: number;
  rating: number | null;
  active: boolean;
  completeMeal: boolean;
  mealTypes: MealType[];
  course: Course;
  provides: Provides[];
  weekly: boolean;
  nutrition: Nutrition | null;
  shared: boolean;
  generated: boolean;
  lastCooked: string | null;
  tags: Tag[];
};

export type RecipeDetail = Recipe & {
  instructions: string;
  prepSteps: string[];
  tips: string[];
  ingredients: { ingredientId: number | null; name: string; original: string; optional: boolean }[];
};

export type Meal = {
  id: number;
  date: string;
  mealType: MealType;
  offReason: string | null;
  status: 'planned' | 'made' | 'deferred';
  headcount: number | null;
  auto: boolean;
  recipe: Recipe | null;
  sides: Recipe[];
  missing: Provides[];
};

export type Day = { date: string; meals: Meal[] };

export type Week = { weekStart: string; days: Day[]; note: string | null };

export type UseUpOption = {
  orphans: { ingredientId: number; name: string }[];
  extraIngredients: string[];
} & (
  | { type: 'move'; date: string }
  | { type: 'replace'; date: string; displacedRecipeId: number; displacedTo: string }
  | { type: 'recipe'; date: string; recipeId: number }
  | { type: 'side'; date: string; recipeId: number }
  | { type: 'carry_over' }
);

export type GroceryLine = {
  ingredientId: number | null;
  label: string;
  quantity: number | null;
  unit: string | null;
  aisle: string;
};

export type GroceryItem = GroceryLine & {
  id: number;
  manual: boolean;
  checked: boolean;
  checkedById: number | null;
  checkedBy: string | null;
};

export type GroceryList = {
  weekStart: string;
  shoppedAt: string | null;
  items: GroceryItem[];
  diff: { toAdd: GroceryLine[]; toRemove: GroceryItem[] } | null;
};

export type TemplateDay = {
  weekday: number;
  mealType: MealType;
  kind: 'free' | 'tag' | 'recipe' | 'off';
  tagKind: string | null;
  tagValue: string | null;
  recipeId: number | null;
  offReason: string | null;
};
