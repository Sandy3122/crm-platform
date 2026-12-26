// M16-12b (outline 3, "Send again"): a person sends a refused result again. The same row and the same event id, so the platform
// counts it at most once. Only what the platform refused (`platform_refused`) and is still young enough; never an accepted, tested,
// unknown or not-sent one (those could count twice, and the table's guard refuses them too). The platform must be live and the way
// of the row must have a working connection: otherwise the row would only wait and end too_old. And never a row the sender would end
// at once (its own rules from checks.ts): from before the last restore or move in (`restored`), before the last go-live
// (`before_live`), or with its rule or its Location switched off (`switched_off`); the press would only wipe the platform's refusal code.
import { audit } from '../../platform/audit/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { AD_RESULT_LIMITS, beforeLive, beforeRestore, resultSwitchedOn } from './checks.ts';
import { activeAdConnection, purposeOf } from './connections.ts';
import { getAdResultSetting } from './settings.ts';
import { AD_RESULT_OPEN_STATES, type AdChannel, type AdPlatform, type AdResultCtx } from './types.ts';

const bad = (code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field: 'state', code }] });
};

/**
 * Under the row's lock: refused -> waiting, the reason, code and end emptied, due now. A row that is already open again (pressed
 * twice) is left as it is. Another business's row answers like an unknown one.
 */
export async function sendAdResultAgain(c: AdResultCtx, id: string): Promise<{ changed: boolean }> {
  if (!isUuid(id)) throw new ProblemError('not_found');
  const r = await c.tx.db
    .selectFrom('adresult.ad_result')
    .select(['id', 'platform', 'channel', 'state', 'reason', 'occurred_at', 'event_id'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!r) throw new ProblemError('not_found');
  if ((AD_RESULT_OPEN_STATES as readonly string[]).includes(r.state)) return { changed: false };
  // an erased person's row has no event id: it is never sent again
  if (r.state !== 'refused' || r.reason !== 'platform_refused' || r.event_id === null) bad('not_refused');
  const now = c.clock.now();
  const platform = r.platform as AdPlatform;
  const occurredAt = new Date(r.occurred_at);
  if (occurredAt.getTime() <= now.getTime() - AD_RESULT_LIMITS[platform].eventMaxAgeMs) bad('too_old');
  if (beforeRestore(occurredAt, (await tenantOpenIn(c.tx)).lastRestoreAt)) bad('restored');
  const setting = await getAdResultSetting(c.tx, platform);
  if (setting.mode !== 'live') bad('not_live');
  if (beforeLive(occurredAt, setting.liveSince)) bad('before_live');
  if (!(await resultSwitchedOn(c.tx, id))) bad('switched_off');
  const conn = await activeAdConnection(c.tx, platform, purposeOf(platform, r.channel as AdChannel, 'live'));
  if (conn?.connection.health !== 'ok') bad('not_connected');
  await c.tx.db
    .updateTable('adresult.ad_result')
    .set({
      state: 'waiting',
      reason: null,
      provider_code: null,
      // a refused row is one the platform cannot have counted: no try counts against the repeat rule, so it really goes again.
      // The first attempt's time stays (the table's guard): a request without an answer is then repeated at most as before.
      attempts: 0,
      finished_at: null,
      lease_until: null,
      next_attempt_at: now,
      // M16-14b part 2: a fresh start, so the first body of this new round is built from the rule as it is now
      value_sent: null,
      currency_sent: null,
      last_attempt_at: null,
    })
    .where('id', '=', id)
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result.send_again',
    entityType: 'ad_result',
    entityId: id,
    data: { platform, channel: r.channel },
  });
  await c.wake?.(c.tx, platform, now);
  return { changed: true };
}
