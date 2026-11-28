// The words of the Meta Pages half of the Lead forms settings (M5-09), apart from the React files and with relative
// imports only, so a plain-node test can load them (lead-forms-meta-rules.test.ts). The tenant's word for a lead is passed
// in (`leads`, already lower-cased) instead of read here. A code is never shown as a code: each is told in plain words
// with what to do about it, and a code this file does not know gets one general line.
// One name: "Facebook Page" in a sentence; "Meta Pages" is only the section's title.
import { t } from '../../records/t';
import { type HealthKind, type KnownCode, knownCode, type RequestKind } from './lead-forms-meta-rules';

/**
 * Text in the middle of a sentence that must keep its own direction (a Page name) in a right-to-left page. The one
 * definition: lead-forms-words.ts re-exports it, because this file can load in plain node and that one cannot.
 */
export const isolate = (text: string): string => `⁨${text}⁩`;

/** Meta's own name for the place where access to a Page's leads is given: a product name, not a record word of the tenant. */
const META_TOOL = 'Leads Access Manager';

/** The badge of a Page's state, and under it the banner: what is going on and what to do. */
export function healthWords(kind: HealthKind, leads: string): { badge: string; title: string; body: string } {
  switch (kind) {
    case 'healthy':
      return { badge: t('leadForms.meta.health.healthy', 'Healthy'), title: '', body: '' };
    case 'not_checked':
      return { badge: t('leadForms.meta.health.notChecked', 'Not checked yet'), title: '', body: '' };
    case 'paused':
      return {
        badge: t('leadForms.meta.health.paused', 'Paused'),
        title: t('leadForms.meta.banner.paused.title', 'This Facebook Page is paused'),
        body: t(
          'leadForms.meta.banner.paused.body',
          'New {leads} from this Facebook Page are kept but not added to the CRM until you resume it.',
          { leads },
        ),
      };
    case 'token_rejected':
      return {
        badge: t('leadForms.meta.health.tokenRejected', 'Needs reconnecting'),
        title: t('leadForms.meta.banner.tokenRejected.title', 'Meta refused the saved access token'),
        body: t(
          'leadForms.meta.banner.tokenRejected.body',
          'New {leads} from this Facebook Page cannot be read. Reconnect it with a new access token. The status updates after the next check, which runs about once an hour.',
          { leads },
        ),
      };
    case 'no_lead_access':
      return {
        badge: t('leadForms.meta.health.noLeadAccess', 'No access to {leads}', { leads }),
        title: t(
          'leadForms.meta.banner.noLeadAccess.title',
          'The access token cannot read this Facebook Page’s {leads}',
          { leads },
        ),
        body: t(
          'leadForms.meta.banner.noLeadAccess.body',
          'In Meta, allow access to {leads} for this Facebook Page ({tool}), then reconnect it with a new access token. The status updates after the next check, which runs about once an hour.',
          { leads, tool: META_TOOL },
        ),
      };
    case 'unsubscribe_unconfirmed':
      return {
        badge: t('leadForms.meta.health.unconfirmed', 'Stopped, not confirmed by Meta'),
        title: t(
          'leadForms.meta.banner.unconfirmed.title',
          'Meta did not confirm that this Facebook Page was removed',
        ),
        body: t(
          'leadForms.meta.banner.unconfirmed.body',
          'The CRM no longer reads this Facebook Page. To be sure Meta stops sending, remove this app from the Page in Meta.',
        ),
      };
    case 'removed':
      return { badge: t('leadForms.meta.health.removed', 'Removed'), title: '', body: '' };
  }
}

/** The line shown while Meta is being asked: the request ended nowhere yet. */
export function requestPendingWords(kind: RequestKind, name: string): string {
  const n = isolate(name);
  switch (kind) {
    case 'connect':
      return t('leadForms.meta.pending.connect', 'Connecting {name}. Waiting for Meta.', { name: n });
    case 'reconnect':
      return t('leadForms.meta.pending.reconnect', 'Reconnecting {name}. Waiting for Meta.', { name: n });
    case 'pause':
      return t('leadForms.meta.pending.pause', 'Pausing {name}.', { name: n });
    case 'resume':
      return t('leadForms.meta.pending.resume', 'Resuming {name}.', { name: n });
    case 'remove':
      return t('leadForms.meta.pending.remove', 'Removing {name}. Waiting for Meta.', { name: n });
  }
}

/** A request that ended well, said once. */
export function requestDoneWords(kind: RequestKind, name: string): string {
  const n = isolate(name);
  switch (kind) {
    case 'connect':
      return t('leadForms.meta.done.connect', '{name} is connected', { name: n });
    case 'reconnect':
      return t(
        'leadForms.meta.done.reconnect',
        '{name} is reconnected. The status updates after the next check.',
        { name: n },
      );
    case 'pause':
      return t('leadForms.meta.done.pause', '{name} is paused', { name: n });
    case 'resume':
      return t('leadForms.meta.done.resume', '{name} is resumed', { name: n });
    case 'remove':
      return t('leadForms.meta.done.remove', '{name} was removed', { name: n });
  }
}

