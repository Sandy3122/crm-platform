// What the Automations screens read and write (M6-16, M6-17, M16-08d). Every read is a TanStack Query under a key that
// starts with `automations` and holds IDS and whole numbers only - never a workflow name, never the id of a person's
// record in a way that could be read as personal data. The cache is in memory and clearClientState() empties it with the
// rest (api/clear.ts), so nothing new needs registering.
//
// Writes: a draft save and a rename carry the version the screen read (`If-Match`, the ETag of the draft read); a stale
// one is 412 and a missing one on a draft made of Setups is 428. Publish carries the same version (412 when another save
// came first); pause, resume and archive carry none.
// Each submit carries one Idempotency-Key (kept only for an identical re-send after an unknown outcome, write-rules.ts).
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useRef, useState } from 'react';
import { api, etagOf, unwrap } from '@/api/client';
import { type ApiError, isForbidden } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useCursorList } from '@/records/hooks';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';
import { createKeyKeeper, isUnknownOutcome } from '@/records/write-rules';

type S = components['schemas'];
export type WorkflowSummary = S['WorkflowSummary'];
export type Workflow = S['Workflow'];
export type DraftView = S['WorkflowDraftView'];
export type DraftInput = S['WorkflowDraftInput'];
export type WorkflowCheck = S['WorkflowCheck'];
export type Choices = S['WorkflowChoices'];
export type ConditionFields = S['WorkflowConditionFields'];
export type ActionFields = S['WorkflowActionFields'];
export type WorkflowVersion = S['WorkflowVersion'];
export type WorkflowRun = S['WorkflowRun'];
export type Catalogue = S['WorkflowCatalogue'];

export const ROOT = 'automations';
/**
 * The draft being edited has its own root, outside `automations`: a write that makes the `automations` keys stale (a rename, a
 * pause, the publish) must never read the draft again under a page that holds unsaved work. Only the builder reads it again, when
 * the person asks for the newest version.
 */
export const DRAFT_ROOT = 'automation-draft';
export const LIST_PATH = '/automations/workflows';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The address carries a workflow id and nothing else; anything else is treated as "no workflow asked for". */
export const isWorkflowId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

/* ---- reads ---- */

/** The tenant's workflows, oldest first, one page at a time. */
export function useWorkflows() {
  return useCursorList<WorkflowSummary>({
    key: [ROOT, 'list'],
    fetcher: (cursor) => api().GET('/v1/workflows', { params: { query: cursor ? { cursor } : {} } }),
  });
}

export function useWorkflow(id: string | null) {
  return useQuery({
    queryKey: [ROOT, 'workflow', id ?? ''],
    enabled: id !== null,
    queryFn: async () =>
      unwrap(await api().GET('/v1/workflows/{id}', { params: { path: { id: id ?? '' } } })),
  });
}

/** The published versions, newest first. Read only when the version list is open. */
export function useVersions(id: string | null, enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'versions', id ?? ''],
    enabled: id !== null && enabled,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/workflows/{id}/versions', { params: { path: { id: id ?? '' } } })))
        .data,
  });
}

/** One published version with its definition: what numbers the Setups a run belonged to. Kept for the page's life, read once. */
export function useVersion(id: string, version: number) {
  return useQuery({
    queryKey: [ROOT, 'version', id, version],
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async () =>
      unwrap(await api().GET('/v1/workflows/{id}/versions/{version}', { params: { path: { id, version } } })),
  });
}

/** The runs of one workflow, newest first. `state` narrows it; undefined is every state. */
export function useRuns(id: string | null, state?: WorkflowRun['state'], setupId?: string) {
  return useCursorList<WorkflowRun>({
    key: [ROOT, 'runs', id ?? '', state ?? 'all', setupId ?? 'all'],
    enabled: id !== null,
    fetcher: (cursor) =>
      api().GET('/v1/workflows/{id}/runs', {
        params: {
          path: { id: id ?? '' },
          query: {
            ...(cursor ? { cursor } : {}),
            ...(state ? { state } : {}),
            ...(setupId ? { setup_id: setupId } : {}),
          },
        },
      }),
  });
}

/** One run with its step history. */
export function useRun(workflowId: string, runId: string | null) {
  return useQuery({
    queryKey: [ROOT, 'run', workflowId, runId ?? ''],
    enabled: runId !== null,
    queryFn: async () =>
      unwrap(
        await api().GET('/v1/workflows/{id}/runs/{run_id}', {
          params: { path: { id: workflowId, run_id: runId ?? '' } },
        }),
      ),
  });
}

