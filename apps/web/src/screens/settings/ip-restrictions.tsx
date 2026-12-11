// Settings > Account > IP restrictions (M9-09). API: GET/POST /v1/security/ip-allowlist, DELETE .../{id}; needs
// `security.manage` (a refusal shows the not-permitted state, and the form is not drawn). An empty list means every
// address may sign in; the first range added turns the restriction on for the whole tenant.
// - Two reasons to ask first (the one ConfirmDialog, red main button; Cancel and Escape send nothing):
//   1. The caller: the server owns this rule. A write that would leave the caller's own address outside a list that
//      still has ranges answers 409 `ip_lockout` and stores nothing; the screen then asks and sends the same write
//      again with `acknowledge_lockout`.
//   2. Other staff (owner decision, 2026-12-11): adding the first range turns the restriction on for everyone, and
//      removing a range from a list that keeps others cuts off the people it covered. The screen knows the list, so
//      it asks BEFORE sending. Removing the last range, or adding to a list that already has ranges, only loosens
//      or adds and never asks for this reason. The text speaks of other staff only, in general terms.
//   The two questions run in sequence. Confirming the `others` question sends the write WITHOUT `acknowledge_lockout`,
//   so the server's own check (it knows the caller's exact address) still runs. If it answers 409 `ip_lockout`, the
//   dialog turns into the precise `caller` question, and only confirming that sends the write acknowledged. If the
//   server accepts, the change is applied and nothing more is asked.
//   The screen does not work out CIDR maths itself, so IPv4, IPv6 and the server's own rules cannot disagree with it.
// - The caller's address (`caller_ip`) is shown on the screen only; it is never kept in storage, a URL or a title.
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { FormErrorSummary, FormErrorsProvider, FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { firstInvalid } from '@/records/form-sheet';
import { RecordList } from '@/records/record-states';
import { num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { SettingsPage } from './frame';

type Entry = components['schemas']['IpAllowlistEntry'];

const RESOURCE = 'ip-allowlist';
const LABEL_MAX = 100;
/** the server's limit on ranges per workspace (`too_many_entries`) */
const MAX_ENTRIES = 100;

interface AddBody {
  cidr: string;
  label?: string;
}

/**
 * What the question is about, kept until the person answers it. `why`: `caller` (the server said the caller's own
 * address would be outside the list) or `others` (the change could cut off other staff).
 */
type Ask = { why: 'caller' | 'others' } & ({ kind: 'add'; body: AddBody } | { kind: 'remove'; entry: Entry });

const isLockout = (error: ApiError): boolean => error.status === 409 && error.code === 'ip_lockout';

/** Words for this screen's field codes (the shared words say "person" for `duplicate`). */
export function ipFieldWords(field: string, code: string): string | null {
  if (code === 'host_bits_set') {
    return t(
      'settings.ip.error.hostBits',
      'This address has more detail than the range allows. Use the first address of the range, for example 192.0.2.0/24 instead of 192.0.2.5/24.',
    );
  }
  if (code === 'duplicate') return t('settings.ip.error.duplicate', 'This range is already in the list.');
  if (code === 'too_many_entries') {
    return t(
      'settings.ip.error.tooMany',
      'The list is full ({max} ranges). Remove one before adding another.',
      {
        max: num(MAX_ENTRIES),
      },
    );
  }
  if (code === 'invalid' && field === 'cidr') {
    return t('settings.ip.error.invalid', 'Enter an address range such as 192.0.2.0/24 or 2001:db8::/32.');
  }
  if (code === 'invalid' && field === 'label') {
    return t('settings.ip.error.label', 'Enter a label, or leave it empty.');
  }
  return null;
}

const place = (field: string): string | null => (field === 'cidr' || field === 'label' ? field : null);

const remove = (id: string, acknowledge: boolean, key: string) =>
  api().DELETE('/v1/security/ip-allowlist/{id}', {
    params: {
      path: { id },
      query: acknowledge ? { acknowledge_lockout: 'true' } : {},
      header: { 'Idempotency-Key': key },
    },
  });

export function Component() {
  const query = useQuery({
    queryKey: [RESOURCE],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/security/ip-allowlist')),
  });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [asking, setAsking] = useState<Ask | null>(null);
  const [open, setOpen] = useState(false);
  const entries = query.data?.data ?? [];

  const ask = (what: Ask) => {
    setAsking(what);
    setOpen(true);
  };

  return (
    <SettingsPage
      title={t('settings.ip.title', 'IP restrictions')}
      description={t(
        'settings.ip.description',
        'Limit access to the CRM to the address ranges you list. With no ranges, every address is allowed.',
      )}
      headingRef={headingRef}
      {...(query.status === 'success' ? { count: entries.length } : {})}
    >
      <RecordList query={query} isEmpty={false} empty={null} padded={false}>
        {query.data ? (
          <Body
            entries={entries}
            callerIp={query.data.caller_ip}
            asking={asking}
            open={open}
            onAsk={ask}
            onCloseAsk={() => setOpen(false)}
            onRemoved={() => headingRef.current?.focus()}
          />
        ) : null}
      </RecordList>
    </SettingsPage>
  );
}

function Body({
  entries,
  callerIp,
  asking,
  open,
  onAsk,
  onCloseAsk,
  onRemoved,
}: {
  entries: Entry[];
  callerIp: string;
  asking: Ask | null;
  open: boolean;
  onAsk: (what: Ask) => void;
  onCloseAsk: () => void;
  onRemoved: () => void;
}) {
  const [cidr, setCidr] = useState('');
  const [label, setLabel] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);

  const clearForm = () => {
    setCidr('');
    setLabel('');
  };

  const add = useWrite<AddBody, Entry>({
    resource: RESOURCE,
    precondition: 'none',
    place,
    fieldWords: ipFieldWords,
    // the safety net: the list on screen was stale and this add would leave the caller outside
    answers: (error, body) => {
      if (!isLockout(error)) return false;
      onAsk({ kind: 'add', body, why: 'caller' });
      return true;
    },
    send: (body, h) =>
      api().POST('/v1/security/ip-allowlist', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });

  // the write after the person answered a question. `others` (told what it costs other staff): sent WITHOUT the
  // acknowledgement, so the server decides whether the caller is out too; a 409 `ip_lockout` turns the dialog into the
  // `caller` question. `caller` (the server said so): only now sent with `acknowledge_lockout`.
  const acknowledged = useWrite<Ask, unknown>({
    resource: RESOURCE,
    precondition: 'none',
    place: () => null,
    fieldWords: ipFieldWords,
    answers: (error, what) => {
      if (what.why !== 'others' || !isLockout(error)) return false;
      onAsk({ ...what, why: 'caller' });
      return true;
    },
    send: (what, h) => {
      const ack = what.why === 'caller';
      return what.kind === 'add'
        ? api().POST('/v1/security/ip-allowlist', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: ack ? { ...what.body, acknowledge_lockout: true } : what.body,
          })
        : remove(what.entry.id, ack, h.idempotencyKey);
    },
  });

  // after a refusal: the first field to fix, else the message
  useEffect(() => {
    if (add.failures === 0) return;
    (firstInvalid(formRef.current) ?? alertRef.current)?.focus();
  }, [add.failures]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const range = cidr.trim();
    if (range === '') {
      add.errors.applyProblem(
        { errors: { cidr: [t('settings.ip.error.required', 'Enter an address range.')] } },
        400,
      );
      requestAnimationFrame(() => firstInvalid(formRef.current)?.focus());
      return;
    }
    if (label.trim().length > LABEL_MAX) {
      add.errors.applyProblem(
        {
          errors: {
            label: [
              t('settings.ip.error.labelLong', 'Use {max} characters or fewer.', { max: String(LABEL_MAX) }),
            ],
          },
        },
        400,
      );
      requestAnimationFrame(() => firstInvalid(formRef.current)?.focus());
      return;
    }
    const body: AddBody = { cidr: range, ...(label.trim() ? { label: label.trim() } : {}) };
    if (entries.length === 0) {
      // the first range turns the restriction on for everyone: ask before anything is sent
      add.errors.clear();
      // one frame later: opened inside the Enter key's own event, the dialog loses its initial focus on Cancel
      requestAnimationFrame(() => onAsk({ kind: 'add', body, why: 'others' }));
      return;
    }
    const done = await add.submit(body);
    if (done) {
      clearForm();
      toast(t('settings.ip.added', 'Range added'));
    }
  };

  const confirmAsk = async () => {
    if (!asking) return;
    const done = await acknowledged.submit(asking);
    if (done === null) return;
    onCloseAsk();
    if (asking.kind === 'add') {
      clearForm();
      toast(t('settings.ip.added', 'Range added'));
    } else {
      toast(t('settings.ip.removed', 'Range removed'));
      onRemoved();
    }
  };

  const adding = asking?.kind === 'add';
  const others = asking?.why === 'others';
  const cidrOf = asking ? (asking.kind === 'add' ? asking.body.cidr : asking.entry.cidr) : '';

  return (
    <div className="flex flex-col gap-6">
      <FormErrorsProvider errors={add.errors}>
        <form
          ref={formRef}
          noValidate
          onSubmit={(event) => void submit(event)}
          className="flex max-w-3xl flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
        >
          <h2 className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
            {t('settings.ip.add.heading', 'Add an address range')}
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              name="cidr"
              label={t('settings.ip.cidr', 'Address range')}
              description={t('settings.ip.cidr.help', 'For example 192.0.2.0/24, or 2001:db8::/32.')}
              value={cidr}
              onChange={setCidr}
              validationBehavior="aria"
            >
              <Input autoComplete="off" autoCapitalize="none" spellCheck={false} dir="ltr" />
            </FormField>
            <FormField
              name="label"
              label={t('settings.ip.label', 'Label')}
              description={t(
                'settings.ip.label.help',
                'Optional. Say where this range is, for example Head office.',
              )}
              value={label}
              onChange={setLabel}
              validationBehavior="aria"
            >
              <Input autoComplete="off" />
            </FormField>
          </div>
          <FormErrorSummary ref={alertRef} message={add.message} />
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'settings.ip.caller',
              'Your address right now is {address}. Keep a range that includes it, or you will be locked out.',
              { address: callerIp },
            )}
          </p>
          <div>
            <Button type="submit" isPending={add.pending}>
              {add.pending ? t('settings.ip.adding', 'Adding…') : t('settings.ip.add', 'Add address range')}
            </Button>
          </div>
        </form>
      </FormErrorsProvider>

      {entries.length === 0 ? (
        <EmptyPlace
          icon={ShieldCheck}
          iconName="ShieldCheck"
          title={t('settings.ip.empty.title', 'No address ranges yet')}
          description={t(
            'settings.ip.empty.description',
            'Anyone with a sign-in can use the CRM from any address. Add a range to allow only those addresses.',
          )}
        />
      ) : (
        <div className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
          <Table aria-label={t('settings.ip.table', 'Allowed ranges')}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('settings.ip.col.cidr', 'Address range')}</TableHead>
                <TableHead scope="col">{t('settings.ip.col.label', 'Label')}</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">{t('settings.ip.col.actions', 'Actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((entry) => (
                <Row
                  key={entry.id}
                  entry={entry}
                  count={entries.length}
                  onAsk={onAsk}
                  onRemoved={onRemoved}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <ConfirmDialog
        key={asking?.why ?? 'none'}
        open={open && asking !== null}
        onClose={() => {
          acknowledged.reset();
          onCloseAsk();
        }}
        title={
          others
            ? adding
              ? t('settings.ip.others.add.title', 'Limit access to {cidr}?', { cidr: cidrOf })
              : t('settings.ip.others.remove.title', 'Remove {cidr}?', { cidr: cidrOf })
            : adding
              ? t('settings.ip.lockout.add.title', 'Add {cidr} and lock yourself out?', { cidr: cidrOf })
              : t('settings.ip.lockout.remove.title', 'Remove {cidr} and lock yourself out?', {
                  cidr: cidrOf,
                })
        }
        description={
          others
            ? adding
              ? t(
                  'settings.ip.others.add.description',
                  'From your next request, only people signing in from {cidr} can use the CRM. Everyone else loses access. Only someone signing in from an allowed address can change the list back.',
                  { cidr: cidrOf },
                )
              : t(
                  'settings.ip.others.remove.description',
                  'People who sign in from {cidr} lose access at their next request, unless another range in the list covers them.',
                  { cidr: cidrOf },
                )
            : t(
                'settings.ip.lockout.description',
                'Your address, {address}, would be outside the list. You would be locked out at your next request, and only someone signing in from an allowed address could change the list back.',
                { address: callerIp },
              )
        }
        confirmLabel={
          adding
            ? t('settings.ip.lockout.add.confirm', 'Add range')
            : t('settings.ip.lockout.remove.confirm', 'Remove range')
        }
        pendingLabel={adding ? t('settings.ip.adding', 'Adding…') : t('settings.ip.removing', 'Removing…')}
        destructive
        write={acknowledged}
        onConfirm={() => void confirmAsk()}
        fallbackFocus={() => (adding ? null : document.querySelector<HTMLElement>('h1'))}
      />
    </div>
  );
}

