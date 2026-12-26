// Every sentence of the ad-result screens (M16-12b): connections, what is sent, the log. One place, so a code the screen does not
// know can never reach a person as a bare code: each lookup ends in a neutral sentence. A warning is a hint with words and never
// a stop (owner's rule: "show the warning and let the business go on"). The words about a platform's own rules say "may": we
// cannot see what a platform does with a result after it accepted it.
import type { ApiError } from '@/api/errors';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import type { Channel, ConnectionState, PlatformKey, Purpose, ResultState, RuleEvent } from './results-rules';
import { accessCode } from './results-rules';

const leadWord = (): string => lower(entityLabel('inquiry', 'one'));

/* ---- platforms and what they are called ---- */

export const platformName = (p: PlatformKey): string =>
  p === 'meta' ? t('ads.results.platform.meta', 'Meta') : t('ads.results.platform.google', 'Google');

export const purposeTitle = (platform: PlatformKey, purpose: Purpose): string => {
  if (platform === 'google') return t('ads.results.purpose.google', 'Google Ads account');
  if (purpose === 'test') return t('ads.results.purpose.test', 'Test dataset');
  if (purpose === 'whatsapp') return t('ads.results.purpose.whatsapp', 'WhatsApp ads dataset');
  return t('ads.results.purpose.results', 'Dataset for results');
};

export const purposeHelp = (platform: PlatformKey, purpose: Purpose): string => {
  if (platform === 'google')
    return t(
      'ads.results.purpose.google.help',
      'Your Google Ads account that receives the results of {leads}. You sign in with Google here; no token is typed.',
      { leads: lower(entityLabel('inquiry', 'many')) },
    );
  if (purpose === 'test')
    return t('ads.results.purpose.test.help', 'Used in test mode, so nothing reaches your real dataset.');
  if (purpose === 'whatsapp')
    return t(
      'ads.results.purpose.whatsapp.help',
      'For {leads} that come from WhatsApp ads. It needs the dataset and the WhatsApp business account.',
      { leads: lower(entityLabel('inquiry', 'many')) },
    );
  return t(
    'ads.results.purpose.results.help',
    'The dataset in Meta Events Manager that receives the results of {leads} from your forms and website.',
    { leads: lower(entityLabel('inquiry', 'many')) },
  );
};

/* ---- a connection ---- */

export const connectionStateName = (s: ConnectionState): string => {
  switch (s) {
    case 'working':
      return t('ads.results.conn.working', 'Connected');
    case 'needs_token':
      return t('ads.results.conn.needsToken', 'Needs a new token');
    case 'access_expired':
      return t('ads.results.conn.expired', 'Access ended');
    case 'blocked':
      return t('ads.results.conn.blocked', 'Blocked');
    case 'not_connected':
      return t('ads.results.conn.none', 'Not connected');
    default:
      return t('ads.results.conn.other', 'Needs a look');
  }
};

