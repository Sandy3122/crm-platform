// The one Delete dialog for settings (PADR-107 point 14, M15-DEL-UI). Every settings screen that deletes something opens
// this, on top of the shared ConfirmDialog (Cancel has the first focus, so Enter on opening never deletes; the dialog is
// named by its title; the red button is the delete).
//
// It reads `GET …/{id}/usage` when it opens (never kept after it closes: `gcTime: 0`) and shows one of four things
// (delete-rules.ts): a plain confirm with "This cannot be undone"; the records that move, counted per kind in plain words,
// with a replacement picker and "Move and delete"; the blockers with what to do (the action is off); or a refusal no move
// mends (the last Location, a built-in item). Warnings never block (owner, 2026-12-23); only the blockers do.
//
// The server's answer is final: it counts again inside its lock. A 409 `in_use` puts the server's own counts in the
// dialog, `last_location` and `built_in` turn it into the refusal, and a 404 (already gone) leaves Close only.
// Kinds and counts only: the only name shown is the item's own and the replacement's (the business's own words).
import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { ApiError, apiErrorFrom, isForbidden } from '@/api/errors';
import { Banner } from '@/components/patterns/states';
import { Checkbox } from '@/components/ui/checkbox';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from './confirm-dialog';
import {
  canConfirm,
  type DeleteView,
  deleteView,
  type FixedRefusal,
  type UsageCount,
  usageOfProblem,
} from './delete-rules';
import { blockerWords, roleWords, usageWords } from './delete-words';
import { NONE, SelectField, type SelectOption } from './form-fields';
import { t } from './t';
import { useWrite, type WriteHeaders } from './write';

type ApiResult<W> = { data?: W; error?: unknown; response: Response };
/** what the dialog shows of a write: its pending state, message, conflict and lock (any body type) */
type Write = Pick<
  ReturnType<typeof useWrite>,
  'pending' | 'message' | 'failures' | 'locked' | 'conflict' | 'reloading' | 'errors'
>;

export interface DeleteDialogProps {
  open: boolean;
  onClose: () => void;
  /** the item's own name (the business's text) */
  name: string;
  /** singular, lower case, for sentences: "stage", "Location" */
  thing: string;
  /** the cache root read again after a delete (the list the item was on) */
  resource: string;
  also?: readonly (readonly unknown[])[];
  /** `GET …/{id}/usage`; left out for a kind without one (an automation): the server's 409 then says what uses it */
  usage?: { key: readonly unknown[]; load: () => Promise<ApiResult<{ usage: UsageCount[] }>> };
  /** `DELETE …/{id}` */
  remove: (h: WriteHeaders) => Promise<ApiResult<unknown>>;
  /** "move and delete": the live items of the same kind that may take its place (the item itself left out) */
  move?: {
    options: SelectOption[];
    /** the picker's label ("Move them to") */
    label?: string;
    send: (
      replacementId: string,
      extra: { grantSameAccess: boolean },
      h: WriteHeaders,
    ) => Promise<ApiResult<unknown>>;
    /** more the move needs once a replacement is picked (a choice field's option map) */
    extra?: (replacementId: string) => ReactNode;
    /** whether those extra choices are made */
    ready?: (replacementId: string) => boolean;
  };
  /** which uses a plain delete refuses (a field: only its stored values); default all */
  refusesDelete?: (u: UsageCount) => boolean;
  /** a refusal the screen already knows (the only Location) */
  refused?: FixedRefusal | null;
  /** a Location: the "same staff access" choice and the visibility warning */
  location?: boolean;
  /** warnings the screen knows itself (an automation's waiting runs); never block */
  warnings?: readonly string[];
  /** another way out when records move (a field with values: archive instead); it runs through the screen's own write */
  instead?: {
    choiceLabel: string;
    moveLabel: string;
    help: string;
    confirmLabel: string;
    pendingLabel: string;
    write: Write;
    run: () => Promise<boolean>;
  };
  /** where focus goes after the delete, when the button that opened the dialog went with the item */
  fallbackFocus?: () => HTMLElement | null;
  /** after the delete: how it went, and the server's answer (an automation's `ended_runs`) */
  onDone?: (how: 'deleted' | 'moved' | 'instead', answer: unknown) => void;
}

/** Blockers that never go away: the dialog does not say "yet" or what would move after them. */
const PERMANENT_BLOCKS: ReadonlySet<string> = new Set(['past_bookings']);
const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const LIST = 'list-disc ps-5 text-[length:var(--text-sm)] text-[var(--color-ink)]';
const capital = (word: string): string => word.charAt(0).toLocaleUpperCase() + word.slice(1);

