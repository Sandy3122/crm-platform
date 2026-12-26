// The rules of one platform on Ads > What is sent (M16-12b): "when this happens, send this name". A row has its own On switch, a
// note for what the server warns about (never a stop), Edit and Remove. A rule whose stage was retired or whose value field is
// gone counts as off until it is changed: the row says so. Add and Edit open one sheet; Remove asks first (the red button).
import { ListChecks, Pencil, Plus, Trash2 } from 'lucide-react';
import { type RefObject, useState } from 'react';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { QUIET, QueryBody, Region } from './parts';
import { changeRule, removeRule, useAdWrite, useRules } from './results-data';
import { Notes, Problem, useCanChange } from './results-parts';
import { RuleForm } from './results-rule-form';
import { type AdRule, isOffByItself, type PlatformKey, rulesOf } from './results-rules';
import {
  channelName,
  eventName,
  platformName,
  savedNothingSent,
  valueWords,
  waitWords,
} from './results-words';

type Target = { id?: string; row?: AdRule };

function Row({
  r,
  sending,
  onEdit,
  onRemove,
}: {
  r: AdRule;
  /** this system can send to the platform at all */
  sending: boolean;
  onEdit: (r: AdRule) => void;
  onRemove: (r: AdRule) => void;
}) {
  const can = useCanChange();
  const stages = useStages();
  const locations = useLocations();
  const write = useAdWrite<{ enabled: boolean }, AdRule>({
    recordId: r.id,
    version: r.version,
    send: changeRule(r.id),
    row: true,
    gone: true,
  });
  const stage = r.stage_id ? (stages.nameOf(r.stage_id) ?? unknownStage()) : null;
  const place = locations.nameOf(r.location_id);
  const off = isOffByItself(r);
  const name = `${eventName(r.event)}${stage ? `: ${stage}` : ''}`;
  return (
    <TableRow data-rule={r.id}>
      <TableCell className="min-w-48">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--color-ink)]">{eventName(r.event)}</span>
          {r.channel === 'whatsapp' ? <Badge variant="secondary">{channelName('whatsapp')}</Badge> : null}
          {off ? (
            <Badge variant="warning">{t('ads.results.rule.offByItself', 'Off until changed')}</Badge>
          ) : null}
        </div>
        {stage ? <p className={QUIET}>{stage}</p> : null}
        {place ? (
          <p className={QUIET}>{t('ads.results.rule.onlyIn', 'Only for {place}', { place })}</p>
        ) : null}
        {r.warnings.length > 0 ? (
          <div className="mt-2">
            <Notes codes={r.warnings} label={t('ads.results.rule.notes', 'Notes about this rule')} />
          </div>
        ) : null}
        <Problem message={write.message} />
      </TableCell>
      <TableCell className="min-w-44">
        <bdi dir="ltr" className="break-all">
          {r.target}
        </bdi>
      </TableCell>
      <TableCell className="whitespace-nowrap">{waitWords(r.wait_minutes)}</TableCell>
      <TableCell className="whitespace-nowrap">
        <bdi dir="ltr">{valueWords(r.value_mode, r.value_amount, r.currency)}</bdi>
      </TableCell>
      <TableCell>
        {can ? (
          <Switch
            isSelected={r.enabled}
            isDisabled={write.pending}
            aria-label={t('ads.results.rule.switch', 'Rule on: {name}', { name })}
            onChange={(enabled) =>
              void write.submit({ enabled }).then((saved) => {
                if (!saved) return;
                toast(
                  !sending
                    ? savedNothingSent()
                    : enabled
                      ? t('ads.results.rule.switchedOn', 'Rule switched on. It counts from now.')
                      : t('ads.results.rule.switchedOff', 'Rule switched off.'),
                );
              })
            }
          />
        ) : r.enabled ? (
          t('ads.results.rule.isOn', 'On')
        ) : (
          t('ads.results.rule.isOff', 'Off')
        )}
      </TableCell>
      {can ? (
        <TableCell>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" size="sm" data-edit-rule={r.id} onPress={() => onEdit(r)}>
              <Icon icon={Pencil} name="Pencil" className="size-4" />
              {t('ads.results.rule.edit', 'Edit')}
              <span className="sr-only">{`: ${name}`}</span>
            </Button>
            <Button variant="outline" size="sm" data-remove-rule={r.id} onPress={() => onRemove(r)}>
              <Icon icon={Trash2} name="Trash2" className="size-4" />
              {t('ads.results.rule.remove', 'Remove')}
              <span className="sr-only">{`: ${name}`}</span>
            </Button>
          </div>
        </TableCell>
      ) : null}
    </TableRow>
  );
}

