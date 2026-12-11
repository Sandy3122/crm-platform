// What the Automations screens read and write (M6-16, M6-17). Every read is a TanStack Query under a key that starts
// with `automations` and holds IDS and whole numbers only - never a workflow name, never the id of a person's record
// in a way that could be read as personal data. The cache is in memory and clearClientState() empties it with the rest
// (api/clear.ts), so nothing new needs registering.
//
// Writes: create a draft, save a draft, publish, pause, resume, archive. None of them takes If-Match (the contract has
// no version header on these routes); each submit carries one Idempotency-Key, so a double click is one change.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import { type ApiError, isForbidden } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useCursorList } from '@/records/hooks';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';

type S = components['schemas'];
export type WorkflowSummary = S['WorkflowSummary'];
export type Workflow = S['Workflow'];
export type WorkflowDraft = S['WorkflowDraft'];
export type WorkflowVersion = S['WorkflowVersion'];
export type WorkflowRun = S['WorkflowRun'];
export type Catalogue = S['WorkflowCatalogue'];
export type Definition = S['WorkflowDefinition'];

export const ROOT = 'automations';
export const LIST_PATH = '/settings/automations/workflows';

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

/** The runs of one workflow, newest first. `state` narrows it; undefined is every state. */
export function useRuns(id: string | null, state?: WorkflowRun['state']) {
  return useCursorList<WorkflowRun>({
    key: [ROOT, 'runs', id ?? '', state ?? 'all'],
    enabled: id !== null,
    fetcher: (cursor) =>
      api().GET('/v1/workflows/{id}/runs', {
        params: {
          path: { id: id ?? '' },
          query: { ...(cursor ? { cursor } : {}), ...(state ? { state } : {}) },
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
      'You do not have permission to do this. Publishing also needs every permission the automation’s own steps need.',
    );
  }
  if (error.status === 404) {
    return t(
      'automations.error.gone',
      'This automation could not be found, or it is not in a state where this can be done. The page now shows the latest state.',
    );
  }
  if (error.status === 409) {
    return t(
      'automations.error.conflict',
      'This changed while you were working. The page now shows the latest state; check it and try again.',
    );
  }
  if (error.status === 422 || error.status === 400) {
    return t(
      'automations.error.invalid',
      'This automation cannot be saved as it is. The problems are listed at the top of the steps.',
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

export const createDraft = (body: S['WorkflowDraftCreate'], h: WriteHeaders) =>
  api().POST('/v1/workflows', { params: { header: key(h) }, body });

export const saveDraft = (id: string) => (body: WorkflowDraft, h: WriteHeaders) =>
  api().PUT('/v1/workflows/{id}/draft', { params: { path: { id }, header: key(h) }, body });

export const publishWorkflow = (id: string) => (body: { cancel_in_flight: boolean }, h: WriteHeaders) =>
  api().POST('/v1/workflows/{id}/publish', { params: { path: { id }, header: key(h) }, body });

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
