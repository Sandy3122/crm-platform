// Whether a new WhatsApp chat makes a lead (M15-S7, PADR-105 decision 10; owner, 2026-12-30: on by default). A tenant
// parameter through the one parameter component, so the business switches it on the WhatsApp page and it applies to the
// next chat, with no restart. The inbox (S7-4) reads `chatLeadsOn`; the route in the integration module sets it.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import {
  currentParameter,
  ParameterCatalogue,
  type ParameterTemplate,
  type ParameterVersion,
  setParameter,
} from '../parameters/index.ts';

export const CHAT_LEADS_KEY = 'messaging.whatsapp_chat_leads';
/** 1 on (the default), 0 off */
export const CHAT_LEADS_TEMPLATE: ParameterTemplate = { default: 1, min: 0, max: 1 };
export const chatLeadsParameters: ParameterCatalogue = new ParameterCatalogue().register({
  key: CHAT_LEADS_KEY,
  platformMin: 0,
  platformMax: 1,
  unit: 'count',
});

/** Whether a new chat from a number with no open lead makes one (no version yet = on). */
export async function chatLeadsOn(tx: TenantTx): Promise<boolean> {
  const v = await currentParameter(tx, CHAT_LEADS_KEY);
  return (v?.value ?? CHAT_LEADS_TEMPLATE.default) === 1;
}

/** A new version of the switch (append-only; a parameter change emits no business event). */
export async function setChatLeads(
  tx: TenantTx,
  clock: Clock,
  on: boolean,
  membershipId: string | null,
): Promise<ParameterVersion> {
  // one change at a time per tenant and key (the primary key refuses a lost race anyway)
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text || ${CHAT_LEADS_KEY}, 0))`.execute(
    tx.db,
  );
  return setParameter(tx, clock, chatLeadsParameters, {
    key: CHAT_LEADS_KEY,
    value: on ? 1 : 0,
    mode: 'forward',
    template: CHAT_LEADS_TEMPLATE,
    setByMembership: membershipId,
  });
}
