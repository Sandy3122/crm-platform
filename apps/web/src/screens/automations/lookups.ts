// What the rows of the builder choose from (M16-08d): the fields and facts a condition may name, the fields a step may set,
// the choice lists, the tags and the roles, all as they came from the API, put in one object so each row reads them the same way.
// Pure: no React, no network. A person is named by the route's label (the sign-in e-mail, only for a caller who may see it) or
// by a short id; nothing here guesses a name.
import { codeLabel } from '@/lib/code-label';
import { t } from '@/records/t';
import type { ActionFields, Choices } from './data';
import type { CatalogueIn, ConditionFieldIn, Limits } from './model';
import type { PathEntry } from './paths';
import { personWords } from './words';

export interface Option {
  id: string;
  label: string;
  retired: boolean;
}

export interface TagIn {
  id: string;
  label: string;
  retired: boolean;
}

export interface RoleIn {
  id: string;
  name: string;
}

export interface CatalogueFull extends CatalogueIn {
  actions: readonly { kind: string; entity_types: readonly string[]; permissions: readonly string[] }[];
  guards: readonly string[];
}

export interface Lookups {
  /** the record type the automation starts from (`inquiry`, `booking`, ...) or undefined while unknown */
  entity: string | undefined;
  /** the event that starts the automation (`inquiry.created`, ...): the kind a new message starts with depends on it */
  trigger?: string | undefined;
  catalogue: CatalogueFull | undefined;
  conditionFields: readonly ConditionFieldIn[];
  /** the fields a step may set */
  actionFields: ActionFields['fields'];
  paths: readonly PathEntry[];
  choices: Choices | undefined;
  tags: readonly TagIn[];
  roles: readonly RoleIn[];
  limits: Limits;
  /** the zone of the business (IANA): dates and times a person types are on its clock */
  zone: string | null;
}

const FIXED_KINDS: Record<string, () => string> = {
  new: () => t('builder.kind.new', 'New'),
  existing: () => t('builder.kind.existing', 'Existing'),
};

/** The choices of one list or one custom field. A retired choice stays on the list (a saved row may still hold it), marked. */
export function optionsOf(
  choices: Choices | undefined,
  optionsFrom: string | null,
  fieldId: string,
): Option[] {
  if (!choices || optionsFrom === null) return [];
  const source =
    optionsFrom === 'field_definition'
      ? choices.fields.find((f) => f.field === fieldId)?.choices
      : choices.lists.find((l) => l.list === optionsFrom)?.choices;
  return (source ?? []).map((c) => {
    const label =
      optionsFrom === 'memberships'
        ? personWords(c.label, c.id)
        : (c.label ?? FIXED_KINDS[c.id]?.() ?? codeLabel(c.id));
    return { id: c.id, label, retired: c.retired };
  });
}

/** An option as a list shows it: a retired one says so. */
export const optionLabel = (o: Option): string =>
  o.retired ? t('builder.option.retired', '{label} (retired)', { label: o.label }) : o.label;

/** The ids of every retired choice, for the warning "This stage was retired". */
export function retiredIds(choices: Choices | undefined): Set<string> {
  const out = new Set<string>();
  for (const l of choices?.lists ?? []) for (const c of l.choices) if (c.retired) out.add(c.id);
  for (const f of choices?.fields ?? []) for (const c of f.choices) if (c.retired) out.add(c.id);
  return out;
}

/** The label of a field or fact by its id, for the sentences. */
export const fieldLabelOf = (lookups: Pick<Lookups, 'conditionFields' | 'actionFields'>, id: string) =>
  lookups.conditionFields.find((f) => f.id === id)?.label ??
  lookups.actionFields.find((f) => f.id === id)?.label;

/** A choice's label by its list and id, for the sentences. */
export function choiceLabelOf(
  lookups: Pick<Lookups, 'choices' | 'conditionFields' | 'actionFields'>,
  fieldId: string,
  id: string,
): string | undefined {
  const optionsFrom =
    lookups.conditionFields.find((f) => f.id === fieldId)?.options_from ??
    lookups.actionFields.find((f) => f.id === fieldId)?.options_from ??
    null;
  const found = optionsOf(lookups.choices, optionsFrom, fieldId).find((o) => o.id === id);
  return found?.label;
}