export function DeleteDialog(props: DeleteDialogProps) {
  const { open, onClose, name, thing, usage, move, location = false } = props;
  const [serverUsage, setServerUsage] = useState<UsageCount[] | null>(null);
  const [refusedHere, setRefusedHere] = useState<FixedRefusal | null>(null);
  const [replacement, setReplacement] = useState(NONE);
  const [grant, setGrant] = useState(false);
  const [way, setWay] = useState<'move' | 'instead'>('move');

  const read = useQuery({
    queryKey: ['setting-usage', ...(usage?.key ?? [])],
    enabled: open && usage !== undefined,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    queryFn: async () => {
      const r = await (usage as NonNullable<typeof usage>).load();
      if (!r.response.ok) throw await apiErrorFrom(r.response, r.error);
      return r.data?.usage ?? [];
    },
  });

  /** what a refusal body says about the item (the server counted inside its lock) */
  const note = (r: ApiResult<unknown>) => {
    if (r.response.ok) return;
    const code = (r.error as { code?: unknown } | undefined)?.code;
    if (code === 'last_location' || code === 'built_in') setRefusedHere(code);
    if (code === 'in_use') {
      const counted = usageOfProblem(r.error);
      if (counted) setServerUsage(counted);
    }
  };
  const messageFor = (error: { status: number; code: string }): string | null => {
    switch (error.code) {
      case 'in_use':
        return t(
          'delete.problem.inUse',
          'Something changed since this opened. The counts here are up to date: check them and try again.',
        );
      case 'last_location':
      case 'built_in':
        return null; // the body says it
      case 'target_invalid':
        return t(
          'delete.problem.target',
          'That one cannot take its place. Pick another {thing} that is in use, of the same kind.',
          { thing },
        );
      case 'too_many_to_move':
        return t(
          'delete.problem.tooMany',
          'Too many records would move at once (more than 10,000). Move some of them by hand first.',
        );
      case 'option_unmapped':
        return t('delete.problem.unmapped', 'Pick where each choice in use goes.');
      case 'last_live_option':
        return t(
          'delete.problem.lastOption',
          'This is the last choice of a required field. Add another choice first.',
        );
      case 'not_found':
        return t(
          'delete.problem.gone',
          'This {thing} is already gone. Close this and the list is read again.',
          {
            thing,
          },
        );
      default:
        return error.status === 403
          ? t('delete.problem.forbidden', 'You do not have permission to delete this {thing}.', { thing })
          : null;
    }
  };
  const common = {
    resource: props.resource,
    ...(props.also ? { also: props.also } : {}),
    precondition: 'none' as const,
    goneOn404: true,
    place: (field: string) => (field === 'replacement_id' ? 'replacement_id' : null),
    messageFor,
  };
  const remove = useWrite<Record<string, never>, unknown>({
    ...common,
    send: async (_body, h) => {
      const r = await props.remove(h);
      note(r);
      return r;
    },
  });
  const moveWrite = useWrite<{ replacement_id: string; grant: boolean }, unknown>({
    ...common,
    send: async (body, h) => {
      const r = await (move as NonNullable<typeof move>).send(
        body.replacement_id,
        { grantSameAccess: body.grant },
        h,
      );
      note(r);
      return r;
    },
  });

  // a dialog opened again starts clean: no old counts, no old choice, no old refusal
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on open only
  useEffect(() => {
    if (!open) return;
    setServerUsage(null);
    setRefusedHere(null);
    setReplacement(NONE);
    setGrant(false);
    setWay('move');
    remove.reset();
    moveWrite.reset();
  }, [open]);

  const counted = serverUsage ?? read.data ?? (usage ? null : []);
  const options = move?.options ?? [];
  const view: DeleteView | null =
    counted === null
      ? null
      : deleteView({
          usage: counted,
          replacements: move ? options.length : 0,
          refused: refusedHere ?? props.refused ?? null,
          ...(props.refusesDelete ? { refusesDelete: props.refusesDelete } : {}),
        });
  const picked = replacement === NONE ? null : replacement;
  const pickedName = picked ? (options.find((o) => o.id === picked)?.label ?? null) : null;
  const forbidden = read.error instanceof ApiError && isForbidden(read.error);
  // the counts could not be read: a plain delete may still be tried, the server refuses with its counts if anything uses it
  const shown: DeleteView = view ?? { mode: 'plain', notes: [] };
  const insteadChosen = shown.mode === 'move' && props.instead !== undefined && way === 'instead';
  const active: Write = insteadChosen
    ? (props.instead as NonNullable<typeof props.instead>).write
    : shown.mode === 'move'
      ? moveWrite
      : remove;
  const ready =
    !forbidden &&
    (counted !== null || read.isError) &&
    (insteadChosen ||
      (canConfirm(shown, picked !== null) &&
        (shown.mode !== 'move' || !picked || (move?.ready?.(picked) ?? true))));

  const confirm = async () => {
    if (insteadChosen) {
      if (await (props.instead as NonNullable<typeof props.instead>).run()) {
        onClose();
        props.onDone?.('instead', null);
      }
      return;
    }
    if (shown.mode === 'move' && picked) {
      const answer = await moveWrite.submit({ replacement_id: picked, grant });
      if (answer === null) return;
      onClose();
      toast(
        t('delete.done.moved', '{Thing} deleted. Its records moved to {to}.', {
          Thing: capital(thing),
          to: pickedName ?? '',
        }),
      );
      props.onDone?.('moved', answer);
      return;
    }
    const answer = await remove.submit({});
    if (answer === null) return;
    onClose();
    toast(t('delete.done', '{Thing} deleted', { Thing: capital(thing) }));
    props.onDone?.('deleted', answer);
  };

  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title={t('delete.title', 'Delete “{name}”?', { name })}
      confirmLabel={
        insteadChosen
          ? (props.instead as NonNullable<typeof props.instead>).confirmLabel
          : shown.mode === 'move'
            ? t('delete.confirm.move', 'Move and delete')
            : t('delete.confirm', 'Delete {thing}', { thing })
      }
      pendingLabel={
        insteadChosen
          ? (props.instead as NonNullable<typeof props.instead>).pendingLabel
          : shown.mode === 'move'
            ? t('delete.pending.move', 'Moving and deleting…')
            : t('delete.pending', 'Deleting…')
      }
      destructive
      confirmDisabled={!ready}
      write={active}
      onConfirm={() => void confirm()}
      {...(props.fallbackFocus ? { fallbackFocus: props.fallbackFocus } : {})}
    >
      {counted === null && !read.isError ? (
        <div className="flex flex-col gap-2">
          <p role="status" className={QUIET}>
            {t('delete.checking', 'Checking what uses it…')}
          </p>
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : forbidden ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('delete.problem.forbidden', 'You do not have permission to delete this {thing}.', { thing })}
        </p>
      ) : (
        <>
          {counted === null ? (
            <p className={QUIET}>
              {t(
                'delete.readFailed',
                'We could not check what uses it. You can still try: nothing is deleted while something uses it.',
              )}
            </p>
          ) : null}
          <ViewBody
            view={shown}
            name={name}
            thing={thing}
            location={location}
            move={move}
            picked={picked}
            pickedName={pickedName}
            onPick={setReplacement}
            grant={grant}
            onGrant={setGrant}
            instead={props.instead}
            way={way}
            onWay={setWay}
            warnings={props.warnings ?? []}
          />
        </>
      )}
    </ConfirmDialog>
  );
}

