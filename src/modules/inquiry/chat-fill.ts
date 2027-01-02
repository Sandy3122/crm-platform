// A Lead filled from a linked chat (M16-06; PADR-052, 101 amendment). When a WhatsApp thread is linked to a Lead, or a code of a
// tap joins a visit to a thread that names an open Lead, what the thread knows goes to the Lead's EMPTY places only. The
// conversation module reads its own rows and hands them here; this module never reads the conversation tables.
//
// Two groups, each all or nothing, so two ads or two visits are never mixed:
//  * the WhatsApp ad (click id, ad address, headline, ad id, ad type and the click's own time wa_clicked_at) into
//    inquiry.first_touch_identifier, when none of the Lead's WhatsApp places is filled and its first touch names no ad;
//  * the website visit (touches, URL values, click ids and their click time), when the Lead has no touch, no other platform's
//    click id, none of the six click ids and no click time. The names are checked again against today's settings
//    (resolveVisit). M16-10: when the visit is filled, its URL mappings to fields are applied at once, by THE mapping rule
//    (`mappedFields`, through resolveVisit) and THE writer of the fill of older leads (`fillEmptyFields`): only EMPTY fields,
//    only fields an integration may write (`mapWritable`, no right of a person), origin `parameter_change` (a feed entry and an
//    audit row of their own, no business event, so no "field changed" automation, as at the fill of older leads). Source rules
//    are NOT applied: they set the first source, which is written once, at creation (PADR-014, 018, 101).
// The first source (inquiry.first_touch) is never written. A click id whose click is 90 days old or older is not copied, and a
// click time is always the source's own, never the moment of the copy.
// When something was filled: the Lead's version + 1, a feed entry and an audit row (ids and codes), the reports marked; no
// business event, so no "new lead" automation starts again. Only a click id filled later sends `inquiry.click_ids_filled` (no
// automation starts on it; the send rules of M16-11b listen to it). Nothing filled: nothing changes.
// The Lead is locked FOR UPDATE (its Contact first, FOR SHARE) by the caller's order: Contact, thread, Lead.
import { audit } from '../../platform/audit/index.ts';
import { sql } from '../../platform/db/index.ts';
import { isEventOrigin } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { catalogueFor } from '../../platform/fields/index.ts';
import { toLeadVisit } from '../../platform/inbound/visit-envelope.ts';
import { platformPermissions } from '../../platform/policy/index.ts';
import { fillEmptyFields, type InquiryCtx, lockInquiryForChange } from './commands.ts';
import { registerInquiryPermissions } from './permissions.ts';
import { resolveVisit } from './tracking.ts';
import { parseVisit, storeOtherClickIds, storeTouches, type VisitInput } from './visit.ts';

/** A click this old or older is not copied (PADR-101 point 9). */
const CLICK_ID_MAX_AGE_MS = 90 * 86_400_000;
const AD_CODE = /^[A-Za-z0-9_.:-]{1,100}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const TEXT_MAX = 500;

/** The WhatsApp ad of a thread. */
export interface ChatAd {
  readonly ctwaClid: string | null;
  /** when the click happened (the thread's click time; for an older thread, when it began) */
  readonly clickedAt: Date | null;
  readonly sourceUrl: string | null;
  readonly headline: string | null;
  readonly adId: string | null;
  readonly adType: string | null;
}

/** The website visit joined to a thread, as the thread keeps it (click ids apart, with their own time). */
export interface ChatVisit {
  /** the visit without click ids (the stored shape: visitor_id, first, latest) */
  readonly visit: unknown;
  readonly clickIds: Readonly<Record<string, string>> | null;
  readonly clickedAt: Date | null;
}

/** M15-S7: what matched the chat's joined visit (the website's own visitor id, the code of a tap); part of the visit group. */
export interface ChatMarks {
  readonly siteVisitorId: string | null;
  readonly whatsappRef: string | null;
}

export interface ChatFill {
  readonly ad?: ChatAd;
  readonly visit?: ChatVisit;
  /** read only on schema 108; copied with the visit, into the Lead's empty places, never on their own */
  readonly marks?: ChatMarks;
}

