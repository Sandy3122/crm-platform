// Helpers for the custom-field breakdown report (M7-12; PADR-052 05d 211-216).

/** The Locations both rights allow: `all` is the identity, a list is cut down to what the other also allows. */
export function bothLocations(a: 'all' | string[], b: 'all' | string[]): 'all' | string[] {
  if (a === 'all') return b;
  if (b === 'all') return a;
  const only = new Set(b);
  return a.filter((x) => only.has(x));
}

/** The creation window of the months `from` to `to` (first-of-month dates, UTC; `to` inclusive): `from <= created_at < before`. */
export function createdWindow(range: { from: string; to: string }): { from: Date; before: Date } {
  const end = new Date(`${range.to}T00:00:00Z`);
  return {
    from: new Date(`${range.from}T00:00:00Z`),
    before: new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 1)),
  };
}
