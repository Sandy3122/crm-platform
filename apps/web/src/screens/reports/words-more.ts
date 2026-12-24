// The words of the further Reports sections (M7-14): outcomes, the referral report, the queues and workflow runs. Ids
// look like `reports.<part>.<name>`; the English text is the fallback until the catalogues are extracted
// (records/t.ts). Record words (Lead, Booking, Contact) come in as {placeholders} from the tenant's own labels.
import { i18n } from '@lingui/core';
import type { ReactNode } from 'react';
import { listWords } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { tabWord } from '../settings/attention-words';
import { isolated } from './isolated';
import type { Age, PatientKind, QueueKey } from './rows-more';

/* ---- outcomes ---- */

/** "by rule version 2" or "by rule versions 1 and 2"; the list keeps its own direction inside the sentence. */
export const ruleVersionsWord = (versions: readonly number[]): ReactNode =>
  isolated(
    'reports.outcomes.ruleVersions',
    '{count, plural, one {by rule version {versions}} other {by rule versions {versions}}}',
    { count: versions.length, versions: listWords(versions.map(String)) },
    ['versions'],
  );

/* ---- referral report ---- */

export const noReferrerWord = (): string => t('reports.referrals.none', 'No referrer');

/** A referrer the answer does not name is numbered within the table: "Referrer 2". */
export const referrerWord = (n: number): string => t('reports.referrals.referrer', 'Referrer {n}', { n });

/** "new" or "existing" with the tenant's own word for the person (a Contact by default). */
export const kindWord = (kind: PatientKind): string =>
  kind === 'new'
    ? t('reports.referrals.kind.new', 'new {contact}', { contact: lower(entityLabel('contact', 'one')) })
    : t('reports.referrals.kind.existing', 'existing {contact}', {
        contact: lower(entityLabel('contact', 'one')),
      });

/** "+1" or "-1" (a real minus sign), in the active language. */
export const changeWord = (delta: number): string =>
  new Intl.NumberFormat(i18n.locale || undefined, { signDisplay: 'exceptZero' }).format(delta);

/* ---- queues ---- */

/** The three groups of the queues table, in the order shown. */
export type QueueGroup = 'sync' | 'leads' | 'admin';

export function queueGroupWord(group: QueueGroup): string {
  switch (group) {
    case 'sync':
      return t('reports.queues.group.sync', 'Unite sync');
    case 'leads':
      return t('reports.queues.group.leads', '{leads} and conversations', {
        leads: entityLabel('inquiry', 'many'),
      });
    case 'admin':
      return t('reports.queues.group.admin', 'Admin and failed work');
  }
}

/** The sync queues use the words of the Needs attention screen's own tabs. */
export function queueLabel(key: QueueKey): string {
  switch (key) {
    case 'needs_attention':
      return tabWord('decision');
    case 'missing':
      return tabWord('missing');
    case 'possible_rebooking':
      return tabWord('rebooking');
    case 'sync_other':
      return t('reports.queues.syncOther', 'Other items');
    case 'lead_attention':
      return t('reports.queues.leadAttention', '{leads} that need attention', {
        leads: entityLabel('inquiry', 'many'),
      });
    case 'unmapped_answers':
      return t('reports.queues.unmappedAnswers', 'Form answers with no matching field');
    case 'unresolved_identity':
      return t('reports.queues.unresolvedIdentity', 'Conversations held: sender not identified');
    case 'dead_clinic_needs_attention':
      return t('reports.queues.deadClinic', 'Failed work for the clinic');
    case 'dead_tenant_admin':
      return t('reports.queues.deadAdmin', 'Failed work for an administrator');
    case 'import_review':
      return t('reports.queues.importReview', 'Import review');
  }
}

/** "3 days ago" from a past age. */
export function ageWord(age: Age): string {
  return new Intl.RelativeTimeFormat(i18n.locale || 'en', { numeric: 'auto' }).format(age.value, age.unit);
}

/* ---- workflows ---- */

export const workflowNumberWord = (n: number): string => t('reports.workflows.number', 'Workflow {n}', { n });

/** The state of a run; a state this version does not know reads neutrally, never as its code. */
export function runStateWord(state: string): string {
  switch (state) {
    case 'waiting':
      return t('reports.workflows.state.waiting', 'Waiting');
    case 'completed':
      return t('reports.workflows.state.completed', 'Completed');
    case 'exited':
      return t('reports.workflows.state.exited', 'Stopped early');
    case 'dropped':
      return t('reports.workflows.state.dropped', 'Dropped');
    case 'blocked':
      return t('reports.workflows.state.blocked', 'Blocked');
    default:
      return t('reports.workflows.state.other', 'Other state');
  }
}

/** Why a run ended the way it did; none is "No reason recorded", an unknown code is "Other reason". */
export function runReasonWord(reason: string | null): string {
  switch (reason) {
    case null:
      return t('reports.workflows.reason.none', 'No reason recorded');
    case 'cancelled_by_publish':
      return t('reports.workflows.reason.cancelledByPublish', 'A new version was published');
    case 'workflow_archived':
      return t('reports.workflows.reason.archived', 'The workflow was archived');
    case 'chain_depth_exceeded':
      return t('reports.workflows.reason.chain', 'Too many workflows in a row');
    case 'condition_false':
      return t('reports.workflows.reason.condition', 'A condition was not met');
    case 'late_event':
      return t('reports.workflows.reason.late', 'The event came too late');
    case 'circuit_breaker':
      return t('reports.workflows.reason.breaker', 'Stopped by the safety limit');
    case 'allowance_exhausted':
      return t('reports.workflows.reason.allowance', 'The allowance was used up');
    case 'setup_not_matched':
      return t('reports.workflows.reason.setupNotMatched', 'A Setup did not apply');
    default:
      return t('reports.workflows.reason.other', 'Other reason');
  }
}

/** Who started a run. */
export function originWord(origin: string): string {
  switch (origin) {
    case 'user':
      return t('reports.workflows.origin.user', 'Staff');
    case 'integration':
      return t('reports.workflows.origin.integration', 'Integration');
    case 'automation':
      return t('reports.workflows.origin.automation', 'Automation');
    case 'assistant':
      return t('reports.workflows.origin.assistant', 'Assistant');
    case 'sync':
      return t('reports.workflows.origin.sync', 'Sync');
    case 'system':
      return t('reports.workflows.origin.system', 'System');
    default:
      return t('reports.workflows.origin.other', 'Other');
  }
}
