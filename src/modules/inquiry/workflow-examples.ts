// The starting examples of a lead automation (M16-08d B6, M16-08e step 3, M16-08f F4): Google lead, Facebook lead, lead
// without source, repeated lead, answer a new lead. A business copies one into a new automation; it is a draft, so it is off
// until the business publishes it. They live here because they name this module's facts. They name no record of a business
// (no person, stage, template or tag id). The first four need nothing, so a copy saves and publishes as it is (`needs` empty).
// "Answer a new lead" sends the business's own message, so it names no template: `needs` says the person picks the template
// (one Meta classes as Utility, as an answer must be) and its language before the copy can be saved; the copy opens unsaved.
// Codes only: the screen gives the words (the Task title is a fixed code too).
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
  {
    // F4: the answer to a new lead (05f §47): transactional, sent only after "new lead", within 24 hours of a proven request;
    // when it cannot go, staff get one Task on the lead (the action does that, no second step)
    key: 'answer_new_lead',
    entityType: 'inquiry',
    triggerEvent: created,
    definition: {
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'none',
          conditions: [],
          steps: [
            {
              id: 's1',
              type: 'action',
              action: 'send_message',
              params: { template: '', language: '', category: 'transactional' },
            },
          ],
        },
      ],
    },
    needs: [
      { setupId: 'setup_1', rowId: 's1', field: 'template' },
      { setupId: 'setup_1', rowId: 's1', field: 'language' },
    ],
  },
];
