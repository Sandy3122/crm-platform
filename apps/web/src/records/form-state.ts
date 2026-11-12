// What a form shows after "Reload" (a 412: someone else saved first). Pure, so it runs in plain node
// (form-state.test.ts). Fields are strings (a select's key, a date as YYYY-MM-DD, text).
//
// The form opened with a baseline (what the record held then). A field is "touched" when it differs from that
// baseline. After a Reload every untouched field takes the latest server value and the baseline moves to the new
// version, so what is saved (the fields that differ from the baseline) equals what is on screen; a touched field
// keeps the typing.

export function adoptLatest<T extends Record<string, string>>(current: T, baseline: T, latest: T): T {
  const next: Record<string, string> = { ...current };
  for (const key of Object.keys(latest)) {
    if (current[key] === baseline[key]) next[key] = latest[key] as string;
  }
  return next as T;
}
