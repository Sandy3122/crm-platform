// Platform -> Maintenance (M17-20): the terminal commands of operations as page actions. Each one calls the SAME function as
// its command on the server, shows a preview (nothing changes) first, and runs only after the preview of the same inputs and a
// confirmation. Every preview and run is in the activity log with its reason. Owners only; the deployment's settings that are
// not secret are listed at the end.

import { OpsError } from '@ops/api/client';
import { type BusinessLine, platform, type Why } from '@ops/api/platform';
import { PageStates } from '@ops/components/page-states';
import { isBusinessId, previewKey, totalsOf } from '@ops/lib/platform';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { type FormEvent, type ReactNode, useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { PlatformFrame, Result, Section, useLoad, useReasonFields, when } from './parts';

type Scope = 'none' | 'optional' | 'required';
type Summary = { lines: string[] };

interface Job {
  id: string;
  title: string;
  description: string;
  /** whether the job takes a business id */
  scope: Scope;
  ticketRequired?: boolean;
  /** the job's preview (mode preview) and run (mode run), answering lines of plain words */
  call: (
    mode: 'preview' | 'run',
    businessId: string | null,
    why: Why,
    extra: { deleteCount?: number },
  ) => Promise<Summary>;
  /** a run needs a number from the preview (secret-orphans: how many the preview listed) */
  runCountFrom?: (preview: Summary & { count?: number }) => number | undefined;
}

const businessLines = (lines: BusinessLine[], what: (sums: Record<string, number>) => string[]): string[] => {
  const total = totalsOf(lines);
  return [
    t('ops.platform.job.businesses', '{count} business(es) looked at.', { count: total.businesses }),
    ...what(total.sums),
    ...(total.failed > 0
      ? [
          t('ops.platform.job.failed', '{count} business(es) failed. Run it again; it is safe to repeat.', {
            count: total.failed,
          }),
        ]
      : []),
  ];
};

function jobs(): Job[] {
  return [
    {
      id: 'renew-feed',
      title: t('ops.platform.job.renewFeed', 'New change-feed id'),
      description: t(
        'ops.platform.job.renewFeedText',
        'Gives a business (or every business) a new change-feed id, for example after its old id was shared by mistake. Partners read the feed again from the start.',
      ),
      scope: 'optional',
      call: async (mode, id, why) => {
        const r = await platform.renewFeed({ mode, ...why }, id ?? undefined);
        return {
          lines:
            mode === 'preview'
              ? [
                  t('ops.platform.job.renewFeedPreview', '{count} feed(s) would get a new id.', {
                    count: r.count,
                  }),
                ]
              : businessLines(r.businesses, () => []),
        };
      },
    },
    {
      id: 'clear-erased-messages',
      title: t('ops.platform.job.clearErased', 'Messages of people erased earlier'),
      description: t(
        'ops.platform.job.clearErasedText',
        'Removes stored messages of people who were erased before message clearing existed. Every business.',
      ),
      scope: 'none',
      call: async (mode, _id, why) => {
        const r = await platform.clearErasedMessages({ mode, ...why });
        return {
          lines: businessLines(r.businesses, (s) => [
            t('ops.platform.job.clearErasedCounts', '{raw} stored message(s), {queued} waiting message(s).', {
              raw: s.rawMessages ?? 0,
              queued: s.queuedMessages ?? 0,
            }),
          ]),
        };
      },
    },
    {
      id: 'backfill-role-templates',
      title: t('ops.platform.job.backfillRoles', 'Role templates'),
      description: t(
        'ops.platform.job.backfillRolesText',
        'Adds the standard roles a business is missing and tops up new permissions. A role the business changed is listed, never overwritten.',
      ),
      scope: 'none',
      call: async (mode, _id, why) => {
        const r = await platform.backfillRoleTemplates({ mode, ...why });
        return {
          lines: businessLines(r.businesses, (s) => [
            t(
              'ops.platform.job.backfillCounts',
              '{created} role(s) to add, {toppedUp} to top up, {differs} changed by the business.',
              {
                created: s.created ?? 0,
                toppedUp: s.toppedUp ?? 0,
                differs: s.differs ?? 0,
              },
            ),
          ]),
        };
      },
    },
    {
      id: 'secret-orphans',
      title: t('ops.platform.job.secretOrphans', 'Secrets no record uses'),
      description: t(
        'ops.platform.job.secretOrphansText',
        'Lists the stored secrets of a business that no record names any more, and removes them after you confirm the number.',
      ),
      scope: 'required',
      call: async (mode, id, why, extra) => {
        const r = await platform.secretOrphans({
          mode,
          businessId: id as string,
          ...why,
          ...(mode === 'run' ? { deleteCount: extra.deleteCount ?? 0 } : {}),
        });
        return {
          lines:
            r.outcome === 'listed'
              ? [
                  t('ops.platform.job.orphansListed', '{count} secret(s) can be removed.', {
                    count: r.removable.length,
                  }),
                  ...(r.unknownPurpose + r.keptUnknownDay > 0
                    ? [
                        t(
                          'ops.platform.job.orphansKept',
                          '{count} kept because their use or date is unknown.',
                          {
                            count: r.unknownPurpose + r.keptUnknownDay,
                          },
                        ),
                      ]
                    : []),
                ]
              : [t('ops.platform.job.orphansDeleted', '{count} secret(s) removed.', { count: r.deleted })],
          count: r.removable.length,
        } as Summary;
      },
      runCountFrom: (p) => p.count,
    },
    {
      id: 'clear-ip-allowlist',
      title: t('ops.platform.job.clearIp', 'Remove the IP allow-list of a business'),
      description: t(
        'ops.platform.job.clearIpText',
        'For a business whose staff locked themselves out with a wrong allow-list. Their administrator can set a new one.',
      ),
      scope: 'required',
      ticketRequired: true,
      call: async (mode, id, why) => {
        const r = await platform.clearIpAllowlist(id as string, { mode, ...why });
        return {
          lines: [
            mode === 'preview'
              ? t('ops.platform.job.clearIpPreview', '{count} address range(s) would be removed.', {
                  count: r.entries,
                })
              : t('ops.platform.job.clearIpDone', '{count} address range(s) removed.', { count: r.removed }),
          ],
        };
      },
    },
  ];
}

export function PlatformMaintenancePage() {
  return (
    <PlatformFrame title={t('ops.platform.maintenance.title', 'Maintenance')}>
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'ops.platform.maintenance.intro',
          'Each tool does what its terminal command does. Preview first: nothing changes. Then run it. Both are in the activity log.',
        )}
      </p>
      {jobs().map((j) => (
        <JobCard key={j.id} job={j} />
      ))}
      <AdResultsStop />
      <LeadCheck />
      <PartnerKey />
      <ConfigView />
    </PlatformFrame>
  );
}