/** What to do about the state, in one sentence. `waiting` is the number of results that wait on the platform. */
export function connectionSentence(
  s: ConnectionState,
  o: { platform: PlatformKey; code: string | null; waiting: number; since: string },
): string {
  const platform = platformName(o.platform);
  switch (s) {
    case 'not_connected':
      return t('ads.results.conn.none.say', 'Nothing is connected here yet. Nothing is sent over it.');
    case 'working':
      return t('ads.results.conn.working.say', 'Connected {since}.', { since: o.since });
    case 'needs_token':
      if (o.platform === 'google')
        return t(
          'ads.results.conn.needsSignIn.say',
          'This connection has no Google sign-in, for example after a move or a restore. Sign in again. Results wait until then.',
        );
      return t(
        'ads.results.conn.needsToken.say',
        'This connection has no token, for example after a move or a restore. Enter a new one. Results wait until then.',
      );
    case 'blocked':
      if (o.platform === 'google')
        return t(
          'ads.results.conn.blockedGoogle.say',
          'Blocked by Google. Sending has stopped. Open your account at Google to see why.',
        );
      return t(
        'ads.results.conn.blocked.say',
        'Blocked by {platform}. Sending has stopped. Open your account at {platform} to see why. We do not offer another dataset or name to get round it.',
        { platform },
      );
    case 'access_expired': {
      const waiting =
        o.waiting > 0
          ? ` ${t(
              'ads.results.conn.expired.waiting',
              '{count, plural, one {# result is waiting.} other {# results are waiting.}} Waiting results end if this is not mended in time.',
              { count: o.waiting },
            )}`
          : '';
      if (o.platform === 'google')
        return (
          (accessCode(o.code) === 'no_permission'
            ? t(
                'ads.results.conn.expired.googleNoPermission',
                'Google did not give access to this account. Sign in again with a Google account that may use it.',
              )
            : t(
                'ads.results.conn.expired.google',
                'Google no longer lets us in: the sign-in ended or was taken back. Sign in again.',
              )) + waiting
        );
      switch (accessCode(o.code)) {
        case 'no_permission':
          return (
            t(
              'ads.results.conn.expired.noPermission',
              'The token works, but it may not use this dataset. Enter a token that may.',
            ) + waiting
          );
        case 'not_found':
          return (
            t(
              'ads.results.conn.expired.notFound',
              '{platform} cannot find this dataset. Check its number and enter the token again.',
              {
                platform,
              },
            ) + waiting
          );
        default:
          return t('ads.results.conn.expired.say', 'The token no longer works. Enter a new one.') + waiting;
      }
    }
    default:
      return t(
        'ads.results.conn.other.say',
        'This connection is in a state this page has no words for yet. Replace the token, or remove it and connect again.',
      );
  }
}

export const nothingSendsYet = (platform: PlatformKey): string =>
  t(
    'ads.results.cannotSend',
    'This system cannot send results to {platform} yet. What you save is kept. Nothing is sent yet. Waiting results end as too old.',
    { platform: platformName(platform) },
  );

/** The dataset a way of sending uses, as a noun in a sentence. */
export const datasetNoun = (purpose: Purpose): string =>
  purpose === 'test'
    ? t('ads.results.noun.test', 'the test dataset')
    : purpose === 'whatsapp'
      ? t('ads.results.noun.whatsapp', 'the WhatsApp dataset')
      : t('ads.results.noun.results', 'the dataset for results');

/** One way of sending has no working connection. `named`: the page has more than one way, so the sentence says which. */
export function wayTrouble(
  purpose: Purpose,
  state: ConnectionState,
  sentence: string,
  named: boolean,
): string {
  const noun = datasetNoun(purpose);
  if (state === 'not_connected')
    return t('ads.results.way.notConnected', '{noun} is not connected.', { noun });
  return named ? `${upperFirst(noun)}: ${sentence}` : sentence;
}
export const upperFirst = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);

/** Every way that has a rule in force is broken: nothing is sent. */
export const modeNotSending = (mode: 'live' | 'test', why: string): string =>
  mode === 'live'
    ? t('ads.results.mode.liveBroken', 'Live, but nothing is sent: {why}', { why })
    : t('ads.results.mode.testBroken', 'In test mode, but nothing is sent: {why}', { why });

/** Only some ways are broken: the others still send. */
export const modePartlySending = (): string =>
  t(
    'ads.results.mode.partlyBroken',
    'Part of what is sent does not go out. Results over the other dataset still do.',
  );

export const openConnections = (): string => t('ads.results.mode.openConnections', 'Open Connections');

export const hashPersonal = (platform: PlatformKey): string =>
  t(
    'ads.results.hash.personal',
    'This is still personal data: {platform} uses the code to find the person’s account. Tell your customers in your privacy notice. You can switch this off again.',
    { platform: platformName(platform) },
  );

export const viewOnly = (): string =>
  t(
    'ads.results.viewOnly',
    'You can only look at this page. Changing it needs the right to manage ad results.',
  );

export const savedNothingSent = (): string =>
  t('ads.results.savedNothingSent', 'Saved. Nothing is sent yet.');