/**
 * A remove that Meta did not confirm: the Page is stopped here, and the person is told what is left to do. The list never
 * shows such a Page again (it lists live Pages only), so the notice says it will not be shown again.
 */
export function removeUnconfirmedWords(name: string): { title: string; body: string } {
  return {
    title: t('leadForms.meta.unconfirmed.title', '{name} was removed, but Meta did not confirm it', {
      name: isolate(name),
    }),
    body: t(
      'leadForms.meta.unconfirmed.body',
      'The CRM no longer reads this Facebook Page. Remove this app from the Page in Meta so it stops sending. Write this down: this notice is not shown again after you leave this page.',
    ),
  };
}

const failureLead = (kind: RequestKind, name: string): string => {
  const n = isolate(name);
  switch (kind) {
    case 'connect':
      return t('leadForms.meta.failed.connect', 'Could not connect {name}.', { name: n });
    case 'reconnect':
      return t('leadForms.meta.failed.reconnect', 'Could not reconnect {name}.', { name: n });
    case 'pause':
      return t('leadForms.meta.failed.pause', 'Could not pause {name}.', { name: n });
    case 'resume':
      return t('leadForms.meta.failed.resume', 'Could not resume {name}.', { name: n });
    case 'remove':
      return t('leadForms.meta.failed.remove', 'Could not remove {name}.', { name: n });
  }
};

/**
 * What a code means for a person, and what to do. A code the screen does not know gets the general line, never the code.
 * `invalid_input` depends on the request: only a connect asked for a Page ID, a name and a Location.
 */
export function failureReasonWords(
  code: string | null | undefined,
  leads: string,
  kind: RequestKind = 'connect',
): string {
  const known: KnownCode | 'unknown' = knownCode(code);
  switch (known) {
    case 'invalid_input':
      if (kind === 'reconnect') {
        return t(
          'leadForms.meta.reason.invalidInputReconnect',
          'The access token was not accepted. Check it and try again.',
        );
      }
      if (kind !== 'connect') {
        return t(
          'leadForms.meta.reason.invalidInputOther',
          'The request was not accepted. Reload this page and try again.',
        );
      }
      return t(
        'leadForms.meta.reason.invalidInput',
        'Some of the details were not accepted. Check the Page ID, the Page name and the Location, then try again.',
      );
    case 'token_refused':
      return t(
        'leadForms.meta.reason.tokenRefused',
        'Meta did not accept the access token. Check that it is current and belongs to this Facebook Page, then try again.',
      );
    case 'no_lead_access':
      return t(
        'leadForms.meta.reason.noLeadAccess',
        'The access token cannot read this Facebook Page’s {leads}. In Meta, allow access to {leads} for it ({tool}), then try again.',
        { leads, tool: META_TOOL },
      );
    case 'page_unavailable':
      return t(
        'leadForms.meta.reason.pageUnavailable',
        'This Facebook Page cannot be connected. Check the Page ID, and that the access token is for this Page.',
      );
    case 'provider_failed':
      return t(
        'leadForms.meta.reason.providerFailed',
        'Meta could not be reached or did not do what was asked. Try again in a few minutes.',
      );
    case 'not_found':
      return t(
        'leadForms.meta.reason.notFound',
        'This Facebook Page connection could not be found. It may have been removed. The list shows the latest state.',
      );
    case 'unknown':
      return t(
        'leadForms.meta.reason.unknown',
        'The request did not finish. Try again. If it keeps happening, get in touch with support.',
      );
  }
}

export function requestFailedWords(
  kind: RequestKind,
  name: string,
  code: string | null | undefined,
  leads: string,
): { title: string; body: string } {
  return { title: failureLead(kind, name), body: failureReasonWords(code, leads, kind) };
}

/** The request is still open after the wait: the screen stops asking and says where to look, and what to do if nothing shows. */
export function requestStillWaitingWords(kind: RequestKind, name: string): { title: string; body: string } {
  const title = t('leadForms.meta.waiting.title', 'Still waiting for Meta about {name}', {
    name: isolate(name),
  });
  switch (kind) {
    case 'connect':
      return {
        title,
        body: t(
          'leadForms.meta.waiting.connect',
          'The request is still being worked on. Reload this page in a few minutes. If the Facebook Page is not listed after a reload, connect it again.',
        ),
      };
    case 'remove':
      return {
        title,
        body: t(
          'leadForms.meta.waiting.remove',
          'The request is still being worked on. Reload this page in a few minutes. If the Facebook Page is still listed after a reload, remove it again.',
        ),
      };
    default:
      return {
        title,
        body: t(
          'leadForms.meta.waiting.other',
          'The request is still being worked on. Reload this page in a few minutes to see how it ended. If nothing changed, try again.',
        ),
      };
  }
}
