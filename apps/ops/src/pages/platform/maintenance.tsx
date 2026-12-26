// Platform -> Maintenance (M17-20): the terminal commands of operations as page actions. Each one calls the SAME function as
// its command on the server, shows a preview (nothing changes) first, and runs only after the preview of the same inputs and a
// confirmation. Every preview and run is in the activity log with its reason. Owners only. The tools are one list of
// disclosures (one open at a time, so the page shows one action panel), the deployment's settings that are not secret last.

import { OpsError } from '@ops/api/client';
import { type BusinessLine, platform, type Why } from '@ops/api/platform';
import { PageStates } from '@ops/components/page-states';
import { isBusinessId, previewKey, totalsOf } from '@ops/lib/platform';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { ChevronDown } from 'lucide-react';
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
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import {
  ActionButton,
  PlatformFrame,
  Result,
  refusalWords,
  ScrollRegion,
  useLoad,
  useReasonFields,
  whenInText,
} from './parts';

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
    t(
      'ops.platform.job.businesses',
      '{count, plural, one {# business looked at.} other {# businesses looked at.}}',
      { count: total.businesses },
    ),
    ...what(total.sums),
    ...(total.failed > 0
      ? [
          t(
            'ops.platform.job.failed',
            '{count, plural, one {# business failed.} other {# businesses failed.}} Run it again; it is safe to repeat.',
            { count: total.failed },
          ),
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
                  t(
                    'ops.platform.job.renewFeedPreview',
                    '{count, plural, =0 {No feed would get a new id.} one {# feed would get a new id.} other {# feeds would get a new id.}}',
                    { count: r.count },
                  ),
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
            t(
              'ops.platform.job.clearErasedCounts',
              '{raw, plural, one {# stored message} other {# stored messages}}, {queued, plural, one {# waiting message} other {# waiting messages}}.',
              {
                raw: s.rawMessages ?? 0,
                queued: s.queuedMessages ?? 0,
              },
            ),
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
              '{created, plural, one {# role} other {# roles}} to add, {toppedUp} to top up, {differs} changed by the business.',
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
                  t(
                    'ops.platform.job.orphansListed',
                    '{count, plural, =0 {No secret can be removed.} one {# secret can be removed.} other {# secrets can be removed.}}',
                    { count: r.removable.length },
                  ),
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
              : [
                  t(
                    'ops.platform.job.orphansDeleted',
                    '{count, plural, one {# secret removed.} other {# secrets removed.}}',
                    { count: r.deleted },
                  ),
                ],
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
              ? t(
                  'ops.platform.job.clearIpPreview',
                  '{count, plural, one {# address range would be removed.} other {# address ranges would be removed.}}',
                  { count: r.entries },
                )
              : t(
                  'ops.platform.job.clearIpDone',
                  '{count, plural, one {# address range removed.} other {# address ranges removed.}}',
                  { count: r.removed },
                ),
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
      <section
        aria-label={t('ops.platform.maintenance.tools', 'Maintenance tools')}
        className="flex flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]"
      >
        {jobs().map((j) => (
          <JobCard key={j.id} job={j} />
        ))}
        <AdResultsStop />
        <LeadCheck />
        <PartnerKey />
        <ConfigView />
      </section>
    </PlatformFrame>
  );
}

/**
 * One tool: a disclosure whose summary is its name and what it does; opening one closes the one open before (`name`), so
 * the page has one action panel at a time. Closed tools keep what was typed.
 */
function Tool({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <details name="maintenance-tool" className="group">
      <summary className="flex cursor-pointer list-none items-start gap-3 px-5 py-4 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus)] [&::-webkit-details-marker]:hidden">
        <Icon
          icon={ChevronDown}
          name="ChevronDown"
          className="mt-0.5 size-4 shrink-0 text-[var(--color-muted)] transition-transform group-open:rotate-180 motion-reduce:transition-none"
        />
        <span className="flex flex-col gap-1">
          <span className="font-semibold text-[var(--color-ink)]">{title}</span>
          <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{description}</span>
        </span>
      </summary>
      <div className="flex flex-col gap-4 px-5 pb-5">{children}</div>
    </details>
  );
}

