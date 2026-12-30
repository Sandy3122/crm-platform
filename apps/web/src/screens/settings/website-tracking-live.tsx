// The live check of the page "Website tracking" (M15-S7-5).
// Live check: three moments the CRM has seen for one website (the script loaded, a WhatsApp click was saved, a chat was tied
// to a click), each with the time or "Not seen yet", the time the page last asked ("data as of"), a Check again button and a
// test link with the steps to follow. The times come from the website record: nothing is sent for a visitor who does not
// click WhatsApp.
import { CircleAlert, CircleCheck, Clock, ExternalLink, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import type { Website } from '../ads/data';
import { HEADING, PANEL, QUIET } from '../ads/parts';
import { websiteState } from '../ads/rules';
import { when } from '../ads/words';
import { seen, testLink } from './website-tracking-rules';
import {
  adsWebsitesName,
  clickSeenHelp,
  clickSeenLabel,
  liveHelp,
  liveTitle,
  markedNoClickWords,
  matchSeenHelp,
  matchSeenLabel,
  neverSeen,
  refusedClickWords,
  scriptSeenHelp,
  scriptSeenLabel,
  testLinkNote,
  testSteps,
  testStepsTitle,
} from './website-tracking-words';

/** A note that needs attention: the warning icon and the warning colours, like the notes of the Ads pages. */
function Attention({ id, children }: { id: string; children: string }) {
  return (
    <div
      data-hint={id}
      className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[color-mix(in_srgb,var(--color-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
    >
      <Icon
        icon={CircleAlert}
        name="CircleAlert"
        className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
      />
      <p>{children}</p>
    </div>
  );
}

/** One moment: an icon and words (never colour alone) beside the time. */
function Moment({ label, help, at }: { label: string; help: string; at: string | null }) {
  const yes = seen(at);
  return (
    <div className="flex min-w-0 flex-col gap-1" data-moment={yes ? 'seen' : 'never'}>
      <dt className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">{label}</dt>
      <dd className="flex flex-col items-start gap-1">
        <Badge variant={yes ? 'success' : 'secondary'} className="gap-1 whitespace-normal">
          <Icon icon={yes ? CircleCheck : Clock} name={yes ? 'CircleCheck' : 'Clock'} className="size-3.5" />
          {yes ? <span className="tabular-nums">{when(at)}</span> : neverSeen()}
        </Badge>
        <span className={QUIET}>{help}</span>
      </dd>
    </div>
  );
}

export function LivePanel({
  site,
  asOf,
  checking,
  onCheck,
}: {
  site: Website;
  /** when the page last read the website (epoch ms), 0 while it has not */
  asOf: number;
  checking: boolean;
  onCheck: () => void;
}) {
  const paused = websiteState(site) === 'paused';
  // the script is loaded but no click was ever saved, and only marked buttons are tracked: the likely reason, in one line
  const quietMarked =
    site.whatsapp.mode === 'marked' && seen(site.last_seen_at) && !seen(site.last_whatsapp_click_at);
  // review L6: a click refused by the pattern after the last one saved (or with none saved) and after the website's last save
  // (a refusal from before the pattern was changed says nothing about the new one)
  const refusedAt = Date.parse(site.last_whatsapp_refused_at ?? '');
  const refused =
    site.whatsapp.mode === 'site_id' &&
    seen(site.last_whatsapp_refused_at) &&
    refusedAt > Date.parse(site.updated_at) &&
    (!seen(site.last_whatsapp_click_at) || refusedAt > Date.parse(site.last_whatsapp_click_at ?? ''));
  return (
    <section aria-labelledby="live-h" className={`${PANEL} flex flex-col gap-4`} data-part="live">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="live-h" className={HEADING}>
            {liveTitle()}
          </h2>
          <p className={QUIET}>{liveHelp()}</p>
        </div>
        <Button variant="outline" isPending={checking} onPress={onCheck}>
          <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
          {t('whatsapp.tracking.live.again', 'Check again')}
        </Button>
      </div>
      {paused ? (
        <Attention id="paused">
          {t(
            'whatsapp.tracking.live.paused',
            'This website is paused, so new visits are not saved. Switch it on again in {where}.',
            { where: adsWebsitesName() },
          )}
        </Attention>
      ) : null}
      {quietMarked ? <Attention id="marked-no-click">{markedNoClickWords()}</Attention> : null}
      {refused ? (
        <Attention id="refused-click">{refusedClickWords(when(site.last_whatsapp_refused_at))}</Attention>
      ) : null}
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-4">
        <Moment label={scriptSeenLabel()} help={scriptSeenHelp()} at={site.last_seen_at} />
        <Moment label={clickSeenLabel()} help={clickSeenHelp()} at={site.last_whatsapp_click_at} />
        <Moment label={matchSeenLabel()} help={matchSeenHelp()} at={site.last_whatsapp_match_at} />
      </dl>
      <p className={QUIET} role="status" data-as-of>
        {asOf > 0
          ? t('whatsapp.tracking.live.asOf', 'Checked {when}.', { when: when(new Date(asOf).toISOString()) })
          : ''}
      </p>
      <div className="flex flex-col gap-2 border-t border-[var(--color-line)] pt-4">
        <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {testStepsTitle()}
        </h3>
        <ol className="flex list-decimal flex-col gap-1 ps-5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {testSteps().map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        <ul
          aria-label={t('whatsapp.tracking.test.links', 'Test links')}
          className="flex flex-col gap-1 text-[length:var(--text-sm)]"
        >
          {site.allowed_origins.map((o) => (
            <li key={o} className="break-all">
              <a href={testLink(o)} target="_blank" rel="noopener noreferrer" className={textLink}>
                <bdi dir="ltr">{testLink(o)}</bdi>
                <span className="sr-only">{t('whatsapp.tracking.newTab', ' (opens in a new tab)')}</span>
              </a>
              <Icon
                icon={ExternalLink}
                name="ExternalLink"
                className="ms-1 inline size-3.5 text-[var(--color-muted)]"
              />
            </li>
          ))}
        </ul>
        <p className={QUIET}>{testLinkNote()}</p>
      </div>
    </section>
  );
}
