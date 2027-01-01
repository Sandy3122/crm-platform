// "Send a template" (M4-09; M15-TPL-SEND, owner 2027-01-02, after Gallabox's own screens): a lazy dialog over the thread.
// Step 1, "WhatsApp templates": a search by name and one card per template the API says may be sent, with its name, its
// WhatsApp category and language, and its full body. Step 2, "Send template message": a preview of the body with the
// values filled in as they are typed, and one required input per variable, labelled with the variable's own name
// ({{variable_1}}), each with "Pick from contact". Send refuses an empty variable here, before any request; the server
// refuses it too (one field error per variable). A template our send cannot fill yet (a header file, a button with a
// value) is shown as not supported instead of failing at WhatsApp. A refusal stays in the dialog as words.
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, UserRound } from 'lucide-react';
import { useRef, useState } from 'react';
import { api } from '@/api/client';
import { ApiError, problemMessage } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { ErrorState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { type RecordRead, readRecord } from '@/records/read';
import { t } from '@/records/t';
import { type Template, useTemplates } from './data';
import {
  type ContactField,
  fillBody,
  firstNameOf,
  matchesSearch,
  missingValues,
  prefill,
} from './template-fill';
import { languageName, refusalWords, templateTitle } from './words';

type Body = { template_name: string; language: string; body_values: Record<string, string> };
type Contact = components['schemas']['Contact'];

const keyOf = (r: Template) => `${r.name}\u0000${r.language}`;
const muted = 'text-[length:var(--text-sm)] text-[color:var(--color-muted)]';
/** "UTILITY" as "Utility", and the language by its name: "Utility · English". */
const badgeOf = (r: Template) => {
  const category = (r.meta_category ?? r.category).toLowerCase();
  return `${category.charAt(0).toUpperCase()}${category.slice(1)} · ${languageName(r.language)}`;
};
/** A variable as a person reads it: "variable_1" is "Variable 1". The placeholder itself is the help text under the box. */
const variableLabel = (v: string): string => {
  const words = v.replace(/[_-]+/g, ' ').trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/** Why a template cannot be picked here, in words; null when it can. */
function blockedWords(r: Template, optedOut: boolean): string | null {
  if (r.category === 'marketing' && optedOut)
    return t('inbox.template.blocked', 'Not available: opted out of marketing');
  if (r.unsupported === 'media_header')
    return t('inbox.template.needsFile', 'Needs a header file: not supported here yet');
  if (r.unsupported) return t('inbox.template.unsupported', 'Needs values this screen cannot fill yet');
  return null;
}

/** The Contact's fields that can fill a variable, in the order Gallabox lists them: name, e-mail, phone, then the rest. */
function contactFields(c: Contact | undefined, locationName: string | undefined): ContactField[] {
  const out: ContactField[] = [];
  const add = (key: string, label: string, value: unknown) => {
    const v = typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
    if (typeof v === 'string' && v.trim() !== '') out.push({ key, label, value: v.trim() });
  };
  if (c) {
    add('name', t('inbox.template.field.name', 'Name'), c.name);
    add('first_name', t('inbox.template.field.firstName', 'First name'), firstNameOf(c.name));
    const points = c.contact_points ?? [];
    const first = (kind: 'email' | 'phone') =>
      points.find((p) => p.kind === kind && p.primary) ?? points.find((p) => p.kind === kind);
    add('email', t('inbox.template.field.email', 'E-mail'), first('email')?.value);
    add('phone', t('inbox.template.field.phone', 'Phone'), first('phone')?.display);
  }
  add('location', t('inbox.template.field.location', 'Location'), locationName);
  for (const [k, v] of Object.entries(c?.custom_fields ?? {})) add(`custom.${k}`, k, v);
  return out;
}

export default function TemplateDialog({
  id,
  reason,
  optedOut,
  detached = false,
  contactId = null,
  locationName,
  send,
  onClose,
}: {
  id: string;
  /** why the dialog opened by itself (the window closed), or null when the person pressed the button */
  reason: string | null;
  optedOut: boolean;
  /** the thread has no person any more: a refusal of a closed thread is then said in the detached words */
  detached?: boolean;
  /** the thread's Contact, for "Pick from contact" and the values filled in before typing */
  contactId?: string | null;
  locationName?: string | undefined;
  send: (body: Body) => Promise<{ error: unknown; skipped: boolean }>;
  onClose: () => void;
}) {
  const templates = useTemplates(id, true);
  // the Contact page's own key and read, so an open customer panel's answer is reused
  const contact = useQuery<RecordRead<Contact>>({
    queryKey: ['contacts', contactId],
    enabled: contactId !== null,
    queryFn: () =>
      readRecord('contacts', contactId as string, (cid) =>
        api().GET('/v1/contacts/{id}', { params: { path: { id: cid } } }),
      ),
  });
  const [picked, setPicked] = useState<Template | null>(null);
  const [pending, setPending] = useState(false);

  return (
    <DialogContent
      isOpen
      wide={picked !== null}
      isDismissable={false}
      isKeyboardDismissDisabled={pending}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      {picked ? (
        <SendStep
          template={picked}
          contact={contact.data?.record}
          locationName={locationName}
          detached={detached}
          pending={pending}
          setPending={setPending}
          send={send}
          onBack={() => setPicked(null)}
          onClose={onClose}
        />
      ) : (
        <ListStep
          templates={templates}
          reason={reason}
          optedOut={optedOut}
          onPick={setPicked}
          onClose={onClose}
        />
      )}
    </DialogContent>
  );
}

function ListStep({
  templates,
  reason,
  optedOut,
  onPick,
  onClose,
}: {
  templates: ReturnType<typeof useTemplates>;
  reason: string | null;
  optedOut: boolean;
  onPick: (r: Template) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [hideSamples, setHideSamples] = useState(true);
  const rows = templates.data ?? [];
  const hasSamples = rows.some((r) => r.sample === true);
  const shown = rows.filter((r) => matchesSearch(r.name, query) && !(hideSamples && r.sample === true));
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('inbox.template.title', 'WhatsApp templates')}</DialogTitle>
        <DialogDescription>
          {t(
            'inbox.template.description',
            'Only approved templates that can be sent on this conversation are listed.',
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pt-4">
        {reason ? (
          <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
            {reason}
          </p>
        ) : null}
        <Input
          type="search"
          aria-label={t('inbox.template.search', 'Search by name')}
          placeholder={t('inbox.template.search', 'Search by name')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {hasSamples ? (
          <Checkbox isSelected={hideSamples} onChange={setHideSamples}>
            {t('inbox.template.hideSamples', 'Ignore sample templates')}
          </Checkbox>
        ) : null}
        {templates.isPending ? (
          <div aria-hidden="true" className="flex flex-col gap-2">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : templates.isError ? (
          <ErrorState
            title={t('inbox.template.error', 'Templates could not be loaded.')}
            description={templates.error instanceof ApiError ? problemMessage(templates.error) : undefined}
            onRetry={() => void templates.refetch()}
          />
        ) : shown.length === 0 ? (
          <p className={muted}>
            {rows.length === 0
              ? t('inbox.template.none', 'No templates can be sent on this conversation.')
              : t('inbox.template.noMatch', 'No template matches this name.')}
          </p>
        ) : (
          <ul className="flex flex-col gap-2" aria-label={t('inbox.template.group', 'Templates')}>
            {shown.map((r) => {
              const blocked = blockedWords(r, optedOut);
              return (
                <li key={keyOf(r)}>
                  <button
                    type="button"
                    disabled={blocked !== null}
                    onClick={() => onPick(r)}
                    className="flex w-full flex-col items-start gap-1 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3 text-start outline-none transition-colors duration-[var(--duration-fast)] enabled:hover:border-[color:var(--color-accent)] focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)] disabled:opacity-60"
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="break-words font-semibold">{templateTitle(r.name)}</span>
                      <Badge variant="secondary">{badgeOf(r)}</Badge>
                    </span>
                    {r.body !== undefined ? (
                      <span className={cn(muted, 'whitespace-pre-wrap break-words')} dir="auto">
                        {r.body}
                      </span>
                    ) : null}
                    {blocked ? <span className={muted}>{blocked}</span> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose}>
          {t('inbox.template.close', 'Close')}
        </Button>
      </DialogFooter>
    </>
  );
}

function SendStep({
  template,
  contact,
  locationName,
  detached,
  pending,
  setPending,
  send,
  onBack,
  onClose,
}: {
  template: Template;
  contact: Contact | undefined;
  locationName: string | undefined;
  detached: boolean;
  pending: boolean;
  setPending: (v: boolean) => void;
  send: (body: Body) => Promise<{ error: unknown; skipped: boolean }>;
  onBack: () => void;
  onClose: () => void;
}) {
  const variables = template.variables ?? [];
  const body = template.body ?? '';
  const [values, setValues] = useState<Record<string, string>>(() =>
    prefill(variables, body, { name: contact?.name }),
  );
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [tried, setTried] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const fields = contactFields(contact, locationName);
  const missing = missingValues(variables, values);
  const set = (v: string, value: string) => setValues((cur) => ({ ...cur, [v]: value }));

  const submit = async () => {
    if (pending) return;
    setMessage(null);
    if (missing.length > 0) {
      // refused here, before any request: each empty variable shows its error and the first one takes the focus
      setTried(true);
      inputs.current.get(missing[0] as string)?.focus();
      return;
    }
    setPending(true);
    try {
      const out = await send({
        template_name: template.name,
        language: template.language,
        body_values: Object.fromEntries(variables.map((v) => [v, (values[v] ?? '').trim()])),
      });
      if (out.skipped) return;
      if (out.error) {
        const serverMissing =
          out.error instanceof ApiError &&
          out.error.fieldErrors.some((f) => f.field.startsWith('body_values.') && f.code === 'required');
        // the server knows variables this screen did not (the template changed since the list was read)
        setMessage(
          serverMissing
            ? t(
                'inbox.template.changed',
                'This template changed on WhatsApp. Close this window, open the templates again and fill in every variable.',
              )
            : refusalWords(out.error, { detached }),
        );
        return;
      }
      toast(t('inbox.template.queued', 'Template queued to send'));
      onClose();
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('inbox.template.back', 'Back to templates')}
            onPress={onBack}
            isDisabled={pending}
          >
            <Icon icon={ArrowLeft} name="ArrowLeft" className="size-4 rtl:-scale-x-100" />
          </Button>
          <DialogTitle>{t('inbox.template.sendTitle', 'Send template message')}</DialogTitle>
        </div>
      </DialogHeader>
      <div className="grid gap-6 px-6 pt-4 md:grid-cols-2">
        <section aria-label={t('inbox.template.preview', 'Preview')} className="flex min-w-0 flex-col gap-3">
          <p className="flex flex-wrap items-center gap-2">
            <span className="break-words font-semibold">{templateTitle(template.name)}</span>
            <Badge variant="success">{t('inbox.template.active', 'Active')}</Badge>
            <span className={muted}>{badgeOf(template)}</span>
          </p>
          <div className="rounded-[var(--radius-panel)] bg-[var(--color-canvas)] p-4">
            <p
              dir="auto"
              className="max-w-[90%] whitespace-pre-wrap break-words rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--color-success)_30%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-success)_10%,var(--color-surface))] px-3 py-2 text-[length:var(--text-base)] text-[color:var(--color-ink)]"
            >
              {template.body !== undefined
                ? fillBody(body, values)
                : t(
                    'inbox.template.notRead',
                    'The text of this template has not been read from WhatsApp yet.',
                  )}
            </p>
          </div>
        </section>
        <section
          aria-label={t('inbox.template.variables', 'Variables')}
          className="flex min-w-0 flex-col gap-4"
        >
          <FormErrorSummary message={message} />
          <h3 className="text-[length:var(--text-sm)] font-semibold">
            {t('inbox.template.variables', 'Variables')}
          </h3>
          {variables.length === 0 ? (
            <p className={muted}>
              {template.body !== undefined
                ? t('inbox.template.noVariables', 'This template has no variables. It is sent as it is.')
                : t(
                    'inbox.template.notReadHow',
                    'It is sent without values. If it has variables, WhatsApp refuses it: send it after the next template sync.',
                  )}
            </p>
          ) : (
            variables.map((v) => {
              const invalid = missing.includes(v) && (tried || touched.has(v));
              return (
                <div key={v} className="flex flex-col gap-1">
                  <Field
                    label={variableLabel(v)}
                    description={t('inbox.template.placeholder', 'Fills {name} in the message.', {
                      name: `{{${v}}}`,
                    })}
                    isRequired
                    isInvalid={invalid}
                    errorMessage={t('inbox.template.required', 'Enter a value for {name}.', {
                      name: variableLabel(v),
                    })}
                    value={values[v] ?? ''}
                    onChange={(value) => set(v, value)}
                    onBlur={() => setTouched((cur) => new Set(cur).add(v))}
                    isDisabled={pending}
                  >
                    <Input
                      ref={(el) => {
                        if (el) inputs.current.set(v, el);
                        else inputs.current.delete(v);
                      }}
                    />
                  </Field>
                  {fields.length > 0 ? (
                    <DropdownMenu>
                      <Button variant="ghost" size="sm" className="self-start" isDisabled={pending}>
                        <Icon icon={UserRound} name="UserRound" className="size-4" />
                        {t('inbox.template.pick', 'Fill from profile')}
                      </Button>
                      <DropdownMenuContent
                        aria-label={t('inbox.template.pickFor', 'Profile field for {name}', {
                          name: variableLabel(v),
                        })}
                        onAction={(key) => {
                          const f = fields.find((x) => x.key === key);
                          if (f) set(v, f.value);
                        }}
                      >
                        {fields.map((f) => (
                          <DropdownMenuItem key={f.key} id={f.key} textValue={f.label}>
                            <span className="flex min-w-0 flex-col">
                              <span>{f.label}</span>
                              <span className="truncate text-[length:var(--text-xs)] opacity-80">
                                {f.value}
                              </span>
                            </span>
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              );
            })
          )}
        </section>
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={pending}>
          {t('form.cancel', 'Cancel')}
        </Button>
        <Button isDisabled={pending} onPress={() => void submit()}>
          {pending ? <Spinner decorative size="sm" tone="current" /> : null}
          {t('inbox.template.send', 'Send')}
        </Button>
      </DialogFooter>
    </>
  );
}
