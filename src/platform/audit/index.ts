// Audit log (PADR-016, PADR-040, PADR-042): append-only; IDs and codes only. A value that is not an ID,
// a number, a boolean or a short code is refused, so names, phones and free text cannot enter it.
import type { TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';

export type ActorType = 'membership' | 'service_client' | 'automation' | 'assistant' | 'system' | 'operator';
export type AuditValue = string | number | boolean | null;

export interface AuditInput {
  actorType: ActorType;
  actorId: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  correlationId: string;
  data?: Record<string, AuditValue | AuditValue[]>;
}

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export class AuditValueRejected extends Error {
  constructor(key: string) {
    super(`audit field "${key}" holds a value that is not an ID, number, boolean or short code`);
  }
}

function checkValue(key: string, v: AuditValue): void {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return;
  if (typeof v === 'string' && (isUuid(v) || CODE.test(v))) return;
  throw new AuditValueRejected(key);
}

export async function audit(tx: TenantTx, a: AuditInput): Promise<void> {
  if (!CODE.test(a.action)) throw new Error('audit action must be a code');
  for (const [k, v] of Object.entries(a.data ?? {})) {
    if (!CODE.test(k)) throw new AuditValueRejected(k);
    for (const x of Array.isArray(v) ? v : [v]) checkValue(k, x);
  }
  await tx.db
    .insertInto('platform.audit_log')
    .values({
      actor_type: a.actorType,
      actor_id: a.actorId,
      action: a.action,
      entity_type: a.entityType ?? null,
      entity_id: a.entityId ?? null,
      correlation_id: a.correlationId,
      data: JSON.stringify(a.data ?? {}) as never,
    })
    .execute();
}
