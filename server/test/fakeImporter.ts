import { ImportError } from '../src/import/index.ts';
import { PROVIDES } from '../src/import/types.ts';
import type {
  Course,
  HouseholdProfile,
  Importer,
  ParsedIngredient,
  ParsedRecipe,
  Provides,
  RawRecipe,
} from '../src/import/types.ts';

const PERISHABLE = new Set(['spinach', 'salmon', 'chicken']);

function parseLine(original: string): ParsedIngredient {
  const [quantity, unit, ...name] = original.split(' ');
  return {
    original,
    quantity: Number(quantity),
    unit: unit!,
    name: name.join(' '),
    optional: false,
    aisle: 'other',
    perishable: PERISHABLE.has(name.join(' ')),
    allergens: name.includes('flour') ? ['gluten'] : [],
  };
}

function classify(raw: { name: string; course?: Course }): { course: Course; provides: Provides[] } {
  const course = raw.course ?? (raw.name.includes('Side') ? 'side' : 'main');
  const named = PROVIDES.filter((component) => raw.name.toLowerCase().includes(component));
  return { course, provides: named.length > 0 ? named : [...PROVIDES] };
}

function parse(raw: RawRecipe): ParsedRecipe {
  const { ingredientLines, ...recipe } = raw;
  return {
    ...recipe,
    ...classify(raw),
    completeMeal: classify(raw).provides.includes('veg'),
    mealTypes: raw.name.includes('Oatmeal') ? ['breakfast'] : ['dinner'],
    ingredients: ingredientLines.map(parseLine),
    tags: [{ kind: 'cuisine', value: 'mexican', confidence: 0.6 }],
    usedLlm: true,
  };
}

const imported: RawRecipe = {
  name: 'Imported Tacos',
  sourceUrl: 'https://example.com/tacos',
  servings: null,
  instructions: 'Cook.',
  prepSteps: ['Chop'],
  tips: [],
  ingredientLines: ['1 lb beef'],
};

export const calls = { url: 0, file: 0, profiles: [] as HouseholdProfile[] };

export const fakeImporter: Importer = {
  async importFromUrl(url) {
    calls.url += 1;
    if (url.includes('no-recipe')) throw new ImportError('no_recipe', 'No recipe was found');
    if (url.includes('model-down')) throw new ImportError('model_failed', 'The AI model call failed');
    if (url.includes('broken')) throw new Error('secret upstream detail');
    if (url.includes('hostile')) {
      const name = Array.from({ length: 5000 }, (_, index) => (index * 7919).toString(36)).join('');
      return { ...parse(imported), name, servings: 99_999_999_999, instructions: 'Co\0ok.' };
    }
    return parse(imported);
  },
  async importFromFile() {
    calls.file += 1;
    return parse(imported);
  },
  async enrich(raw) {
    return parse(raw);
  },
  async findRecipes(profile, count) {
    calls.profiles.push(profile);
    return Array.from({ length: count }, (_, index) => ({
      title: `Idea ${index}`,
      url: `https://example.com/${index}`,
      summary: 'Tasty',
      course: index === 1 ? ('side' as const) : ('main' as const),
      provides: ['protein' as const],
    }));
  },
  async generateRecipe(request, profile, course) {
    calls.profiles.push(profile);
    if (request.includes('not food')) throw new ImportError('no_recipe', 'No recipe was found');
    if (request.includes('model-down')) throw new ImportError('model_failed', 'The AI model call failed');
    return { ...parse(imported), name: 'Generated Tacos', course: course === 'side' ? 'side' : 'main', sourceUrl: null, servings: profile.defaultServings ?? 3 };
  },
  async draftRecipe(request, profile, course, { current, basedOn, override }) {
    if (request.includes('not food')) throw new ImportError('no_recipe', 'No recipe was found');
    const from = current ?? basedOn[0];
    const recipe = {
      name: from ? `${from.name} (${request})` : `Draft ${request}`,
      sourceUrl: null,
      servings: profile.defaultServings ?? 3,
      instructions: 'Cook.',
      prepSteps: [],
      tips: [],
      ingredientLines: [...(from?.ingredientLines ?? ['1 lb chicken']), `1 cup ${request}`].slice(-3),
      ...(course && { course }),
    };
    if (override) return { recipe: { ...recipe, name: `${recipe.name} overridden` }, note: null };
    return { recipe, note: request.includes('regular soy sauce') ? 'Kept gluten-free soy sauce.' : null };
  },
  async planDishes(_profile, { mains, sides }) {
    return [
      ...Array.from({ length: mains }, (_, index) => ({ name: `Main ${index}`, course: 'main' as const })),
      ...Array.from({ length: sides }, (_, index) => ({ name: `Side ${index}`, course: 'side' as const })),
    ];
  },
  async proposeWeek() {
    return { meals: [], note: '', usage: { inputTokens: 0, outputTokens: 0 } };
  },
  async classify(recipes) {
    return recipes.map((recipe) => ({ ...classify(recipe), mealTypes: ['dinner' as const] }));
  },
  async tasteToCuisines() {
    return ['Thai', 'mexican'];
  },
};
