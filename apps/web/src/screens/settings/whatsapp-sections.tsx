// The sections of the WhatsApp settings page under the connection cards (M4-10): the checklist and the templates of the
// chosen number, then the tenant-wide ones: the Location to number map and the contact-time windows. Each reads its own
// call and shows its own designed states (loading, error with retry, forbidden), so one failing read never takes the page
// down. Ids only in keys and hooks; the number and the names are page content.
import type { ReactNode } from 'react';
import { useId, useState } from 'react';
import { FormErrorsProvider } from '@/components/patterns/form-pattern';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectItem } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { zoneLabel } from '@/lib/format';
import { SelectField } from '@/records/form-fields';
import { useLocationsQuery } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import { languageName } from '../conversation/words';
import { bookingsWord, bookingWord } from './unite-words';
import {
  type ChecklistEntry,
  type Connection,
  type ConnectionDetail,
  setChecklistItem,
  setContactTimeDefault,
  setContactTimeWindows,
  setLocationConnection,
  setTemplateCategory,
  type Template,
  useConnection,
  useContactTime,
  useLocationLinks,
  useTemplates,
  useWhatsAppWrite,
} from './whatsapp-data';
import {
  BOUNDS,
  categoryWhy,
  checkWindowMinutes,
  type Preference,
  slots,
  WINDOWS,
  type WindowName,
} from './whatsapp-rules';
import {
  blockedWords,
  categoryWord,
  checklistWords,
  isolate,
  ltr,
  minuteLabel,
  preferenceWord,
  templateStatusWord,
  whyWords,
  windowWord,
} from './whatsapp-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
/** a warning line (the page's warning tokens): something to know, never a block */
const WARN =
  'rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--color-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]';
const ROW =
  'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--color-line)] py-3 last:border-b-0';

