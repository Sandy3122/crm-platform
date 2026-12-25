// The key and the embed code of a hosted form (M5-09). The key is the website's public name for the form (it sits in the
// page's own source), so it can be shown again; it is not a secret and never leaves this page's memory. The snippet is
// shown as text in a left-to-right block and is never inserted into the page or run.
// "Which website is this form on?" (M16-07): the website's key goes into the code as the script line that saves where a
// visitor came from. A form on no website works the same, only the ad is not saved. A person who may not read the websites
// gets the code without the line and the same sentence.
import { Check, Copy, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError, isForbidden } from '@/api/errors';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { NONE, SelectField } from '@/records/form-fields';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import { useWebsites } from '../ads/data';
import { formIsOnWebsite, guessWebsite, WEBSITES_PATH } from '../ads/rules';
import { formNotOnWebsite } from '../ads/words';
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

/** Which website the form is on: a choice when there are websites, and the sentence when there are none or none can be read. */
function WebsiteChoice({
  query,
  chosen,
  formOrigins,
  onChange,
}: {
  query: ReturnType<typeof useWebsites>;
  chosen: string;
  formOrigins: readonly string[];
  onChange: (id: string) => void;
}) {
  const sites = query.data ?? [];
  const site = sites.find((w) => w.id === chosen);
  const question = t('leadForms.embed.website.title', 'Which website is this form on?');
  const without = t(
    'leadForms.embed.website.without',
    'Without a website the form works, but the ad is not saved.',
  );
  return (
    <section
      className="flex flex-col gap-2"
      {...(sites.length > 0 ? {} : { 'aria-labelledby': 'website-h' })}
      data-website-choice
    >
      {/* with websites the question is the label of the choice below; the heading is only for the states without one */}
      {sites.length > 0 ? null : (
        <h3 id="website-h" className="font-medium text-[var(--color-ink)]">
          {question}
        </h3>
      )}
      {query.status === 'pending' ? (
        <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('leadForms.embed.website.loading', 'Loading your websites…')}
        </p>
      ) : sites.length === 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]" data-no-website>
          {without}{' '}
          {query.status === 'success' ? (
            <Link to={WEBSITES_PATH} className={textLink}>
              {t('leadForms.embed.website.add', 'Add your website')}
            </Link>
          ) : query.error instanceof ApiError && isForbidden(query.error) ? (
            t('leadForms.embed.website.refused', 'You may not see your websites.')
          ) : (
            t('leadForms.embed.website.unreadable', 'Your websites could not be read here.')
          )}
        </p>
      ) : (
        <>
          <SelectField
            name="website"
            label={question}
            description={t(
              'leadForms.embed.website.help',
              'The code then starts with one line for your website. It saves which ad the visitor came from.',
            )}
            value={chosen}
            options={[
              { id: NONE, label: t('leadForms.embed.website.none', 'No website') },
              ...sites.map((w) => ({ id: w.id, label: w.name })),
            ]}
            onChange={onChange}
          />
          {site ? null : (
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]" data-no-website>
              {without}
            </p>
          )}
          {site && !formIsOnWebsite(site, formOrigins) ? (
            <p
              role="status"
              className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-warning)]"
              data-website-mismatch
            >
              <Icon icon={TriangleAlert} name="TriangleAlert" className="mt-0.5 size-4 shrink-0" />
              {formNotOnWebsite()}
            </p>
          ) : null}
          {site?.status === 'paused' ? (
            <p
              role="status"
              className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-warning)]"
              data-website-paused
            >
              <Icon icon={TriangleAlert} name="TriangleAlert" className="mt-0.5 size-4 shrink-0" />
              {t('leadForms.embed.website.paused', 'This website is paused. New visits are not saved.')}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export function EmbedSheetBody({ form, onClose }: { form: HostedForm; onClose: () => void }) {
  const websites = useWebsites();
  const [picked, setPicked] = useState<string | null>(null);
  // with one website it is chosen already; with several, the one that shares an allowed address with the form
  const guess = guessWebsite(websites.data ?? [], form.allowed_origins);
  const chosen = picked ?? guess?.id ?? NONE;
  const site = websites.data?.find((w) => w.id === chosen);
  // the address of this CRM as the browser knows it
  const snippet = embedSnippet(form.form_key, window.location.origin, site?.public_key);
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
      <WebsiteChoice
        query={websites}
        chosen={chosen}
        formOrigins={form.allowed_origins}
        onChange={setPicked}
      />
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
          className={`${BLOCK} max-h-80 overflow-y-auto`}
          data-snippet
          aria-label={t('leadForms.embed.code.label', 'Embed code')}
        >
          <pre>
            <code>{snippet}</code>
          </pre>
        </section>
        <CopyButton text={snippet} label={t('leadForms.embed.copyCode', 'Copy code')} />
      </section>
      <div className="flex justify-end">
        <Button variant="outline" onPress={onClose}>
          {t('leadForms.embed.close', 'Close')}
        </Button>
      </div>
    </div>
  );
}
