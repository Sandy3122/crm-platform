// "Turn this automation on?" (M6-17, M16-08d). Publishing makes the saved draft the live version, so it asks first, says what
// the publish checks, and lists what the server said would refuse it (a right you lack, several Setups while that is still
// closed, a loop). It never publishes unsaved work: the builder saves the draft before it opens this, and Confirm stays off
// while the page holds something that was changed after that save.
import { useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { t } from '@/records/t';
import { useQuietWrite } from './builder-parts';
import type { Catalogue } from './data';
import type { EditorDoc } from './model';
import { permissionsWords } from './step-words';

/** Every permission the steps need, from the catalogue: the same union the server checks before it publishes. */
export function permissionsNeeded(doc: EditorDoc, catalogue: Catalogue | undefined): string[] {
  const needed = new Set<string>();
  for (const setup of doc.setups)
    for (const step of setup.steps)
      if (step.type === 'action')
        for (const a of catalogue?.actions ?? [])
          if (a.kind === step.action) for (const p of a.permissions) needed.add(p);
  return [...needed].sort();
}

const fieldConditionsIn = (doc: EditorDoc): number =>
  doc.setups.reduce(
    (n, s) =>
      n +
      s.conditions.filter((c) => c.type === 'condition' && (c.kind === 'field' || c.kind === 'fact')).length,
    0,
  );

export function PublishDialog({
  workflow,
  doc,
  catalogue,
  open,
  onClose,
  refusals,
  changed,
  pending,
  message,
  onConfirm,
}: {
  workflow: { id: string; version: number };
  doc: EditorDoc;
  catalogue: Catalogue | undefined;
  open: boolean;
  onClose: () => void;
  /** what the server's check said would refuse this publish, already in words */
  refusals: readonly string[];
  /** the page was changed after the draft was saved: what would go live is not what is on the screen */
  changed: boolean;
  pending: boolean;
  /** what the server said when it refused, already in words */
  message: string | null;
  onConfirm: (cancelInFlight: boolean) => void;
}) {
  const [cancelInFlight, setCancelInFlight] = useState(false);
  const publish = useQuietWrite(pending, message);
  const permissions = permissionsNeeded(doc, catalogue);
  const caps = catalogue?.caps;
  const fieldConditions = fieldConditionsIn(doc);
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title={t('automations.publish.title', 'Turn this automation on?')}
      description={t(
        'automations.publish.description',
        'Publishing makes these steps the live version. From then on the automation acts by itself whenever its trigger happens.',
      )}
      confirmLabel={t('automations.publish.confirm', 'Publish and turn on')}
      pendingLabel={t('automations.publish.pending', 'Publishing')}
      write={publish}
      confirmDisabled={refusals.length > 0 || changed}
      onConfirm={() => onConfirm(cancelInFlight)}
    >
      <div className="flex flex-col gap-4 text-[length:var(--text-sm)]">
        {changed ? (
          <p role="alert" className="font-medium text-[var(--color-danger)]">
            {t(
              'builder.publish.changed',
              'You changed something after the draft was saved. Close this, save the draft again, then publish.',
            )}
          </p>
        ) : null}
        {refusals.length > 0 ? (
          <div role="alert">
            <p className="font-medium text-[var(--color-danger)]">
              {t('builder.publish.cannot', 'It cannot be turned on yet')}
            </p>
            <ul className="mt-1 flex list-disc flex-col gap-1 ps-5 text-[var(--color-ink)]">
              {refusals.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <div>
          <p className="font-medium text-[var(--color-ink)]">
            {t('automations.publish.checks', 'What is checked before it goes live')}
          </p>
          <ul className="mt-1 flex list-disc flex-col gap-1 ps-5 text-[var(--color-muted)]">
            <li>
              {permissions.length === 0
                ? t('automations.publish.noPermissions', 'These steps need no extra permission.')
                : t('automations.publish.permissions', 'Publishing needs permission to {list}.', {
                    list: permissionsWords(permissions),
                  })}
            </li>
            <li>
              {fieldConditions === 0
                ? t('automations.publish.noFields', 'No condition reads a field of a record.')
                : t(
                    'automations.publish.fields',
                    'You must be able to read every field named in the {count, plural, one {# field condition} other {# field conditions}}.',
                    { count: fieldConditions },
                  )}
            </li>
            <li>{t('automations.publish.tags', 'Every tag a step names must still be in your list.')}</li>
            <li>
              {t(
                'automations.publish.loops',
                'It is refused if it could start another automation that starts this one again.',
              )}
            </li>
          </ul>
        </div>
        <div>
          <p className="font-medium text-[var(--color-ink)]">
            {t('automations.publish.limits', 'The limits it runs under')}
          </p>
          <ul className="mt-1 flex list-disc flex-col gap-1 ps-5 text-[var(--color-muted)]">
            <li>
              {caps
                ? t(
                    'automations.publish.breaker',
                    'For its first {days, plural, one {# day} other {# days}} it may act at most {cap, plural, one {# time} other {# times}} an hour. Past that it is paused by itself and you are told.',
                    { days: caps.new_workflow_days, cap: caps.breaker_fixed_cap_per_hour },
                  )
                : t(
                    'automations.publish.breakerUnknown',
                    'A safety limit pauses it if it acts far too often.',
                  )}
            </li>
            <li>
              {caps
                ? t(
                    'automations.publish.perConversation',
                    'One person gets at most {hour, plural, one {# marketing message} other {# marketing messages}} an hour from this automation, and at most {day, plural, one {# automated message} other {# automated messages}} a day from all of them together.',
                    {
                      hour: caps.per_conversation_per_hour_per_workflow,
                      day: caps.per_conversation_per_day,
                    },
                  )
                : t(
                    'automations.publish.perConversationUnknown',
                    'There is a limit on how many automated messages one person gets.',
                  )}
            </li>
          </ul>
        </div>
        {workflow.version > 0 ? (
          <Checkbox isSelected={cancelInFlight} onChange={setCancelInFlight}>
            {t(
              'automations.publish.cancelInFlight',
              'End the runs still waiting on the old version instead of letting them finish',
            )}
          </Checkbox>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}
