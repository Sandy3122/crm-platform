// Business -> Close account (M17-10, owner, with the authenticator code). The five steps of tools/ops/offboard-tenant.ts in
// order, each refused by the server until the one before is recorded: request, freeze, export, the business admin's own
// confirmation (the SHA-256 they computed and sent; we never make it up), and delete after the waiting period. The sign-ins
// nobody else uses are removed by the command on the operations host (the API never holds that role); the panel says so.

import { type CloseStanding, type CloseStep, closing, type StepResult } from '@ops/api/business-actions';
import { ActionFlow, ActionPanel, ResultNote, useOpenerFocus } from '@ops/components/action-flow';
import { CommandHelp, CommandLine } from '@ops/components/command-line';
import { Badge } from '@ops/components/tone-badge';
import { actionFieldWord, refusalWord } from '@ops/lib/action-words';
import { checkCloseFields, closeSteps, type StepStatus } from '@ops/lib/business-actions';
import { dateTimeWord } from '@ops/lib/business-words';
import { closeStepWord, notExportedWord } from '@ops/lib/step-words';
import { t } from '@ops/lib/t';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; s: CloseStanding };

const DESTRUCTIVE: ReadonlySet<CloseStep> = new Set(['freeze', 'delete']);

function statusBadge(status: StepStatus, s: CloseStanding): ReactNode {
  switch (status) {
    case 'done':
      return <Badge variant="success">{t('ops.close.status.done', 'Done')}</Badge>;
    case 'next':
      return <Badge variant="default">{t('ops.close.status.next', 'Next')}</Badge>;
    case 'waiting':
      return (
        <Badge variant="warning">
          {s.waitUntil
            ? t('ops.close.status.waitUntil', 'Waiting until {date}', { date: dateTimeWord(s.waitUntil) })
            : t('ops.close.status.waiting', 'Waiting')}
        </Badge>
      );
    case 'later':
      return <Badge variant="secondary">{t('ops.close.status.later', 'Later')}</Badge>;
  }
}

/** The command line that removes the sign-ins nobody else uses (ids only; run on the operations host). */
export const identitiesCommand = (businessId: string) =>
  `npm run ops:offboard-tenant -- identities --tenant ${businessId} --operator <handle> --ticket <ticket> --confirm`;

function StepDone({ r, businessId }: { r: StepResult; businessId: string }) {
  const n = (k: string) => (typeof r[k] === 'number' ? (r[k] as number) : 0);
  switch (r.step) {
    case 1:
      return <p>{t('ops.close.done.request', 'Request recorded.')}</p>;
    case 2:
      return (
        <p>
          {t(
            'ops.close.done.freeze',
            'Frozen: {sessions} sessions ended, {clients} service clients turned off.',
            {
              sessions: n('sessionsEnded'),
              clients: n('serviceClientsDisabled'),
            },
          )}
        </p>
      );
    case 3:
      return (
        <p>
          {t(
            'ops.close.done.export',
            'Export started. When it is ready the business admin downloads it, checks it and sends us its SHA-256.',
          )}
        </p>
      );
    case 4:
      return (
        <p>
          {t('ops.close.done.confirm', 'Receipt confirmed. Delete is possible from {date}.', {
            date: typeof r.waitUntil === 'string' ? dateTimeWord(r.waitUntil) : '—',
          })}
        </p>
      );
    default:
      return (
        <>
          <p>
            {t(
              'ops.close.done.delete',
              'Deleted: {rows} rows in {tables} tables and {files} files removed.',
              {
                rows: n('rows'),
                tables: n('tables'),
                files: n('files'),
              },
            )}
          </p>
          {n('identitiesPending') > 0 ? (
            <>
              <p>
                {t(
                  'ops.close.done.identities',
                  '{count, plural, one {# sign-in} other {# sign-ins}} that nobody else uses must be removed by the command on the operations host:',
                  { count: n('identitiesPending') },
                )}
              </p>
              <CommandLine
                line={identitiesCommand(businessId)}
                label={t('ops.close.identities.label', 'Remove the sign-ins nobody else uses')}
              />
              <CommandHelp />
            </>
          ) : null}
        </>
      );
  }
}

