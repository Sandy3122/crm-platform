// The pure rules of the lead page's "Ad and website" section (M16-09, web part): which kept URL values are the five usual
// ones, which are others, and when two touches are told apart. No DOM, no words, relative imports only, so it runs in plain
// node (visit-rules.test.ts). The API never sends a click id or a visitor id and cleans the page and the referrer, so
// nothing here has to hide them; it only never prints more than the API gave.

export interface VisitValue {
  name: string;
  label: string | null;
  value: string;
}

export interface Touch {
  at: string;
  page: string | null;
  referrer: string | null;
  values: VisitValue[];
}

export const USUAL = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;
export type Usual = (typeof USUAL)[number];

/** The value kept under one of the five usual names (the first one when a name is kept twice), or undefined. */
export function usualValue(values: readonly VisitValue[], name: Usual): string | undefined {
  return values.find((v) => v.name === name && v.value !== '')?.value;
}

/** Every other kept value, in the order the API gave them (the five usual names are drawn on their own). */
export function otherValues(values: readonly VisitValue[]): VisitValue[] {
  const usual: readonly string[] = USUAL;
  return values.filter((v) => !usual.includes(v.name) && v.value !== '');
}

/** Whether the visit carries a value of a name nobody has given a label: it shows by its name, so it has no meaning yet. */
export const hasUnnamedValue = (values: readonly VisitValue[]): boolean =>
  otherValues(values).some((v) => !v.label);

export type TouchKind = 'only' | 'first' | 'latest' | 'latest_only';

/**
 * The touches to draw, in order. One visit is drawn once and with no heading; a visit that came back later (a different
 * time) is drawn as "first" and "latest". A lead with only a latest touch shows that one alone, as `latest_only`
 * (its page is then "Page", not "First page"). No touch at all: none,
 * and the section is not drawn.
 */
export function touchesToShow(
  first: Touch | null,
  latest: Touch | null,
): { kind: TouchKind; touch: Touch }[] {
  if (first && latest && first.at !== latest.at) {
    return [
      { kind: 'first', touch: first },
      { kind: 'latest', touch: latest },
    ];
  }
  if (first) return [{ kind: 'only', touch: first }];
  return latest ? [{ kind: 'latest_only', touch: latest }] : [];
}