/** The answer lines of a tool. */
function Lines({ lines }: { lines: string[] }) {
  return (
    <>
      {lines.map((l) => (
        <span key={l} className="block">
          {l}
        </span>
      ))}
    </>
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
    if (busy) return;
    const body = why.check();
    const needsId = job.scope === 'required' || (job.scope === 'optional' && id.trim() !== '');
    const badId = needsId && !isBusinessId(id);
    setIdInvalid(badId);
    if (!body || badId) {
      why.refuse();
      return;
    }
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
    <Tool title={job.title} description={job.description}>
      <form
        ref={why.formRef}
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
          <Result tone={out.tone} focusKey={out}>
            {out.ran && <strong className="block">{t('ops.platform.job.ranTitle', 'Done.')}</strong>}
            {!out.ran && out.tone === 'ok' && (
              <strong className="block">
                {t('ops.platform.job.previewTitle', 'Preview: nothing has changed.')}
              </strong>
            )}
            <Lines lines={out.lines} />
          </Result>
        )}
        <div className="flex flex-wrap gap-2">
          <ActionButton type="submit" variant="outline" busy={busy}>
            {t('ops.platform.job.preview', 'Preview')}
          </ActionButton>
          <ActionButton
            variant="destructive"
            busy={busy}
            isDisabled={!canRun}
            onPress={() => setConfirming(true)}
          >
            {t('ops.platform.job.run', 'Run')}
          </ActionButton>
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
    </Tool>
  );
}

function jobProblem(err: unknown): string {
  if (err instanceof OpsError) {
    if (err.code === 'not_found') return t('ops.platform.job.notFound', 'No business has this id.');
    if (err.code === 'conflict') return refusalWords(err.errors.find((e) => e.field === 'job')?.code);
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
        <ActionButton variant="destructive" onPress={onConfirm} busy={busy}>
          {confirmLabel ?? t('ops.platform.job.run', 'Run')}
        </ActionButton>
      </DialogFooter>
    </DialogContent>
  );
}