function StepFlow({
  businessId,
  businessName,
  step,
  notExported,
  onDone,
  onCancel,
}: {
  businessId: string;
  businessName: string;
  step: CloseStep;
  notExported: readonly string[];
  onDone: (r: StepResult) => void;
  onCancel?: () => void;
}) {
  const [adminMembershipId, setAdmin] = useState('');
  const [sha256, setSha] = useState('');
  const [accepted, setAccepted] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const word = (f: string) => (fieldErrors[f] ? actionFieldWord(f, fieldErrors[f] as string) : undefined);
  const deletePreview = (
    <>
      <p>
        {t(
          'ops.close.preview.delete',
          'This deletes {name} for good: every record, file, sign-in link and outside connection of this business. It cannot be undone.',
          { name: businessName },
        )}
      </p>
      {notExported.length > 0 ? (
        <>
          <p>{t('ops.close.preview.gaps', 'These were not in the export the business admin confirmed:')}</p>
          <ul className="list-disc ps-5">
            {notExported.map((c) => (
              <li key={c}>{notExportedWord(c)}</li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
  return (
    <ActionFlow
      labelledBy={`close-${step}`}
      reasonKind="close"
      fields={['adminMembershipId', 'sha256', 'acceptNotExported']}
      draftKey={JSON.stringify([adminMembershipId, sha256, accepted])}
      check={() => checkCloseFields(step, { adminMembershipId, sha256, accepted }, notExported)}
      onFieldProblems={setFieldErrors}
      preview={async () => {
        const p = await closing.preview(businessId, step);
        if (!p.inOrder) return <p>{refusalWord('out_of_order')}</p>;
        if (step === 'delete') return deletePreview;
        return <p>{t('ops.close.preview.inOrder', 'This is the next step. Nothing has changed yet.')}</p>;
      }}
      run={async (why) =>
        onDone(
          await closing.run(businessId, step, {
            ...why,
            ...(step === 'export' ? { adminMembershipId: adminMembershipId.trim().toLowerCase() } : {}),
            ...(step === 'confirm' ? { sha256: sha256.trim().toLowerCase() } : {}),
            ...(step === 'delete' ? { acceptNotExported: accepted } : {}),
          }),
        )
      }
      confirmLabel={
        step === 'delete'
          ? t('ops.close.deleteForGood', 'Delete this business for good')
          : closeStepWord(step).title
      }
      destructive={DESTRUCTIVE.has(step)}
      onCancel={onCancel}
    >
      {step === 'export' ? (
        <div className="max-w-md">
          <FormField
            name="adminMembershipId"
            label={t('ops.close.admin', 'Business admin’s membership id')}
            description={t(
              'ops.close.admin.help',
              'The admin who will download the export. Ask them in the ticket.',
            )}
            value={adminMembershipId}
            onChange={setAdmin}
            error={word('adminMembershipId')}
            isRequired
            validationBehavior="aria"
          >
            <Input dir="ltr" autoComplete="off" spellCheck={false} className="font-mono" />
          </FormField>
        </div>
      ) : null}
      {step === 'confirm' ? (
        <div className="max-w-xl">
          <FormField
            name="sha256"
            label={t('ops.close.sha', 'SHA-256 sent by the business admin')}
            description={t(
              'ops.close.sha.help',
              'The business’s own confirmation that they have the export. Paste exactly what they sent; it is checked against the export.',
            )}
            value={sha256}
            onChange={setSha}
            error={word('sha256')}
            isRequired
            validationBehavior="aria"
          >
            <Input dir="ltr" autoComplete="off" spellCheck={false} className="font-mono" />
          </FormField>
        </div>
      ) : null}
      {step === 'delete' && notExported.length > 0 ? (
        <fieldset
          className="flex flex-col gap-2"
          aria-describedby={word('acceptNotExported') ? 'not-exported-error' : undefined}
        >
          <legend className="mb-1 text-[length:var(--text-sm)] font-medium">
            {t('ops.close.notExported', 'Not in the export: tick each to go on')}
          </legend>
          {notExported.map((code) => (
            <Checkbox
              key={code}
              isSelected={accepted.includes(code)}
              isInvalid={Boolean(word('acceptNotExported')) && !accepted.includes(code)}
              onChange={(on) => {
                setAccepted((a) => (on ? [...a, code] : a.filter((c) => c !== code)));
                setFieldErrors(({ acceptNotExported: _gone, ...rest }) => rest);
              }}
            >
              <span className="text-[length:var(--text-sm)]">{notExportedWord(code)}</span>
            </Checkbox>
          ))}
          {word('acceptNotExported') ? (
            <p
              id="not-exported-error"
              className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
            >
              {word('acceptNotExported')}
            </p>
          ) : null}
        </fieldset>
      ) : null}
    </ActionFlow>
  );
}

export function ClosePanel({
  businessId,
  businessName,
  onChanged,
}: {
  businessId: string;
  businessName: string;
  onChanged: () => void;
}) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [started, setStarted] = useState(false);
  const [result, setResult] = useState<{ seq: number; r: StepResult } | null>(null);
  const opener = useOpenerFocus();
  const firstStep = useRef<HTMLHeadingElement>(null);
  // after "Start closing this account" the first step's heading takes the focus (its form follows it)
  useEffect(() => {
    if (started) firstStep.current?.focus();
  }, [started]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again and the reload after a step
  useEffect(() => {
    let live = true;
    closing.standing(businessId).then(
      (s) => live && setLoad({ kind: 'ready', s }),
      () => live && setLoad({ kind: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [businessId, attempt]);

  const title = t('ops.close.title', 'Close account');
  const lead = t(
    'ops.close.lead',
    'Five steps, in order. Each needs a reason, a ticket and your authenticator code. The business’s own confirmation is never skipped.',
  );
  if (load.kind !== 'ready')
    return (
      <ActionPanel id="close-panel" title={title} lead={lead}>
        {load.kind === 'loading' ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.loading', 'Loading…')}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="text-[length:var(--text-sm)]">
              {t('ops.close.error', 'Where this business stands could not be loaded.')}
            </p>
            <div>
              <Button variant="outline" onPress={() => setAttempt((n) => n + 1)}>
                {t('ops.state.error.retry', 'Try again')}
              </Button>
            </div>
          </div>
        )}
      </ActionPanel>
    );

  const s = load.s;
  const steps = closeSteps(s);
  const notStarted = s.step === null && s.state !== 'deleted';
  const folded = notStarted && !started;
  return (
    <ActionPanel id="close-panel" title={title} lead={lead}>
      {result ? (
        <ResultNote key={result.seq}>
          <StepDone r={result.r} businessId={businessId} />
        </ResultNote>
      ) : null}
      {s.movedTo ? (
        <p className="text-[length:var(--text-sm)]">
          {t('ops.close.movedTo', 'This business was moved to another one.')}{' '}
          <Link
            to={`/businesses/${s.movedTo}`}
            className="text-[var(--color-accent)] underline-offset-4 hover:underline"
          >
            {t('ops.close.openTarget', 'Open the new business')}
          </Link>
        </p>
      ) : null}
      {s.exportId ? (
        <p className="text-[length:var(--text-sm)]">
          {t('ops.close.exportId', 'Export for the business admin:')}{' '}
          <bdi dir="ltr" className="font-mono">
            {s.exportId}
          </bdi>
        </p>
      ) : null}
      {s.state === 'deleted' ? (
        <div className="flex flex-col gap-2 text-[length:var(--text-sm)]">
          {s.deletedAt ? (
            <p>{t('ops.close.deletedAt', 'Closed on {date}.', { date: dateTimeWord(s.deletedAt) })}</p>
          ) : null}
          <p>
            {t(
              'ops.close.identities.open',
              'If the deletion left sign-ins that nobody else uses, remove them with this command on the operations host. It changes nothing when there are none.',
            )}
          </p>
          <CommandLine
            line={identitiesCommand(businessId)}
            label={t('ops.close.identities.label', 'Remove the sign-ins nobody else uses')}
          />
          <CommandHelp />
        </div>
      ) : null}
      {folded ? (
        <div>
          <Button
            id={opener.openerId('start')}
            variant="outline"
            onPress={() => {
              setResult(null);
              setStarted(true);
            }}
          >
            {t('ops.close.start', 'Start closing this account')}
          </Button>
        </div>
      ) : (
        <ol className="flex flex-col gap-3">
          {steps.map(({ step, status }, i) => {
            const words = closeStepWord(step);
            const showFlow = status === 'next';
            return (
              <li
                key={step}
                aria-current={status === 'next' ? 'step' : undefined}
                className="flex flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3
                    id={`close-${step}`}
                    ref={i === 0 ? firstStep : undefined}
                    tabIndex={i === 0 ? -1 : undefined}
                    className="font-medium outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
                  >
                    {t('ops.close.stepTitle', '{n}. {title}', { n: i + 1, title: words.title })}
                  </h3>
                  {statusBadge(status, s)}
                </div>
                <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{words.help}</p>
                {showFlow ? (
                  <StepFlow
                    key={`${step}-${attempt}`}
                    businessId={businessId}
                    businessName={businessName}
                    step={step}
                    notExported={s.notExported.map((c) => c.code)}
                    onCancel={
                      notStarted
                        ? () => {
                            setStarted(false);
                            opener.cancelled('start');
                          }
                        : undefined
                    }
                    onDone={(r) => {
                      setResult((x) => ({ seq: (x?.seq ?? 0) + 1, r }));
                      setAttempt((n) => n + 1);
                      onChanged();
                    }}
                  />
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </ActionPanel>
  );
}