function Warnings({ lines }: { lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return (
    <Banner
      tone="warning"
      icon={TriangleAlert}
      iconName="TriangleAlert"
      state="delete-warning"
      className="rounded-[var(--radius-control)] border"
    >
      <p className="sr-only">{t('delete.warning', 'Warning')}</p>
      <ul className="flex flex-col gap-1">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </Banner>
  );
}

function ViewBody({
  view,
  name,
  thing,
  location,
  move,
  picked,
  pickedName,
  onPick,
  grant,
  onGrant,
  instead,
  way,
  onWay,
  warnings,
}: {
  view: DeleteView;
  name: string;
  thing: string;
  location: boolean;
  move: DeleteDialogProps['move'];
  picked: string | null;
  pickedName: string | null;
  onPick: (id: string) => void;
  grant: boolean;
  onGrant: (on: boolean) => void;
  instead: DeleteDialogProps['instead'];
  way: 'move' | 'instead';
  onWay: (way: 'move' | 'instead') => void;
  warnings: readonly string[];
}) {
  const noUndo = (
    <p className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
      {t('delete.noUndo', 'This cannot be undone.')}
    </p>
  );

  if (view.mode === 'refused') {
    return (
      <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
        {view.reason === 'last_location'
          ? t(
              'delete.refused.lastLocation',
              'This is your only Location, and a business needs at least one. Add another Location first, then delete this one.',
            )
          : t('delete.refused.builtIn', 'This {thing} is built in, so it cannot be deleted.', { thing })}
      </p>
    );
  }

  if (view.mode === 'blocked') {
    // a resource that was ever booked can never be deleted (proof A8): no "yet", and nothing moves "after that"
    const permanent = view.blocks.some((u) => PERMANENT_BLOCKS.has(u.kind));
    return (
      <>
        <Banner
          tone="danger"
          icon={TriangleAlert}
          iconName="TriangleAlert"
          state="delete-blocked"
          className="rounded-[var(--radius-control)] border"
        >
          <p className="font-medium">
            {permanent
              ? t('delete.blocked.permanent', 'It cannot be deleted:')
              : t('delete.blocked', 'It cannot be deleted yet:')}
          </p>
          <ul className={`${LIST} mt-1`}>
            {view.blocks.map((u) => (
              <li key={u.kind}>{blockerWords(u)}</li>
            ))}
          </ul>
        </Banner>
        {view.others.length > 0 && !permanent ? (
          <div className="flex flex-col gap-1">
            <p className={QUIET}>
              {t('delete.blocked.after', 'After that, these move to another {thing} you pick:', { thing })}
            </p>
            <ul className={LIST}>
              {view.others.map((u) => (
                <li key={u.kind}>{usageWords(u)}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </>
    );
  }

  if (view.mode === 'plain') {
    return (
      <>
        {view.notes.length > 0 ? (
          <Warnings
            lines={[
              t('delete.plain.notes', 'These stop using it: {list}.', {
                list: view.notes.map(usageWords).join(', '),
              }),
            ]}
          />
        ) : null}
        <Warnings lines={warnings} />
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('delete.plain', 'Nothing uses “{name}”. It is deleted for good.', { name })}
        </p>
        {noUndo}
      </>
    );
  }

  // records move
  const roleLines = view.roles.map((r) => roleWords(r, pickedName));
  const locationLines = location
    ? [
        pickedName
          ? t('delete.location.visible', 'The moved records become visible to the staff of {to}.', {
              to: pickedName,
            })
          : t(
              'delete.location.visibleAny',
              'The moved records become visible to the staff of the Location you pick.',
            ),
      ]
    : [];
  return (
    <>
      <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
        {t(
          'delete.move.lead',
          'Records still use “{name}”. They move to another {thing}, then it is deleted.',
          {
            name,
            thing,
          },
        )}
      </p>
      {view.moves.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className={QUIET}>{t('delete.move.what', 'What moves:')}</p>
          <ul className={LIST}>
            {view.moves.map((u) => (
              <li key={u.kind}>{usageWords(u)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {view.removes.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className={QUIET}>{t('delete.move.removed', 'What is removed with it:')}</p>
          <ul className={LIST}>
            {view.removes.map((u) => (
              <li key={u.kind}>{usageWords(u)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {instead ? (
        <RadioGroup
          aria-label={t('delete.way', 'What to do')}
          value={way}
          onChange={(v) => onWay(v === 'instead' ? 'instead' : 'move')}
          className="gap-2"
        >
          <Radio value="move">{instead.moveLabel}</Radio>
          <Radio value="instead">
            <span className="flex flex-col">
              <span>{instead.choiceLabel}</span>
              <span className={QUIET}>{instead.help}</span>
            </span>
          </Radio>
        </RadioGroup>
      ) : null}
      {instead && way === 'instead' ? null : view.noReplacement ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('delete.move.none', 'There is no other {thing} to move them to. Add one first.', { thing })}
        </p>
      ) : view.tooMany ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t(
            'delete.move.tooMany',
            'More than 10,000 records would move, which is more than one delete can do. Move some of them by hand first.',
          )}
        </p>
      ) : (
        <>
          <SelectField
            name="replacement_id"
            label={move?.label ?? t('delete.move.to', 'Move them to')}
            value={picked ?? NONE}
            options={move?.options ?? []}
            placeholder={t('delete.move.pick', 'Pick one')}
            onChange={onPick}
            isRequired
          />
          {location ? (
            <div className="flex flex-col gap-1">
              <Checkbox isSelected={grant} onChange={onGrant}>
                {pickedName
                  ? t('delete.location.grant', 'Give the same staff access at {to}', { to: pickedName })
                  : t('delete.location.grantAny', 'Give the same staff access at the Location you pick')}
              </Checkbox>
              <p className={`${QUIET} ps-6`}>
                {t(
                  'delete.location.grant.help',
                  'Off: staff whose access is only at “{name}” lose it. On: they get the same role at the new Location.',
                  { name },
                )}
              </p>
            </div>
          ) : null}
          {picked && move?.extra ? move.extra(picked) : null}
        </>
      )}
      <Warnings lines={[...roleLines, ...locationLines, ...warnings]} />
      {instead && way === 'instead' ? null : (
        <p className={QUIET}>
          {t('delete.history', 'History keeps the old name: past entries show “{name} (deleted)”.', { name })}
        </p>
      )}
      {noUndo}
    </>
  );
}