/**
 * What a workflow may be built from. The same for every tenant and it never changes inside a session, so it is read
 * once and kept: `staleTime: Infinity`.
 */
export function useCatalogue(enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'catalogue'],
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => unwrap(await api().GET('/v1/workflow-catalogue')),
  });
}

/**
 * The draft to edit and the version it was read at. It is read once and kept as it is: a re-read on a window focus would
 * not change what the person is typing (the builder holds its own copy), and a copy of a business's own words does not
 * stay in memory once the page is left (`gcTime: 0`).
 */
export function useDraft(id: string | null) {
  return useQuery({
    queryKey: [DRAFT_ROOT, id ?? ''],
    enabled: id !== null,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async () => {
      const result = await api().GET('/v1/workflows/{id}/draft', { params: { path: { id: id ?? '' } } });
      const view = await unwrap(result);
      return { view, etag: etagOf(result.response) };
    },
  });
}

/** The fields and facts a condition may name, the same for every visit of a session. */
export function useConditionFields(enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'condition-fields'],
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/workflow-condition-fields')),
  });
}

/** The fields a "change a field" step may set, and the values of a lead it may copy. */
export function useActionFields(enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'action-fields'],
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/workflow-action-fields')),
  });
}

/** The choices of every list a condition or an action may name, and the limits of an automation made of Setups. */
export function useChoices(enabled = true) {
  return useQuery({
    queryKey: [ROOT, 'choices'],
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/workflow-choices')),
  });
}

/**
 * The tenant's own tag list (PADR-086), read for the tag steps and the tag conditions. Retired tags are included,
 * because a step that REMOVES a retired tag is still allowed; the editor marks them.
 */
export function useContactTagList() {
  return useQuery({
    queryKey: ['contact-tags', 'all'],
    retry: false,
    staleTime: 60_000,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/contact-tags', { params: { query: { include_retired: true } } })))
        .data,
  });
}

/* ---- writes ---- */

/** The words of a refusal the shared ones do not cover; null means the shared words are right. */
export function refusalWords(error: ApiError): string | null {
  // an address refusal (403 ip_not_allowed) is not a permission: null leaves it to the shared words
  if (isForbidden(error)) {
    return t(
      'automations.error.notPermitted',
      'You do not have permission to do this. Publishing also needs the permissions of its steps.',
    );
  }
  if (error.status === 404) {
    return t(
      'automations.error.gone',
      'This automation could not be found, or this cannot be done in its state. The page shows the latest state.',
    );
  }
  if (error.status === 409) {
    return t(
      'automations.error.conflict',
      'This changed while you were working. The page shows the latest state; check it and try again.',
    );
  }
  if (error.status === 422 || error.status === 400) {
    return t(
      'automations.error.invalid',
      'This cannot be saved as it is. The problems are listed above the steps.',
    );
  }
  return null;
}

type ApiResult<W> = { data?: W; error?: unknown; response: Response };

/** A refusal of a definition: the field the server named and its code (RFC 9457 `errors`). */
export interface RefusedField {
  readonly field: string;
  readonly code: string;
}

/** The `errors` of a problem body, as the pairs the editor words. Nothing else of the body is read. */
export function refusedFields(body: unknown): RefusedField[] {
  const errors = (body as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) return [];
  const out: RefusedField[] = [];
  for (const e of errors) {
    const field = (e as { field?: unknown })?.field;
    const code = (e as { code?: unknown })?.code;
    if (typeof field === 'string' && typeof code === 'string') out.push({ field, code });
  }
  return out;
}

/**
 * One write of these screens. `also` names other query keys to read again after it (the list, the versions).
 * `onRefused` receives the field-and-code pairs of a refused definition, so the editor can say each one in its own
 * words next to the steps instead of showing one flat sentence.
 */
export function useAutomationWrite<B extends object, W>(opts: {
  call: (body: B, headers: WriteHeaders) => Promise<ApiResult<W>>;
  also?: readonly (readonly unknown[])[];
  place?: (field: string) => string | null;
  onRefused?: (errors: RefusedField[]) => void;
}) {
  return useWrite<B, W>({
    resource: ROOT,
    precondition: 'none',
    ...(opts.also ? { also: opts.also } : {}),
    place: opts.place ?? (() => null),
    messageFor: refusalWords,
    send: async (body, headers) => {
      const result = await opts.call(body, headers);
      opts.onRefused?.(result.response.ok ? [] : refusedFields(result.error));
      return result;
    },
  });
}

