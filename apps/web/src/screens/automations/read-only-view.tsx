// What a person who may only view an automation sees (M16-08d): the same Setups, conditions and steps as plain sentences, with
// no control to change anything. The lists the controls choose from (fields, stages, people) are read with the right to manage
// automations, so this page does not need them: a name it cannot get is said in general words ("a field", "a choice").
import { t } from '@/records/t';
import type { Lookups } from './lookups';
import { choiceLabelOf, fieldLabelOf } from './lookups';
import type { EditorDoc } from './model';
import {
  capital,
  modeWords,
  noneModeViewWords,
  rowPhrase,
  type SummaryNames,
  setupSummary,
  setupTabName,
} from './words';

export function ReadOnlyView({
  doc,
  lookups,
  trigger,
  unpublished,
  version,
}: {
  doc: EditorDoc;
  lookups: Lookups;
  /** what starts the automation (`booking.created`): the record type is read from it when the catalogue is not there */
  trigger: string;
  /** what is shown is a draft that is not published */
  unpublished: boolean;
  /** the version that runs */
  version: number;
}) {
  const entity = lookups.entity ?? trigger.split('.')[0];
  const names: SummaryNames = {
    fieldLabel: (id) => fieldLabelOf(lookups, id) ?? t('builder.view.someField', 'a field'),
    optionLabel: (field, id) => choiceLabelOf(lookups, field, id) ?? t('builder.view.someChoice', 'a choice'),
    tagLabel: (id) => lookups.tags.find((g) => g.id === id)?.label ?? t('builder.view.someTag', 'a tag'),
    fields: lookups.conditionFields,
  };
  return (
    <div className="flex flex-col gap-4" data-read-only-view="">
      {unpublished ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]" data-unpublished="">
          {version === 0
            ? t(
                'builder.view.unpublishedNever',
                'This shows changes that are not published yet. Nothing runs.',
              )
            : t(
                'builder.view.unpublished',
                'This shows changes that are not published yet. Version {version} is what runs.',
                { version },
              )}
        </p>
      ) : null}
      {doc.setups.map((s, i) => (
        <section
          key={s.id}
          aria-labelledby={`view-${s.id}`}
          className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
        >
          <h2
            id={`view-${s.id}`}
            className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]"
          >
            {setupTabName(i + 1, s.title)}
          </h2>
          <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <span className="font-medium">{t('builder.summary.label', 'In short')}</span>
            <span aria-hidden="true">: </span>
            {setupSummary(s, names)}
          </p>
          <div>
            <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-muted)]">
              {t('builder.mode.onlyIf', 'Only if')}
            </h3>
            {s.conditions.length === 0 ? (
              <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {noneModeViewWords(entity)}
              </p>
            ) : (
              <>
                <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{modeWords(s.mode)}</p>
                <ol className="mt-1 list-decimal ps-5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
                  {s.conditions.map((c) => (
                    <li key={c.id}>{capital(rowPhrase(c, names))}</li>
                  ))}
                </ol>
              </>
            )}
          </div>
          <div>
            <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-muted)]">
              {t('builder.steps.doThis', 'Do this')}
            </h3>
            <ol className="mt-1 list-decimal ps-5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {s.steps.map((c) => (
                <li key={c.id}>{capital(rowPhrase(c, names))}</li>
              ))}
            </ol>
          </div>
        </section>
      ))}
    </div>
  );
}