function RemoveDialog({
  rule,
  onClose,
  fallbackFocus,
}: {
  rule: AdRule | null;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const write = useAdWrite<object, { id: string }>({
    ...(rule ? { recordId: rule.id, version: rule.version } : {}),
    send: removeRule(rule?.id ?? ''),
    row: true,
    gone: true,
  });
  const close = () => {
    write.reset();
    onClose();
  };
  return (
    <ConfirmDialog
      open={rule !== null}
      onClose={close}
      title={t('ads.results.rule.remove.title', 'Remove this rule?')}
      description={t(
        'ads.results.rule.remove.description',
        'Nothing new is sent for it. What was already sent stays at the platform. The record that keeps a result from being sent twice is kept.',
      )}
      confirmLabel={t('ads.results.rule.remove.confirm', 'Remove rule')}
      pendingLabel={t('ads.results.rule.remove.pending', 'Removing…')}
      destructive
      write={write}
      fallbackFocus={fallbackFocus}
      onConfirm={() =>
        void write.submit({}).then((done) => {
          if (!done) return;
          toast(t('ads.results.rule.removed', 'Rule removed.'));
          close();
        })
      }
    />
  );
}

export function RulesSection({
  platform,
  sending,
  headingRef,
}: {
  platform: PlatformKey;
  sending: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const can = useCanChange();
  const query = useRules();
  const [sheet, setSheet] = useState<Target | null>(null);
  const [removing, setRemoving] = useState<AdRule | null>(null);
  const rules = rulesOf(query.data ?? [], platform);
  // the sheet works from the row as it was when it opened; a list read again behind it never changes what it started from
  const live = sheet?.id ? rules.find((r) => r.id === sheet.id) : undefined;
  const gone = sheet?.id !== undefined && query.status === 'success' && live === undefined;
  const lead = lower(entityLabel('inquiry', 'one'));
  const label = t('ads.results.rules.title', 'Rules');
  return (
    <RecordSection
      title={label}
      description={t(
        'ads.results.rules.description',
        'When a {lead} reaches a moment on the left, the name on the right is sent to {platform}. Each rule sends once per {lead}.',
        { lead, platform: platformName(platform) },
      )}
      {...(can
        ? {
            action: (
              <Button data-add-rule onPress={() => setSheet({})}>
                <Icon icon={Plus} name="Plus" className="size-4" />
                {t('ads.results.rules.add', 'Add rule')}
              </Button>
            ),
          }
        : {})}
      stacked
    >
      <QueryBody
        resource={t('ads.results.thisPage', 'ad results')}
        query={query}
        isEmpty={rules.length === 0}
        loading="table"
        empty={
          <EmptyPlace
            icon={ListChecks}
            iconName="ListChecks"
            title={t('ads.results.rules.empty.title', 'No rules yet')}
            description={t(
              'ads.results.rules.empty.description',
              'Nothing is sent until you add one. For example: when a {lead} is qualified, send QualifiedLead.',
              { lead },
            )}
          />
        }
      >
        <Region label={label}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('ads.results.rules.col.event', 'When this happens')}</TableHead>
                <TableHead scope="col">{t('ads.results.rules.col.name', 'Name sent')}</TableHead>
                <TableHead scope="col">{t('ads.results.rules.col.wait', 'Waits')}</TableHead>
                <TableHead scope="col">{t('ads.results.rules.col.value', 'Value')}</TableHead>
                <TableHead scope="col">{t('ads.results.rules.col.on', 'On')}</TableHead>
                {can ? (
                  <TableHead scope="col">
                    <span className="sr-only">{t('ads.results.rules.col.actions', 'Actions')}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rules.map((r) => (
                <Row
                  key={r.id}
                  r={r}
                  sending={sending}
                  onEdit={(x) => setSheet({ id: x.id, row: x })}
                  onRemove={setRemoving}
                />
              ))}
            </TableBody>
          </Table>
        </Region>
      </QueryBody>
      <FormSheet
        open={sheet !== null}
        onClose={() => setSheet(null)}
        title={
          sheet?.id
            ? t('ads.results.rule.editTitle', 'Edit rule')
            : t('ads.results.rule.addTitle', 'Add rule')
        }
        description={t(
          'ads.results.rule.sheetDescription',
          'Notes about a name or a waiting time are shown after you save. None of them stops you.',
        )}
        fields={5}
      >
        {sheet ? (
          <RuleForm
            key={sheet.id ?? 'new'}
            platform={platform}
            {...(sheet.row ? { row: sheet.row } : {})}
            gone={gone}
            onClose={() => setSheet(null)}
            onSaved={(created) =>
              toast(
                !sending
                  ? savedNothingSent()
                  : created
                    ? t('ads.results.rule.added', 'Rule added.')
                    : t('ads.results.rule.saved', 'Rule saved.'),
              )
            }
          />
        ) : null}
      </FormSheet>
      <RemoveDialog
        rule={removing}
        onClose={() => setRemoving(null)}
        fallbackFocus={() => headingRef.current}
      />
    </RecordSection>
  );
}