const text = (v: string | null): string | null =>
  v !== null && v.length > 0 && [...v].length <= TEXT_MAX && !CONTROL.test(v) ? v : null;
const adCode = (v: string | null): string | null => (v !== null && AD_CODE.test(v) ? v : null);

/** Whether a chat has anything this command could copy (so the caller takes the Lead's lock FOR UPDATE, never SHARE then UPDATE). */
export const chatHasFill = (chat: ChatFill | undefined): boolean =>
  chat?.ad !== undefined || chat?.visit !== undefined || chat?.marks !== undefined;

/**
 * Fills the Lead's empty places from the chat. An unknown Lead, another tenant's, a merged or erased one: the refusals of
 * `lockInquiryForChange`. A closed Lead takes nothing. Answers whether anything was filled.
 */
export async function fillFromChat(c: InquiryCtx, inquiryId: string, chat: ChatFill): Promise<boolean> {
  if (!chatHasFill(chat)) return false;
  const lead = await lockInquiryForChange(c, inquiryId);
  if (lead.outcome !== 'open') return false;
  const now = c.clock.now();
  const young = (at: Date | null): at is Date =>
    at !== null && at.getTime() > now.getTime() - CLICK_ID_MAX_AGE_MS && at.getTime() <= now.getTime();
  const ids = await c.tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .selectAll()
    .where('inquiry_id', '=', lead.id)
    .forUpdate()
    .executeTakeFirst();
  if (!ids) return false; // every Lead has its row since M16-02; an older one without it takes nothing here

  let adFilled = false;
  let clickFilled = false;
  // the WhatsApp ad: only into a Lead that has none, and whose first touch names no ad
  if (chat.ad && lead.firstTouch.adId === null) {
    const empty = [
      ids.ctwa_clid,
      ids.wa_source_url,
      ids.wa_headline,
      ids.wa_ad_id,
      ids.wa_ad_type,
      ids.wa_clicked_at,
    ].every((v) => v === null);
    const clid = young(chat.ad.clickedAt) ? text(chat.ad.ctwaClid) : null;
    const fill = {
      ctwa_clid: clid,
      wa_clicked_at: clid !== null ? chat.ad.clickedAt : null,
      wa_source_url: text(chat.ad.sourceUrl),
      wa_headline: text(chat.ad.headline),
      wa_ad_id: adCode(chat.ad.adId),
      wa_ad_type: adCode(chat.ad.adType),
    };
    if (empty && Object.values(fill).some((v) => v !== null)) {
      await c.tx.db
        .updateTable('inquiry.first_touch_identifier')
        .set(fill)
        .where('inquiry_id', '=', lead.id)
        .execute();
      adFilled = true;
      clickFilled = clid !== null;
    }
  }

  // the website visit: only into a Lead that has none
  let visitFilled = false;
  let mapped: { fieldId: string; optionId: string }[] = [];
  if (chat.visit) {
    const own = await sql<{ any: boolean }>`
      select exists (select 1 from inquiry.touch where inquiry_id = ${lead.id})
          or exists (select 1 from inquiry.touch_click_id where inquiry_id = ${lead.id}) as any`.execute(
      c.tx.db,
    );
    const empty =
      own.rows[0]?.any !== true &&
      [ids.gclid, ids.gbraid, ids.wbraid, ids.fbclid, ids.fbc, ids.fbp, ids.clicked_at].every(
        (v) => v === null,
      ) &&
      // an older Lead's WhatsApp click id counts from clicked_at: a website click time would move it
      !(ids.ctwa_clid !== null && ids.wa_clicked_at === null && !adFilled);
    if (empty) {
      const clicks = young(chat.visit.clickedAt) ? chat.visit.clickIds : null;
      const stored = toLeadVisit({
        ...(typeof chat.visit.visit === 'object' && chat.visit.visit !== null ? chat.visit.visit : {}),
        ...(clicks ? { click_ids: clicks, clicked_at: (chat.visit.clickedAt as Date).toISOString() } : {}),
      });
      // the names the business keeps TODAY (the settings may have changed since the tap)
      const resolved = stored ? await resolveVisit(c.tx, c.clock, stored as VisitInput) : undefined;
      const parsed = resolved ? parseVisit(resolved.visit, now) : undefined;
      if (parsed) {
        // a click time is the source's own: without one, no click id is copied
        const timed = parsed.clickedAt !== null;
        const six = timed
          ? Object.fromEntries(Object.entries(parsed.clickIds).filter(([, v]) => v !== null))
          : {};
        const others = timed ? parsed.otherClickIds : {};
        await storeTouches(c.tx, lead.id, parsed, now);
        await storeOtherClickIds(c.tx, lead.id, { ...parsed, otherClickIds: others }, now);
        if (Object.keys(six).length > 0)
          await c.tx.db
            .updateTable('inquiry.first_touch_identifier')
            .set({ ...six, clicked_at: parsed.clickedAt })
            .where('inquiry_id', '=', lead.id)
            .execute();
        const anyClick = Object.keys(six).length > 0 || Object.keys(others).length > 0;
        visitFilled = parsed.touches.length > 0 || anyClick;
        // M15-S7: what matched the visit comes with it (empty places only; the table never lets one change into another)
        if (visitFilled && chat.marks) {
          const marks = {
            ...(ids.site_visitor_id === null && chat.marks.siteVisitorId !== null
              ? { site_visitor_id: chat.marks.siteVisitorId }
              : {}),
            ...(ids.whatsapp_ref === null && chat.marks.whatsappRef !== null
              ? { whatsapp_ref: chat.marks.whatsappRef }
              : {}),
          };
          if (Object.keys(marks).length > 0)
            await c.tx.db
              .updateTable('inquiry.first_touch_identifier')
              .set(marks)
              .where('inquiry_id', '=', lead.id)
              .execute();
        }
        clickFilled ||= anyClick;
        if (visitFilled) mapped = resolved?.fields ?? [];
      }
    }
  }

  // M15-S7 amendment B (owner, 2026-12-31): a chat with no visit, only the website's own id its message carried: the id alone goes
  // to the Lead's empty place (a chat with a visit gives it only with that visit, above, so two visits' marks never mix)
  let marksFilled = false;
  if (!chat.visit && chat.marks?.siteVisitorId && ids.site_visitor_id === null) {
    await c.tx.db
      .updateTable('inquiry.first_touch_identifier')
      .set({ site_visitor_id: chat.marks.siteVisitorId })
      .where('inquiry_id', '=', lead.id)
      .execute();
    marksFilled = true;
  }

  if (!adFilled && !visitFilled && !marksFilled) return false;
  const version = lead.version + 1;
  await c.tx.db
    .updateTable('inquiry.inquiry')
    .set({ version, updated_at: now })
    .where('id', '=', lead.id)
    .execute();
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'inquiry',
    entityId: lead.id,
    entityVersion: version,
    op: 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry.filled_from_chat',
    entityType: 'inquiry',
    entityId: lead.id,
    data: { version, ad: adFilled ? 1 : 0, visit: visitFilled ? 1 : 0, ...(marksFilled ? { marks: 1 } : {}) },
  });
  await c.reporting?.markDirtyFor(c.tx, {
    type: 'inquiry.filled_from_chat',
    entityType: 'inquiry',
    entityId: lead.id,
    correlationId: c.actor.correlationId,
  });
  // not a business event of the Lead: only the send rules of M16-11b listen (no automation starts on it)
  if (clickFilled && c.bus && isEventOrigin(c.origin))
    await c.bus.emit(c.tx, {
      type: 'inquiry.click_ids_filled',
      origin: c.origin,
      entityType: 'inquiry',
      entityId: lead.id,
      entityVersion: version,
      correlationId: c.actor.correlationId,
      ...(c.causationId ? { causationId: c.causationId } : {}),
      chainDepth: c.chainDepth ?? c.events?.chainDepth ?? 0,
    });
  // M16-10: the mapped fields of the visit just filled, as the fill of older leads writes them (after this fill's own
  // version, so each write has its own); a field a person or another source filled stays as it is
  if (mapped.length > 0)
    await fillEmptyFields(
      { ...c, origin: 'parameter_change' },
      lead.id,
      mapped,
      await catalogueFor(c.tx, registerInquiryPermissions(platformPermissions()), 'inquiry'),
    );
  return true;
}
