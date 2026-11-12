// The Deal record's actions (M1-18c2): "New deal" (on a Lead's page), "Edit", "Close deal" (a confirm dialog: won or
// lost, with the reason when lost) and "Reopen deal" (runs at once). Close is shown on an open deal and Reopen on a
// closed one, so neither can be asked of a deal in the wrong state; if the screen was out of date the server's 409
// `deal_closed` (or 400 `already_open`) is explained and the record is read again. The close and reopen routes carry no
// version fence in the contract (no If-Match, no expected_version), so there is no Reload here: the record is simply read
// again. The lost reason is the code of one of the tenant's lost reasons (the Deal's `lost_reason` is a free code
// and the API has no list of deal reasons of its own; this is the nearest list there is).
// The buttons show for everyone: the client has no permissions source, so a 403 is shown in words.
import { Pencil, Plus, RotateCcw, XCircle } from 'lucide-react';
import { lazy, type ReactNode, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Label } from '@/components/ui/label';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { useRecordAction } from '@/records/action';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { FieldErrorText, NONE, SelectField } from '@/records/form-fields';
import { FormSheet } from '@/records/form-sheet';
import { useLocations, useLostReasons } from '@/records/lookups';
import { closeDealBody, isDealReasonCode } from '@/records/status-rules';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { amountOf, type Deal, useDealRecord } from './shared';

const DealForm = lazy(() => import('./form'));

/** "New deal" for a Lead's page: the lead is fixed. After a save it opens the new Deal. */
export function NewDealButton({ lead }: { lead: { id: string; location_id: string; contact_id: string } }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const deal1 = lower(entityLabel('deal', 'one'));
  return (
    <>
      <Button variant="outline" onPress={() => setOpen(true)}>
        <Icon icon={Plus} name="Plus" className="size-4" />
        {t('deals.new', 'New {deal}', { deal: deal1 })}
      </Button>
      <FormSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('deals.new', 'New {deal}', { deal: deal1 })}
        description={t('deals.form.description', 'A {deal} from this {lead}: what it is worth and where.', {
          deal: deal1,
          lead: lower(entityLabel('inquiry', 'one')),
        })}
        fields={3}
      >
        <DealForm
          lead={lead}
          onClose={() => setOpen(false)}
          onSaved={(written) => {
            setOpen(false);
            toast(t('deals.created', '{deal} created', { deal: entityLabel('deal', 'one') }));
            void navigate(recordPath('deal', written.id));
          }}
        />
      </FormSheet>
    </>
  );
}

