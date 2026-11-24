// Reading a connected Page's lead-form questions from Meta (PADR-037 `05c` 65, 81; M5-05). After each successful
// hourly sweep the sweep enqueues one read per Page (coalesced: one waiting read per Page at most). The read lists the
// Page's active forms and each form's questions OUTSIDE any transaction (no lock held during a vendor call), then
// records them in one transaction (inbound.form_question, block 13g). A question seen for the first time that no map
// covers and that is not a standard field is said to the tenant admin (an event code, the route id and a count).
//
// Rules:
//   * the channel comes from the work item's tenant and route, never from the Page id alone (as the sweep);
//   * a Page with no access, or a vendor that keeps failing, ends the read as `dropped` after a few quick retries:
//     the next hourly sweep asks again, so nothing goes to the dead letters and nothing is lost;
//   * the questions are form configuration (keys, labels, types), never answers: no personal data is read here.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { recordFormQuestions } from '../inbound/form-map-store.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { isLeadAdsError } from './errors.ts';
import type { FormQuestion, LeadAdsResolver } from './types.ts';

export const READ_FORM_QUESTIONS_KIND = 'inbound.read_form_questions';
/**
 * A Page has a handful of forms. Only the first this many active forms Meta lists are read, on every run (isolation
 * review L2): a Page with more never has the rest read. Stated, accepted for launch (owner list in M5-CLOSE).
 */
export const MAX_FORMS_PER_READ = 50;
const BUDGET_MS = 120_000;
const QUICK_RETRIES = 2;

export interface QuestionAlert {
  /** new questions on a connected Page's forms that no map covers yet (ids and a count only) */
  unmapped(info: { tenantId: string; routeId: string; count: number }): void;
}

/** The production alert: one event code on the tenant's log line and one counter (isolation review L1). */
export function questionAlert(logger: Logger, metrics: MetricsRegistry): QuestionAlert {
  const fresh = metrics.counter('inbound_form_question_unmapped_total');
  return {
    unmapped({ tenantId, routeId, count }) {
      fresh.inc({}, count);
      logger
        .with({ tenantId, correlationId: routeId })
        .warn('inbound.form_question_unmapped', { ref_type: 'inbound_route', ref_id: routeId, count });
    },
  };
}

/** Ask for the Page's questions to be read (the sweep calls this in its storing transaction). */
export async function enqueueQuestionRead(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  routeId: string,
  correlationId: string,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: READ_FORM_QUESTIONS_KIND,
    correlationId,
    refType: 'inbound_route',
    refId: routeId,
    dedupeKey: `questions:${routeId}`,
  });
}

export function readFormQuestionsKind(
  clock: Clock,
  resolve: LeadAdsResolver,
  alert?: QuestionAlert,
): WorkKind {
  return {
    name: READ_FORM_QUESTIONS_KIND,
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: QUICK_RETRIES + 2, baseDelayMs: 30_000, maxDelayMs: 300_000 },
    leaseMs: 240_000,
    timeoutMs: 180_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const details = await ctx.details();
      if (details.refType !== 'inbound_route' || !details.refId)
        return { status: 'dead', errorCode: 'bad_work_item' };
      const routeId = details.refId;
      const route = await ctx.inTenant((tx) =>
        tx.db
          .selectFrom('inbound.route')
          .select(['external_id', 'system', 'status'])
          .where('id', '=', routeId)
          .executeTakeFirst(),
      );
      // "record not found" is an error, not "nothing to do" (PADR-019)
      if (!route) return { status: 'dead', errorCode: 'route_missing' };
      if (route.status !== 'active' || route.system !== 'meta_leadgen')
        return { status: 'dropped', reason: 'route_not_readable' };

      const now = clock.now();
      const deadline = new Date(now.getTime() + BUDGET_MS);
      const read: { formId: string; questions: readonly FormQuestion[] }[] = [];
      try {
        const channel = await resolve({
          tenantId: ctx.item.tenantId,
          routeId,
          pageExternalId: route.external_id,
        });
        const forms = await channel.listForms(route.external_id, { deadline });
        for (const form of forms.filter((f) => f.status === 'active').slice(0, MAX_FORMS_PER_READ)) {
          if (clock.now().getTime() >= deadline.getTime()) break;
          read.push({ formId: form.formId, questions: await channel.formQuestions(form.formId) });
        }
      } catch (e) {
        if (isLeadAdsError(e) && (e.code === 'auth_failed' || e.code === 'permission_missing'))
          return { status: 'dropped', reason: 'not_connected' };
        if (ctx.item.attempt <= QUICK_RETRIES)
          return { status: 'retry', errorCode: 'questions_vendor_error' };
        // the next hourly sweep asks again: never the dead letters for a read that only helps the admin
        return { status: 'dropped', reason: 'vendor_unavailable' };
      }

      const fresh = await ctx.inTenant(async (tx) => {
        // the route may have been disconnected while Meta was read: record nothing for a Page this tenant has lost
        const still = await tx.db
          .selectFrom('inbound.route')
          .select('id')
          .where('id', '=', routeId)
          .where('status', '=', 'active')
          .executeTakeFirst();
        if (!still) return undefined;
        let count = 0;
        for (const f of read) {
          // a form id the table would refuse is skipped (Meta ids are digits; the check is defence in depth)
          if (!/^[0-9A-Za-z_-]{1,64}$/.test(f.formId)) continue;
          count += (await recordFormQuestions(tx, routeId, f.formId, f.questions, now)).length;
        }
        await ctx.completeIn(tx);
        return count;
      });
      if (fresh === undefined) return { status: 'dropped', reason: 'route_not_readable' };
      if (fresh > 0) alert?.unmapped({ tenantId: ctx.item.tenantId, routeId, count: fresh });
      return { status: 'done' };
    },
  };
}
