/**
 * The bounded 200-item operator preset includes only providers with a
 * source-ordered or locally bounded candidate pool that can produce 200.
 * YouTube's rank is within the checked-in discovery roster, not globally.
 */
export const POPULAR_200_CATEGORY_IDS = Object.freeze([
  'movie-rating',
  'movie-release-date',
  'movie-gross-revenue',
  'game-release-date',
  'youtube-subscribers',
] as const);

export type Popular200Selection =
  | { categories: readonly string[]; maxItems: 200 }
  | { error: string }
  | null;

/** Resolve the explicit preset and reject combinations that would widen it. */
export function popular200Selection(argv: string[]): Popular200Selection {
  if (!argv.includes('--popular-200')) return null;
  const hasCategory = argv.some((arg, index) =>
    arg === '--category' || arg.startsWith('--category=') || (index > 0 && argv[index - 1] === '--category'));
  const hasMaxItems = argv.some((arg, index) =>
    arg === '--max-items' || arg.startsWith('--max-items=') || (index > 0 && argv[index - 1] === '--max-items'));
  if (argv.includes('--all') || hasCategory || hasMaxItems) {
    return { error: '--popular-200 cannot be combined with --all, --category, or --max-items.' };
  }
  return { categories: POPULAR_200_CATEGORY_IDS, maxItems: 200 };
}
