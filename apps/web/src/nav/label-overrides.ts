// The seam for tenant label overrides (05f §7.1 #24: "tenant-configurable"). Nothing writes here yet: there is no
// backend for stored labels, so every screen shows the generic defaults. When that exists, one call to
// `setLabelOverrides` after sign-in is all a screen set needs; no screen changes. Memory only, keyed by message
// id, display words only (a tenant changes labels, never behaviour). Cleared with the rest of the client state
// on logout and tenant switch (labels.ts registers `resetLabelOverrides` with the client-state clearing).
//
// Pure (no i18n, no DOM) so it is tested in plain node.
import type { Msg } from './entities';

let overrides: Readonly<Record<string, string>> = {};

export function setLabelOverrides(next: Readonly<Record<string, string>>): void {
  const clean: Record<string, string> = {};
  for (const [id, text] of Object.entries(next)) {
    const trimmed = text.trim();
    if (trimmed.length > 0 && trimmed.length <= 60) clean[id] = trimmed; // a label, not a sentence
  }
  overrides = clean;
}

export function resetLabelOverrides(): void {
  overrides = {};
}

/** The tenant's word for a message id, or undefined when the default applies. */
export function overrideFor(m: Msg): string | undefined {
  return overrides[m.id];
}
