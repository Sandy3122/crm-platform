// What the Lead forms settings read and write (M5-09). Every read is a TanStack Query under a key that starts with
// `lead-forms` and holds ids only: never a form key, an answer or a sample. The cache is in memory and
// clearClientState() empties it with the rest (api/clear.ts). Writes carry no If-Match (the contract has none here) and
// one Idempotency-Key per submit. A map change reads the unmapped list again, because the server clears the field's rows.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';

type S = components['schemas'];
export type HostedForm = S['HostedForm'];
export type FieldMap = S['FormFieldMap'];
export type FieldMapSet = S['FormFieldMapSet'];
export type Unmapped = S['UnmappedAnswer'];
export type CustomField = S['CustomFieldDefinition'];

export const ROOT = 'lead-forms';

export function useHostedForms() {
  return useQuery({
    queryKey: [ROOT, 'forms'],
    queryFn: async () => (await unwrap(await api().GET('/v1/integrations/hosted-forms'))).data,
  });
}

export function useFieldMaps(id: string) {
  return useQuery({
    queryKey: [ROOT, 'maps', id],
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/integrations/hosted-forms/{id}/field-maps', { params: { path: { id } } }),
        )
      ).data,
  });
}

export function useUnmapped(id: string) {
  return useQuery({
    queryKey: [ROOT, 'unmapped', id],
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/integrations/hosted-forms/{id}/unmapped-answers', {
            params: { path: { id } },
          }),
        )
      ).data,
  });
}

/** The custom fields of the lead record, for the field a question can be mapped to. A refusal only leaves the picker empty. */
export function useInquiryFields(enabled: boolean) {
  return useQuery({
    queryKey: [ROOT, 'inquiry-fields'],
    enabled,
    retry: false,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/custom-field-definitions', { params: { query: { entity_type: 'inquiry' } } }),
        )
      ).data.filter((f) => f.status === 'active'),
  });
}

/**
 * The words of a refusal the shared ones do not cover (null: the shared words, for 403, 422, 429 and a request still in
 * progress). A reload is claimed only where one happens: a 404 reads the lists again (below), and so does a 409 (write.ts).
 */
export function refusalWords(error: ApiError): string | null {
  if (error.status === 404) {
    return t(
      'leadForms.error.gone',
      'This form or mapping could not be found. It may have been changed. The page now shows the latest state.',
    );
  }
  if (error.status === 409 && error.code !== 'request_in_progress') {
    return t(
      'leadForms.error.conflict',
      'This changed while you were working. The page now shows the latest state; check it and try again.',
    );
  }
  return null;
}

export function useLeadFormsWrite<B extends object, W>(
  call: (body: B, headers: WriteHeaders) => Promise<{ data?: W; error?: unknown; response: Response }>,
  place: (field: string) => string | null = () => null,
) {
  const queryClient = useQueryClient();
  return useWrite<B, W>({
    resource: ROOT,
    precondition: 'none',
    place,
    messageFor: refusalWords,
    send: async (body, headers) => {
      const result = await call(body, headers);
      // an unknown form or mapping: what the page shows is out of date, so it is read again
      if (result.response.status === 404) void queryClient.invalidateQueries({ queryKey: [ROOT] });
      return result;
    },
  });
}

const key = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

export const createForm = (body: S['HostedFormCreate'], h: WriteHeaders) =>
  api().POST('/v1/integrations/hosted-forms', { params: { header: key(h) }, body });

export const updateForm = (id: string) => (body: S['HostedFormUpdate'], h: WriteHeaders) =>
  api().PUT('/v1/integrations/hosted-forms/{id}', { params: { path: { id }, header: key(h) }, body });

export const setMap = (id: string, fieldKey: string) => (body: S['FormFieldMapSet'], h: WriteHeaders) =>
  api().PUT('/v1/integrations/hosted-forms/{id}/field-maps/{fieldKey}', {
    params: { path: { id, fieldKey }, header: key(h) },
    body,
  });

export const removeMap = (id: string, fieldKey: string) => (_: Record<string, never>, h: WriteHeaders) =>
  api().DELETE('/v1/integrations/hosted-forms/{id}/field-maps/{fieldKey}', {
    params: { path: { id, fieldKey }, header: key(h) },
  });
