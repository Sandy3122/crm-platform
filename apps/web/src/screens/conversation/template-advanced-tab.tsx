// The "Advanced" tab of the template dialog (M15-TPL-SEND follow-up, 2027-01-02). It holds what a send can carry beyond the
// body and the header file: the text that ends the address of each link button ("https://example.com/{{1}}"), which WhatsApp
// needs with every send. Nothing else belongs here on purpose: the quick-reply buttons carry codes of ours (the booking replies
// read them), so staff never type one, and the other kinds of button value (copy code, form, payment, catalogue) are not sent
// from this screen, which says so before the template can be picked.
import type { Ref } from 'react';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { t } from '@/records/t';
import { fillLink } from './template-fill';

export interface LinkButton {
  index: number;
  url: string;
}

const muted = 'text-[length:var(--text-sm)] text-[color:var(--color-muted)]';

export default function AdvancedTab({
  buttons,
  values,
  invalid,
  disabled,
  onChange,
  onBlur,
  inputRef,
}: {
  buttons: readonly LinkButton[];
  values: Readonly<Record<number, string>>;
  /** the buttons whose text is missing and was asked for */
  invalid: ReadonlySet<number>;
  disabled: boolean;
  onChange: (index: number, text: string) => void;
  onBlur: (index: number) => void;
  inputRef: (index: number) => Ref<HTMLInputElement>;
}) {
  return (
    <div className="flex flex-col gap-4">
      <p className={muted}>
        {t('inbox.template.link.intro', 'Each link button needs the text that ends its address.')}
      </p>
      {buttons.map((b, n) => (
        <div key={b.index} className="flex flex-col gap-1">
          <Field
            label={t('inbox.template.link.label', 'Link button {n}', { n: n + 1 })}
            description={t('inbox.template.link.help', 'Replaces {name} at the end of the address.', {
              name: '{{1}}',
            })}
            isRequired
            isInvalid={invalid.has(b.index)}
            errorMessage={t('inbox.template.link.required', 'Enter the text that ends the address.')}
            value={values[b.index] ?? ''}
            onChange={(text) => onChange(b.index, text)}
            onBlur={() => onBlur(b.index)}
            isDisabled={disabled}
          >
            <Input ref={inputRef(b.index)} />
          </Field>
          <p dir="ltr" className={`${muted} break-all text-start`}>
            {fillLink(b.url, values[b.index] ?? '')}
          </p>
        </div>
      ))}
    </div>
  );
}
