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
