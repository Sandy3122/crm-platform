// The "Link buttons" tab of the template dialog (M15-TPL-SEND follow-up, 2027-01-02; it was "Advanced" in the first cut). It holds
// what a send needs beyond the body and the header file: the text that ends the address of each link button
// ("https://example.com/{{1}}"), which WhatsApp needs with every send. Nothing else belongs here on purpose: the quick-reply buttons
// carry codes of ours (the booking replies read them), so staff never type one, and the other kinds of button value (copy code,
// form, payment, catalogue) are not sent from this screen, which says so before the template can be picked.
import type { Ref } from 'react';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { t } from '@/records/t';
import { fillLink } from './template-fill';

export interface LinkButton {
  index: number;
  url: string;
  /** the button's own label ("Track order"), when the template's record has one */
  text?: string | undefined;
}

export default function AdvancedTab({
  buttons,
  values,
  problems,
  disabled,
  onChange,
  inputRef,
}: {
  buttons: readonly LinkButton[];
  values: Readonly<Record<number, string>>;
  /** the words for each button whose text is missing or refused, by the button's position */
  problems: ReadonlyMap<number, string>;
  disabled: boolean;
  onChange: (index: number, text: string) => void;
  inputRef: (index: number) => Ref<HTMLInputElement>;
}) {
  return (
    <div className="flex flex-col gap-4">
      {buttons.map((b, n) => (
        <Field
          key={b.index}
          label={b.text ?? t('inbox.template.link.label', 'Link button {n}', { n: n + 1 })}
          // the address as it will open, in the field's own description so a screen reader reads it with the field
          description={t('inbox.template.link.opens', 'Opens: {address}', {
            address: fillLink(b.url, values[b.index] ?? ''),
          })}
          isRequired
          isInvalid={problems.has(b.index)}
          errorMessage={problems.get(b.index) ?? ''}
          value={values[b.index] ?? ''}
          onChange={(text) => onChange(b.index, text)}
          isDisabled={disabled}
        >
          <Input ref={inputRef(b.index)} />
        </Field>
      ))}
    </div>
  );
}