function BusinessIdField({
  name,
  value,
  onChange,
  required,
  invalid,
}: {
  name: string;
  value: string;
  onChange: (v: string) => void;
  required: boolean;
  invalid: boolean;
}) {
  return (
    <FormField
      name={name}
      label={
        required
          ? t('ops.platform.businessId', 'Business id')
          : t('ops.platform.businessIdOptional', 'Business id (empty for every business)')
      }
      value={value}
      onChange={onChange}
      isRequired={required}
      validationBehavior="aria"
      error={
        invalid ? t('ops.platform.businessIdInvalid', 'Paste the business id from its page.') : undefined
      }
    >
      <Input dir="ltr" autoComplete="off" spellCheck={false} />
    </FormField>
  );
}

function JobCard({ job }: { job: Job }) {
  const why = useReasonFields(job.ticketRequired);
  const [id, setId] = useState('');
  const [idInvalid, setIdInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ tone: 'ok' | 'problem'; lines: string[]; ran: boolean } | null>(null);
  const [previewed, setPreviewed] = useState<{ key: string; count?: number } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const key = previewKey(job.id, { id, reason: why.reason, ticket: why.ticket });

  const go = async (mode: 'preview' | 'run') => {
    const body = why.check();
    const needsId = job.scope === 'required' || (job.scope === 'optional' && id.trim() !== '');
    const badId = needsId && !isBusinessId(id);
    setIdInvalid(badId);
    if (!body || badId) return;
    setBusy(true);
    try {
      const r = (await job.call(mode, needsId ? id.trim() : null, body, {
        deleteCount: previewed?.count,
      })) as Summary & { count?: number };
      setOut({ tone: 'ok', lines: r.lines, ran: mode === 'run' });
      setPreviewed(mode === 'preview' ? { key, count: job.runCountFrom?.(r) } : null);
    } catch (err) {
      setPreviewed(null);
      setOut({ tone: 'problem', lines: [jobProblem(err)], ran: false });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  const canRun = previewed?.key === key;

  return (
    <Section title={job.title} description={job.description}>
      <form
        className="flex flex-col gap-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void go('preview');
        }}
      >
        {job.scope !== 'none' && (
          <BusinessIdField
            name={`${job.id}-business`}
            value={id}
            onChange={(v) => {
              setId(v);
              setIdInvalid(false);
            }}
            required={job.scope === 'required'}
            invalid={idInvalid}
          />
        )}
        {why.fields(job.id)}
        {out && (
          <Result tone={out.tone}>
            {out.ran && <strong className="block">{t('ops.platform.job.ranTitle', 'Done.')}</strong>}
            {!out.ran && out.tone === 'ok' && (
              <strong className="block">
                {t('ops.platform.job.previewTitle', 'Preview: nothing has changed.')}
              </strong>
            )}
            {out.lines.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </Result>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="outline" isDisabled={busy}>
            {t('ops.platform.job.preview', 'Preview')}
          </Button>
          <Button variant="destructive" isDisabled={busy || !canRun} onPress={() => setConfirming(true)}>
            {t('ops.platform.job.run', 'Run')}
          </Button>
        </div>
        {!canRun && (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.platform.job.previewFirst', 'Run is available after a preview with the same values.')}
          </p>
        )}
      </form>
      {confirming && (
        <Confirm
          title={t('ops.platform.job.confirmTitle', 'Run "{name}"?', { name: job.title })}
          text={t(
            'ops.platform.job.confirmText',
            'This changes data as the preview showed. It is recorded in the activity log.',
          )}
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void go('run')}
        />
      )}
    </Section>
  );
}

function jobProblem(err: unknown): string {
  if (err instanceof OpsError) {
    if (err.code === 'not_found') return t('ops.platform.job.notFound', 'No business has this id.');
    const job = err.errors.find((e) => e.field === 'job')?.code;
    if (err.code === 'conflict' && job === 'store_cannot_list')
      return t(
        'ops.platform.job.storeCannotList',
        'The secret store of this deployment cannot list its secrets.',
      );
    if (err.code === 'conflict' && job === 'no_fingerprint_key')
      return t(
        'ops.platform.job.noFingerprintKey',
        'This deployment has no fingerprint key, so this tool cannot run.',
      );
    if (err.code === 'conflict' && job === 'count_mismatch')
      return t('ops.platform.job.countMismatch', 'The number changed since the preview. Preview again.');
    if (err.code === 'conflict')
      return t('ops.platform.job.refused', 'Refused ({code}). Nothing changed.', { code: job ?? err.code });
  }
  return problemWords(err);
}

function Confirm({
  title,
  text,
  busy,
  onCancel,
  onConfirm,
  confirmLabel,
}: {
  title: string;
  text: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  confirmLabel?: string;
}) {
  return (
    <DialogContent
      isOpen
      onOpenChange={(o) => (o || busy ? undefined : onCancel())}
      isDismissable={!busy}
      role="alertdialog"
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{text}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" onPress={onCancel} isDisabled={busy} autoFocus>
          {t('ops.platform.cancel', 'Cancel')}
        </Button>
        <Button variant="destructive" onPress={onConfirm} isDisabled={busy}>
          {confirmLabel ?? t('ops.platform.job.run', 'Run')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

function AdResultsStop() {
  const why = useReasonFields();
  const [which, setWhich] = useState<'meta' | 'google'>('meta');
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ tone: 'ok' | 'problem'; lines: string[] } | null>(null);
  const [confirm, setConfirm] = useState<'stop' | 'resume' | null>(null);
  const call = async (mode: 'preview' | 'stop' | 'resume') => {
    const body = why.check();
    if (!body) return;
    setBusy(true);
    try {
      const stopReason = why.reason === 'abuse' || why.reason === 'incident' ? why.reason : 'other';
      const r = await platform.adResultsStop({ mode, platform: which, stopReason, ...body });
      const changed = r.businesses.filter((b) => b.outcome === 'stopped' || b.outcome === 'resumed').length;
      setOut({
        tone: 'ok',
        lines:
          mode === 'preview'
            ? [
                t(
                  'ops.platform.adStop.preview',
                  'Preview: {count} business(es) send results to this platform; {open} result(s) are waiting.',
                  {
                    count: r.businesses.length,
                    open: r.businesses.reduce((n, b) => n + (b.open ?? 0), 0),
                  },
                ),
              ]
            : [t('ops.platform.adStop.done', 'Done: {count} business(es) changed.', { count: changed })],
      });
    } catch (err) {
      setOut({ tone: 'problem', lines: [jobProblem(err)] });
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };
  return (
    <Section
      title={t('ops.platform.adStop.title', 'Stop ad results for every business')}
      description={t(
        'ops.platform.adStop.text',
        'Stops (or resumes) sending ad results to one platform for every business, for example during an incident at Meta or Google. One business at a time is on the Settings page.',
      )}
    >
      <fieldset className="flex flex-wrap gap-4">
        <legend className="mb-2 text-[length:var(--text-sm)] font-medium">
          {t('ops.platform.adStop.platform', 'Platform')}
        </legend>
        {(['meta', 'google'] as const).map((p) => (
          <label key={p} className="inline-flex items-center gap-2 text-[length:var(--text-base)]">
            <input
              type="radio"
              name="ad-stop-platform"
              value={p}
              checked={which === p}
              onChange={() => setWhich(p)}
              className="size-4 accent-[var(--color-accent)]"
            />
            {p === 'meta' ? 'Meta' : 'Google'}
          </label>
        ))}
      </fieldset>
      {why.fields('ad-stop')}
      {out && (
        <Result tone={out.tone}>
          {out.lines.map((l) => (
            <span key={l} className="block">
              {l}
            </span>
          ))}
        </Result>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" isDisabled={busy} onPress={() => void call('preview')}>
          {t('ops.platform.job.preview', 'Preview')}
        </Button>
        <Button variant="destructive" isDisabled={busy} onPress={() => setConfirm('stop')}>
          {t('ops.platform.adStop.stop', 'Stop for every business')}
        </Button>
        <Button variant="outline" isDisabled={busy} onPress={() => setConfirm('resume')}>
          {t('ops.platform.adStop.resume', 'Resume for every business')}
        </Button>
      </div>
      {confirm && (
        <Confirm
          title={
            confirm === 'stop'
              ? t('ops.platform.adStop.confirmStop', 'Stop ad results to this platform for every business?')
              : t(
                  'ops.platform.adStop.confirmResume',
                  'Resume ad results to this platform for every business?',
                )
          }
          text={t(
            'ops.platform.adStop.confirmText',
            'Businesses see that our team changed this. It is recorded in the activity log.',
          )}
          busy={busy}
          confirmLabel={
            confirm === 'stop'
              ? t('ops.platform.switch.stop', 'Stop')
              : t('ops.platform.switch.resume', 'Resume')
          }
          onCancel={() => setConfirm(null)}
          onConfirm={() => void call(confirm)}
        />
      )}
    </Section>
  );
}

function LeadCheck() {
  const why = useReasonFields();
  const [id, setId] = useState('');
  const [idInvalid, setIdInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ tone: 'ok' | 'problem'; lines: string[] } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = why.check();
    const bad = !isBusinessId(id);
    setIdInvalid(bad);
    if (!body || bad) return;
    setBusy(true);
    try {
      const r = await platform.leadCheck(id.trim(), body);
      setOut({
        tone: 'ok',
        lines: r.moved
          ? [
              t(
                'ops.platform.leads.missing',
                '{count} lead(s) did not arrive by themselves; enter them by hand.',
                {
                  count: r.missing.length,
                },
              ),
              t('ops.platform.leads.waiting', '{count} lead form page(s) still waiting.', {
                count: r.pagesWaiting,
              }),
            ]
          : [t('ops.platform.leads.notMoved', 'This business was not moved, so no lead is missing.')],
      });
    } catch (err) {
      setOut({ tone: 'problem', lines: [jobProblem(err)] });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={t('ops.platform.leads.title', 'Leads after a move')}
      description={t(
        'ops.platform.leads.text',
        'After a business was moved, lists the leads that came in while it moved and did not arrive by themselves. Reads only.',
      )}
    >
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <BusinessIdField
          name="leads-business"
          value={id}
          onChange={(v) => {
            setId(v);
            setIdInvalid(false);
          }}
          required
          invalid={idInvalid}
        />
        {why.fields('leads')}
        {out && (
          <Result tone={out.tone}>
            {out.lines.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </Result>
        )}
        <div>
          <Button type="submit" variant="outline" isDisabled={busy}>
            {t('ops.platform.leads.check', 'Check leads')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function PartnerKey() {
  const why = useReasonFields();
  const [text, setText] = useState('');
  const [textError, setTextError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ tone: 'ok' | 'problem'; lines: string[] } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let jwk: Record<string, unknown> | null = null;
    try {
      const v: unknown = JSON.parse(text);
      jwk = typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      jwk = null;
    }
    const body = why.check();
    setTextError(jwk === null);
    if (!body || !jwk) return;
    setBusy(true);
    try {
      const r = await platform.partnerKeyCheck(jwk, body);
      setOut(
        r.usable
          ? {
              tone: 'ok',
              lines: [
                t('ops.platform.partner.usable', 'The key can be used ({algorithm}).', {
                  algorithm: r.algorithm ?? '',
                }),
                t(
                  'ops.platform.partner.next',
                  'The business administrator registers it in their settings, with their own second factor.',
                ),
              ],
            }
          : {
              tone: 'problem',
              lines: [
                t(
                  'ops.platform.partner.unusable',
                  'This is not a public key we accept. Ask the partner for their public key only.',
                ),
              ],
            },
      );
    } catch (err) {
      setOut({ tone: 'problem', lines: [problemWords(err)] });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={t('ops.platform.partner.title', "Check a partner's key")}
      description={t(
        'ops.platform.partner.text',
        "Checks a partner's public key with the same check the client registration uses. Registering the partner stays the business administrator's step.",
      )}
    >
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <FormField
          name="partner-key"
          label={t('ops.platform.partner.label', 'Public key (JWK)')}
          value={text}
          onChange={(v) => {
            setText(v);
            setTextError(false);
          }}
          isRequired
          validationBehavior="aria"
          error={
            textError
              ? t('ops.platform.partner.invalid', 'Paste the key as JSON, starting with {.')
              : undefined
          }
        >
          <Textarea dir="ltr" rows={4} spellCheck={false} className="font-mono" />
        </FormField>
        {why.fields('partner')}
        {out && (
          <Result tone={out.tone}>
            {out.lines.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </Result>
        )}
        <div>
          <Button type="submit" variant="outline" isDisabled={busy}>
            {t('ops.platform.partner.check', 'Check key')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function ConfigView() {
  const [state, reload] = useLoad(platform.config);
  let body: ReactNode;
  if (state.kind === 'loading') body = <PageStates state={{ kind: 'loading' }} />;
  else if (state.kind === 'error') body = <PageStates state={{ kind: 'error', onRetry: reload }} />;
  else
    body = (
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('ops.platform.config.name', 'Setting')}</TableHead>
              <TableHead>{t('ops.platform.config.value', 'Value')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {state.data.settings.map((s) => (
              <TableRow key={s.name}>
                <TableCell className="font-mono text-[length:var(--text-sm)]" dir="ltr">
                  {s.name}
                </TableCell>
                <TableCell dir="ltr">{s.value}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    );
  return (
    <Section
      title={t('ops.platform.config.title', 'Deployment settings')}
      description={t(
        'ops.platform.config.text',
        'The settings of this deployment that are not secret. A key, password or token shows only whether it is set. Shown {at}.',
        { at: when(new Date().toISOString()) },
      )}
    >
      {body}
    </Section>
  );
}
