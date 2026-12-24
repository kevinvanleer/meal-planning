import { ImportError } from '../src/import/index.ts';
import type { HouseholdProfile, Importer, ParsedIngredient, ParsedRecipe, RawRecipe } from '../src/import/types.ts';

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

function parse(raw: RawRecipe): ParsedRecipe {
  const { ingredientLines, ...recipe } = raw;
  return {
    ...recipe,
    completeMeal: true,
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
    }));
  },
  async generateRecipe(request, profile) {
    calls.profiles.push(profile);
    if (request.includes('not food')) throw new ImportError('no_recipe', 'No recipe was found');
    if (request.includes('model-down')) throw new ImportError('model_failed', 'The AI model call failed');
    return { ...parse(imported), name: 'Generated Tacos', sourceUrl: null, servings: profile.defaultServings ?? 3 };
  },
  async tasteToCuisines() {
    return ['Thai', 'mexican'];
  },
};