/** The line over the numbers that wait (the whole business). */
export const waitingLine = (waiting: number, checking: number): string =>
  t(
    'ads.results.counts',
    '{waiting, plural, one {# result waits to be sent} other {# results wait to be sent}}. {checking, plural, one {# is being checked by the platform} other {# are being checked by the platform}}.',
    { waiting, checking },
  );

/* ---- events ---- */

export const eventName = (e: RuleEvent): string => {
  switch (e) {
    case 'lead_received':
      return t('ads.results.event.received', '{lead} received', { lead: entityLabel('inquiry', 'one') });
    case 'stage_entered':
      return t('ads.results.event.stage', 'Moves to a stage');
    case 'visit_booked':
      return t('ads.results.event.booked', 'Visit booked');
    case 'visit_attended':
      return t('ads.results.event.attended', 'Visit attended');
    case 'won':
      return t('ads.results.event.won', 'Won: a paying customer');
    default:
      return t('ads.results.event.other', 'Another event');
  }
};

/** Why a booked visit, an attended visit and a win are not in the list for WhatsApp ads (Meta counts only two moments there). */
export const whatsappEventsWhy = (): string =>
  t(
    'ads.results.rule.whatsappWhy',
    'Meta counts WhatsApp ad {leads} only when one is received and when one reaches a stage. A booked visit, an attended visit and a win are not offered here.',
    { leads: lower(entityLabel('inquiry', 'many')) },
  );

/** A WhatsApp rule saved earlier still holds a moment Meta does not take there, and the list keeps it. */
export const whatsappKeptEvent = (e: RuleEvent): string =>
  t(
    'ads.results.rule.whatsappKept',
    'Meta does not count "{event}" for WhatsApp ads. This rule keeps it so that you can read and change it.',
    { event: eventName(e) },
  );

export const eventHelp = (e: RuleEvent): string => {
  switch (e) {
    case 'lead_received':
      return t('ads.results.event.received.help', 'When the {lead} is created.', { lead: leadWord() });
    case 'stage_entered':
      return t(
        'ads.results.event.stage.help',
        'The first time the {lead} reaches the stage you choose. Moving back sends nothing.',
        { lead: leadWord() },
      );
    case 'visit_booked':
      return t('ads.results.event.booked.help', 'The first visit linked to the {lead}.', {
        lead: leadWord(),
      });
    case 'visit_attended':
      return t('ads.results.event.attended.help', 'The linked visit is marked as attended.');
    case 'won':
      return t(
        'ads.results.event.won.help',
        'The first time the {lead} reaches a stage that counts as won.',
        {
          lead: leadWord(),
        },
      );
    default:
      return '';
  }
};

export const channelName = (c: Channel): string =>
  c === 'whatsapp'
    ? t('ads.results.channel.whatsapp', 'WhatsApp ads')
    : t('ads.results.channel.main', 'Forms, website and the rest');

/** The waiting time of a rule in hours, in the plural the language needs. */
export const waitWords = (minutes: number): string =>
  t('ads.results.wait', '{count, plural, one {# hour} other {# hours}}', {
    count: Math.round((minutes / 60) * 100) / 100,
  });

export const valueWords = (mode: string, amount: string | null, currency: string | null): string => {
  if (mode === 'fixed') return `${amount ?? ''} ${currency ?? ''}`.trim();
  if (mode === 'field') return t('ads.results.value.field', 'From a number field');
  return t('ads.results.value.none', 'No value');
};

/* ---- warnings: codes from the server; never a stop ---- */

