// What the page "WhatsApp > Website tracking" reads and writes (M15-S7-5). The websites and their WhatsApp settings come from
// the Ads data (`../ads/data.ts`, one record, one version). Here: the switch for leads from new chats
// (GET/PUT /v1/integrations/whatsapp/chat-leads) and the test box (POST /v1/tracking/websites/pattern-check).
// Reads are TanStack Queries in memory under keys that hold no value of a person. The test box keeps its answer in the
// component that asked: a sample message is never put in a query or mutation cache.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import type { WriteHeaders } from '@/records/write';
import { ROOT, useWhatsAppWrite } from './whatsapp-data';

type S = components['schemas'];
export type PatternChecked = S['TrackingPatternChecked'];
export type ChatLeads = S['WhatsAppChatLeads'];

/** GET /v1/integrations/whatsapp/chat-leads (`integrations.view`). Under the `whatsapp` root, so every write there reads it again. */
export function useChatLeads() {
  return useQuery({
    queryKey: [ROOT, 'chat-leads'],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/integrations/whatsapp/chat-leads')),
  });
}

const setChatLeads = (body: ChatLeads, h: WriteHeaders) =>
  api().PUT('/v1/integrations/whatsapp/chat-leads', {
    params: { header: { 'Idempotency-Key': h.idempotencyKey } },
    body,
  });

/** The switch's write: one request, no version (the contract has none), one Idempotency-Key per press. */
export const useChatLeadsWrite = () => useWhatsAppWrite<ChatLeads, ChatLeads>(setChatLeads);

/**
 * POST /v1/tracking/websites/pattern-check (`tracking.manage`). Writes nothing and stores nothing, so no Idempotency-Key. The
 * sample is sent once and kept nowhere by the server; here it is not kept either.
 */
export async function checkPattern(pattern: string, sample: string): Promise<PatternChecked> {
  return unwrap(
    await api().POST('/v1/tracking/websites/pattern-check', {
      body: { pattern, ...(sample.trim() !== '' ? { sample } : {}) },
    }),
  );
}
