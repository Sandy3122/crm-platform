// The template of a message: the one control the Standard messages and the automation editor share (M6-17, M6-18).
// A pick list of the approved templates the platform may send, with the name and the language chosen together, so a
// typo in a name can no longer reach the switch-on. When the WhatsApp numbers cannot be read (the person may manage
// messages without being allowed to see the WhatsApp settings) it falls back to two typed fields and says so.
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/records/form-fields';
import { t } from '@/records/t';
import { bookingWord } from './attention-words';
import { useApprovedTemplates } from './notification-types-data';
import { languageWords } from './notification-types-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

/** A template is one name in one language: the picker's value carries both, so the language is never typed. */
const templateKey = (name: string, language: string): string => `${name}|${language}`;
const templateOf = (key: string): { name: string; language: string } => {
  const at = key.lastIndexOf('|');
  return { name: key.slice(0, at), language: key.slice(at + 1) };
};

/**
 * Which approved template the message uses. A pick list of the templates the platform may send (name and language
 * together) when the WhatsApp numbers can be read; two typed fields, with one shared note, when they cannot.
 */
export function TemplateFields({
  category,
  template,
  language,
  about,
  onChange,
  name = 'template',
}: {
  /** a message about a booking, or a marketing one: only approved templates of that kind are offered */
  category: 'transactional' | 'marketing';
  /** the form name of the field, so a refusal can find it */
  name?: string;
  template: string;
  language: string;
  /** the record the message is about, lower case ("lead"); a visit's message when not given */
  about?: string;
  onChange: (next: { template: string; language: string }) => void;
}) {
  const approved = useApprovedTemplates(category);
  const booking = bookingWord();
  const marketing = category === 'marketing';
  if (approved.status === 'unavailable') {
    return (
      <div className="flex flex-col gap-3">
        <p className={QUIET}>
          {t(
            'notifications.field.templateTyped',
            'Type the name of an approved template and its language as the provider writes it, for example en or ar.',
          )}
        </p>
        <div className="grid items-start gap-3 sm:grid-cols-2">
          <FormField
            name={`${name}_name`}
            label={t('notifications.field.template', 'Template name')}
            value={template}
            onChange={(v) => onChange({ template: v, language })}
            validationBehavior="aria"
          >
            <Input />
          </FormField>
          <FormField
            name={`${name}_language`}
            label={t('notifications.field.language', 'Template language')}
            value={language}
            onChange={(v) => onChange({ template, language: v })}
            validationBehavior="aria"
          >
            <Input />
          </FormField>
        </div>
      </div>
    );
  }
  const options = approved.templates.map((tpl) => ({
    id: templateKey(tpl.name, tpl.language),
    label: t('notifications.field.templateOption', '{name} ({language})', {
      name: tpl.name,
      language: languageWords(tpl.language),
    }),
  }));
  // a template the message already uses that is no longer on the list stays visible, and says so
  if (
    approved.status === 'ready' &&
    template &&
    !options.some((o) => o.id === templateKey(template, language))
  ) {
    options.unshift({
      id: templateKey(template, language),
      label: t('notifications.field.templateGone', '{name} ({language}), not available now', {
        name: template,
        language: languageWords(language),
      }),
    });
  }
  return (
    <SelectField
      name={name}
      label={t('notifications.field.templatePick', 'Template')}
      description={
        approved.status === 'loading'
          ? t('notifications.field.templateLoading', 'Reading the approved templates.')
          : options.length === 0
            ? marketing
              ? t(
                  'notifications.field.templateNoneMarketing',
                  'No approved marketing template yet. Approve one in Settings > Integrations > WhatsApp.',
                )
              : about !== undefined
                ? t(
                    'notifications.field.templateNoneUtility',
                    'No approved utility template for a message to a {record} yet. Approve one in Settings > Integrations > WhatsApp.',
                    { record: about },
                  )
                : t(
                    'notifications.field.templateNone',
                    'No approved template for a message about a {booking} yet. Approve one in Settings > Integrations > WhatsApp.',
                    { booking },
                  )
            : marketing
              ? t(
                  'notifications.field.templateHelpMarketing',
                  'Only approved marketing templates are listed.',
                )
              : about !== undefined
                ? t(
                    'notifications.field.templateHelpUtility',
                    'Only approved templates that Meta classes as utility are listed.',
                  )
                : t(
                    'notifications.field.templateHelp',
                    'Only templates that are approved and classified as a message about a {booking} are listed.',
                    { booking },
                  )
      }
      value={template ? templateKey(template, language) : ''}
      options={options}
      isDisabled={approved.status === 'loading'}
      placeholder={t('notifications.field.templatePlaceholder', 'Pick an approved template')}
      onChange={(key) => {
        const next = templateOf(key);
        onChange({ template: next.name, language: next.language });
      }}
    />
  );
}