/** The Close deal dialog: the outcome, the reason when lost, then the confirm. */
function CloseDealDialog({
  deal,
  open,
  onClose,
  fallbackFocus,
}: {
  deal: Deal;
  open: boolean;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const [outcome, setOutcome] = useState<'won' | 'lost' | null>(null);
  const [reason, setReason] = useState(NONE);
  const [outcomeError, setOutcomeError] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const reasons = useLostReasons(open);
  // only reasons whose key fits the Deal's code are offered (the server would refuse any other)
  const offered = reasons.reasons.filter((r) => isDealReasonCode(r.key));
  const deal1 = lower(entityLabel('deal', 'one'));

  const write = useWrite<{ outcome: 'won' | 'lost'; lost_reason?: string }, { id: string; version: number }>({
    resource: 'deals',
    recordId: deal.id,
    precondition: 'none',
    also: [['contacts']],
    // under the Lost reason select when it is on screen; otherwise in the dialog's message
    place: (field) => (field === 'lost_reason' && outcome === 'lost' ? 'lost_reason' : null),
    // a deal has no stages: the general sentence would talk about one
    messageFor: (error) =>
      error.code === 'lost_reason_not_allowed'
        ? t(
            'deals.close.reasonNotAllowed',
            'A reason applies only when the {deal} is lost. Remove the reason.',
            {
              deal: deal1,
            },
          )
        : null,
    send: (body, h) =>
      api().POST('/v1/deals/{id}/close', {
        params: { path: { id: deal.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });

  const confirm = async () => {
    const key = offered.find((r) => r.id === reason)?.key ?? null;
    const body = closeDealBody(outcome, key);
    if (!body.ok) {
      // under the field that is missing, the same place a server refusal of it goes; focus follows
      if (body.problem === 'outcome') {
        setOutcomeError(t('deals.close.outcome.required', 'Choose won or lost.'));
      } else {
        write.errors.applyProblem(
          {
            errors: {
              lost_reason: [
                t('deals.close.reason.required', 'Pick a reason for losing this {deal}.', { deal: deal1 }),
              ],
            },
          },
          400,
        );
      }
      setChecks((n) => n + 1);
      return;
    }
    setOutcomeError(null);
    const done = await write.submit(body.body);
    if (done) {
      // asked again later (after a reopen) it starts clean: no outcome or reason left from this time
      setOutcome(null);
      setReason(NONE);
      write.reset();
      onClose();
      toast(t('deals.closed', '{deal} closed', { deal: entityLabel('deal', 'one') }));
    }
  };

  return (
    <ConfirmDialog
      open={open}
      onClose={() => {
        setOutcome(null);
        setReason(NONE);
        setOutcomeError(null);
        write.reset();
        onClose();
      }}
      title={t('deals.close.title', 'Close this {deal}?', { deal: deal1 })}
      description={t(
        'deals.close.description',
        'Choose how it ended. You can reopen a closed {deal} later.',
        { deal: deal1 },
      )}
      confirmLabel={t('deals.close.confirm', 'Close {deal}', { deal: deal1 })}
      pendingLabel={t('deals.close.pending', 'Closing…')}
      onConfirm={() => void confirm()}
      write={write}
      checks={checks}
      fallbackFocus={fallbackFocus}
    >
      <RadioGroup
        value={outcome ?? ''}
        onChange={(value) => {
          setOutcome(value === 'won' ? 'won' : 'lost');
          setOutcomeError(null);
          write.errors.clear();
        }}
        isInvalid={Boolean(outcomeError)}
        aria-describedby={outcomeError ? 'close-outcome-error' : undefined}
      >
        <Label>{t('deals.close.outcome', 'Outcome')}</Label>
        <Radio value="won">{t('deals.close.won', 'Won')}</Radio>
        <Radio value="lost" isDisabled={reasons.isError}>
          {t('deals.close.lost', 'Lost')}
        </Radio>
      </RadioGroup>
      {outcomeError ? <FieldErrorText id="close-outcome-error">{outcomeError}</FieldErrorText> : null}
      {reasons.isError ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'deals.close.reasons.unavailable',
            'The lost reasons could not be loaded, so a {deal} cannot be closed as lost now. It can still be closed as won.',
            { deal: deal1 },
          )}
        </p>
      ) : null}
      {outcome === 'lost' && !reasons.isError ? (
        <SelectField
          name="lost_reason"
          label={t('deals.close.reason', 'Lost reason')}
          value={reason}
          options={offered.map((r) => ({ id: r.id, label: r.label }))}
          placeholder={t('deals.close.reason.placeholder', 'Pick a reason')}
          isDisabled={reasons.isLoading}
          onChange={setReason}
        />
      ) : null}
    </ConfirmDialog>
  );
}

/** The Deal record's header actions, and the message for what goes wrong with Reopen, to draw under the header. */
export function useDealActions(deal: Deal): { actions: ReactNode; banner: ReactNode } {
  const [editing, setEditing] = useState(false);
  const [closing, setClosing] = useState(false);
  const read = useDealRecord(deal.id);
  const locations = useLocations();
  const etag = read.data?.etag ?? null;
  const deal1 = lower(entityLabel('deal', 'one'));
  const closed = deal.outcome !== 'open';
  const closeRef = useRef<HTMLButtonElement>(null);

  const reopen = useRecordAction<Record<string, never>>({
    resource: 'deals',
    recordId: deal.id,
    also: [['contacts']],
    // the screen's own words for it (the tenant's word for the record)
    messageFor: (error) =>
      error.code === 'deal_closed'
        ? t('deals.problem.closed', 'This {deal} is closed. Reopen it to change it.', { deal: deal1 })
        : null,
    send: (_body, h) =>
      api().POST('/v1/deals/{id}/reopen', {
        params: { path: { id: deal.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
      }),
  });
  const doReopen = async () => {
    const done = await reopen.write.submit({});
    if (done) toast(t('deals.reopened', '{deal} reopened', { deal: entityLabel('deal', 'one') }));
  };

  const actions = (
    <>
      <Button variant="outline" onPress={() => setEditing(true)}>
        <Icon icon={Pencil} name="Pencil" className="size-4" />
        {t('deals.edit', 'Edit {deal}', { deal: deal1 })}
      </Button>
      {closed ? (
        <Button
          ref={reopen.buttonRef}
          variant="outline"
          onPress={() => void doReopen()}
          isPending={reopen.write.pending}
        >
          {({ isPending }) =>
            isPending ? (
              <>
                <Spinner decorative size="sm" />
                {t('deals.reopening', 'Reopening…')}
              </>
            ) : (
              <>
                <Icon icon={RotateCcw} name="RotateCcw" className="size-4" />
                {t('deals.reopen', 'Reopen {deal}', { deal: deal1 })}
              </>
            )
          }
        </Button>
      ) : (
        <Button
          ref={closeRef}
          variant="outline"
          onPress={() => {
            reopen.write.reset();
            setClosing(true);
          }}
        >
          <Icon icon={XCircle} name="XCircle" className="size-4" />
          {t('deals.close', 'Close {deal}', { deal: deal1 })}
        </Button>
      )}
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('deals.edit', 'Edit {deal}', { deal: deal1 })}
        // the amount comes from the loaded record (left out when the viewer may not read revenue), never from the form
        description={
          amountOf(deal, locations.placeFor(deal.location_id))
            ? t(
                'deals.form.edit.description.named',
                'Change the amount, currency or Location of the {deal} worth {amount}.',
                { deal: deal1, amount: amountOf(deal, locations.placeFor(deal.location_id)) },
              )
            : t('deals.form.edit.description', 'Change the Location of this {deal}.', { deal: deal1 })
        }
        fields={3}
      >
        <DealForm
          deal={deal}
          etag={etag}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            toast(t('deals.saved', '{deal} saved', { deal: entityLabel('deal', 'one') }));
          }}
        />
      </FormSheet>
      <CloseDealDialog
        deal={deal}
        open={closing}
        onClose={() => setClosing(false)}
        // after closing, the Close button is replaced by Reopen: focus goes there
        fallbackFocus={() => reopen.buttonRef.current ?? closeRef.current}
      />
    </>
  );
  return { actions, banner: reopen.banner };
}
