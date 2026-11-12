// "Change stage" (M1-18c2): a lazy chunk in a side sheet on the Lead page. POST /v1/inquiries/{id}/stage with
// `{stage_id, lost_reason_id?, expected_version}`: the fence is the version of the record on screen in the body (the
// route takes no If-Match). A lost stage needs a lost reason from the tenant's list and any other stage must not send
// one (status-rules.ts). Retired stages are not offered (409 inquiry_stage_retired if one is chosen anyway, said in
// words). Moving a closed lead to an open stage reopens it, so the stage can be changed on any lead.
// After a 412 the record is read again (Reload): `lead.version` is the live one, so the next send carries it.
import { useState } from 'react';
import { api } from '@/api/client';
import { entityLabel } from '@/nav/labels';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useLostReasons, useStages } from '@/records/lookups';
import { stageMoveBody } from '@/records/status-rules';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import type { Lead } from './shared';

export interface StageFormProps {
  lead: Lead;
  onClose: () => void;
  onSaved: () => void;
}

export default function StageForm({ lead, onClose, onSaved }: StageFormProps) {
  const stages = useStages();
  const [stageId, setStageId] = useState(NONE);
  const [reasonId, setReasonId] = useState(NONE);
  const chosen = stages.stages.find((s) => s.id === stageId);
  const lostChosen = chosen?.category === 'lost';
  const reasons = useLostReasons(lostChosen);
  const lead1 = lower(entityLabel('inquiry', 'one'));

  const write = useWrite<Record<string, string | number>, { id: string; version: number }>({
    resource: 'inquiries',
    recordId: lead.id,
    precondition: 'none',
    also: [['contacts']],
    deferRefresh: true,
    place: (field) =>
      field === 'stage_id' ? 'stage_id' : field === 'lost_reason_id' ? 'lost_reason_id' : null,
    send: (body, h) =>
      api().POST('/v1/inquiries/{id}/stage', {
        params: { path: { id: lead.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
        body: body as { stage_id: string; lost_reason_id?: string; expected_version?: number },
      }),
  });

  const submit = async () => {
    const move = stageMoveBody(chosen, reasonId === NONE ? null : reasonId, lead.version);
    if (!move.ok) {
      write.errors.applyProblem(
        {
          errors: {
            [move.field]: [
              move.problem === 'stage'
                ? t('leads.stage.pick', 'Pick a stage.')
                : t('leads.stage.reason.required', 'Pick a reason for losing this {lead}.', { lead: lead1 }),
            ],
          },
        },
        400,
      );
      return;
    }
    const written = await write.submit(move.body);
    if (written) onSaved();
  };

  // the current stage is not offered (nothing to change); retired stages are not offered
  const options: SelectOption[] = stages.stages
    .filter((s) => !s.retired_at && s.id !== lead.stage_id)
    .map((s) => ({ id: s.id, label: s.label }));
  const reasonOptions: SelectOption[] = reasons.reasons.map((r) => ({ id: r.id, label: r.label }));

  if (!stages.isLoading && stages.isError)
    return (
      <SheetForm
        write={{
          ...write,
          message: t(
            'leads.stage.unavailable',
            'The stages could not be loaded, so the stage cannot be changed now. Try again later.',
          ),
        }}
        submitLabel={t('leads.stage.submit', 'Change stage')}
        pendingLabel={t('leads.stage.pending', 'Changing…')}
        onSubmit={() => undefined}
        onCancel={onClose}
        onReload={() => undefined}
      >
        {null}
      </SheetForm>
    );

  return (
    <SheetForm
      write={write}
      submitLabel={t('leads.stage.submit', 'Change stage')}
      pendingLabel={t('leads.stage.pending', 'Changing…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.reload()}
    >
      <SelectField
        name="stage_id"
        label={t('leads.stage.label', 'New stage')}
        description={
          lead.outcome === 'open'
            ? undefined
            : t('leads.stage.help', 'Moving a closed {lead} to an open stage reopens it.', { lead: lead1 })
        }
        value={stageId}
        options={options}
        placeholder={t('leads.stage.placeholder', 'Pick a stage')}
        isDisabled={stages.isLoading}
        onChange={(value) => {
          setStageId(value);
          setReasonId(NONE); // a reason belongs to a lost stage only: never carried to another stage
        }}
      />
      {lostChosen ? (
        reasons.isError ? (
          <p className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'leads.stage.reasons.unavailable',
              'The lost reasons could not be loaded, so a {lead} cannot be moved to a lost stage now.',
              { lead: lead1 },
            )}
          </p>
        ) : (
          <SelectField
            name="lost_reason_id"
            label={t('leads.stage.reason', 'Lost reason')}
            value={reasonId}
            options={reasonOptions}
            placeholder={t('leads.stage.reason.placeholder', 'Pick a reason')}
            isDisabled={reasons.isLoading}
            onChange={setReasonId}
          />
        )
      ) : null}
    </SheetForm>
  );
}
