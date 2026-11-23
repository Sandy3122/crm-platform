// The key and the embed code of a hosted form (M5-09). The key is the website's public name for the form (it sits in the
// page's own source), so it can be shown again; it is not a secret and never leaves this page's memory. The snippet is
// shown as text in a left-to-right block and is never inserted into the page or run.
import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';
import type { HostedForm } from './lead-forms-data';
import { embedSnippet } from './lead-forms-rules';

function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" onPress={() => void copy()}>
        <Icon
          icon={state === 'copied' ? Check : Copy}
          name={state === 'copied' ? 'Check' : 'Copy'}
          className="size-4"
        />
        {label}
      </Button>
      <span role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {state === 'copied'
          ? t('leadForms.copy.done', 'Copied')
          : state === 'failed'
            ? t('leadForms.copy.failed', 'Could not copy. Select the text and copy it yourself.')
            : ''}
      </span>
    </div>
  );
}

const BLOCK =
  'overflow-x-auto rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 font-mono text-[length:var(--text-sm)] text-[var(--color-ink)]';

export function EmbedSheetBody({ form, onClose }: { form: HostedForm; onClose: () => void }) {
  // the address of this CRM as the browser knows it: the public address of the form page may differ once it is enabled
  const snippet = embedSnippet(form.form_key, window.location.origin);
  return (
    <div className="flex flex-col gap-5 p-6" data-embed>
      <section className="flex flex-col gap-2" aria-labelledby="key-h">
        <h3 id="key-h" className="font-medium text-[var(--color-ink)]">
          {t('leadForms.embed.key', 'Form key')}
        </h3>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'leadForms.embed.key.help',
            'The name your website uses for this form. It appears in your page’s source, so it is not a password. Spam is held back by the allowed websites and the limits.',
          )}
        </p>
        <pre dir="ltr" className={BLOCK} data-form-key>
          <code>{form.form_key}</code>
        </pre>
        <CopyButton text={form.form_key} label={t('leadForms.embed.copyKey', 'Copy key')} />
      </section>
      <section className="flex flex-col gap-2" aria-labelledby="code-h">
        <h3 id="code-h" className="font-medium text-[var(--color-ink)]">
          {t('leadForms.embed.code', 'Embed code')}
        </h3>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'leadForms.embed.code.help',
            'An example form with the parts the CRM needs: a fresh id for each page load, the time taken to fill it and a hidden field that people never see. Change the questions to match your form, then map each question here.',
          )}
        </p>
        <section
          dir="ltr"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
          tabIndex={0}
          className={BLOCK}
          data-snippet
          aria-label={t('leadForms.embed.code.label', 'Embed code')}
        >
          <pre>
            <code>{snippet}</code>
          </pre>
        </section>
        <CopyButton text={snippet} label={t('leadForms.embed.copyCode', 'Copy code')} />
        <p role="note" data-embed-waiting className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t(
            'leadForms.embed.waiting',
            'The page that receives entries is not enabled yet. Until it is, entries sent from this code are not accepted. It starts working as soon as it is enabled, with no change to the code.',
          )}
        </p>
      </section>
      <div className="flex justify-end">
        <Button variant="outline" onPress={onClose}>
          {t('leadForms.embed.close', 'Close')}
        </Button>
      </div>
    </div>
  );
}
