export type User = { id: number; email: string; displayName: string | null; householdId: number | null };

export type Household = {
  id: number;
  name: string;
  defaultServings: number;
  cuisines: string[];
  tasteText: string | null;
};

export type Member = { id: number; name: string; restrictions: string[]; usuallyEats: boolean };

export type Account = { user: User; household: Household | null; members: Member[]; admin: boolean };

export type Tag = { kind: string; value: string; confidence: number | null; verified: boolean };

export type Recipe = {
  id: number;
  name: string;
  sourceUrl: string | null;
  servings: number;
  rating: number | null;
  active: boolean;
  completeMeal: boolean;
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
  offReason: string | null;
  status: 'planned' | 'made' | 'deferred';
  headcount: number | null;
  recipe: Recipe | null;
};

export type Day = { date: string; meal: Meal | null };

export type Week = { weekStart: string; days: Day[] };

export type UseUpOption = {
  orphans: { ingredientId: number; name: string }[];
  extraIngredients: string[];
} & (
  | { type: 'move'; date: string }
  | { type: 'replace'; date: string; displacedRecipeId: number; displacedTo: string }
  | { type: 'recipe'; date: string; recipeId: number }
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
  kind: 'free' | 'tag' | 'recipe' | 'off';
  tagKind: string | null;
  tagValue: string | null;
  recipeId: number | null;
  offReason: string | null;
};