function Row({
  entry,
  count,
  onAsk,
  onRemoved,
}: {
  entry: Entry;
  /** how many ranges the list holds now */
  count: number;
  onAsk: (what: Ask) => void;
  onRemoved: () => void;
}) {
  const write = useWrite<Record<string, never>, unknown>({
    resource: RESOURCE,
    precondition: 'none',
    place: () => null,
    // the safety net: the list on screen was stale and this removal would leave the caller outside
    answers: (error) => {
      if (!isLockout(error)) return false;
      onAsk({ kind: 'remove', entry, why: 'caller' });
      return true;
    },
    send: (_body, h) => remove(entry.id, false, h.idempotencyKey),
  });
  return (
    <TableRow>
      <TableCell>
        <code dir="ltr" className="text-[length:var(--text-sm)]">
          {entry.cidr}
        </code>
      </TableCell>
      <TableCell>
        {entry.label ? (
          <span className="break-words text-[var(--color-ink)]">{entry.label}</span>
        ) : (
          <Badge variant="outline">{t('settings.ip.noLabel', 'No label')}</Badge>
        )}
      </TableCell>
      <TableCell>
        <div className="flex flex-col items-end gap-1">
          <Button
            variant="ghost"
            size="sm"
            isPending={write.pending}
            aria-label={t('settings.ip.remove.named', 'Remove {cidr}', { cidr: entry.cidr })}
            onPress={() => {
              if (count > 1) {
                // others who sign in from this range lose access: ask before anything is sent. Removing the last
                // range only loosens the list, so it goes at once.
                onAsk({ kind: 'remove', entry, why: 'others' });
                return;
              }
              void write.submit({}).then((done) => {
                if (done !== null) {
                  toast(t('settings.ip.removed', 'Range removed'));
                  onRemoved();
                }
              });
            }}
          >
            <Icon icon={Trash2} name="Trash2" className="size-4" />
            {write.pending ? t('settings.ip.removing', 'Removing…') : t('settings.ip.remove', 'Remove')}
          </Button>
          {write.message ? (
            <p
              role="alert"
              className="max-w-64 text-end text-[length:var(--text-xs)] text-[var(--color-danger)]"
            >
              {write.message}
            </p>
          ) : null}
        </div>
      </TableCell>
    </TableRow>
  );
}
