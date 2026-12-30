// The live check and the switch of the page "WhatsApp > Website tracking" (M15-S7-5).
// Live check: three moments the CRM has seen for one website (the script loaded, a WhatsApp click was saved, a chat was tied
// to a click), each with the time or "Not seen yet", the time the page last asked ("data as of"), a Check again button and a
// test link with the steps to follow. The times come from the website record: nothing is sent for a visitor who does not
// click WhatsApp. The switch "Make a lead from new chats" is GET/PUT /v1/integrations/whatsapp/chat-leads (on by default).
import { CircleCheck, Clock, ExternalLink, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import type { Website } from '../ads/data';
import { PANEL, QUIET, SectionProblem } from '../ads/parts';
import { websiteState } from '../ads/rules';
import { when } from '../ads/words';
import { useChatLeads, useChatLeadsWrite } from './website-tracking-data';
import { seen, testLink } from './website-tracking-rules';
import {
  chatLeadsHelp,
  chatLeadsLabel,
  chatLeadsSaved,
  clickSeenHelp,
  clickSeenLabel,
  liveHelp,
  liveTitle,
  matchSeenHelp,
  matchSeenLabel,
  neverSeen,
  scriptSeenHelp,
  scriptSeenLabel,
  testLinkNote,
  testSteps,
  testStepsTitle,
} from './website-tracking-words';

const HEADING = 'text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]';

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
  return (
    <section aria-labelledby="live-h" className={`${PANEL} flex flex-col gap-4`} data-part="live">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="live-h" className={HEADING}>{`4. ${liveTitle()}`}</h2>
          <p className={QUIET}>{liveHelp()}</p>
        </div>
        <Button variant="outline" isPending={checking} onPress={onCheck}>
          <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
          {t('whatsapp.tracking.live.again', 'Check again')}
        </Button>
      </div>
      {paused ? (
        <p role="note" className="text-[length:var(--text-sm)] text-[var(--color-ink)]" data-hint="paused">
          {t(
            'whatsapp.tracking.live.paused',
            'This website is paused, so new visits are not saved. Switch it on again in Ads, then Websites.',
          )}
        </p>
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

/** The switch for leads from new WhatsApp chats. Its own read, so a refusal of it never hides the rest of the page. */
export function ChatLeadsPanel() {
  const query = useChatLeads();
  const write = useChatLeadsWrite();
  const [wanted, setWanted] = useState<boolean | null>(null);

  const change = async (next: boolean) => {
    setWanted(next);
    const done = await write.submit({ make_leads: next });
    setWanted(null);
    if (done) toast(chatLeadsSaved(next));
  };

  return (
    <section aria-labelledby="leads-h" className={`${PANEL} flex flex-col gap-3`} data-part="chat-leads">
      <h2 id="leads-h" className={HEADING}>
        {t('whatsapp.tracking.chatLeads.title', '5. Leads from new chats')}
      </h2>
      {query.status === 'pending' ? (
        <LoadingState variant="card" rows={1} />
      ) : query.status === 'error' ? (
        <SectionProblem error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="flex flex-col gap-1">
          <Switch
            isSelected={wanted ?? query.data.make_leads}
            isDisabled={write.pending}
            onChange={(next) => void change(next)}
            aria-describedby="chat-leads-help"
            data-switch="chat-leads"
          >
            {chatLeadsLabel()}
          </Switch>
          <p id="chat-leads-help" className={`${QUIET} ps-11`}>
            {chatLeadsHelp()}
          </p>
          {write.message ? (
            <p role="alert" className="ps-11 text-[length:var(--text-sm)] text-[var(--color-danger)]">
              {write.message}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
