// The pure part of the stages lookup (lookups.ts): an id-to-stage map with the name and category of a stage id.
// Relative imports only, so it runs in plain node (stage-lookup.test.ts).

export interface StageInfo {
  id: string;
  label: string;
  category: 'open' | 'won' | 'lost';
}

export interface StageLookup<S extends StageInfo = StageInfo> {
  /** every stage the API sent, retired ones included */
  stages: readonly S[];
  /** The stage's label, or undefined for an empty or unknown id (the screen then says "Unknown stage"). */
  nameOf: (stageId: string | null | undefined) => string | undefined;
  /** The stage's category (open, won, lost), or undefined for an empty or unknown id. */
  categoryOf: (stageId: string | null | undefined) => StageInfo['category'] | undefined;
}

export function buildStageLookup<S extends StageInfo>(stages: readonly S[]): StageLookup<S> {
  const byId = new Map(stages.map((s) => [s.id, s]));
  return {
    stages,
    nameOf: (id) => (id ? byId.get(id)?.label : undefined),
    categoryOf: (id) => (id ? byId.get(id)?.category : undefined),
  };
}
