// M16-12b (outline 3, "Send again"): a person sends a refused result again. The same row and the same event id, so the platform
// counts it at most once. Only what the platform refused (`platform_refused`) and is still young enough; never an accepted, tested,
// unknown or not-sent one (those could count twice, and the table's guard refuses them too). The platform must be live and the way
// of the row must have a working connection: otherwise the row would only wait and end too_old.
import { audit } from '../../platform/audit/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { AD_RESULT_LIMITS } from './checks.ts';
import { type AdConnectionPurpose, activeAdConnection } from './connections.ts';
import { getAdResultSetting } from './settings.ts';
import {
  AD_RESULT_OPEN_STATES,
  type AdChannel,
  type AdMode,
  type AdPlatform,
  type AdResultCtx,
} from './types.ts';

/** The connection a way of a platform sends over in a mode (the same choice as the sender's). */
export function purposeFor(
  platform: AdPlatform,
  channel: AdChannel,
  mode: Exclude<AdMode, 'off'>,
): AdConnectionPurpose {
  if (channel === 'whatsapp') return 'whatsapp';
  return platform === 'meta' && mode === 'test' ? 'test' : 'results';
}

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
  if (new Date(r.occurred_at).getTime() <= now.getTime() - AD_RESULT_LIMITS[platform].eventMaxAgeMs)
    bad('too_old');
  const setting = await getAdResultSetting(c.tx, platform);
  if (setting.mode !== 'live') bad('not_live');
  const conn = await activeAdConnection(c.tx, platform, purposeFor(platform, r.channel as AdChannel, 'live'));
  if (conn?.connection.health !== 'ok') bad('not_connected');
  await c.tx.db
    .updateTable('adresult.ad_result')
    .set({
      state: 'waiting',
      reason: null,
      provider_code: null,
      finished_at: null,
      lease_until: null,
      next_attempt_at: now,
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
  return { changed: true };
}
