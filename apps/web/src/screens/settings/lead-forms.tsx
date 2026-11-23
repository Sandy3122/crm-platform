// Settings > Integrations > Lead forms (M5-09). API: /v1/integrations/hosted-forms (+ field-maps, unmapped-answers);
// `integrations.view` to read, `integrations.manage` to change. The browser has no permission source yet (nav/config.ts),
// so the buttons show for everyone and a refusal is said in words, like the WhatsApp and Unite pages.
//
// Two sections. Meta Pages: connecting one waits for the owner's approval of the connection setup, so the page says that
// plainly and offers no button for it. Website forms: the hosted forms with status, allowed websites and limits, the key
// with a copy button and the embed snippet, and one mapping screen per form. Designed states: loading, empty, error with
// retry, no permission, offline. Nothing about a lead goes in the address, the title or storage; the key is the website's
// public name for a form, not a secret, and is held only in the page.

import { CircleCheck, Code, Globe, Pause, Pencil, Plus, Waypoints } from 'lucide-react';
import { useRef, useState } from 'react';
import { useSession } from '@/api/session';
import { LoadingState, OfflineBanner } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/format';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import { SettingsPage } from './frame';
import { type HostedForm, useHostedForms } from './lead-forms-data';
import { EmbedSheetBody } from './lead-forms-embed';
import { HostedFormForm } from './lead-forms-forms';
import { MapScreen } from './lead-forms-map';
import { isolate } from './lead-forms-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

function MetaSection() {
  return (
    <section
      aria-labelledby="meta-h"
      data-section="meta"
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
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
          'Connecting a Facebook or Instagram Page, so leads from your Meta ads arrive here, is not switched on yet. It waits for approval of the connection setup.',
        )}
      </p>
      <p className={QUIET}>
        {t(
          'leadForms.meta.next',
          'Nothing needs to be done now. Once it is available, connected Pages and their lead forms will be listed here, with the same field mapping as website forms.',
        )}
      </p>
    </section>
  );
}

function FormCard({
  form,
  onMap,
  onChange,
  onEmbed,
}: {
  form: HostedForm;
  onMap: () => void;
  onChange: () => void;
  onEmbed: () => void;
}) {
  const locations = useLocations();
  const live = form.status === 'active';
  return (
    <li
      data-form-status={form.status}
      data-form-id={form.id}
      className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={Globe} name="Globe" className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="min-w-0 break-words font-medium text-[var(--color-ink)]">
              {t('leadForms.form.name', 'Website form')}
            </h3>
            <p className={QUIET}>
              {t('leadForms.form.created', 'Created {when}', {
                when: isolate(formatDateTime(form.created_at, locations.placeFor(null))),
              })}
            </p>
          </div>
        </div>
        <Badge variant={live ? 'success' : 'warning'} data-status={form.status} className="gap-1.5">
          <Icon
            icon={live ? CircleCheck : Pause}
            name={live ? 'CircleCheck' : 'Pause'}
            className="size-3.5"
          />
          {live
            ? t('leadForms.status.active', 'Taking entries')
            : t('leadForms.status.disabled', 'Turned off')}
        </Badge>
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
          <dt className={QUIET}>{t('leadForms.fact.perForm', 'Limit, whole form')}</dt>
          <dd className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t('leadForms.fact.perMinute', '{count} a minute', {
              count: isolate(num(form.rate_limit_per_minute)),
            })}
          </dd>
        </div>
        <div>
          <dt className={QUIET}>{t('leadForms.fact.perSource', 'Limit, one visitor')}</dt>
          <dd className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t('leadForms.fact.perMinute', '{count} a minute', {
              count: isolate(num(form.rate_limit_per_source_per_minute)),
            })}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" data-action="map" onPress={onMap}>
          <Icon icon={Waypoints} name="Waypoints" className="size-4" />
          {t('leadForms.form.map', 'Field mapping')}
        </Button>
        <Button variant="outline" size="sm" data-action="embed" onPress={onEmbed}>
          <Icon icon={Code} name="Code" className="size-4" />
          {t('leadForms.form.embed', 'Key and embed code')}
        </Button>
        <Button variant="ghost" size="sm" data-action="edit" onPress={onChange}>
          <Icon icon={Pencil} name="Pencil" className="size-4" />
          {t('leadForms.form.edit', 'Edit')}
        </Button>
      </div>
    </li>
  );
}

function LeadFormsPage() {
  const list = useHostedForms();
  const [editing, setEditing] = useState<HostedForm | 'new' | null>(null);
  const [embedId, setEmbedId] = useState<string | null>(null);
  const [mapId, setMapId] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const forms = list.data ?? [];
  const mapping = forms.find((f) => f.id === mapId);
  const embedding = forms.find((f) => f.id === embedId);

  if (mapping) {
    return (
      <MapScreen
        form={mapping}
        onBack={() => {
          setMapId(null);
          requestAnimationFrame(() =>
            document
              .querySelector<HTMLElement>(`[data-form-id="${mapping.id}"] [data-action="map"]`)
              ?.focus(),
          );
        }}
      />
    );
  }

  const add = (
    <Button data-create onPress={() => setEditing('new')}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {t('leadForms.create', 'Create a website form')}
    </Button>
  );
  return (
    <SettingsPage
      title={t('leadForms.title', 'Lead forms')}
      description={t(
        'leadForms.description',
        'Bring leads from your Meta ads and your own website into the CRM, and say where each answer goes.',
      )}
      headingRef={heading}
      {...(list.status === 'success' && forms.length > 0 ? { actions: add } : {})}
    >
      <OfflineBanner />
      <MetaSection />
      <section aria-labelledby="hosted-h" data-section="hosted" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="hosted-h" className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
            {t('leadForms.hosted.title', 'Website forms')}
          </h2>
          {list.status === 'success' ? <Badge variant="secondary">{num(forms.length)}</Badge> : null}
        </div>
        <p className={QUIET}>
          {t(
            'leadForms.hosted.description',
            'Put a form on your own website. Each entry becomes a contact and an enquiry. The page that receives entries is switched on separately, so a form created now starts taking entries once that is enabled.',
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
          <ul
            aria-labelledby="hosted-h"
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,26rem),1fr))] gap-3"
          >
            {forms.map((f) => (
              <FormCard
                key={f.id}
                form={f}
                onMap={() => setMapId(f.id)}
                onChange={() => setEditing(f)}
                onEmbed={() => setEmbedId(f.id)}
              />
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
            : t('leadForms.sheet.edit', 'Edit website form')
        }
        description={t(
          'leadForms.sheet.description',
          'The key is made for you. You get it, with the code to paste, as soon as the form is created.',
        )}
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