const WARNINGS: Record<string, () => string> = {
  health_categories: () =>
    t(
      'ads.results.warn.health',
      'Google and Meta limit data about health and some other subjects. They may refuse results or suspend the ad account.',
    ),
  google_hash_medical: () =>
    t(
      'ads.results.warn.googleHash',
      'Google does not allow a hashed phone number or e-mail for medical services.',
    ),
  meta_website_leads: () =>
    t(
      'ads.results.warn.metaWebsite',
      'Meta may limit websites in some categories, such as health. Meta uses these results for measuring; its goal {goal} works only with Meta’s own {lead} forms.',
      { goal: '“Conversion Leads”', lead: leadWord() },
    ),
  meta_test_without_test_connection: () =>
    t(
      'ads.results.warn.metaTest',
      'We only check the result here. Nothing is sent to Meta until you connect a test dataset.',
    ),
  whatsapp_double_count: () =>
    t(
      'ads.results.warn.whatsappTwice',
      'If your WhatsApp tool also reports these {leads} to Meta, each {lead} counts twice. Use one of the two.',
      { leads: lower(entityLabel('inquiry', 'many')), lead: leadWord() },
    ),
  silent_limits: () =>
    t(
      'ads.results.warn.silent',
      'The platform may accept a result and still not use it. We cannot see that here.',
    ),
  no_connection_main: () =>
    t(
      'ads.results.warn.noConnectionMain',
      'A rule that is on has no connection to send over. Its results wait and then end as too old. Connect the dataset first.',
    ),
  no_connection_whatsapp: () =>
    t(
      'ads.results.warn.noConnectionWhatsapp',
      'A WhatsApp rule is on but the WhatsApp dataset is not connected. Its results wait and then end as too old.',
    ),
  no_rule: () => t('ads.results.warn.noRule', 'No rule is on, so nothing will be sent. Add a rule below.'),
  whatsapp_after_restore: () =>
    t(
      'ads.results.warn.whatsappRestore',
      'After a restore, a {lead} won again can count twice in WhatsApp ads. This note stays for 30 days.',
      { lead: leadWord() },
    ),
  sending_not_available: () =>
    t(
      'ads.results.warn.notAvailable',
      'This system cannot send to this platform yet. Results wait and then end as too old.',
    ),
  // 13a part 2: the server sends these later; the words are ready, nothing here pretends it does today
  test_dataset_is_live: () =>
    t(
      'ads.results.warn.testIsLive',
      'Test and live use the same dataset. Test results will count as real ones.',
    ),
  token_not_checked: () =>
    t(
      'ads.results.warn.tokenNotChecked',
      'Meta did not let us check it. The first result will show whether it works.',
    ),
  google_sign_in_not_available: () =>
    t(
      'ads.results.warn.googleNotSetUp',
      'Google sign-in is not set up on this system yet, so Google cannot be connected here.',
    ),
  // 13a part 2: the server sends this later; the page shows its own warning for it and never both
  connection_not_working: () =>
    t(
      'ads.results.warn.connectionNotWorking',
      'The connection this mode needs does not work, so nothing is sent. Open Connections.',
    ),
  new_dataset: () => t('ads.results.warn.newDataset', 'Meta starts learning again with a new dataset.'),
  target_looks_personal: () =>
    t(
      'ads.results.warn.targetPersonal',
      'Do not put a phone number, an e-mail, a person’s name or a private detail in the name.',
    ),
  target_looks_contact: () =>
    t(
      'ads.results.warn.targetContact',
      'This name looks like a phone number or an e-mail address. Use a plain event name instead.',
    ),
  later_stage_shorter_wait: () =>
    t(
      'ads.results.warn.laterStage',
      'Meta wants the first stage first. Use the same waiting time as for “{received}” or longer.',
      {
        received: eventName('lead_received'),
      },
    ),
  // M16-13b/13c: the server sends this when the mode is test and a WhatsApp rule is in force
  whatsapp_no_test: () =>
    t(
      'ads.results.warn.whatsappNoTest',
      'WhatsApp results cannot be tested: Meta would count them as real. In test mode they are not sent.',
    ),
  whatsapp_event_not_named: () =>
    t(
      'ads.results.warn.whatsappEvent',
      'Meta counts WhatsApp ad {leads} only as received and as qualified.',
      {
        leads: lower(entityLabel('inquiry', 'many')),
      },
    ),
  purchase_without_value: () => t('ads.results.warn.purchase', 'Meta expects a value for Purchase.'),
  stage_retired: () =>
    t('ads.results.warn.stageRetired', 'The stage was retired. This rule counts as off until you change it.'),
  value_field_gone: () =>
    t(
      'ads.results.warn.fieldGone',
      'The field with the value is gone. This rule counts as off until you change it.',
    ),
};

