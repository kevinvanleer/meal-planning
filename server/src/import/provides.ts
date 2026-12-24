import { PROVIDES } from './types.ts';
import type { Provides } from './types.ts';

const MEAT = /\b(chicken|beef|steak|pork|turkey|sausages?|ham|lamb|salmon|tuna|cod|tilapia|halibut|fish|shrimp|tofu|tempeh)\b/;
const MEAT_PORTION = /\b(lbs?|pounds?|oz|ounces?|breasts?|thighs?|fillets?|chops?)\b/;
const LEGUME_OR_EGG = /\b((black|kidney|pinto|white|cannellini) beans|chickpeas|lentils|eggs|omelette|frittata)\b/;
const CARB =
  /\b(rice|pasta|spaghetti|fettuccine|penne|macaroni|linguine|noodles?|potatoes|potato|quinoa|tortillas?|orzo|couscous|polenta|grits|gnocchi|farro|barley|buns?)\b/;
const VEG =
  /\b(broccoli|green beans|asparagus|carrots?|bell peppers?|peppers|spinach|zucchini|squash|cabbage|lettuce|tomatoes|cucumbers?|peas|mushrooms?|kale|cauliflower|brussels sprouts|eggplant|corn)\b/;
const NOT_A_SERVING =
  /\b(broth|stock|bouillon|sauce|paste|seasoning|starch|flour|vinegar|wine|oil|extract|powder|flakes|crumbs|breadcrumbs|syrup)\b|cauliflower rice|corn tortillas?/g;

export function guessProvides(title: string, ingredientLines: string[]): Provides[] {
  const name = title.toLowerCase();
  const lines = ingredientLines.map((line) => line.toLowerCase());
  const servings = lines.map((line) => line.replace(NOT_A_SERVING, (found) => (found.startsWith('corn ') ? 'tortilla' : '|')));
  const whole = servings.filter((line) => !line.includes('|'));
  const found: Record<Provides, boolean> = {
    protein:
      MEAT.test(name) || LEGUME_OR_EGG.test(name) || whole.some((line) => MEAT.test(line) && MEAT_PORTION.test(line)),
    carb: CARB.test(name) || whole.some((line) => CARB.test(line)),
    veg: VEG.test(name) || whole.some((line) => VEG.test(line)),
  };
  return PROVIDES.filter((part) => found[part]);
}
