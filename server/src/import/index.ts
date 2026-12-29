import { classify } from './classify.ts';
import { classifyCourse } from './course.ts';
import { enrich } from './enrich.ts';
import { ImportError } from './errors.ts';
import { extractRecipe } from './extract.ts';
import { fetchPage } from './fetch.ts';
import { findRecipes, tasteToCuisines } from './find.ts';
import { draftRecipe } from './draft.ts';
import { generateRecipe } from './generate.ts';
import { extractJsonLd, htmlToText } from './html.ts';
import { planDishes } from './menu.ts';
import type { Importer } from './types.ts';
import { proposeWeek } from './week.ts';

const FILE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);

export { ImportError } from './errors.ts';
export type { ImportErrorCode } from './errors.ts';

export const importer: Importer = {
  async importFromUrl(input) {
    const { url, html } = await fetchPage(input);
    const found = extractJsonLd(html);
    if (found) {
      const course = classifyCourse(found.categories, found.keywords);
      return enrich({ ...found.raw, sourceUrl: url, ...(course && course !== 'other' ? { course } : {}) });
    }
    const raw = await extractRecipe({ text: htmlToText(html) }, url);
    return { ...(await enrich(raw)), usedLlm: true };
  },

  async importFromFile(bytes, mimeType) {
    if (!FILE_TYPES.has(mimeType)) throw new ImportError('unsupported_type', 'Upload a PDF or an image');
    const data = Buffer.from(bytes).toString('base64');
    const raw = await extractRecipe({ file: { data, mimeType } }, null);
    return { ...(await enrich(raw)), usedLlm: true };
  },

  enrich,
  findRecipes,
  tasteToCuisines,
  generateRecipe,
  draftRecipe,
  planDishes,
  proposeWeek,
  classify,
};
