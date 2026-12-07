import type { CleanResult } from '../types.js';

const NOT_FULLY_REMOVED = 'not fully removed (some files may be gone)';

/** A removal that started and did not finish, so how much of the item is left is unknown. */
export class IncompleteRemovalError extends Error {
  constructor(reason: string) {
    super(`${NOT_FULLY_REMOVED}: ${reason}`);
  }
}

export function addFailure(result: CleanResult, target: string, err: unknown): void {
  result.errors.push(`${target}: ${(err as Error).message}`);
  if (err instanceof IncompleteRemovalError) result.incomplete = (result.incomplete ?? 0) + 1;
}

export function addResult(total: CleanResult, part: CleanResult): void {
  total.freed += part.freed;
  total.errors.push(...part.errors);
  if (part.incomplete) total.incomplete = (total.incomplete ?? 0) + part.incomplete;
}

/** `freedText`, plus a count with no size for the items that were not removed whole. */
export function removalSummary({ freed, incomplete }: CleanResult, freedText: string): string {
  if (!incomplete) return freedText;
  const rest = `${incomplete} item(s) ${NOT_FULLY_REMOVED}`;
  return freed > 0 ? `${freedText}, ${rest}` : rest;
}