/** The sentence of a warning code; a code this page does not know yet gets a neutral one. */
export const warningWords = (code: string): string =>
  WARNINGS[code]?.() ??
  t(
    'ads.results.warn.other',
    'There is a note about this that this page cannot word yet. Nothing is stopped.',
  );

export const isKnownWarning = (code: string): boolean => code in WARNINGS;

/* ---- the log ---- */

export const stateName = (s: ResultState): string => {
  switch (s) {
    case 'waiting':
      return t('ads.results.state.waiting', 'Waiting');
    case 'sending':
      return t('ads.results.state.sending', 'Sending');
    case 'checking':
      return t('ads.results.state.checking', 'Being checked');
    case 'accepted':
      return t('ads.results.state.accepted', 'Accepted');
    case 'tested':
      return t('ads.results.state.tested', 'Tested only');
    case 'refused':
      return t('ads.results.state.refused', 'Refused');
    case 'not_sent':
      return t('ads.results.state.notSent', 'Not sent');
    case 'unknown':
      return t('ads.results.state.unknown', 'Not known');
    default:
      return t('ads.results.state.other', 'Other');
  }
};

const REASONS: Record<string, () => string> = {
  no_click_id: () =>
    t(
      'ads.results.reason.noClick',
      'The ad click was not saved with this {lead}, so there was nothing to report.',
      {
        lead: leadWord(),
      },
    ),
  opted_out: () => t('ads.results.reason.optedOut', 'This customer is excluded from sharing.'),
  switched_off: () =>
    t(
      'ads.results.reason.switchedOff',
      'Sending was switched off for this result’s rule, Location or platform.',
    ),
  too_old: () =>
    t('ads.results.reason.tooOld', 'It came too late: the platform no longer takes results this old.'),
  before_live: () =>
    t('ads.results.reason.beforeLive', 'It happened before sending went live. Only new results are sent.'),
  erased: () => t('ads.results.reason.erased', 'The customer was erased, so nothing is sent.'),
  restored: () => t('ads.results.reason.restored', 'It happened before the last restore, so it is not sent.'),
  imported: () =>
    t('ads.results.reason.imported', 'This {lead} was imported, so nothing is reported for it.', {
      lead: leadWord(),
    }),
  platform_blocked: () =>
    t('ads.results.reason.blocked', 'The platform blocked the account, so sending stopped.'),
  platform_refused: () => t('ads.results.reason.refused', 'The platform refused this result.'),
  corrected: () => t('ads.results.reason.corrected', 'The stage was moved back, so nothing was sent.'),
  automation_stage: () =>
    t(
      'ads.results.reason.automation',
      'An automation set this stage, and sending for those is switched off.',
    ),
  no_answer: () =>
    t(
      'ads.results.reason.noAnswer',
      'The platform did not answer. It may have arrived, so it is not sent again by itself.',
    ),
  no_result_key: () =>
    t(
      'ads.results.reason.noKey',
      'This {lead} is from before results were kept, so there is nothing to report.',
      {
        lead: leadWord(),
      },
    ),
};

/** Why a result is in its state; a reason this page does not know gets a neutral sentence, not the raw code. */
export const reasonWords = (reason: string): string =>
  REASONS[reason]?.() ?? t('ads.results.reason.other', 'The reason is one this page cannot word yet.');

