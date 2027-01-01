// The switch "Make a lead from new chats" on the page Integrations > WhatsApp (M15-S7-5, PADR-105 decision 10). It is a
// business-wide setting, not a setting of one website. API: GET /v1/integrations/whatsapp/chat-leads (`integrations.view`) and
// PUT (`integrations.manage`); on by default. The browser has no list of a person's rights and this answer carries no `Allow`
// header, so the switch is drawn for everyone and a refusal (403) turns it into a read-only line that says who may change it.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { LoadingState } from '@/components/patterns/states';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import type { WriteHeaders } from '@/records/write';
import { HEADING, PANEL, QUIET, SectionProblem } from '../ads/parts';
import { ROOT, useWhatsAppWrite } from './whatsapp-data';

type ChatLeads = components['schemas']['WhatsAppChatLeads'];

const leadWord = (): string => lower(entityLabel('inquiry', 'one'));

const title = (): string =>
  t('whatsapp.tracking.chatLeads.title', '{leads} from new chats', { leads: entityLabel('inquiry', 'many') });
const label = (): string =>
  t('whatsapp.tracking.chatLeads.label', 'Make a {lead} from new chats', { lead: leadWord() });
const help = (): string =>
  t(
    'whatsapp.tracking.chatLeads.help',
    'A new chat from a number with no open {lead} makes one, with the source of the click it matched. If that number already has an open {lead}, the chat is linked to it instead, so there are no duplicates. Turning this off never removes a {lead}.',
    { lead: leadWord() },
  );
const saved = (on: boolean): string =>
  on
    ? t('whatsapp.tracking.chatLeads.on', 'New chats now make a {lead}.', { lead: leadWord() })
    : t('whatsapp.tracking.chatLeads.off', 'New chats no longer make a {lead}.', { lead: leadWord() });
const whoMayChange = (): string =>
  t(
    'whatsapp.tracking.chatLeads.who',
    'Only a person with the right to manage integrations can change this. Ask an administrator.',
  );

/** GET /v1/integrations/whatsapp/chat-leads. Under the `whatsapp` root, so every write there reads it again. */
function useChatLeads() {
  return useQuery({
    queryKey: [ROOT, 'chat-leads'],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/integrations/whatsapp/chat-leads')),
  });
}

export function ChatLeadsPanel() {
  const query = useChatLeads();
  // set by a refusal: from then on the switch is read-only and the line says who may change it
  const [refused, setRefused] = useState(false);
  const write = useWhatsAppWrite<ChatLeads, ChatLeads>(async (body: ChatLeads, h: WriteHeaders) => {
    const result = await api().PUT('/v1/integrations/whatsapp/chat-leads', {
      params: { header: { 'Idempotency-Key': h.idempotencyKey } },
      body,
    });
    if (result.response.status === 403) setRefused(true);
    return result;
  });
  const [wanted, setWanted] = useState<boolean | null>(null);

  const change = async (next: boolean) => {
    setWanted(next);
    const done = await write.submit({ make_leads: next });
    setWanted(null);
    if (done) toast(saved(next));
  };

  return (
    <section aria-labelledby="leads-h" className={`${PANEL} flex flex-col gap-3`} data-part="chat-leads">
      <h2 id="leads-h" className={HEADING}>
        {title()}
      </h2>
      {query.status === 'pending' ? (
        <LoadingState variant="card" rows={1} />
      ) : query.status === 'error' ? (
        <SectionProblem error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="flex flex-col gap-1">
          <Switch
            isSelected={wanted ?? query.data.make_leads}
            isDisabled={write.pending || refused}
            onChange={(next) => void change(next)}
            aria-describedby={refused ? 'chat-leads-help chat-leads-who' : 'chat-leads-help'}
            data-switch="chat-leads"
          >
            {label()}
          </Switch>
          <p id="chat-leads-help" className={`${QUIET} ps-11`}>
            {help()}
          </p>
          {refused ? (
            <p id="chat-leads-who" className={`${QUIET} ps-11`} data-hint="who-may-change">
              {whoMayChange()}
            </p>
          ) : null}
          {write.message && !refused ? (
            <p role="alert" className="ps-11 text-[length:var(--text-sm)] text-[var(--color-danger)]">
              {write.message}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
