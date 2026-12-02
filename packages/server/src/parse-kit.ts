// The checks every `*-view.ts` parser and the window's reply parsers share.

export const isText = (value: unknown): value is string => typeof value === 'string';

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

// A whole number of 0 or more: a total, or the id of a Thread or a Project.
export const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// A whole number of 1 or more: the number a git host gives a pull request.
export const isPositiveCount = (value: unknown): value is number => isCount(value) && value > 0;

export function parseAll<T>(value: unknown, parse: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(parse);
  return items.every((item) => item !== undefined) ? (items as T[]) : undefined;
}
