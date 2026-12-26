// Business -> Restore or move (M17-10, owner, with the authenticator code). Two steps run from here, with their own dry run as
// the preview: the export for a move, and cancelling a move (tools/ops/restore-tenant.ts). The loads (restore, move) and the
// outside steps stay commands on the operations host: a load holds the whole export in memory, which the server that serves
// every business must not do. The panel shows those command lines with this business's id filled in (ids only).

import { type MoveStep, moves, type StepResult } from '@ops/api/business-actions';
import type { FieldProblem } from '@ops/api/client';
import { ActionFlow, ActionPanel, ResultNote, useOpenerFocus } from '@ops/components/action-flow';
import { CommandHelp, CommandList } from '@ops/components/command-line';
import { actionFieldWord, refusalWord } from '@ops/lib/action-words';
import { UUID } from '@ops/lib/business-actions';
import { exportStateWord, moveStepWord } from '@ops/lib/step-words';
import { isolate, t } from '@ops/lib/t';
import { useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';

/**
 * The command lines of the steps that stay on the operations host, with this business's id (and nothing about a person).
 * The export id is filled in once the export for the move has been asked for here.
 */
export function moveCommands(
  businessId: string,
  exportId?: string | null,
): { label: string; line: string }[] {
  const who = '--operator <handle> --ticket <ticket>';
  const exp = exportId ?? '<export id>';
  return [
    {
      label: t('ops.move.cmd.restore', 'Restore this business from one of its exports'),
      line: `npm run ops:restore-tenant -- restore --tenant ${businessId} --export ${exp} ${who} --confirm`,
    },
    {
      label: t('ops.move.cmd.move', 'Load its export into a new, empty business'),
      line: `npm run ops:restore-tenant -- move --from ${businessId} --export <export id> --to <new business id> ${who} --confirm`,
    },
    {
      label: t('ops.move.cmd.readUnite', 'Read Unite again before opening'),
      line: `npm run ops:restore-tenant -- read-unite --tenant <new business id> ${who} --confirm`,
    },
    {
      label: t('ops.move.cmd.reminders', 'Set up the reminders of coming visits'),
      line: `npm run ops:restore-tenant -- set-up-reminders --tenant <new business id> ${who} --confirm`,
    },
    {
      label: t('ops.move.cmd.connections', 'Move the number, Page and Unite connection'),
      line: `npm run ops:move-connections -- release-connections --from ${businessId} --to <new business id> ${who} --confirm`,
    },
  ];
}

function Outcome({ r }: { r: StepResult }) {
  const yes = (k: string) => r[k] === true;
  const lines: string[] = [];
  if (r.dryRun === true) lines.push(t('ops.move.out.dryRun', 'Nothing has changed yet.'));
  if (r.step === 'export_for_move') {
    if (typeof r.exportId === 'string')
      lines.push(
        t('ops.move.out.exportId', 'Export id: {id}. It is filled into the commands below.', {
          id: isolate(r.exportId),
        }),
      );
    if (typeof r.state === 'string')
      lines.push(t('ops.move.out.state', 'The export is {state}.', { state: exportStateWord(r.state) }));
    if (yes('requested')) lines.push(t('ops.move.out.requested', 'A new export was asked for.'));
    if (yes('workInFlight'))
      lines.push(
        t('ops.move.out.workInFlight', 'Work of this business is still running; the export waits for it.'),
      );
    if (yes('damaged')) lines.push(refusalWord('export_damaged'));
    if (typeof r.errorCode === 'string') lines.push(refusalWord(r.errorCode));
  } else {
    if (typeof r.bookings === 'number')
      lines.push(
        t('ops.move.out.bookings', '{count, plural, one {# booking} other {# bookings}} go back.', {
          count: r.bookings,
        }),
      );
    if (typeof r.entriesLeft === 'number' && r.entriesLeft > 0)
      lines.push(
        t('ops.move.out.entriesLeft', '{count} entries stay in the new business.', { count: r.entriesLeft }),
      );
    if (yes('releaseStarted'))
      lines.push(t('ops.move.out.release', 'Releasing the connections has started.'));
    if (yes('repeated')) lines.push(t('ops.move.out.repeated', 'This move was already cancelled.'));
  }
  return (
    <ul className="flex flex-col gap-1">
      {lines.map((l) => (
        <li key={l}>{l}</li>
      ))}
    </ul>
  );
}

function MoveFlow({
  businessId,
  step,
  onDone,
  onCancel,
}: {
  businessId: string;
  step: MoveStep;
  onDone: (r: StepResult) => void;
  onCancel: () => void;
}) {
  const [admin, setAdmin] = useState('');
  const [to, setTo] = useState('');
  const [acceptWaiting, setAcceptWaiting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const word = (f: string) => (fieldErrors[f] ? actionFieldWord(f, fieldErrors[f] as string) : undefined);
  const body = () => ({
    fromBusinessId: businessId,
    ...(step === 'export_for_move'
      ? { adminMembershipId: admin.trim().toLowerCase() }
      : { toBusinessId: to.trim().toLowerCase(), acceptWaiting }),
  });
  const check = (): FieldProblem[] => {
    const field = step === 'export_for_move' ? 'adminMembershipId' : 'toBusinessId';
    const v = (step === 'export_for_move' ? admin : to).trim();
    if (!v) return [{ field, code: 'required' }];
    return UUID.test(v) ? [] : [{ field, code: 'format' }];
  };
  return (
    <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3">
      <h3 id={`move-${step}`} className="font-medium">
        {moveStepWord(step)}
      </h3>
      <ActionFlow
        labelledBy={`move-${step}`}
        reasonKind="move"
        fields={['adminMembershipId', 'toBusinessId']}
        draftKey={JSON.stringify([admin, to, acceptWaiting])}
        check={check}
        onFieldProblems={setFieldErrors}
        preview={async () => <Outcome r={await moves.preview(step, body())} />}
        run={async (why) => onDone(await moves.run(step, { ...body(), ...why }))}
        confirmLabel={moveStepWord(step)}
        destructive={step === 'cancel_move'}
        onCancel={onCancel}
      >
        {step === 'export_for_move' ? (
          <div className="max-w-md">
            <FormField
              name="adminMembershipId"
              label={t('ops.close.admin', 'Business admin’s membership id')}
              description={t(
                'ops.move.admin.help',
                'The admin the export is made for. The business must be in maintenance.',
              )}
              value={admin}
              onChange={setAdmin}
              error={word('adminMembershipId')}
              isRequired
              validationBehavior="aria"
            >
              <Input dir="ltr" autoComplete="off" spellCheck={false} className="font-mono" />
            </FormField>
          </div>
        ) : (
          <>
            <div className="max-w-md">
              <FormField
                name="toBusinessId"
                label={t('ops.move.to', 'Id of the business it was moved to')}
                value={to}
                onChange={setTo}
                error={word('toBusinessId')}
                isRequired
                validationBehavior="aria"
              >
                <Input dir="ltr" autoComplete="off" spellCheck={false} className="font-mono" />
              </FormField>
            </div>
            <Checkbox isSelected={acceptWaiting} onChange={setAcceptWaiting}>
              {t('ops.move.acceptWaiting', 'Go on even if messages are still waiting in the new business')}
            </Checkbox>
          </>
        )}
      </ActionFlow>
    </div>
  );
}

export function MovePanel({ businessId, onChanged }: { businessId: string; onChanged: () => void }) {
  const [step, setStep] = useState<MoveStep | null>(null);
  const [result, setResult] = useState<{ seq: number; r: StepResult } | null>(null);
  const [exportId, setExportId] = useState<string | null>(null);
  const opener = useOpenerFocus();
  return (
    <ActionPanel
      id="move-panel"
      title={t('ops.move.title', 'Restore or move')}
      lead={t(
        'ops.move.lead',
        'Start maintenance first. Each step needs a reason, a ticket and your authenticator code.',
      )}
    >
      {result ? (
        <ResultNote key={result.seq}>
          <Outcome r={result.r} />
        </ResultNote>
      ) : null}
      {step === null ? (
        <div className="flex flex-wrap gap-2">
          {(['export_for_move', 'cancel_move'] as const).map((s) => (
            <Button
              key={s}
              id={opener.openerId(s)}
              variant="outline"
              onPress={() => {
                setResult(null);
                setStep(s);
              }}
            >
              {moveStepWord(s)}
            </Button>
          ))}
        </div>
      ) : (
        <MoveFlow
          key={step}
          businessId={businessId}
          step={step}
          onCancel={() => {
            opener.cancelled(step);
            setStep(null);
          }}
          onDone={(r) => {
            setStep(null);
            if (r.step === 'export_for_move' && r.dryRun !== true && typeof r.exportId === 'string')
              setExportId(r.exportId);
            setResult((x) => ({ seq: (x?.seq ?? 0) + 1, r }));
            onChanged();
          }}
        />
      )}
      <details className="flex flex-col gap-2 text-[length:var(--text-sm)]">
        <summary className="cursor-pointer font-medium">
          {t('ops.move.commands', 'Steps that run on the operations host')}
        </summary>
        <p className="mt-2 text-[var(--color-muted)]">
          {t(
            'ops.move.commands.why',
            'A restore or a move loads a whole export into memory, so it runs as a command on the operations host, not in this console. Run them in this order.',
          )}
        </p>
        <div className="mt-2 flex flex-col gap-3">
          <CommandHelp />
          <CommandList commands={moveCommands(businessId, exportId)} />
        </div>
      </details>
    </ActionPanel>
  );
}