const SHORT: Record<string, () => string> = {
  no_click_id: () => t('ads.results.reasonShort.noClick', 'No ad click saved'),
  opted_out: () => t('ads.results.reasonShort.optedOut', 'Excluded from sharing'),
  switched_off: () => t('ads.results.reasonShort.switchedOff', 'Switched off'),
  too_old: () => t('ads.results.reasonShort.tooOld', 'Too old'),
  before_live: () => t('ads.results.reasonShort.beforeLive', 'From before going live'),
  erased: () => t('ads.results.reasonShort.erased', 'Customer erased'),
  restored: () => t('ads.results.reasonShort.restored', 'From before a restore'),
  imported: () => t('ads.results.reasonShort.imported', 'Imported'),
  platform_blocked: () => t('ads.results.reasonShort.blocked', 'Blocked by the platform'),
  platform_refused: () => t('ads.results.reasonShort.refused', 'Refused by the platform'),
  corrected: () => t('ads.results.reasonShort.corrected', 'Stage moved back'),
  automation_stage: () => t('ads.results.reasonShort.automation', 'Stage set by an automation'),
  no_answer: () => t('ads.results.reasonShort.noAnswer', 'No answer from the platform'),
  no_result_key: () => t('ads.results.reasonShort.noKey', 'From before results were kept'),
};

/** The short name of a reason, for the filter. */
export const reasonName = (reason: string): string =>
  SHORT[reason]?.() ?? t('ads.results.reasonShort.other', 'Other reason');

export const beforeLiveNote = (): string =>
  t('ads.results.beforeLive', 'From before going live. It will not be sent.');

export const nextTry = (when: string): string => t('ads.results.nextTry', 'Next try {when}', { when });

/** `state` field errors of Send again, in words. */
export function sendAgainWords(code: string, platform: PlatformKey): string {
  switch (code) {
    case 'not_refused':
      return t('ads.results.again.notRefused', 'Only a result the platform refused can be sent again.');
    case 'too_old':
      return t('ads.results.again.tooOld', 'This result is too old to send again.');
    case 'restored':
      return t(
        'ads.results.again.restored',
        'This result is from before the last restore, so it is not sent again.',
      );
    case 'before_live':
      return t(
        'ads.results.again.beforeLive',
        'This result is from before sending went live, so it is not sent.',
      );
    case 'not_live':
      return t(
        'ads.results.again.notLive',
        'Sending to {platform} is not live. Go live under What is sent, then try again.',
        { platform: platformName(platform) },
      );
    case 'switched_off':
      return t(
        'ads.results.again.switchedOff',
        'Sending to {platform} is switched off, or this result’s rule or Location is. Switch it on under What is sent, then try again.',
        { platform: platformName(platform) },
      );
    case 'not_connected':
      return t(
        'ads.results.again.notConnected',
        'There is no working connection for this result. Connect it under Connections, then try again.',
      );
    default:
      return t('ads.results.again.other', 'This result cannot be sent again right now.');
  }
}

/* ---- refusals ---- */

/** `kept`: what was typed stays. `ask`: nothing was typed. `token`: a token is cleared after every try, so it is typed again. */
export const secondFactorWords = (typed: 'kept' | 'ask' | 'token'): string =>
  typed === 'kept'
    ? t(
        'ads.results.refusal.secondFactor',
        'This needs a second factor verified in the last 10 minutes. Verify it, then press the button again. What you typed is kept.',
      )
    : typed === 'token'
      ? t(
          'ads.results.refusal.secondFactorToken',
          'This needs a second factor verified in the last 10 minutes. Verify it, enter the token again and press the button. For your safety the token is cleared from this form after every try.',
        )
      : t(
          'ads.results.refusal.secondFactorAsk',
          'This needs a second factor verified in the last 10 minutes. Verify it, then press the button again.',
        );

export const isStepUp = (e: ApiError): boolean => e.status === 403 && e.code === 'second_factor_required';

/** Words for a refusal of the whole request; null for the shared words (api/errors.ts). */
export function refusalWords(
  e: ApiError,
  o: { typed?: 'kept' | 'ask' | 'token'; conflict?: 'sheet' | 'row' } = {},
): string | null {
  if (isStepUp(e)) return secondFactorWords(o.typed ?? 'ask');
  if (e.status === 503 && e.code === 'database_unavailable')
    return t(
      'ads.results.refusal.noStore',
      'Saving a token is not set up on this system yet. Nothing was saved.',
    );
  if (e.status === 412 && o.conflict === 'row')
    return t(
      'ads.results.refusal.changed',
      'Somebody changed this first. We read it again. Check it, then press the button again.',
    );
  return null;
}

