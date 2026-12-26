// The condition that stopped a Setup, said in words from its id (M16-08d B6): a lazy part of the run history, read only when a run
// with such a step is opened. The id comes from the run's step, the sentence from the version that ran; no value of the record is
// stored or answered, so the sentence holds only what the automation itself says ("City is one of Lyon").

import { t } from '@/records/t';
import { useChoices, useConditionFields, useContactTagList, useVersion } from './data';
import { choiceLabelOf, fieldLabelOf } from './lookups';
import { type EditorStep, readDefinition } from './model';
import { rowPhrase, type SummaryNames } from './words';

function findCondition(definition: unknown, id: string): EditorStep | null | 'unreadable' {
  const read = readDefinition(definition);
  if (!read.ok) return 'unreadable';
  for (const s of read.doc.setups)
    for (const c of [...s.conditions, ...s.steps]) if (c.id === id && c.type === 'condition') return c;
  return null;
}

export default function FailedCondition({
  workflowId,
  version,
  stepId,
}: {
  workflowId: string;
  version: number;
  stepId: string;
}) {
  const ran = useVersion(workflowId, version);
  const fields = useConditionFields();
  const choices = useChoices();
  const tags = useContactTagList();
  if (!ran.data) return null;
  const row = findCondition(ran.data.definition, stepId);
  if (row === 'unreadable')
    return <span>{t('automations.runs.conditionUnreadable', 'The condition could not be read.')}</span>;
  if (!row)
    return (
      <span>
        {t(
          'automations.runs.conditionGone',
          'The condition is not in the version that ran, so it cannot be named.',
        )}
      </span>
    );
  const lookups = {
    conditionFields: fields.data?.condition_fields ?? [],
    actionFields: [],
    choices: choices.data,
  };
  const names: SummaryNames = {
    fieldLabel: (id) => fieldLabelOf(lookups, id),
    optionLabel: (field, id) => choiceLabelOf(lookups, field, id),
    tagLabel: (id) => (tags.data ?? []).find((g) => g.id === id)?.label,
    fields: lookups.conditionFields,
  };
  return (
    <span>
      {t('automations.runs.conditionWas', 'The condition that was not true: "{what}".', {
        what: rowPhrase(row, names),
      })}
    </span>
  );
}
