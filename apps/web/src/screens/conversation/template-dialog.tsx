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
  headerFileWarns,
  headerKindOf,
  LINK_ENDING_MAX,
  linkEnding,
  matchesSearch,
  missingValues,
  prefill,
} from './template-fill';
import MediaTab, { HeaderPreview, wrongTypeWords } from './template-media-tab';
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
    return t(
      'inbox.template.needsFileAfterSync',
      'Needs a header file: available after the next template sync',
    );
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

type TabKey = 'body' | 'media' | 'links';

const linkInvalidWords = () =>
  t('inbox.template.link.invalid', 'This text cannot be used in this address. Change it.');

const changedWords = () =>
  t(
    'inbox.template.changed',
    'This template changed on WhatsApp. Close this window, open the templates again and fill in every variable.',
  );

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
  const [fileProblem, setFileProblem] = useState<{ text: string; live: boolean } | null>(null);
  const [links, setLinks] = useState<Record<number, string>>({});
  // what the server refused about a link button's text, by button (cleared when that text changes)
  const [linkRefused, setLinkRefused] = useState<Record<number, string>>({});
  const [phase, setPhase] = useState<'idle' | 'uploading' | 'sending'>('idle');
  const [focusTick, setFocusTick] = useState(0);
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const linkInputs = useRef(new Map<number, HTMLInputElement>());
  const chooseRef = useRef<HTMLButtonElement>(null);
  // the upload is kept for the file it was made for, so a refused send that is sent again uploads nothing twice
  const uploaded = useRef<{ file: File; id: string } | null>(null);
  // set when Send moves to another tab: the first thing to fix takes the focus once that tab has drawn. `focusTick` makes every
  // press a real change, so the effect runs each time; any edit cancels a focus that has not happened yet.
  const focusAfter = useRef<(() => void) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the tick and the tab are the triggers; the move itself is a ref
  useEffect(() => {
    const go = focusAfter.current;
    focusAfter.current = null;
    go?.();
  }, [focusTick, tab]);
  const moveFocus = (to: TabKey, focus: () => void) => {
    setTab(to);
    focusAfter.current = focus;
    setFocusTick((n) => n + 1);
  };
  const fields = contactFields(contact, locationName);
  const missing = missingValues(variables, values);
  const linkText = (index: number) => (links[index] ?? '').trim();
  // a link button is wrong when its text is empty or, encoded, longer than the API takes
  const linkWrong = (index: number) =>
    linkText(index) === '' || linkEnding(linkText(index)).length > LINK_ENDING_MAX;
  const badLinks = linkButtons.filter((b) => linkWrong(b.index));
  /** the words for each link button that needs attention now: a refusal of the server, or one found after Send was pressed */
  const linkProblems = new Map<number, string>();
  for (const b of linkButtons) {
    const words =
      linkRefused[b.index] ??
      (tried && linkWrong(b.index)
        ? linkText(b.index) === ''
          ? t('inbox.template.link.required', 'Enter the text that ends the address.')
          : linkInvalidWords()
        : undefined);
    if (words !== undefined) linkProblems.set(b.index, words);
  }
  const set = (v: string, value: string) => {
    focusAfter.current = null;
    setValues((cur) => ({ ...cur, [v]: value }));
  };
  const tabs: TabKey[] = [
    'body',
    ...(headerKind ? (['media'] as const) : []),
    ...(linkButtons.length > 0 ? (['links'] as const) : []),
  ];
  const needsAttention: Record<TabKey, boolean> = {
    body: tried && missing.length > 0,
    media: headerKind !== null && (fileProblem !== null || (tried && file === null)),
    links: linkProblems.size > 0,
  };
  const locale = i18n.locale || undefined;
  const warning =
    headerKind !== null && file !== null && headerFileWarns(headerKind, file)
      ? t('inbox.template.media.notPdf', 'A PDF is safest. WhatsApp may refuse another type.')
      : null;
  const requiredFile = t('inbox.template.media.required', 'Choose the file for the header.');

  const chooseFile = (chosen: File | null) => {
    focusAfter.current = null;
    setMessage(null);
    if (chosen === null || headerKind === null) {
      uploaded.current = null;
      setFile(null);
      setFileProblem(null);
      return;
    }
    const problem = headerFileProblem(headerKind, chosen);
    if (problem) {
      // a refused replacement leaves the file that was chosen before where it was, and says so
      const reason = problem === 'wrong_type' ? wrongTypeWords(headerKind) : fileWords(problem);
      setFileProblem({
        text: file
          ? `${reason} ${t('inbox.template.media.kept', '{name} is kept.', { name: file.name })}`
          : reason,
        live: true,
      });
      return;
    }
    uploaded.current = null;
    setFile(chosen);
    setFileProblem(null);
  };

  /** A refusal the server made about the header file, on the Media tab, in the words of its code. */
  const refuseFile = (code: string, error: unknown) => {
    const text =
      code === 'header_type' && headerKind !== null
        ? wrongTypeWords(headerKind)
        : code === 'required'
          ? requiredFile
          : code === 'not_needed'
            ? changedWords()
            : refusalWords(error, { detached });
    setFileProblem({ text, live: false });
    moveFocus('media', () => chooseRef.current?.focus());
  };

  const submit = async () => {
    if (pending) return;
    setMessage(null);
    // refused here, before any request: the first thing still to fix takes the focus, on its own tab
    const firstLink = badLinks[0];
    if (missing.length > 0 || (headerKind !== null && file === null) || firstLink !== undefined) {
      setTried(true);
      if (missing.length > 0) {
        moveFocus('body', () => inputs.current.get(missing[0] as string)?.focus());
      } else if (headerKind !== null && file === null) {
        if (fileProblem === null) setFileProblem({ text: requiredFile, live: false });
        moveFocus('media', () => chooseRef.current?.focus());
      } else if (firstLink !== undefined) {
        moveFocus('links', () => linkInputs.current.get(firstLink.index)?.focus());
      }
      return;
    }
    setPending(true);
    try {
      let attachmentId: string | undefined;
      if (headerKind !== null && file !== null) {
        let up = uploaded.current;
        if (!up || up.file !== file) {
          setPhase('uploading');
          const r = await uploadAttachment(conversationId, file);
          if (!r.response.ok) {
            const error = await apiErrorFrom(r.response, r.error);
            setFileProblem({ text: refusalWords(error, { detached }), live: false });
            moveFocus('media', () => chooseRef.current?.focus());
            return;
          }
          up = { file, id: (r.data as { id: string }).id };
          uploaded.current = up;
        }
        attachmentId = up.id;
      }
      setPhase('sending');
      const out = await send({
        template_name: template.name,
        language: template.language,
        body_values: Object.fromEntries(variables.map((v) => [v, (values[v] ?? '').trim()])),
        ...(attachmentId ? { attachment_id: attachmentId } : {}),
        ...(linkButtons.length > 0
          ? {
              button_values: linkButtons.map((b) => ({
                index: b.index,
                text: linkEnding(linkText(b.index)),
              })),
            }
          : {}),
      });
      if (out.skipped) return;
      if (out.error) {
        const fieldErrors = out.error instanceof ApiError ? out.error.fieldErrors : [];
        const forFile = fieldErrors.find((f) => f.field === 'attachment_id');
        const forLinks = fieldErrors.filter((f) => /^button_values\.\d+$/.test(f.field));
        if (forFile) return refuseFile(forFile.code, out.error);
        const firstRefused = forLinks[0];
        if (firstRefused) {
          // on the link tab, the field marked and focused; never the "template changed" words
          const refused: Record<number, string> = {};
          for (const f of forLinks)
            refused[Number(f.field.split('.')[1])] =
              f.code === 'invalid'
                ? linkInvalidWords()
                : t('inbox.template.link.required', 'Enter the text that ends the address.');
          setLinkRefused(refused);
          moveFocus('links', () => linkInputs.current.get(Number(firstRefused.field.split('.')[1]))?.focus());
          return;
        }
        // the server knows variables this screen did not (the template changed since the list was read)
        setMessage(
          fieldErrors.some((f) => f.field.startsWith('body_values.') && f.code === 'required')
            ? changedWords()
            : refusalWords(out.error, { detached }),
        );
        return;
      }
      toast(t('inbox.template.queued', 'Template queued to send'));
      onClose();
    } finally {
      setPhase('idle');
      setPending(false);
    }
  };

  const bodyPanel = (
    <div className="flex flex-col gap-4">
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
        warning={warning}
        status={
          phase === 'uploading' && file
            ? t('inbox.template.media.uploading', 'Uploading {name}…', { name: file.name })
            : phase === 'sending'
              ? t('inbox.template.sending', 'Sending…')
              : null
        }
        disabled={pending}
        locale={locale}
        onFile={chooseFile}
        chooseRef={chooseRef}
      />
    ) : null;
  const linksPanel =
    linkButtons.length > 0 ? (
      <AdvancedTab
        buttons={linkButtons}
        values={links}
        problems={linkProblems}
        disabled={pending}
        onChange={(index, text) => {
          focusAfter.current = null;
          setLinkRefused((cur) => {
            if (cur[index] === undefined) return cur;
            const { [index]: _gone, ...rest } = cur;
            return rest;
          });
          setLinks((cur) => ({ ...cur, [index]: text }));
        }}
        inputRef={(index) => (el) => {
          if (el) linkInputs.current.set(index, el);
          else linkInputs.current.delete(index);
        }}
      />
    ) : null;
  const tabName: Record<TabKey, string> = {
    body: t('inbox.template.tab.body', 'Body'),
    media: t('inbox.template.tab.media', 'Media'),
    links: t('inbox.template.tab.links', 'Link buttons'),
  };
  const panels: Record<TabKey, React.ReactNode> = {
    body: bodyPanel,
    media: mediaPanel,
    links: linksPanel,
  };
  const heading = 'text-[length:var(--text-sm)] font-semibold';
  const sendLabel =
    phase === 'uploading'
      ? t('inbox.template.uploading', 'Uploading…')
      : pending
        ? t('inbox.template.sending', 'Sending…')
        : t('inbox.template.send', 'Send');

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
            <div className="max-w-[90%] overflow-hidden rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--color-success)_30%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-success)_10%,var(--color-surface))]">
              {headerKind !== null ? <HeaderPreview kind={headerKind} file={file} /> : null}
              <p
                dir="auto"
                className="whitespace-pre-wrap break-words px-3 py-2 text-[length:var(--text-base)] text-[color:var(--color-ink)]"
              >
                {template.body !== undefined
                  ? fillBody(body, values)
                  : t(
                      'inbox.template.notRead',
                      'The text of this template has not been read from WhatsApp yet.',
                    )}
              </p>
            </div>
          </div>
        </section>
        <section
          aria-label={t('inbox.template.details', 'Template details')}
          className="flex min-w-0 flex-col gap-4"
        >
          <FormErrorSummary message={message} />
          {tabs.length === 1 ? (
            <>
              <h3 className={heading}>{t('inbox.template.variables', 'Variables')}</h3>
              {bodyPanel}
            </>
          ) : (
            <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(key as TabKey)} isDisabled={pending}>
              <TabList
                aria-label={t('inbox.template.details', 'Template details')}
                className="w-fit max-w-full overflow-x-auto"
              >
                {tabs.map((k) => (
                  <Tab key={k} id={k} className="flex items-center gap-1.5 whitespace-nowrap">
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
                <TabPanel key={k} id={k} className="flex flex-col gap-4 pt-4 [min-block-size:16rem]">
                  <h3 className={heading}>{tabName[k]}</h3>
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
          {sendLabel}
        </Button>
      </DialogFooter>
    </>
  );
}
