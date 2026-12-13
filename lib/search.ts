/**
 * Matching a typed query against a picker's options.
 *
 * Its own module so it can be tested without rendering anything, and so every
 * searchable picker agrees on what "matches" means.
 */

/** Anything with text to be found by. */
export interface Searchable {
  label: string;
  /**
   * Extra text the option can be found by but which its label may not show - a
   * part code, say. Searching the label alone would mean a code read off the
   * drawing finds nothing.
   */
  keywords?: string;
}

/**
 * True when every word typed appears somewhere in the option, in any order.
 *
 * Word-wise rather than as one substring, because "LM9 cover" and "cover LM9"
 * are the same intent and an operator should not have to guess which way round
 * the label was written. Case is ignored: nobody types a part code in the
 * case it was entered in.
 */
export function optionMatches(option: Searchable, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = `${option.label} ${option.keywords ?? ""}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/** The options a query leaves, in the order they were given. */
export function filterOptions<T extends Searchable>(options: T[], query: string): T[] {
  return query.trim() === "" ? options : options.filter((o) => optionMatches(o, query));
}