/** Words for a field error of a write; null for the shared words. */
export function fieldWords(field: string, code: string): string | null {
  switch (`${field}:${code}`) {
    case 'account_id:required':
    case 'account_id:invalid':
    case 'account_id:length':
      return t(
        'ads.results.field.account',
        'Enter the dataset number: digits only. Spaces and dashes are fine.',
      );
    case 'wa_account_id:required':
    case 'wa_account_id:invalid':
    case 'wa_account_id:length':
      return t('ads.results.field.waAccount', 'Enter the WhatsApp business account number: digits only.');
    case 'token:required':
    case 'token:length':
      return t('ads.results.field.token', 'Enter the access token.');
    case 'token:refused_by_meta':
      return t('ads.results.field.refusedByMeta', 'Meta did not accept this token. Nothing was saved.');
    case 'connection:connect_ended':
      return t(
        'ads.results.field.connectEnded',
        'This connection was ended while its token was being stored. Start again.',
      );
    case 'confirmed:required':
      return t('ads.results.field.confirmed', 'Confirm first.');
    case 'event:whatsapp_not_possible':
      return t(
        'ads.results.field.whatsappEvent',
        'Meta takes only “{received}” and “Qualified” for WhatsApp {leads}.',
        { received: eventName('lead_received'), leads: lower(entityLabel('inquiry', 'many')) },
      );
    case 'stage_id:required':
      return t('ads.results.field.stageRequired', 'Choose a stage.');
    case 'stage_id:retired':
      return t('ads.results.field.stageRetired', 'This stage is retired. Choose one that is in use.');
    case 'stage_id:unknown':
      return t('ads.results.field.stageUnknown', 'This stage does not exist any more. Choose another.');
    case 'target:length':
    case 'target:required':
      return t('ads.results.field.target', 'Enter the event name, up to 200 characters.');
    case 'target:invalid':
      return t('ads.results.field.targetInvalid', 'This name has a character that cannot be used.');
    case 'wait_minutes:required':
    case 'wait_minutes:out_of_range':
      return t('ads.results.field.wait', 'Enter a waiting time from 0 to 144 hours.');
    case 'value_amount:invalid':
    case 'value_amount:required':
      return t('ads.results.field.amount', 'Enter the value as a number.');
    case 'currency:invalid':
    case 'currency:required':
      return t('ads.results.field.currency', 'Enter the currency as three letters, for example AED.');
    case 'channel:meta_only':
      return t('ads.results.field.channelMeta', 'WhatsApp ads are Meta’s. Choose the other way.');
    default:
      return null;
  }
}

/* ---- the go-live check list for Meta: fixed words, never from the server, never a stop ---- */

const HELP = 'https://www.facebook.com/business/help';
export interface CheckPoint {
  id: string;
  text: string;
  /** Meta's own help page for the point; none where Meta has no page for it */
  link?: { href: string; label: string };
}

export const metaChecklist = (): CheckPoint[] => [
  {
    id: 'category',
    text: t(
      'ads.results.check.category',
      'Choose the data source category of the dataset in Events Manager. Meta gives you 60 days; after that it limits the dataset by itself.',
    ),
    link: {
      href: `${HELP}/1402913027039332`,
      label: t('ads.results.check.category.link', 'About data source categories'),
    },
  },
  {
    id: 'names',
    text: t(
      'ads.results.check.names',
      'If Meta limits the dataset, someone with full control must confirm our event names in Events Manager (Datasets, Settings, Data controls). Until then those events are blocked.',
    ),
    link: {
      href: `${HELP}/642275438032995`,
      label: t('ads.results.check.names.link', 'About confirming custom events'),
    },
  },
  {
    id: 'test',
    text: t(
      'ads.results.check.test',
      'Meta’s test code is not a sandbox: events sent with it still count. Use a second dataset for tests.',
    ),
    link: {
      href: 'https://developers.facebook.com/documentation/ads-commerce/conversions-api/using-the-api',
      label: t('ads.results.check.test.link', 'About the test code'),
    },
  },
  {
    id: 'dataset',
    text: t(
      'ads.results.check.dataset',
      'Do not change the dataset later. Meta starts learning again with a new one.',
    ),
  },
];

