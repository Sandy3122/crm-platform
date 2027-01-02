// "Send a template" (M4-09; M15-TPL-SEND, owner 2027-01-02, after Gallabox's own screens): a lazy dialog over the thread.
// Step 1, "WhatsApp templates": a search by name and one card per template the API says may be sent, with its name, its
// WhatsApp category and language, and its full body. Step 2, "Send template message": a preview of the body with the
// values filled in as they are typed, and one required input per variable, labelled with the variable's own name
// ({{variable_1}}), each with "Pick from contact". Send refuses an empty variable here, before any request; the server
// refuses it too (one field error per variable). A template with a photo, video or document header gets a Media tab (the
// file) and one with a link button that ends in a variable gets an Advanced tab (the text); a template our send cannot fill
// (a header variable, another kind of button value, a carousel) is shown as not supported instead of failing at WhatsApp.
// A refusal stays in the dialog as words.
import { i18n } from '@lingui/core';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, CircleAlert, UserRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import { ApiError, apiErrorFrom, problemMessage } from '@/api/errors';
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
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { type RecordRead, readRecord } from '@/records/read';
import { t } from '@/records/t';
import { type Template, useTemplates } from './data';
import { uploadAttachment } from './notes-data';
import AdvancedTab from './template-advanced-tab';
import {
  type ContactField,
  fillBody,
  firstNameOf,
  type HeaderKind,
  headerFileProblem,
  headerKindOf,
  matchesSearch,
  missingLinks,
  missingValues,
  prefill,
} from './template-fill';
import MediaTab, { HeaderPreview } from './template-media-tab';
import { fileWords, languageName, refusalWords, templateTitle } from './words';

type Body = {
  template_name: string;
  language: string;
  body_values: Record<string, string>;
  /** the header file, uploaded first (an image, video or document header) */
  attachment_id?: string;
  /** what ends each link button's address, by the button's position */
  button_values?: { index: number; text: string }[];
};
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
    return t('inbox.template.needsFile', 'Needs a header file: available after the next template sync');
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
          conversationId={id}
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

type TabKey = 'body' | 'media' | 'advanced';

