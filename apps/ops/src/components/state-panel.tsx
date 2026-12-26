// Business -> State (M17-09, owner). The commands the lifecycle matrix allows from the business's state, each with its impact
// preview (counts only), a reason and a ticket: the functions of tools/ops/tenant-lifecycle.ts, same checks and refusals.
// A person decides: nothing changes by itself on the decision day (PADR-098). The business phone a suspension needs is set
// here too (the number is never shown back or logged).

import {
  lifecycle,
  type StateChanged,
  type StateCommand,
  type StateExtra,
  type StatePreview,
} from '@ops/api/business-actions';
import type { BusinessFacts } from '@ops/api/businesses';
import { ActionFlow, ActionPanel, IdList, ResultNote, useOpenerFocus } from '@ops/components/action-flow';
import { actionFieldWord, phaseWord } from '@ops/lib/action-words';
import { acceptanceFor, allowedCommands, checkDays, checkPhone } from '@ops/lib/business-actions';
import { dateTimeWord, dateWord, stateWord } from '@ops/lib/business-words';
import { commandHelp, commandWord } from '@ops/lib/step-words';
import { t } from '@ops/lib/t';
import { useEffect, useRef, useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

const DESTRUCTIVE: ReadonlySet<StateCommand> = new Set(['suspend']);

function Impact({ p }: { p: StatePreview }) {
  return (
    <>
      <p>
        {t('ops.state.preview.move', 'From {from} to {to}.', {
          from: phaseWord(p.from),
          to: phaseWord(p.to),
        })}
      </p>
      <dl className="grid gap-2 sm:grid-cols-3">
        {[
          [
            t('ops.state.impact.reminders', 'Reminders due in the next 7 days'),
            p.impact.remindersDueNext7Days,
          ],
          [t('ops.state.impact.conversations', 'Open conversations'), p.impact.openConversations],
          [t('ops.state.impact.sends', 'Messages waiting to send'), p.impact.queuedSends],
        ].map(([label, n]) => (
          <div key={String(label)} className="flex flex-col">
            <dt className="text-[var(--color-muted)]">{label}</dt>
            <dd className="text-[length:var(--text-lg)] font-medium tabular-nums">{n}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function Changed({ r }: { r: StateChanged }) {
  return (
    <>
      <p className="font-medium">
        {t('ops.state.done', 'Done: {from} to {to}.', { from: phaseWord(r.from), to: phaseWord(r.to) })}
      </p>
      {r.decisionDueOn ? (
        <p>
          {t('ops.state.done.decision', 'Decision day: {date}. Nothing changes by itself then.', {
            date: dateWord(r.decisionDueOn),
          })}
        </p>
      ) : null}
      {r.notified ? null : (
        <p>
          {t(
            'ops.state.done.notNotified',
            'The admins could not be told automatically. Tell them through the ticket.',
          )}
        </p>
      )}
      {r.remindersPassed.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p>
            {t(
              'ops.state.done.callList',
              'These reminders were due while the business was held and were not sent. Call these customers:',
            )}
          </p>
          <div className="overflow-x-auto">
            <Table>
              <caption className="sr-only">{t('ops.state.callList', 'Call list')}</caption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">{t('ops.state.col.booking', 'Booking id')}</TableHead>
                  <TableHead scope="col">{t('ops.state.col.visit', 'Visit time')}</TableHead>
                  <TableHead scope="col">{t('ops.state.col.note', 'Note')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {r.remindersPassed.map((p) => (
                  <TableRow key={p.bookingId}>
                    <TableCell className="font-mono" dir="ltr">
                      {p.bookingId}
                    </TableCell>
                    <TableCell>
                      <time dateTime={p.startsAt}>{dateTimeWord(p.startsAt)}</time>
                    </TableCell>
                    <TableCell>
                      {p.laterSetup ? t('ops.state.col.laterSetup', 'Set up later') : '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : null}
      {r.messagesUnread.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p>{t('ops.state.done.unread', 'Messages nobody has read yet:')}</p>
          <IdList ids={r.messagesUnread} />
        </div>
      ) : null}
    </>
  );
}

function CommandFlow({
  businessId,
  command,
  onDone,
  onCancel,
  onNeedPhone,
}: {
  businessId: string;
  command: StateCommand;
  onDone: (r: StateChanged) => void;
  onCancel: () => void;
  onNeedPhone: () => void;
}) {
  const [days, setDays] = useState('30');
  const [accepted, setAccepted] = useState<StateExtra>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const acceptedNote = useRef<HTMLParagraphElement>(null);
  const acceptedCount = Object.keys(accepted).length;
  // after "I know about these" the note that says so takes the focus; Preview follows it
  useEffect(() => {
    if (acceptedCount > 0) acceptedNote.current?.focus();
  }, [acceptedCount]);
  const extra = (): StateExtra => ({ ...accepted, ...(command === 'extend' ? { days: Number(days) } : {}) });
  return (
    <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3">
      <h3 id={`state-${command}`} className="font-medium">
        {commandWord(command)}
      </h3>
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{commandHelp(command)}</p>
      <ActionFlow
        labelledBy={`state-${command}`}
        reasonKind="state"
        fields={['days']}
        draftKey={JSON.stringify([days, accepted])}
        check={() => (command === 'extend' ? checkDays(days) : [])}
        onFieldProblems={setFieldErrors}
        preview={async () => <Impact p={await lifecycle.preview(businessId, command, extra())} />}
        run={async (why) => onDone(await lifecycle.change(businessId, command, { ...extra(), ...why }))}
        confirmLabel={commandWord(command)}
        destructive={DESTRUCTIVE.has(command)}
        onCancel={onCancel}
        onRefusal={(e) => {
          const code = e.errors[0]?.code ?? '';
          if (code === 'clinic_phone_missing')
            return (
              <div>
                <Button variant="outline" size="sm" onPress={onNeedPhone}>
                  {t('ops.state.setPhone', 'Set the business phone')}
                </Button>
              </div>
            );
          const accept = acceptanceFor(code, e.ids);
          if (!accept) return null;
          return (
            <Checkbox isSelected={false} onChange={(on) => on && setAccepted((a) => ({ ...a, ...accept }))}>
              {t('ops.state.accept', 'I know about these. Go on without them, then preview again.')}
            </Checkbox>
          );
        }}
      >
        {command === 'extend' ? (
          <div className="max-w-48">
            <FormField
              name="days"
              label={t('ops.state.days', 'Days to add')}
              description={t('ops.state.days.help', 'From 1 to 365.')}
              value={days}
              onChange={setDays}
              error={fieldErrors.days ? actionFieldWord('days', fieldErrors.days) : undefined}
              isRequired
              validationBehavior="aria"
            >
              <Input dir="ltr" inputMode="numeric" autoComplete="off" className="tabular-nums" />
            </FormField>
          </div>
        ) : null}
        {acceptedCount > 0 ? (
          <p
            ref={acceptedNote}
            tabIndex={-1}
            className="text-[length:var(--text-sm)] text-[var(--color-muted)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
          >
            {t(
              'ops.state.accepted',
              'You accepted what the last refusal named. It is sent with this change.',
            )}
          </p>
        ) : null}
      </ActionFlow>
    </div>
  );
}

function ClinicPhone({ businessId, onCancel }: { businessId: string; onCancel: () => void }) {
  const [phone, setPhone] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<{ seq: number; set: boolean } | null>(null);
  const clean = phone.replace(/[\s-]/g, '');
  const heading = useRef<HTMLHeadingElement>(null);
  // the form takes the focus when it opens
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3">
      <h3
        id="clinic-phone"
        ref={heading}
        tabIndex={-1}
        className="font-medium outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
      >
        {t('ops.state.phone.title', 'Business phone')}
      </h3>
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'ops.state.phone.help',
          'Customers are given this number while the business is suspended. The number on file is not shown here. Leave the box empty to clear it.',
        )}
      </p>
      {saved ? (
        <ResultNote key={saved.seq}>
          {saved.set
            ? t('ops.state.phone.saved', 'Business phone saved.')
            : t('ops.state.phone.cleared', 'Business phone cleared.')}
        </ResultNote>
      ) : null}
      <ActionFlow
        labelledBy="clinic-phone"
        reasonKind="state"
        fields={['phone']}
        check={() => checkPhone(phone)}
        onFieldProblems={setFieldErrors}
        run={async (why) => {
          const r = await lifecycle.clinicPhone(businessId, { phone: clean === '' ? null : clean, ...why });
          setSaved((s) => ({ seq: (s?.seq ?? 0) + 1, set: r.set }));
          setPhone('');
        }}
        confirmLabel={
          clean === ''
            ? t('ops.state.phone.clear', 'Clear business phone')
            : t('ops.state.phone.save', 'Save business phone')
        }
        onCancel={onCancel}
      >
        <div className="max-w-sm">
          <FormField
            name="phone"
            label={t('ops.state.phone.field', 'Phone number')}
            description={t('ops.state.phone.format', 'International form, like +971 4 555 0100.')}
            value={phone}
            onChange={setPhone}
            error={fieldErrors.phone ? actionFieldWord('phone', fieldErrors.phone) : undefined}
            validationBehavior="aria"
          >
            <Input dir="ltr" type="tel" inputMode="tel" autoComplete="off" />
          </FormField>
        </div>
      </ActionFlow>
    </div>
  );
}

export function StatePanel({ business, onChanged }: { business: BusinessFacts; onChanged: () => void }) {
  const [command, setCommand] = useState<StateCommand | null>(null);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [result, setResult] = useState<{ seq: number; r: StateChanged } | null>(null);
  const opener = useOpenerFocus();
  const commands = allowedCommands(business.state, business.mode);
  const phase = business.mode === 'maintenance' ? phaseWord('maintenance') : stateWord(business.state);

  return (
    <ActionPanel
      id="state-panel"
      title={t('ops.state.title', 'State')}
      lead={t('ops.state.lead', 'Now: {phase}.', { phase })}
    >
      {result ? (
        <ResultNote key={result.seq} tone={result.r.remindersPassed.length > 0 ? 'warning' : 'done'}>
          <Changed r={result.r} />
        </ResultNote>
      ) : null}

      {business.state === 'suspended' ? (
        <p className="text-[length:var(--text-sm)]">
          {business.decisionDueOn
            ? t(
                'ops.state.decisionDay',
                'Decision day: {date}. Nothing changes by itself on that day: it only puts the business on the Needs a decision list.',
                { date: dateWord(business.decisionDueOn) },
              )
            : t('ops.state.noAuto', 'Nothing changes by itself. A person decides what happens next.')}
        </p>
      ) : null}

      {commands.length === 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('ops.state.none', 'No state change can be made while the business is in this state.')}
        </p>
      ) : command === null ? (
        <div className="flex flex-wrap gap-2">
          {commands.map((c) => (
            <Button
              key={c}
              id={opener.openerId(c)}
              variant="outline"
              onPress={() => {
                setResult(null);
                setCommand(c);
              }}
            >
              {commandWord(c)}
            </Button>
          ))}
          {!phoneOpen ? (
            <Button id={opener.openerId('phone')} variant="ghost" onPress={() => setPhoneOpen(true)}>
              {t('ops.state.setPhone', 'Set the business phone')}
            </Button>
          ) : null}
        </div>
      ) : (
        <CommandFlow
          key={command}
          businessId={business.id}
          command={command}
          onCancel={() => {
            opener.cancelled(command);
            setCommand(null);
          }}
          onNeedPhone={() => setPhoneOpen(true)}
          onDone={(r) => {
            setCommand(null);
            setResult((x) => ({ seq: (x?.seq ?? 0) + 1, r }));
            onChanged();
          }}
        />
      )}

      {phoneOpen ? (
        <ClinicPhone
          businessId={business.id}
          onCancel={() => {
            opener.cancelled('phone');
            setPhoneOpen(false);
          }}
        />
      ) : null}
    </ActionPanel>
  );
}
