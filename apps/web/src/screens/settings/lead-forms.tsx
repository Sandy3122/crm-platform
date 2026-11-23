// Settings > Integrations > Lead forms (M5-09). API: /v1/integrations/hosted-forms (+ field-maps, unmapped-answers);
// `integrations.view` to read, `integrations.manage` to change. The browser has no permission source yet (nav/config.ts),
// so the buttons show for everyone and a refusal is said in words, like the WhatsApp and Unite pages.
//
// Two sections. Meta Pages: connecting one is not available yet, and the page says so with no button. Website forms: the
// hosted forms with their state, allowed websites and limits, the key with a copy button and the embed snippet, and one
// mapping screen per form at `?form=<id>` (an id and nothing else, like Unite's `?connection=`). The public page that
// receives entries is not live yet, so a form's state is worded neutrally ("On"), never as a success.
// Designed states: loading, empty, error with retry, no permission, offline. Nothing about a lead goes in the address, the
// title or storage; the key is the website's public name for a form, not a secret, and is held only in the page.

import { Code, Globe, Pause, Pencil, Plus, Power, PowerOff, Waypoints } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useSession } from '@/api/session';
import { LoadingState, OfflineBanner } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import { SettingsPage } from './frame';
import { type HostedForm, useHostedForms } from './lead-forms-data';
import { EmbedSheetBody } from './lead-forms-embed';
import { HostedFormForm } from './lead-forms-forms';
import { MapScreen } from './lead-forms-map';
import { isFormId } from './lead-forms-rules';
import { FORM_PARAM, formName, isolate } from './lead-forms-words';
import { useFocusHeading } from './unite-detail';

export const LIST_PATH = '/settings/integrations/lead-forms';
const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const PANEL = 'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4';
const LINK =
  'inline-flex h-8 items-center justify-center gap-2 rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)] outline-none transition-controls duration-[var(--duration-normal)] hover:border-[color:var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