export const checklistTitle = (platform: PlatformKey = 'meta'): string =>
  t('ads.results.check.title', 'Before you go live with {platform}', { platform: platformName(platform) });
export const newTab = (label: string): string =>
  t('ads.results.link.newTab', '{label} (opens in a new tab)', { label });

/* ---- Google: the sign-in sheet, the way back, the checklist ---- */

export const GOOGLE_RETURNS = ['connected', 'cancelled', 'failed', 'lists_refused'] as const;
export type GoogleReturn = (typeof GOOGLE_RETURNS)[number];
export const isGoogleReturn = (v: string | null): v is GoogleReturn => GOOGLE_RETURNS.some((r) => r === v);

/** One calm sentence for each way back from Google. Nothing here is an error screen. */
export const googleReturnWords = (r: GoogleReturn, sending: boolean): string => {
  switch (r) {
    case 'connected':
      return sending
        ? t(
            'ads.google.return.connected',
            'Google is connected. The first result will show whether it works.',
          )
        : t('ads.google.return.connectedNoSend', 'Google is connected. {saved}', {
            saved: savedNothingSent(),
          });
    case 'cancelled':
      return t('ads.google.return.cancelled', 'The sign-in was cancelled. Nothing was changed.');
    case 'lists_refused':
      return t(
        'ads.google.return.listsRefused',
        'Google did not give the wider permission. Nothing was changed, and your connection works as before. You can still type the numbers.',
      );
    default:
      return t(
        'ads.google.return.failed',
        'The sign-in did not work. Nothing was changed. Try again; if it fails again, check the account number.',
      );
  }
};

export const listTitle = (): string => t('ads.google.list.title', 'Choose from a list');

export const googleSheetTitle = (swap: boolean): string =>
  swap
    ? t('ads.google.sheet.again', 'Sign in again with Google')
    : t('ads.google.sheet.first', 'Sign in with Google');

/** Words for a field error of the Google sign-in; the shared words for anything else. */
export function googleFieldWords(field: string, code: string): string | null {
  if (field === 'platform' && code === 'not_available')
    return t('ads.google.field.notAvailable', 'Google sign-in is not set up on this system yet.');
  if (field === 'account_id')
    return t(
      'ads.google.field.account',
      'Enter the Google Ads account number: 10 digits. Dashes and spaces are fine.',
    );
  if (field === 'login_account_id')
    return t(
      'ads.google.field.login',
      'Enter the manager account number: 10 digits. Leave it empty if you reach the account directly.',
    );
  return fieldWords(field, code);
}

const ADJUSTMENTS =
  'https://developers.google.com/data-manager/api/devguides/events/google-ads/conversion-adjustments';
const UPLOAD = 'https://developers.google.com/google-ads/api/docs/conversions/upload-offline';

/** Facts with a source in the Google facts file; advice, never a stop. */
export const googleChecklist = (): CheckPoint[] => [
  {
    id: 'value',
    text: t(
      'ads.google.check.value',
      'A value that was sent cannot be taken back. Sending 0 later may leave the count as it is, and a conversion set to 0 cannot be changed again.',
    ),
    link: { href: ADJUSTMENTS, label: t('ads.google.check.value.link', 'About changing a value') },
  },
  {
    id: 'hash',
    text: t(
      'ads.google.check.hash',
      'The hashed phone number and e-mail address stay off unless you want them. They are personal data, as a one-way code.',
    ),
  },
  {
    id: 'braid',
    text: t(
      'ads.google.check.braid',
      'A click that only carries a gbraid or wbraid sends no phone number or e-mail address: Google ignores them there.',
    ),
    link: { href: UPLOAD, label: t('ads.google.check.braid.link', 'About click identifiers') },
  },
];
