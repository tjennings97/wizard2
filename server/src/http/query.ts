/**
 * Highest `page` a paged list accepts. Keeps the offset ((page - 1) * limit) an exact integer for
 * any limit up to 1000; no list comes anywhere near this many pages.
 */
export const MAX_PAGE = 1_000_000;

/** A query-string integer, or undefined if absent. Adds a field error when malformed or out of range. */
export function queryInt(raw: unknown, field: string, min: number, max: number, fields: Record<string, string>): number | undefined {
  if (raw === undefined) return undefined;
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    fields[field] = `Must be an integer from ${min} to ${max}.`;
    return undefined;
  }
  return n;
}
