// "Used by" (M16-08d B6): which records an automation's definition names, for the warning before a stage, a custom field or
// one of its options, a tag, a template or a URL name is retired. A warning only: retiring always goes on.
//
// The definition is read ONLY through setups.ts (`setupsOf`, the one reader; test/workflow-steps-reader.test.ts), plus the start
// filter (`triggerFilter.changedField`). Setup conditions, step conditions and step params are looked at. What a reference IS
// belongs to whoever declares it, because the platform may not import a module: a field condition and the start filter are the
// platform's own (a field by its definition id, a uuid value of a field condition as an option); a contact_tag condition names
// its tag; a fact names what its facts port says (`usesOf`: a stage, a URL name); a step names what its action says (`usesOf`).
// An action or a fact without the hook names nothing (stated, never guessed).
import { parseFieldRef, type RecordUse, USE_KINDS, type UseKind } from './conditions.ts';
import type { AutomationRegistry } from './registry.ts';
import { setupsOf } from './setups.ts';

export { USE_KINDS, type UseKind };

export type UseWhere = 'condition' | 'start_filter' | 'step';
export interface Use extends RecordUse {
  where: UseWhere;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** A condition's value(s) as text (a number or a boolean is no record and is left out). */
const valuesOf = (c: Record<string, unknown>): string[] => [
  ...(typeof c.value === 'string' ? [c.value] : []),
  ...(Array.isArray(c.values) ? c.values.filter((v): v is string => typeof v === 'string') : []),
];

function conditionUses(c: Record<string, unknown>, automation: AutomationRegistry): RecordUse[] {
  if (c.kind === 'field' && typeof c.field === 'string') {
    const ref = parseFieldRef(c.field);
    if (!ref) return [];
    // a uuid value of a field condition is one of the field's options (a choice field); other values name nothing
    const options = valuesOf(c).filter((v) => UUID.test(v));
    return [
      { kind: 'field', id: ref.definitionId },
      ...options.map((v) => ({ kind: 'option' as const, id: v.toLowerCase() })),
    ];
  }
  if (c.kind === 'contact_tag' && typeof c.tag === 'string')
    return [{ kind: 'tag', id: c.tag.toLowerCase() }];
  if (c.kind === 'fact' && typeof c.fact === 'string') {
    const port = automation.recordFacts(c.fact.split('.')[0] as string);
    return [...(port?.usesOf?.(c.fact, valuesOf(c)) ?? [])];
  }
  return [];
}

/** Every record a definition names, with where (no repeats of the same kind, id and place). */
export function usesOf(definition: unknown, automation: AutomationRegistry): Use[] {
  const out = new Map<string, Use>();
  const add = (u: RecordUse, where: UseWhere) => {
    if (!USE_KINDS.includes(u.kind) || typeof u.id !== 'string' || u.id === '') return;
    out.set(`${u.kind}\u0000${u.id}\u0000${where}`, { kind: u.kind, id: u.id, where });
  };
  for (const setup of setupsOf(definition)) {
    for (const c of setup.conditions)
      if (isRecord(c)) for (const u of conditionUses(c, automation)) add(u, 'condition');
    for (const s of setup.steps) {
      if (!isRecord(s)) continue;
      if (s.type === 'condition') for (const u of conditionUses(s, automation)) add(u, 'condition');
      else if (s.type === 'action' && typeof s.action === 'string') {
        const params = isRecord(s.params) ? (s.params as Record<string, string>) : {};
        for (const def of automation.actions().filter((a) => a.kind === s.action))
          for (const u of def.usesOf?.(params) ?? []) add(u, 'step');
      }
    }
  }
  const filter =
    isRecord(definition) && isRecord(definition.triggerFilter) ? definition.triggerFilter : undefined;
  const ref = typeof filter?.changedField === 'string' ? parseFieldRef(filter.changedField) : null;
  if (ref) add({ kind: 'field', id: ref.definitionId }, 'start_filter');
  return [...out.values()];
}