const key = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

/** Publishes the draft. `ifMatch` is the version of the draft the person is looking at: another save in between is a 412. */
export async function publishWorkflow(
  id: string,
  body: { cancel_in_flight: boolean },
  key: string,
  ifMatch: string | null,
) {
  const result = await api().POST('/v1/workflows/{id}/publish', {
    params: { path: { id }, header: { 'Idempotency-Key': key, ...(ifMatch ? { 'If-Match': ifMatch } : {}) } },
    body,
  });
  const value = await unwrap(result);
  // the version of the draft the publish left: the page keeps it and never reads it again
  return { value, etag: etagOf(result.response) };
}

export const pauseWorkflow = (id: string) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/workflows/{id}/pause', { params: { path: { id }, header: key(h) } });

export const resumeWorkflow = (id: string) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/workflows/{id}/resume', { params: { path: { id }, header: key(h) } });

export const archiveWorkflow = (id: string) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST('/v1/workflows/{id}/archive', { params: { path: { id }, header: key(h) } });

/** The keys a change to one workflow makes stale: the list, that workflow, its versions and its runs. */
export const alsoKeys = (id: string): readonly (readonly unknown[])[] => [
  [ROOT, 'list'],
  [ROOT, 'workflow', id],
  [ROOT, 'versions', id],
  [ROOT, 'runs', id],
];

/* ---- the builder's own writes ---- */

type Sent<R> = { ok: true; value: R } | { ok: false; error: unknown };

/**
 * One keyed write at a time. The builder handles every refusal itself (a 412 keeps the typed work, a 400 is placed at its
 * row), so this only keeps the one Idempotency-Key rule and a second press while one runs does nothing.
 */
export function useKeyedSend() {
  const keys = useMemo(() => createKeyKeeper(), []);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const send = useCallback(
    async <R>(body: unknown, call: (key: string) => Promise<R>): Promise<Sent<R> | null> => {
      if (busy.current) return null;
      busy.current = true;
      setPending(true);
      try {
        const key = keys.begin(body);
        try {
          const value = await call(key);
          keys.settle('known');
          return { ok: true, value };
        } catch (error) {
          keys.settle(isUnknownOutcome(error) ? 'unknown' : 'known');
          return { ok: false, error };
        }
      } finally {
        busy.current = false;
        setPending(false);
      }
    },
    [keys],
  );
  return { send, pending };
}

/**
 * The version of the draft as the server has it now, read straight from the API. It is not written to the query cache, so
 * reading it never changes what a page that holds unsaved work was built from.
 */
export async function readDraftEtag(id: string): Promise<string | null> {
  const result = await api().GET('/v1/workflows/{id}/draft', { params: { path: { id } } });
  await unwrap(result);
  return etagOf(result.response);
}

/** Saves the draft with the version it was read at. Without a version only an older-form draft is replaced (else 428). */
export async function putDraft(id: string, body: DraftInput, key: string, ifMatch: string | null) {
  const result = await api().PUT('/v1/workflows/{id}/draft', {
    params: { path: { id }, header: { 'Idempotency-Key': key, ...(ifMatch ? { 'If-Match': ifMatch } : {}) } },
    body,
  });
  await unwrap(result);
  return { etag: etagOf(result.response) };
}

/** A new name, with the version the page was read at (always required). */
export async function renameWorkflow(id: string, name: string, key: string, ifMatch: string) {
  const result = await api().PATCH('/v1/workflows/{id}', {
    params: { path: { id }, header: { 'Idempotency-Key': key, 'If-Match': ifMatch } },
    body: { name },
  });
  await unwrap(result);
  return { etag: etagOf(result.response) };
}

/** Checks a definition that need not be saved yet. It writes nothing. `workflowId` leaves that automation out of the loop check. */
export async function checkDefinition(workflowId: string | null, body: DraftInput, key: string) {
  return unwrap(
    await api().POST('/v1/workflow-checks', {
      params: {
        query: workflowId ? { workflow_id: workflowId } : {},
        header: { 'Idempotency-Key': key },
      },
      body,
    }),
  );
}