function AdResultsStop() {
  const why = useReasonFields<HTMLDivElement>();
  const [which, setWhich] = useState<'meta' | 'google'>('meta');
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ tone: 'ok' | 'problem'; lines: string[] } | null>(null);
  const [confirm, setConfirm] = useState<'stop' | 'resume' | null>(null);
  // like every tool: Stop and Resume only after a preview of the same platform, reason and ticket
  const [previewed, setPreviewed] = useState<string | null>(null);
  const key = previewKey('ad-stop', { platform: which, reason: why.reason, ticket: why.ticket });
  const canRun = previewed === key;
  const call = async (mode: 'preview' | 'stop' | 'resume') => {
    if (busy) return;
    const body = why.check();
    if (!body) return;
    setBusy(true);
    try {
      const stopReason = why.reason === 'abuse' || why.reason === 'incident' ? why.reason : 'other';
      const r = await platform.adResultsStop({ mode, platform: which, stopReason, ...body });
      const changed = r.businesses.filter((b) => b.outcome === 'stopped' || b.outcome === 'resumed').length;
      const failed = r.businesses.filter((b) => b.outcome === 'failed').length;
      setOut({
        tone: 'ok',
        lines:
          mode === 'preview'
            ? [
                t(
                  'ops.platform.adStop.preview',
                  'Preview: {count, plural, =0 {no business sends} one {# business sends} other {# businesses send}} results to this platform; {open, plural, one {# result is} other {# results are}} waiting.',
                  {
                    count: r.businesses.length,
                    open: r.businesses.reduce((n, b) => n + (b.open ?? 0), 0),
                  },
                ),
              ]
            : [
                t(
                  'ops.platform.adStop.done',
                  'Done: {count, plural, =0 {no business} one {# business} other {# businesses}} changed.',
                  { count: changed },
                ),
                ...(failed > 0
                  ? [
                      t(
                        'ops.platform.job.failed',
                        '{count, plural, one {# business failed.} other {# businesses failed.}} Run it again; it is safe to repeat.',
                        { count: failed },
                      ),
                    ]
                  : []),
              ],
      });
      setPreviewed(mode === 'preview' ? key : null);
    } catch (err) {
      setPreviewed(null);
      setOut({ tone: 'problem', lines: [jobProblem(err)] });
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };
  return (
    <Tool
      title={t('ops.platform.adStop.title', 'Stop ad results for every business')}
      description={t(
        'ops.platform.adStop.text',
        'Stops (or resumes) sending ad results to one platform for every business, for example during an incident at Meta or Google. One business at a time is on the Settings page.',
      )}
    >
      <div ref={why.formRef} className="flex flex-col gap-4">
        <RadioGroup
          value={which}
          onChange={(v) => setWhich(v === 'google' ? 'google' : 'meta')}
          orientation="horizontal"
          aria-labelledby="ad-stop-platform"
          className="flex-row flex-wrap gap-4"
        >
          <span id="ad-stop-platform" className="w-full text-[length:var(--text-sm)] font-medium">
            {t('ops.platform.adStop.platform', 'Platform')}
          </span>
          <Radio value="meta">Meta</Radio>
          <Radio value="google">Google</Radio>
        </RadioGroup>
        {why.fields('ad-stop')}
      </div>
      {out && (
        <Result tone={out.tone} focusKey={out}>
          <Lines lines={out.lines} />
        </Result>
      )}
      <div className="flex flex-wrap gap-2">
        <ActionButton variant="outline" busy={busy} onPress={() => void call('preview')}>
          {t('ops.platform.job.preview', 'Preview')}
        </ActionButton>
        <ActionButton
          variant="destructive"
          busy={busy}
          isDisabled={!canRun}
          onPress={() => setConfirm('stop')}
        >
          {t('ops.platform.adStop.stop', 'Stop for every business')}
        </ActionButton>
        <ActionButton variant="outline" busy={busy} isDisabled={!canRun} onPress={() => setConfirm('resume')}>
          {t('ops.platform.adStop.resume', 'Resume for every business')}
        </ActionButton>
      </div>
      {!canRun && (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'ops.platform.adStop.previewFirst',
            'Stop and Resume are available after a preview with the same values.',
          )}
        </p>
      )}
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
    </Tool>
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
    if (busy) return;
    const body = why.check();
    const bad = !isBusinessId(id);
    setIdInvalid(bad);
    if (!body || bad) {
      why.refuse();
      return;
    }
    setBusy(true);
    try {
      const r = await platform.leadCheck(id.trim(), body);
      setOut({
        tone: 'ok',
        lines: r.moved
          ? [
              t(
                'ops.platform.leads.missing',
                '{count, plural, =0 {No lead is missing.} one {# lead did not arrive by itself; enter it by hand.} other {# leads did not arrive by themselves; enter them by hand.}}',
                { count: r.missing.length },
              ),
              t(
                'ops.platform.leads.waiting',
                '{count, plural, =0 {No lead form page is waiting.} one {# lead form page is still waiting.} other {# lead form pages are still waiting.}}',
                { count: r.pagesWaiting },
              ),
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
    <Tool
      title={t('ops.platform.leads.title', 'Leads after a move')}
      description={t(
        'ops.platform.leads.text',
        'After a business was moved, lists the leads that came in while it moved and did not arrive by themselves. Reads only.',
      )}
    >
      <form ref={why.formRef} className="flex flex-col gap-4" onSubmit={submit} noValidate>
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
          <Result tone={out.tone} focusKey={out}>
            <Lines lines={out.lines} />
          </Result>
        )}
        <div>
          <ActionButton type="submit" variant="outline" busy={busy}>
            {t('ops.platform.leads.check', 'Check leads')}
          </ActionButton>
        </div>
      </form>
    </Tool>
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
    if (busy) return;
    let jwk: Record<string, unknown> | null = null;
    try {
      const v: unknown = JSON.parse(text);
      jwk = typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      jwk = null;
    }
    const body = why.check();
    setTextError(jwk === null);
    if (!body || !jwk) {
      why.refuse();
      return;
    }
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
    <Tool
      title={t('ops.platform.partner.title', "Check a partner's key")}
      description={t(
        'ops.platform.partner.text',
        "Checks a partner's public key with the same check the client registration uses. Registering the partner stays the business administrator's step.",
      )}
    >
      <form ref={why.formRef} className="flex flex-col gap-4" onSubmit={submit} noValidate>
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
          <Result tone={out.tone} focusKey={out}>
            <Lines lines={out.lines} />
          </Result>
        )}
        <div>
          <ActionButton type="submit" variant="outline" busy={busy}>
            {t('ops.platform.partner.check', 'Check key')}
          </ActionButton>
        </div>
      </form>
    </Tool>
  );
}

function ConfigView() {
  // the time of the answer, not of the drawing: "Shown" says when these values were read
  const [state, reload] = useLoad(async () => ({
    ...(await platform.config()),
    readAt: new Date().toISOString(),
  }));
  let body: ReactNode;
  if (state.kind === 'loading') body = <PageStates state={{ kind: 'loading' }} />;
  else if (state.kind === 'error') body = <PageStates state={{ kind: 'error', onRetry: reload }} />;
  else
    body = (
      <>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('ops.platform.config.readAt', 'Read {at}.', { at: whenInText(state.data.readAt) })}
        </p>
        <ScrollRegion label={t('ops.platform.config.title', 'Deployment settings')}>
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
                  <TableCell className="font-mono text-[length:var(--text-sm)]">
                    <bdi>{s.name}</bdi>
                  </TableCell>
                  <TableCell>
                    <bdi>{s.value}</bdi>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </ScrollRegion>
      </>
    );
  return (
    <Tool
      title={t('ops.platform.config.title', 'Deployment settings')}
      description={t(
        'ops.platform.config.text',
        'The settings of this deployment that are not secret. A key, password or token shows only whether it is set.',
      )}
    >
      {body}
    </Tool>
  );
}