function MetaSection() {
  return (
    <section aria-labelledby="meta-h" data-section="meta" className={`flex flex-col gap-2 ${PANEL}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="meta-h" className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
          {t('leadForms.meta.title', 'Meta Pages')}
        </h2>
        <Badge variant="secondary" data-meta-state="not-available" className="gap-1.5">
          <Icon icon={Pause} name="Pause" className="size-3.5" />
          {t('leadForms.meta.badge', 'Not available yet')}
        </Badge>
      </div>
      <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
        {t(
          'leadForms.meta.body',
          'Meta Pages cannot be connected yet. Connected Pages and their {lead} forms will be listed here.',
          { lead: lower(entityLabel('inquiry', 'one')) },
        )}
      </p>
    </section>
  );
}

export function StatusBadge({ status }: { status: HostedForm['status'] }) {
  const on = status === 'active';
  return (
    <Badge variant="secondary" data-status={status} className="gap-1.5">
      <Icon icon={on ? Power : PowerOff} name={on ? 'Power' : 'PowerOff'} className="size-3.5" />
      {on ? t('leadForms.status.active', 'On') : t('leadForms.status.disabled', 'Turned off')}
    </Badge>
  );
}

function FormRow({
  form,
  onChange,
  onEmbed,
}: {
  form: HostedForm;
  onChange: () => void;
  onEmbed: () => void;
}) {
  const locations = useLocations();
  const name = formName(form.allowed_origins);
  return (
    <li
      data-form-status={form.status}
      data-form-id={form.id}
      className="flex flex-col gap-3 border-b border-[var(--color-line)] py-4 first:pt-0 last:border-b-0 last:pb-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={Globe} name="Globe" className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 data-form-name className="min-w-0 break-words font-medium text-[var(--color-ink)]">
              {name}
            </h3>
            <p className={QUIET}>
              {t('leadForms.form.created', 'Created {when}', {
                when: isolate(formatDateTime(form.created_at, locations.placeFor(null))),
              })}
            </p>
          </div>
        </div>
        <StatusBadge status={form.status} />
      </div>
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3">
        <div className="min-w-0">
          <dt className={QUIET}>{t('leadForms.fact.origins', 'Websites allowed')}</dt>
          <dd className="mt-0.5">
            <ul className="flex flex-col gap-0.5">
              {form.allowed_origins.map((o) => (
                <li key={o} className="break-all text-[length:var(--text-sm)] text-[var(--color-ink)]">
                  <bdi dir="ltr">{o}</bdi>
                </li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt className={QUIET}>{t('leadForms.fact.perForm', 'Per-form limit')}</dt>
          <dd className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t('leadForms.fact.perMinute', '{count} per minute', {
              count: isolate(num(form.rate_limit_per_minute)),
            })}
          </dd>
        </div>
        <div>
          <dt className={QUIET}>{t('leadForms.fact.perSource', 'Per-visitor limit')}</dt>
          <dd className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t('leadForms.fact.perMinute', '{count} per minute', {
              count: isolate(num(form.rate_limit_per_source_per_minute)),
            })}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to={`${LIST_PATH}?${FORM_PARAM}=${form.id}`}
          data-map-link={form.id}
          aria-label={t('leadForms.form.mapFor', 'Field mapping for {name}', { name })}
          className={LINK}
        >
          <Icon icon={Waypoints} name="Waypoints" className="size-4" />
          {t('leadForms.form.map', 'Field mapping')}
        </Link>
        <Button
          variant="outline"
          size="sm"
          data-action="embed"
          aria-label={t('leadForms.form.embedFor', 'Key and embed code for {name}', { name })}
          onPress={onEmbed}
        >
          <Icon icon={Code} name="Code" className="size-4" />
          {t('leadForms.form.embed', 'Key and embed code')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          data-action="edit"
          aria-label={t('leadForms.form.editFor', 'Edit {name}', { name })}
          onPress={onChange}
        >
          <Icon icon={Pencil} name="Pencil" className="size-4" />
          {t('leadForms.form.edit', 'Edit')}
        </Button>
      </div>
    </li>
  );
}

function FormList({ headingRef }: { headingRef: React.Ref<HTMLHeadingElement> }) {
  const list = useHostedForms();
  const [editing, setEditing] = useState<HostedForm | 'new' | null>(null);
  const [embedId, setEmbedId] = useState<string | null>(null);
  const forms = list.data ?? [];
  const embedding = forms.find((f) => f.id === embedId);
  const editingName = editing && editing !== 'new' ? formName(editing.allowed_origins) : '';

  const add = (
    <Button data-create onPress={() => setEditing('new')}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {t('leadForms.create', 'Create a website form')}
    </Button>
  );
  return (
    <SettingsPage
      title={t('leadForms.title', '{lead} forms', { lead: entityLabel('inquiry', 'one') })}
      description={t(
        'leadForms.description',
        'Bring {leads} from your Meta ads and your own website into the CRM, and say where each answer goes.',
        { leads: lower(entityLabel('inquiry', 'many')) },
      )}
      headingRef={headingRef}
      {...(list.status === 'success' && forms.length > 0 ? { actions: add } : {})}
    >
      <OfflineBanner />
      <MetaSection />
      <section aria-labelledby="hosted-h" data-section="hosted" className={`flex flex-col gap-3 ${PANEL}`}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="hosted-h" className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
            {t('leadForms.hosted.title', 'Website forms')}
          </h2>
          {list.status === 'success' ? <Badge variant="secondary">{num(forms.length)}</Badge> : null}
        </div>
        <p className={QUIET}>
          {t(
            'leadForms.hosted.description',
            'Put a form on your own website. Each entry becomes a {contact} and a {lead}.',
            { contact: lower(entityLabel('contact', 'one')), lead: lower(entityLabel('inquiry', 'one')) },
          )}
        </p>
        {list.status === 'pending' ? (
          <LoadingState variant="card" rows={2} />
        ) : list.status === 'error' ? (
          <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
        ) : forms.length === 0 ? (
          <EmptyPlace
            icon={Globe}
            iconName="Globe"
            title={t('leadForms.empty.title', 'No website forms yet')}
            description={t(
              'leadForms.empty.description',
              'Create a form to get a key and a snippet to paste on your website. You choose which websites may send entries.',
            )}
            action={add}
          />
        ) : (
          <ul aria-labelledby="hosted-h" className="flex flex-col">
            {forms.map((f) => (
              <FormRow key={f.id} form={f} onChange={() => setEditing(f)} onEmbed={() => setEmbedId(f.id)} />
            ))}
          </ul>
        )}
      </section>
      <FormSheet
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={
          editing === 'new'
            ? t('leadForms.sheet.create', 'Create a website form')
            : t('leadForms.sheet.edit', 'Edit {name}', { name: editingName })
        }
        description={
          editing === 'new'
            ? t(
                'leadForms.sheet.description',
                'The key is made for you. You get it, with the code to paste, as soon as the form is created.',
              )
            : t(
                'leadForms.sheet.editDescription',
                'Change the websites, the limits or whether it is on. The key stays the same.',
              )
        }
        fields={4}
      >
        <HostedFormForm
          {...(editing && editing !== 'new' ? { form: editing } : {})}
          onClose={() => setEditing(null)}
          onSaved={(saved, created) => {
            if (created) setEmbedId(saved.id);
            else toast(t('leadForms.saved', 'Form saved'));
          }}
        />
      </FormSheet>
      <FormSheet
        open={embedding !== undefined}
        onClose={() => setEmbedId(null)}
        title={t('leadForms.embed.title', 'Key and embed code')}
        description={t(
          'leadForms.embed.description',
          'Paste this on the page of your website that holds the form.',
        )}
      >
        {embedding ? <EmbedSheetBody form={embedding} onClose={() => setEmbedId(null)} /> : null}
      </FormSheet>
    </SettingsPage>
  );
}

/** One form's mapping, once the list has it. A form that is not in the list (another tenant's, gone) is said plainly. */
function MapRoute({ id, headingRef }: { id: string; headingRef: React.Ref<HTMLHeadingElement> }) {
  const list = useHostedForms();
  const form = list.data?.find((f) => f.id === id);
  if (form) return <MapScreen form={form} headingRef={headingRef} />;
  return (
    <SettingsPage
      title={t('leadForms.map.title', 'Field mapping')}
      description={t(
        'leadForms.map.description',
        'Choose where each answer goes. Answers with no place are listed below, so nothing is lost without you seeing it.',
      )}
      headingRef={headingRef}
      actions={
        <Link to={LIST_PATH} data-back className={LINK}>
          {t('leadForms.map.back', 'Back to forms')}
        </Link>
      }
    >
      <OfflineBanner />
      {list.status === 'pending' ? (
        <LoadingState variant="card" rows={3} />
      ) : list.status === 'error' ? (
        <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <EmptyPlace
          icon={Globe}
          iconName="Globe"
          title={t('leadForms.map.gone.title', 'We could not find this form')}
          description={t(
            'leadForms.map.gone.description',
            'It may not exist, or you may not have access to it.',
          )}
        />
      )}
    </SettingsPage>
  );
}

function LeadFormsPage() {
  const [params] = useSearchParams();
  const raw = params.get(FORM_PARAM);
  const id = isFormId(raw) ? raw : null;
  const headingRef = useFocusHeading(id !== null);
  // back to the list: focus returns to the Field mapping link of the form that was open
  const lastOpened = useRef<string | null>(null);
  useEffect(() => {
    if (id) {
      lastOpened.current = id;
      return;
    }
    const last = lastOpened.current;
    if (!last) return;
    lastOpened.current = null;
    const frame = requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-map-link="${last}"]`)?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [id]);
  return id ? <MapRoute id={id} headingRef={headingRef} /> : <FormList headingRef={headingRef} />;
}

/**
 * The page of ONE session. When the client state is cleared (the session ended, a tenant switch, a logout) it is emptied
 * at once and stays empty for the rest of its life, so a late answer can never fill the next session's data in.
 */
export function Component() {
  const session = useSession();
  const ended = useRef(false);
  if (!session) ended.current = true;
  return ended.current ? null : <LeadFormsPage />;
}
