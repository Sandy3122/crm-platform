// Integrations > Website tracking (M15-S7-5, PADR-105). API: /v1/tracking/websites (`tracking.manage` to change; reading also
// `integrations.view`), /v1/tracking/websites/pattern-check, /v1/integrations/whatsapp/chat-leads. A page a business owner can
// follow from top to bottom: pick the website, say how it opens WhatsApp (and, if its own tracker adds a visitor ID, where
// that ID lives), copy one script line, check that it works, and choose whether a new chat makes a lead.
//
// The website being set up is in the address as `?website=<id>`: an id and nothing else, so no name, key or address is ever in
// the web address or the title. Designed states: loading, no website yet (with the way to add one), error with a retry,
// refused (403: a sentence, no buttons), a person who may only look (the form is read-only), saving, 412 (Reload, what was
// typed stays), and "data as of" on the live check.
import { Globe } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { EmptyPlace } from '@/records/display';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import { useMayChangeTracking, useWebsite, useWebsites, type Website } from '../ads/data';
import { HEADING, PANEL, QUIET, QueryBody } from '../ads/parts';
import { isWebsiteId, WEBSITES_PATH } from '../ads/rules';
import { SettingsPage } from './frame';
import { SetupPanel } from './website-tracking-form';
import { ScriptPanel, Troubleshooting } from './website-tracking-guide';
import { LivePanel } from './website-tracking-live';
import { WEBSITE_PARAM, WHATSAPP_PATH } from './website-tracking-rules';
import { adsWebsitesName, chatLeadsPointer, chatLeadsPointerLink } from './website-tracking-words';

/** The first step: which website. One website is named; several are picked from a list. */
function Picker({
  rows,
  chosen,
  may,
  onChoose,
}: {
  rows: readonly Website[];
  chosen: Website;
  may: boolean;
  onChoose: (id: string) => void;
}) {
  return (
    <section aria-labelledby="site-h" className={`${PANEL} flex flex-col gap-3`} data-part="website">
      <h2 id="site-h" className={HEADING}>
        {t('whatsapp.tracking.site.title', '1. Your website')}
      </h2>
      {rows.length > 1 ? (
        <Select
          label={t('whatsapp.tracking.site.pick', 'Website')}
          selectedKey={chosen.id}
          onSelectionChange={(key) => onChoose(String(key))}
          items={rows}
          className="max-w-sm"
        >
          {(w: Website) => (
            <SelectItem id={w.id} textValue={w.name}>
              {w.name}
            </SelectItem>
          )}
        </Select>
      ) : (
        <p className="font-medium text-[var(--color-ink)]">{chosen.name}</p>
      )}
      <ul aria-label={t('ads.websites.addresses', 'Website addresses')} className="flex flex-col gap-0.5">
        {chosen.allowed_origins.map((o) => (
          <li key={o} className="break-all text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <bdi dir="ltr">{o}</bdi>
          </li>
        ))}
      </ul>
      {may ? (
        <p className={QUIET}>
          {t('whatsapp.tracking.site.manage', 'To add a website or change its addresses, go to')}{' '}
          <Link to={WEBSITES_PATH} className={textLink}>
            {adsWebsitesName()}
          </Link>
          .
        </p>
      ) : null}
    </section>
  );
}

/** Everything for one website. Read on its own so the live check can be asked again without the list. */
function ForWebsite({
  rows,
  id,
  may,
  known,
  onChoose,
}: {
  rows: readonly Website[];
  id: string;
  may: boolean;
  known: boolean;
  onChoose: (id: string) => void;
}) {
  const query = useWebsite(id);
  const listed = rows.find((w) => w.id === id);
  if (query.status !== 'success' || !listed) {
    return (
      <div className={PANEL}>
        <QueryBody query={query} isEmpty={false} empty={null}>
          {null}
        </QueryBody>
      </div>
    );
  }
  const site = query.data;
  return (
    <>
      {known && !may ? (
        <p className={QUIET} data-hint="read-only">
          {t(
            'whatsapp.tracking.readOnly',
            'You can see these settings but not change them. Ask an administrator for the right to manage tracking.',
          )}
        </p>
      ) : null}
      <Picker rows={rows} chosen={site} may={may} onChoose={onChoose} />
      <SetupPanel website={site} may={may} />
      <ScriptPanel site={site} />
      <LivePanel
        site={site}
        asOf={query.dataUpdatedAt}
        checking={query.isFetching}
        onCheck={() => void query.refetch()}
      />
      <p className={QUIET} data-link="chat-leads">
        {chatLeadsPointer()}{' '}
        <Link to={WHATSAPP_PATH} className={textLink}>
          {chatLeadsPointerLink()}
        </Link>
      </p>
      <Troubleshooting />
    </>
  );
}

export function Component() {
  const list = useWebsites();
  const { known, may, waiting } = useMayChangeTracking();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const rows = list.data ?? [];
  const asked = params.get(WEBSITE_PARAM);
  // an id that names no website of this business is ignored: the first website is shown
  const id = useMemo(() => {
    if (isWebsiteId(asked) && rows.some((w) => w.id === asked)) return asked;
    return rows[0]?.id ?? null;
  }, [asked, rows]);

  const choose = (next: string) =>
    setParams(
      (prev) => {
        const out = new URLSearchParams(prev);
        out.set(WEBSITE_PARAM, next);
        return out;
      },
      { replace: true },
    );

  return (
    <SettingsPage
      title={t('whatsapp.tracking.title', 'Website tracking')}
      description={t(
        'whatsapp.tracking.description',
        'Find out which visit on your website a WhatsApp chat came from. Choose how your website opens WhatsApp, then add one line of code.',
      )}
    >
      <QueryBody
        query={list}
        isEmpty={rows.length === 0}
        resource={t('whatsapp.tracking.resource', 'website tracking')}
        empty={
          <EmptyPlace
            icon={Globe}
            iconName="Globe"
            title={t('whatsapp.tracking.empty.title', 'Add a website first')}
            description={
              known && !may
                ? t('whatsapp.tracking.empty.noRight', 'Ask an administrator to add a website.')
                : t(
                    'whatsapp.tracking.empty.description',
                    'Website tracking is set up for each website. Add yours in {where}, and come back here.',
                    { where: adsWebsitesName() },
                  )
            }
            action={
              may || waiting ? (
                <Button isDisabled={waiting} onPress={() => void navigate(WEBSITES_PATH)}>
                  <Icon icon={Globe} name="Globe" className="size-4" />
                  {t('whatsapp.tracking.empty.action', 'Go to Websites')}
                </Button>
              ) : undefined
            }
          />
        }
      >
        {id ? <ForWebsite key={id} rows={rows} id={id} may={may} known={known} onChoose={choose} /> : null}
      </QueryBody>
    </SettingsPage>
  );
}
