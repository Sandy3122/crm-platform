// The four starting examples of a lead automation (M16-08d B6, M16-08e step 3): Google lead, Facebook lead, lead without
// source, repeated lead. A business copies one into a new automation; it is a draft, so it is off until the business publishes
// it. They live here because they name this module's facts. They name no record of a business (no person, stage, template or
// tag id) and no step that needs one, so a copy saves and publishes as it is; the business adds an assignment or a message
// itself. `needs` stays empty for these four. Codes only: the screen gives the words (the Task title is a fixed code too).
import type { WorkflowExample } from '../../platform/automation/registry.ts';

const created = 'inquiry.created';
const one = (conditions: Record<string, unknown>[], steps: Record<string, unknown>[]) => ({
  setups: [{ id: 'setup_1', title: '', mode: 'all', conditions, steps }],
});
const callTask = (typeCode: string, hours: string) => ({
  id: 's1',
  type: 'action',
  action: 'create_task',
  params: { type_code: typeCode, due_in_hours: hours },
});

export const LEAD_EXAMPLES: readonly WorkflowExample[] = [
  {
    key: 'google_lead',
    entityType: 'inquiry',
    triggerEvent: created,
    definition: one(
      [
        {
          id: 'c1',
          type: 'condition',
          kind: 'fact',
          fact: 'inquiry.source_category',
          op: 'in',
          values: ['google_ads'],
        },
      ],
      [callTask('call_google_lead', '1')],
    ),
    needs: [],
  },
  {
    key: 'facebook_lead',
    entityType: 'inquiry',
    triggerEvent: created,
    definition: one(
      [
        {
          id: 'c1',
          type: 'condition',
          kind: 'fact',
          fact: 'inquiry.source_category',
          op: 'in',
          values: ['meta_ads'],
        },
      ],
      [callTask('call_facebook_lead', '1')],
    ),
    needs: [],
  },
  {
    key: 'lead_without_source',
    entityType: 'inquiry',
    triggerEvent: created,
    definition: one(
      [
        {
          id: 'c1',
          type: 'condition',
          kind: 'fact',
          fact: 'inquiry.source_category',
          op: 'eq',
          value: 'unknown',
        },
      ],
      [callTask('check_lead_source', '24')],
    ),
    needs: [],
  },
  {
    key: 'repeated_lead',
    entityType: 'inquiry',
    triggerEvent: created,
    definition: one(
      [{ id: 'c1', type: 'condition', kind: 'fact', fact: 'inquiry.repeated', op: 'eq', value: true }],
      [{ id: 's1', type: 'action', action: 'notify_staff', params: { notice: 'repeated_lead' } }],
    ),
    needs: [],
  },
];
