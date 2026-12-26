import type { Preferences, Variety } from './types.ts';

const VARIETY: Record<Variety, string> = {
  familiar: 'Stick to familiar, classic home-cooked dishes.',
  mix: 'Mix familiar dishes with a few new ideas.',
  adventurous: 'Favor adventurous, less common dishes.',
};

function stems(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.map((word) => word.replace(/(?<!s)s$/, '').replace(/e$/, '').replace(/y$/, 'i'));
}

export function mentions(text: string, term: string): boolean {
  const [haystack, needle] = [stems(text), stems(term)];
  return (
    needle.length > 0 &&
    haystack.some((_, start) => needle.every((word, offset) => haystack[start + offset] === word))
  );
}

export function isVersionOf(name: string, dish: string): boolean {
  const [haystack, needle] = [stems(name), stems(dish)];
  return needle.length > 0 && needle.every((word) => haystack.includes(word));
}

export function mentionsDislike(texts: string[], { dislikes = [] }: Preferences): boolean {
  return dislikes.some((dislike) => texts.some((text) => mentions(text, dislike)));
}

export function preferenceLines(preferences: Preferences = {}): string[] {
  const { proteins, avoidProteins, dislikes, favorites, methods, maxWeeknightEffort, variety } = preferences;
  const list = (label: string, values: string[] | undefined) =>
    values && values.length > 0 ? [`${label}: ${JSON.stringify(values)}.`] : [];
  return [
    ...list('Proteins they like', proteins),
    ...list('Avoid dishes whose main protein is', avoidProteins),
    ...list('No dishes containing these foods', dislikes),
    ...list('Dishes they love, as a guide to their taste', favorites),
    ...list('Preferred cooking methods', methods),
    ...(maxWeeknightEffort
      ? [`Prefer an effort of at most ${maxWeeknightEffort} on a scale from 1 (trivial) to 5 (involved).`]
      : []),
    ...(variety ? [VARIETY[variety]] : []),
  ];
}