function SendStep({
  template,
  conversationId,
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
  conversationId: string;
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
  const headerKind: HeaderKind | null = headerKindOf(template);
  const linkButtons = template.url_buttons ?? [];
  const [values, setValues] = useState<Record<string, string>>(() =>
    prefill(variables, body, { name: contact?.name }),
  );
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [tried, setTried] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>('body');
  const [file, setFile] = useState<File | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [links, setLinks] = useState<Record<number, string>>({});
  const [linksTouched, setLinksTouched] = useState<ReadonlySet<number>>(new Set());
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const linkInputs = useRef(new Map<number, HTMLInputElement>());
  const chooseRef = useRef<HTMLButtonElement>(null);
  // the upload is kept for the file it was made for, so a refused send that is sent again uploads nothing twice
  const uploaded = useRef<{ file: File; id: string } | null>(null);
  // set when Send moves to another tab: the first thing to fix takes the focus once that tab has drawn
  const focusAfter = useRef<(() => void) | null>(null);
  useEffect(() => {
    const go = focusAfter.current;
    focusAfter.current = null;
    go?.();
  });
  const fields = contactFields(contact, locationName);
  const missing = missingValues(variables, values);
  const missingLink = missingLinks(linkButtons, links);
  const set = (v: string, value: string) => setValues((cur) => ({ ...cur, [v]: value }));
  const tabs: TabKey[] = [
    'body',
    ...(headerKind ? (['media'] as const) : []),
    ...(linkButtons.length > 0 ? (['advanced'] as const) : []),
  ];
  const needsAttention: Record<TabKey, boolean> = {
    body: tried && missing.length > 0,
    media: headerKind !== null && (fileProblem !== null || (tried && file === null)),
    advanced: tried && missingLink.length > 0,
  };
  const locale = i18n.locale || undefined;

  const chooseFile = (chosen: File | null) => {
    setMessage(null);
    uploaded.current = null;
    if (chosen === null || headerKind === null) {
      setFile(null);
      setFileProblem(null);
      return;
    }
    const problem = headerFileProblem(headerKind, chosen);
    if (problem) {
      setFileProblem(
        problem === 'wrong_type'
          ? t(
              'inbox.template.media.wrongType',
              'This file does not fit the header. Choose a photo (JPEG, PNG), a video (MP4, 3GPP) or a PDF, as the template asks.',
            )
          : fileWords(problem),
      );
      return;
    }
    setFile(chosen);
    setFileProblem(null);
  };

  const submit = async () => {
    if (pending) return;
    setMessage(null);
    // refused here, before any request: the first thing still to fix takes the focus, on its own tab
    const problem: { tab: TabKey; focus: () => void } | null =
      missing.length > 0
        ? { tab: 'body', focus: () => inputs.current.get(missing[0] as string)?.focus() }
        : headerKind !== null && file === null
          ? { tab: 'media', focus: () => chooseRef.current?.focus() }
          : missingLink.length > 0
            ? { tab: 'advanced', focus: () => linkInputs.current.get(missingLink[0] as number)?.focus() }
            : null;
    if (problem) {
      setTried(true);
      if (headerKind !== null && file === null && fileProblem === null)
        setFileProblem(t('inbox.template.media.required', 'Choose the file for the header.'));
      setTab(problem.tab);
      focusAfter.current = problem.focus;
      return;
    }
    setPending(true);
    try {
      let attachmentId: string | undefined;
      if (headerKind !== null && file !== null) {
        let up = uploaded.current;
        if (!up || up.file !== file) {
          const r = await uploadAttachment(conversationId, file);
          if (!r.response.ok) {
            setTab('media');
            setFileProblem(refusalWords(await apiErrorFrom(r.response, r.error), { detached }));
            return;
          }
          up = { file, id: (r.data as { id: string }).id };
          uploaded.current = up;
        }
        attachmentId = up.id;
      }
      const out = await send({
        template_name: template.name,
        language: template.language,
        body_values: Object.fromEntries(variables.map((v) => [v, (values[v] ?? '').trim()])),
        ...(attachmentId ? { attachment_id: attachmentId } : {}),
        ...(linkButtons.length > 0
          ? {
              button_values: linkButtons.map((b) => ({
                index: b.index,
                text: (links[b.index] ?? '').trim(),
              })),
            }
          : {}),
      });
      if (out.skipped) return;
      if (out.error) {
        const serverMissing =
          out.error instanceof ApiError &&
          out.error.fieldErrors.some(
            (f) =>
              (f.field.startsWith('body_values.') || f.field.startsWith('button_values.')) &&
              f.code === 'required',
          );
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

  const bodyPanel = (
    <div className="flex flex-col gap-4">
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
                          <span className="truncate text-[length:var(--text-xs)] opacity-80">{f.value}</span>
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
    </div>
  );
  const mediaPanel =
    headerKind !== null ? (
      <MediaTab
        kind={headerKind}
        file={file}
        problem={fileProblem}
        disabled={pending}
        locale={locale}
        onFile={chooseFile}
        chooseRef={chooseRef}
      />
    ) : null;
  const advancedPanel =
    linkButtons.length > 0 ? (
      <AdvancedTab
        buttons={linkButtons}
        values={links}
        invalid={new Set(missingLink.filter((i) => tried || linksTouched.has(i)))}
        disabled={pending}
        onChange={(index, text) => setLinks((cur) => ({ ...cur, [index]: text }))}
        onBlur={(index) => setLinksTouched((cur) => new Set(cur).add(index))}
        inputRef={(index) => (el) => {
          if (el) linkInputs.current.set(index, el);
          else linkInputs.current.delete(index);
        }}
      />
    ) : null;
  const tabName: Record<TabKey, string> = {
    body: t('inbox.template.tab.body', 'Body'),
    media: t('inbox.template.tab.media', 'Media'),
    advanced: t('inbox.template.tab.advanced', 'Advanced'),
  };
  const panels: Record<TabKey, React.ReactNode> = {
    body: bodyPanel,
    media: mediaPanel,
    advanced: advancedPanel,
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
          <div className="flex flex-col gap-2 rounded-[var(--radius-panel)] bg-[var(--color-canvas)] p-4">
            {headerKind !== null ? <HeaderPreview kind={headerKind} file={file} /> : null}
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
          aria-label={t('inbox.template.details', 'Template details')}
          className="flex min-w-0 flex-col gap-4"
        >
          <FormErrorSummary message={message} />
          {tabs.length === 1 ? (
            bodyPanel
          ) : (
            <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(key as TabKey)} isDisabled={pending}>
              <TabList aria-label={t('inbox.template.details', 'Template details')}>
                {tabs.map((k) => (
                  <Tab key={k} id={k} className="flex items-center gap-1.5">
                    {tabName[k]}
                    {needsAttention[k] ? (
                      <>
                        <Icon
                          icon={CircleAlert}
                          name="CircleAlert"
                          className="size-3.5 text-[color:var(--color-danger)]"
                        />
                        <span className="sr-only">
                          {t('inbox.template.tab.attention', 'needs attention')}
                        </span>
                      </>
                    ) : null}
                  </Tab>
                ))}
              </TabList>
              {tabs.map((k) => (
                <TabPanel key={k} id={k}>
                  {panels[k]}
                </TabPanel>
              ))}
            </Tabs>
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