/** A section's read: loading skeleton, the refusal or failure in words with a retry, or the content. */
function Read<T>({
  query,
  children,
}: {
  query: {
    status: 'pending' | 'error' | 'success';
    error: unknown;
    data: T | undefined;
    refetch: () => unknown;
  };
  children: (data: T) => ReactNode;
}) {
  if (query.status === 'pending') {
    return (
      <div role="status" aria-busy="true" data-state="loading" className="flex flex-col gap-2">
        <span className="sr-only">{t('states.loading', 'Loading')}</span>
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (query.status === 'error' || query.data === undefined) {
    return <RecordProblem error={query.error} onRetry={() => void query.refetch()} />;
  }
  return <>{children(query.data)}</>;
}

/** The message of a refused or failed write, read out when it appears. */
function WriteMessage({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className="basis-full text-[length:var(--text-sm)] text-[var(--color-danger)]">
      {message}
    </p>
  ) : null;
}

/* ---- checklist ---- */

function ChecklistRow({
  connectionId,
  entry,
  when,
}: {
  connectionId: string;
  entry: ChecklistEntry;
  when: string | null;
}) {
  const write = useWhatsAppWrite(setChecklistItem(connectionId, entry.item));
  return (
    <li className="flex flex-col gap-1 border-b border-[var(--color-line)] py-2.5 last:border-b-0">
      <Checkbox
        isSelected={entry.confirmed}
        isDisabled={write.pending}
        data-item={entry.item}
        onChange={(confirmed) => void write.submit({ confirmed })}
      >
        {checklistWords(entry.item)}
      </Checkbox>
      {entry.confirmed && when ? (
        <span className={`ps-6 ${QUIET}`}>
          {t('whatsapp.checklist.confirmedAt', 'Confirmed {when}', { when: isolate(when) })}
        </span>
      ) : null}
      <WriteMessage message={write.message} />
    </li>
  );
}

function ChecklistSection({
  detail,
  whenOf,
  title,
}: {
  detail: ConnectionDetail;
  whenOf: (iso: string | null) => string | null;
  title: string;
}) {
  const complete = detail.checklist_complete;
  return (
    <RecordSection
      title={title}
      description={t(
        'whatsapp.checklist.description',
        'The CRM runs the conversations on this number. Turn each of these off in Gallabox, then confirm it here.',
      )}
      data-section="checklist"
      action={
        <Badge
          variant={complete ? 'success' : 'warning'}
          data-state={complete ? 'checklist-complete' : 'checklist-incomplete'}
        >
          {t('whatsapp.checklist.count', '{confirmed} of {total} confirmed', {
            confirmed: isolate(num(detail.checklist_confirmed)),
            total: isolate(num(detail.checklist_total)),
          })}
        </Badge>
      }
    >
      <ul aria-label={title}>
        {detail.checklist.map((entry) => (
          <ChecklistRow
            key={entry.item}
            connectionId={detail.id}
            entry={entry}
            when={whenOf(entry.confirmed_at)}
          />
        ))}
      </ul>
    </RecordSection>
  );
}

/** The checklist for the chosen connection, read fresh (the list carries only the counts). `number` names it when there are several. */
export function ChecklistFor({
  connection,
  whenOf,
  number,
}: {
  connection: Connection;
  whenOf: (iso: string | null) => string | null;
  number?: string;
}) {
  const query = useConnection(connection.id);
  const title = number
    ? t('whatsapp.checklist.titleFor', 'Setup checklist for {number}', { number: ltr(number) })
    : t('whatsapp.checklist.title', 'Setup checklist');
  return (
    <Read query={query}>
      {(detail) => <ChecklistSection detail={detail} whenOf={whenOf} title={title} />}
    </Read>
  );
}

/* ---- Location -> number map ---- */

const NONE = '__none__';

function LocationRow({
  locationId,
  name,
  connectionId,
  connections,
}: {
  locationId: string;
  name: string;
  connectionId: string | null;
  connections: Connection[];
}) {
  const write = useWhatsAppWrite(setLocationConnection(locationId));
  const labelId = useId();
  return (
    <li className={ROW}>
      <span id={labelId} className="min-w-0 break-words font-medium text-[var(--color-ink)]">
        {name}
      </span>
      <div className="w-96 max-w-full">
        <Select
          aria-labelledby={labelId}
          selectedKey={connectionId ?? NONE}
          isDisabled={write.pending}
          onSelectionChange={(key) => {
            if (key === null) return;
            const next = key === NONE ? null : String(key);
            void write.submit({ connection_id: next }).then((done) => {
              if (!done) return;
              const phone = connections.find((c) => c.id === next)?.display_phone;
              toast(
                phone
                  ? t('whatsapp.locations.savedSet', '{location} now sends from {number}', {
                      location: name,
                      number: ltr(phone),
                    })
                  : t('whatsapp.locations.savedNone', '{location} no longer sends WhatsApp messages', {
                      location: name,
                    }),
              );
            });
          }}
        >
          <SelectItem id={NONE}>
            {t('whatsapp.locations.none', 'No number: this Location cannot send WhatsApp messages')}
          </SelectItem>
          {connections.map((c) => (
            <SelectItem key={c.id} id={c.id} textValue={c.display_phone}>
              <bdi dir="ltr">{c.display_phone}</bdi>
            </SelectItem>
          ))}
        </Select>
      </div>
      <WriteMessage message={write.message} />
    </li>
  );
}

export function LocationsSection({ connections }: { connections: Connection[] }) {
  const links = useLocationLinks();
  const places = useLocationsQuery();
  return (
    <RecordSection
      title={t('whatsapp.locations.title', 'Which number each Location sends from')}
      description={t(
        'whatsapp.locations.description',
        'A Location with no number cannot send WhatsApp messages. Choose one for each Location.',
      )}
      data-section="locations"
    >
      <Read query={places}>
        {(all) => (
          <Read query={links}>
            {(rows) =>
              all.length === 0 ? (
                <p className={QUIET}>{t('whatsapp.locations.empty', 'There are no Locations yet.')}</p>
              ) : (
                <ul aria-label={t('whatsapp.locations.title', 'Which number each Location sends from')}>
                  {all.map((p) => (
                    <LocationRow
                      key={p.id}
                      locationId={p.id}
                      name={p.name}
                      connectionId={rows.find((r) => r.location_id === p.id)?.connection_id ?? null}
                      connections={connections}
                    />
                  ))}
                </ul>
              )
            }
          </Read>
        )}
      </Read>
    </RecordSection>
  );
}

/* ---- templates ---- */

function TemplateRow({
  template,
  whenOf,
}: {
  template: Template;
  whenOf: (iso: string | null) => string | null;
}) {
  const [choice, setChoice] = useState<'transactional' | 'marketing' | null>(template.platform_category);
  const write = useWhatsAppWrite(setTemplateCategory(template.id));
  const labelId = useId();
  const blocked = blockedWords(template.blocked_reason);
  const synced = whenOf(template.last_synced_at);
  return (
    <li
      data-template-status={template.sendable ? 'sendable' : (template.blocked_reason ?? 'blocked')}
      className="flex flex-col gap-2 border-b border-[var(--color-line)] py-3 last:border-b-0"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span dir="auto" className="min-w-0 break-words font-medium text-[var(--color-ink)]">
          {template.name}
        </span>
        <span className={QUIET}>{languageName(template.language)}</span>
        <Badge variant="outline">{categoryWord(template.effective_category)}</Badge>
        <Badge variant={template.status === 'APPROVED' ? 'success' : 'secondary'}>
          {templateStatusWord(template.status)}
        </Badge>
        <Badge variant={template.sendable ? 'success' : 'warning'}>
          {template.sendable
            ? t('whatsapp.templates.sendable', 'Can be sent')
            : t('whatsapp.templates.blocked', 'Blocked')}
        </Badge>
      </div>
      <p className={QUIET}>
        {t('whatsapp.templates.why', 'Why this category: {why}.', { why: whyWords(categoryWhy(template)) })}
      </p>
      {blocked ? (
        <p
          data-blocked={template.blocked_reason}
          className="text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          {blocked}
        </p>
      ) : null}
      <p data-affected className={QUIET}>
        {template.open_sends === 0
          ? t('whatsapp.templates.noSends', 'No sends are waiting on this template.')
          : t(
              'whatsapp.templates.affected',
              '{sends, plural, one {# send is} other {# sends are}} waiting on this template, for {bookings, plural, one {# {booking}} other {# {bookingsWord}}}.',
              {
                sends: template.open_sends,
                bookings: template.affected_bookings,
                booking: bookingWord(),
                bookingsWord: bookingsWord(),
              },
            )}
      </p>
      {synced ? (
        <p className={QUIET}>
          {t('whatsapp.templates.synced', 'Last checked with WhatsApp: {when}', { when: isolate(synced) })}
        </p>
      ) : null}
      {/* M15-TPL-E (owner, 2027-01-01): staff may change the category in the CRM on every template, at any time */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {t('whatsapp.templates.overrideLabel', 'Category in the CRM (optional)')}
            </span>
            <span className={QUIET}>
              {t('whatsapp.templates.overrideHint', 'Taken from WhatsApp. Change it only if you need to.')}
            </span>
            <div className="w-56 max-w-full">
              <Select
                aria-labelledby={labelId}
                selectedKey={choice}
                placeholder={t('whatsapp.templates.choose', 'Choose a category')}
                onSelectionChange={(key) =>
                  setChoice(
                    key === 'marketing' ? 'marketing' : key === 'transactional' ? 'transactional' : null,
                  )
                }
              >
                <SelectItem id="transactional">{categoryWord('transactional')}</SelectItem>
                <SelectItem id="marketing">{categoryWord('marketing')}</SelectItem>
              </Select>
            </div>
          </div>
          <Button
            variant="outline"
            isDisabled={choice === null || choice === template.platform_category}
            isPending={write.pending}
            onPress={() =>
              choice &&
              void write.submit({ platform_category: choice }).then((done) => {
                if (done)
                  toast(
                    t('whatsapp.templates.saved', '{template}: category set to {category}', {
                      template: template.name,
                      category: categoryWord(choice),
                    }),
                  );
              })
            }
          >
            {t('whatsapp.templates.setCategory', 'Set category')}
          </Button>
        </div>
        {choice === 'transactional' && template.provider_category === 'MARKETING' ? (
          <p data-category-warning className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t(
              'whatsapp.templates.marketingWins',
              'WhatsApp calls this template Marketing, so it stays Marketing. If you choose Transactional, it is held back and not sent.',
            )}
          </p>
        ) : null}
      </div>
      <WriteMessage message={write.message} />
    </li>
  );
}

export function TemplatesFor({
  connection,
  whenOf,
  number,
}: {
  connection: Connection;
  whenOf: (iso: string | null) => string | null;
  number?: string;
}) {
  const query = useTemplates(connection.id);
  const title = number
    ? t('whatsapp.templates.titleFor', 'Message templates for {number}', { number: ltr(number) })
    : t('whatsapp.templates.title', 'Message templates');
  return (
    <RecordSection
      title={title}
      description={t(
        'whatsapp.templates.descriptionApproved',
        'Templates come from WhatsApp. An approved template can be sent at once, with the category WhatsApp gave it.',
      )}
      data-section="templates"
    >
      <Read query={query}>
        {(rows) => (
          <>
            {/* M15-S5: no approved template is a warning, never a block: the number works, template messages wait */}
            {rows.some((tpl) => tpl.status === 'APPROVED') ? null : (
              <p role="status" data-state="no-approved-templates" className={WARN}>
                {t(
                  'whatsapp.templates.noneApproved',
                  'No approved templates were found for this channel. The number is connected and can receive and answer messages. Messages that need a template, such as reminders, wait until a template is approved in Gallabox.',
                )}
              </p>
            )}
            {rows.length === 0 ? (
              <p data-state="empty" className={QUIET}>
                {t(
                  'whatsapp.templates.empty',
                  'No templates have arrived from WhatsApp yet. They appear after the next sync.',
                )}
              </p>
            ) : (
              <ul aria-label={title}>
                {rows.map((tpl) => (
                  <TemplateRow key={tpl.id} template={tpl} whenOf={whenOf} />
                ))}
              </ul>
            )}
          </>
        )}
      </Read>
    </RecordSection>
  );
}

/* ---- contact time ---- */

const PREFERENCES: Preference[] = ['any', 'morning', 'afternoon', 'evening'];

function DefaultPreference({ value }: { value: Preference }) {
  const write = useWhatsAppWrite(setContactTimeDefault);
  const labelId = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {t('whatsapp.time.default', 'When people with no preference are messaged')}
      </span>
      <div className="w-48 max-w-full">
        <Select
          aria-labelledby={labelId}
          selectedKey={value}
          isDisabled={write.pending}
          onSelectionChange={(key) => {
            if (key === null) return;
            const preference = String(key) as Preference;
            void write.submit({ preference }).then((done) => {
              if (done)
                toast(
                  t('whatsapp.time.saved', 'Default time to message set to {when}', {
                    when: preferenceWord(preference),
                  }),
                );
            });
          }}
        >
          {PREFERENCES.map((p) => (
            <SelectItem key={p} id={p}>
              {preferenceWord(p)}
            </SelectItem>
          ))}
        </Select>
      </div>
      <WriteMessage message={write.message} />
    </div>
  );
}

type Windows = Record<WindowName, { start_minute: number; end_minute: number }>;

const rangeWords = (w: WindowName): string =>
  t('whatsapp.time.range', 'Between {from} and {to}', {
    from: isolate(minuteLabel(BOUNDS[w].min)),
    to: isolate(minuteLabel(BOUNDS[w].max)),
  });

function WindowsForm({
  locationId,
  name,
  zone,
  windows,
}: {
  locationId: string;
  name: string;
  zone: string | null;
  windows: Windows;
}) {
  const [picked, setPicked] = useState<Windows>(() => structuredClone(windows));
  const [problems, setProblems] = useState<Partial<Record<WindowName, string>>>({});
  // a server field `morning` sits on the row of that window (`morning_start`)
  const write = useWhatsAppWrite(setContactTimeWindows(locationId), (field) =>
    (WINDOWS as readonly string[]).includes(field) ? `${field}_start` : null,
  );
  const flagged = (w: WindowName) => Boolean(write.errors.fieldErrors[`${w}_start`]);
  const save = () => {
    const found: Partial<Record<WindowName, string>> = {};
    for (const w of WINDOWS) {
      const check = checkWindowMinutes(w, picked[w].start_minute, picked[w].end_minute);
      if (check === 'too_short') {
        found[w] = t('whatsapp.time.tooShort', 'A window lasts at least one hour. {range}.', {
          range: rangeWords(w),
        });
      } else if (check !== 'ok') {
        found[w] = t('whatsapp.time.outOfBounds', 'Choose times that start before they end. {range}.', {
          range: rangeWords(w),
        });
      }
    }
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    void write.submit(picked).then((done) => {
      if (done) toast(t('whatsapp.time.windowsSaved', '{location}: windows saved', { location: name }));
    });
  };
  const change = (w: WindowName, part: 'start_minute' | 'end_minute', value: string) => {
    setProblems((prev) => ({ ...prev, [w]: undefined }));
    setPicked((prev) => ({ ...prev, [w]: { ...prev[w], [part]: Number(value) } }));
  };
  return (
    <FormErrorsProvider errors={write.errors}>
      <fieldset
        data-location-windows
        className="flex flex-col gap-4 border-b border-[var(--color-line)] py-3 last:border-b-0"
      >
        <legend className="float-start mb-1 w-full font-medium text-[var(--color-ink)]">
          {name}
          {zone ? (
            <span className={`ms-2 font-normal ${QUIET}`}>
              {t('whatsapp.time.zone', 'Times in {zone}', { zone: isolate(zone) })}
            </span>
          ) : null}
        </legend>
        {WINDOWS.map((w) => {
          const error =
            problems[w] ??
            (flagged(w)
              ? t(
                  'whatsapp.time.serverOutOfBounds',
                  'This window is outside the hours allowed for it, or shorter than an hour. {range}.',
                  { range: rangeWords(w) },
                )
              : undefined);
          return (
            <div key={w} className="flex flex-wrap items-end gap-x-4 gap-y-2">
              <span className="w-24 pb-2.5 text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                {windowWord(w)}
              </span>
              <div className="w-44 max-w-full">
                <SelectField
                  name={`${w}_start`}
                  label={t('whatsapp.time.startLabel', '{window} starts', { window: windowWord(w) })}
                  description={rangeWords(w)}
                  value={String(picked[w].start_minute)}
                  options={slots(w, 'start', picked[w].start_minute).map((m) => ({
                    id: String(m),
                    label: minuteLabel(m),
                  }))}
                  onChange={(v) => change(w, 'start_minute', v)}
                  {...(error ? { error } : {})}
                />
              </div>
              <div className="w-44 max-w-full">
                <SelectField
                  name={`${w}_end`}
                  label={t('whatsapp.time.endLabel', '{window} ends', { window: windowWord(w) })}
                  value={String(picked[w].end_minute)}
                  options={slots(w, 'end', picked[w].end_minute).map((m) => ({
                    id: String(m),
                    label: minuteLabel(m),
                  }))}
                  onChange={(v) => change(w, 'end_minute', v)}
                />
              </div>
            </div>
          );
        })}
        <div>
          <Button variant="outline" size="sm" isPending={write.pending} onPress={save}>
            {t('whatsapp.time.save', 'Save windows')}
          </Button>
        </div>
        <WriteMessage message={write.message} />
      </fieldset>
    </FormErrorsProvider>
  );
}

export function ContactTimeSection() {
  const query = useContactTime();
  const places = useLocationsQuery();
  const byId = new Map((places.data ?? []).map((p) => [p.id, p]));
  return (
    <RecordSection
      title={t('whatsapp.time.title', 'When to message')}
      description={t(
        'whatsapp.time.description',
        'Reminders and other messages that can wait are sent in the person’s preferred window. Replies and messages that cannot wait are never delayed.',
      )}
      data-section="contact-time"
    >
      <Read query={query}>
        {(data) => (
          <div className="flex flex-col gap-4">
            <DefaultPreference value={data.default_preference} />
            {places.status === 'error' ? (
              <RecordProblem error={places.error} onRetry={() => void places.refetch()} />
            ) : data.locations.length === 0 ? (
              <p className={QUIET}>{t('whatsapp.time.noLocations', 'There are no Locations yet.')}</p>
            ) : (
              data.locations.map((l) => (
                <WindowsForm
                  key={`${l.location_id}:${JSON.stringify(l.windows)}`}
                  locationId={l.location_id}
                  name={byId.get(l.location_id)?.name ?? t('whatsapp.locations.unknown', 'A Location')}
                  zone={
                    byId.get(l.location_id)?.time_zone ? zoneLabel(byId.get(l.location_id)?.time_zone) : null
                  }
                  windows={l.windows}
                />
              ))
            )}
          </div>
        )}
      </Read>
    </RecordSection>
  );
}
