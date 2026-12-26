// "Used by" (M16-08d B6): before a stage, a field or one of its choices is retired, the automations that use it are named.
// GET /v1/workflow-uses answers whether, and which. It is a warning, never a block: when the answer cannot be read (no right, no
// connection) the retire goes on, and the page says that it could not check. The record's id is in the request only: the answer
// is not kept after the dialog or note that asked goes away (`gcTime: 0`). Names of automations are shown only when the server sends
// them (the person has `workflows.view`); otherwise the sentence says only that running automations may use it.
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { useFormErrors } from '@/components/patterns/form-pattern';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { t } from '@/records/t';

export type UsedKind = 'stage' | 'field' | 'option' | 'tag' | 'template' | 'url_name';
export type Uses = components['schemas']['WorkflowUses'];
type Automation = Uses['automations'][number];

export function useUses(kind: UsedKind, id: string, enabled = true) {
  return useQuery({
    queryKey: ['workflow-uses', kind, id],
    enabled,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    queryFn: async () => unwrap(await api().GET('/v1/workflow-uses', { params: { query: { kind, id } } })),
  });
}

/** One automation, in words: its name, whether it is paused, and where it uses the record. The name is the business's own text. */
function lineOf(a: Automation): string {
  const where = a.where.map((w) =>
    w === 'condition'
      ? t('usedBy.where.condition', 'a condition')
      : w === 'start_filter'
        ? t('usedBy.where.start', 'its start')
        : t('usedBy.where.step', 'a step'),
  );
  const version = a.in.includes('published')
    ? t('usedBy.in.published', 'the running version')
    : t('usedBy.in.draft', 'a draft');
  const paused = a.status === 'paused' ? ` (${t('usedBy.paused', 'paused')})` : '';
  return t('usedBy.line', '{name}{paused}: {where}, in {version}', {
    name: a.name,
    paused,
    where: where.join(', '),
    version,
  });
}

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const failedWords = (): string => t('usedBy.failed', 'We could not check which automations use this.');

/** What the answer says, as a warning. Nothing when nothing uses the record. */
export function UsedByList({ uses }: { uses: Uses }) {
  if (!uses.used) return null;
  return (
    <div className="flex flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-ink)]" data-used-by="">
      <p className="font-medium">
        {uses.automations.length > 0
          ? t('usedBy.some', 'Automations use this. After it is retired they may stop at that point.')
          : t(
              'usedBy.unnamed',
              'Running automations may use this. After it is retired they may stop at that point.',
            )}
      </p>
      {uses.automations.length > 0 ? (
        <ul className="list-disc ps-5">
          {uses.automations.map((a) => (
            <li key={a.id}>{lineOf(a)}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The warning for a record, asked for while it is on the screen (a dialog or a form that is about retiring it). */
export function UsedByNote({ kind, id, enabled = true }: { kind: UsedKind; id: string; enabled?: boolean }) {
  const uses = useUses(kind, id, enabled);
  // the waiting line is a live region that is on the page before its text, or a reader would not say it
  const [live, setLive] = useState(false);
  useEffect(() => setLive(true), []);
  if (!enabled) return null;
  if (uses.status === 'pending')
    return (
      <p role="status" className={QUIET}>
        {live ? t('usedBy.checking', 'Checking which automations use this…') : null}
      </p>
    );
  if (uses.status === 'error') return <p className={QUIET}>{failedWords()}</p>;
  if (!uses.data.used) return <p className={QUIET}>{t('usedBy.none', 'No automation uses it.')}</p>;
  return <UsedByList uses={uses.data} />;
}

/**
 * Asks first only when an automation uses the record. `ask(id, go)` looks it up and goes on at once when nothing uses it. It opens
 * the warning when something uses it, and also when the look-up failed (the dialog says so); "Retire anyway" then calls `go`.
 */
export function useRetireGate(kind: UsedKind, labels: { title: string; confirm: string; pending: string }) {
  // `uses` is null when the look-up failed: the dialog says so and still lets the retire go on, never silently
  const [state, setState] = useState<{ uses: Uses | null; go: () => void } | null>(null);
  const [checking, setChecking] = useState(false);
  const errors = useFormErrors();
  const ask = useCallback(
    async (id: string, go: () => void) => {
      setChecking(true);
      let uses: Uses | null = null;
      try {
        uses = await unwrap(await api().GET('/v1/workflow-uses', { params: { query: { kind, id } } }));
      } catch {
        uses = null;
      }
      setChecking(false);
      if (uses === null || uses.used) setState({ uses, go });
      else go();
    },
    [kind],
  );
  const dialog: ReactNode = (
    <ConfirmDialog
      open={state !== null}
      onClose={() => setState(null)}
      title={labels.title}
      confirmLabel={labels.confirm}
      pendingLabel={labels.pending}
      destructive
      write={{
        pending: false,
        message: null,
        failures: 0,
        locked: false,
        conflict: false,
        reloading: false,
        errors,
      }}
      onConfirm={() => {
        const go = state?.go;
        setState(null);
        go?.();
      }}
    >
      {state ? state.uses ? <UsedByList uses={state.uses} /> : <p>{failedWords()}</p> : null}
    </ConfirmDialog>
  );
  return { ask, checking, dialog };
}
