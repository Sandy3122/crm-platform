// Integrations > Incoming webhooks (M16-07, A4). API: /v1/integrations/lead-sources and /v1/integrations/lead-attention
// (`integrations.view` to read, `integrations.manage` to change). An incoming webhook takes leads from any website builder,
// form tool or booking tool that can send a request to an address.
//
// Two views, in tabs: the incoming webhooks, and the leads that did not arrive (deliveries that did not become a lead, and
// the Meta leads and website forms that did not). One incoming webhook opens in the same page (`?source=<id>`, an id and
// nothing else, so no name, secret or path is ever in the web address or the title; Back works). The browser has no list of
// a person's rights (nav/config.ts), so the buttons show for everyone and a refusal is said in words, like the other
// Integrations pages.
//
// Designed states: loading, empty, error with a retry, refused (403), offline, a limit of 100, waiting for a test, needs
// matching, active, paused, paused after a restore (no secret), a refused delivery, 412 (Reload), saving, a search box above 20.
import { Plus, Webhook } from 'lucide-react';
import { type Ref, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { OfflineBanner } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { useLocations } from '@/records/lookups';
import { num, t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { useFocusHeading } from '../settings/unite-detail';
import {
  type Source,
  type SourceWithSecret,
  useMetaEntries,
  useSources,
  useWebhookEntries,
} from './incoming-data';
import { SourceView } from './incoming-detail';
import { SourceForm } from './incoming-form';
import { PANEL, QUIET, QueryBody, SecretDialog, StateBadge } from './incoming-parts';
import {
  ATTENTION_TAB,
  addressOf,
  INCOMING_PATH,
  isSourceId,
  MAX_SOURCES,
  SOURCE_PARAM,
  sourceState,
  TAB_PARAM,
} from './incoming-rules';
import { StuckLeads } from './incoming-stuck';
import { categoryWords, isolate, leadsTitle, leadsWord, stateSentence } from './incoming-words';

const SEARCH_ABOVE = 20;

const DESCRIPTION = () =>
  t(
    'incoming.description',
    'Receive {leads} from any website or tool that can send a request to an address.',
    { leads: leadsWord() },
  );

function Row({ source, where }: { source: Source; where: string | undefined }) {
  const state = sourceState(source);
  return (
    <li
      data-source-id={source.id}
      className="flex flex-col gap-2 border-b border-[var(--color-line)] py-4 first:pt-0 last:border-b-0 last:pb-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={Webhook} name="Webhook" className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="min-w-0 break-words font-medium text-[var(--color-ink)]">
              <Link
                to={`${INCOMING_PATH}?${SOURCE_PARAM}=${source.id}`}
                data-manage={source.id}
                className={textLink}
              >
                {source.name}
              </Link>
            </h3>
            <p className={QUIET}>{stateSentence(state, source.last_received_at)}</p>
          </div>
        </div>
        <StateBadge state={state} />
      </div>
      <p className={QUIET}>
        {where
          ? t('incoming.row.facts', '{category}, to {where}', {
              category: categoryWords(source.source_category),
              where: isolate(where),
            })
          : categoryWords(source.source_category)}
      </p>
    </li>
  );
}

function SourceList() {
  const query = useSources();
  const locations = useLocations();
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const [made, setMade] = useState<SourceWithSecret | null>(null);
  const navigate = useNavigate();
  const rows = query.data ?? [];
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q === '' ? rows : rows.filter((s) => s.name.toLowerCase().includes(q));
  }, [rows, search]);
  const full = rows.length >= MAX_SOURCES;
  const addLabel = t('incoming.add', 'Add an incoming webhook');
  const add = (
    <Button onPress={() => setAdding(true)}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {addLabel}
    </Button>
  );
  return (
    <div className="flex flex-col gap-4">
      {full && query.status === 'success' ? (
        <p role="status" className={QUIET} data-state="limit">
          {t('incoming.limit', 'You have 100 incoming webhooks. Remove one to add another.')}
        </p>
      ) : null}
      <div className={PANEL}>
        <QueryBody
          query={query}
          isEmpty={rows.length === 0}
          empty={
            <EmptyPlace
              icon={Webhook}
              iconName="Webhook"
              title={t('incoming.empty.title', 'No incoming webhook yet')}
              description={t(
                'incoming.empty.description',
                'Add one to receive {leads} from any website or tool.',
                { leads: leadsWord() },
              )}
              action={add}
            />
          }
        >
          <div className="flex flex-col gap-4">
            {rows.length > SEARCH_ABOVE ? (
              <Field
                label={t('incoming.search', 'Search incoming webhooks')}
                value={search}
                onChange={setSearch}
                type="search"
                className="max-w-sm"
              >
                <Input autoComplete="off" spellCheck={false} />
              </Field>
            ) : null}
            {shown.length === 0 ? (
              <p role="status" className={QUIET} data-state="no-match">
                {t('incoming.search.none', 'Nothing matches your search.')}
              </p>
            ) : (
              <ul aria-label={t('incoming.list', 'Incoming webhooks')}>
                {shown.map((s) => (
                  <Row key={s.id} source={s} where={locations.nameOf(s.location_id)} />
                ))}
              </ul>
            )}
          </div>
        </QueryBody>
      </div>
      <div className="flex justify-start">{rows.length > 0 ? add : null}</div>
      <FormSheet
        open={adding}
        onClose={() => setAdding(false)}
        title={addLabel}
        description={t(
          'incoming.add.description',
          'Name it and choose where its {leads} go. The secret is made for you and shown once.',
          { leads: leadsWord() },
        )}
        fields={5}
      >
        <SourceForm onClose={() => setAdding(false)} onCreated={setMade} />
      </FormSheet>
      <SecretDialog
        open={made !== null}
        secret={made?.secret ?? null}
        address={made ? addressOf(window.location.origin, made.source.public_id) : ''}
        replaced={false}
        onDone={() => {
          const id = made?.source.id;
          setMade(null);
          if (id) navigate(`${INCOMING_PATH}?${SOURCE_PARAM}=${id}`);
        }}
      />
    </div>
  );
}

function ListPage({ headingRef }: { headingRef: Ref<HTMLHeadingElement> }) {
  const [params, setParams] = useSearchParams();
  const tab = params.get(TAB_PARAM) === ATTENTION_TAB ? ATTENTION_TAB : 'list';
  const webhook = useWebhookEntries();
  const meta = useMetaEntries();
  const sources = useSources();
  const stuck = webhook.data && meta.data ? webhook.data.total + meta.data.total : null;
  return (
    <SettingsPage
      headingRef={headingRef}
      title={t('incoming.title', 'Incoming webhooks')}
      description={DESCRIPTION()}
      {...(sources.status === 'success' && tab === 'list' ? { count: sources.data.length } : {})}
    >
      <OfflineBanner />
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) =>
          setParams(key === ATTENTION_TAB ? { [TAB_PARAM]: ATTENTION_TAB } : {}, { replace: true })
        }
      >
        <TabList aria-label={t('incoming.tabs', 'View')}>
          <Tab id="list">{t('incoming.tab.list', 'Incoming webhooks')}</Tab>
          <Tab id={ATTENTION_TAB}>
            {t('incoming.tab.attention', '{leads} that did not arrive', { leads: leadsTitle() })}
            {stuck !== null ? (
              <>
                {' '}
                <bdi data-count="attention" className="tabular-nums">
                  {num(stuck)}
                </bdi>
              </>
            ) : null}
          </Tab>
        </TabList>
        <TabPanel key={tab} id={tab} className="pt-4">
          {tab === 'list' ? <SourceList /> : <StuckLeads sourceId={null} />}
        </TabPanel>
      </Tabs>
    </SettingsPage>
  );
}

export function Component() {
  const [params] = useSearchParams();
  const raw = params.get(SOURCE_PARAM);
  const id = isSourceId(raw) ? raw : null;
  const headingRef = useFocusHeading(id !== null);
  // back to the list: focus returns to the link of the incoming webhook that was open
  const lastOpened = useRef<string | null>(null);
  useEffect(() => {
    if (id) {
      lastOpened.current = id;
      return;
    }
    const last = lastOpened.current;
    if (!last) return;
    lastOpened.current = null;
    const frame = requestAnimationFrame(() =>
      (document.querySelector<HTMLElement>(`[data-manage="${last}"]`) ?? headingRef.current)?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [id, headingRef]);
  return id ? <SourceView key={id} id={id} headingRef={headingRef} /> : <ListPage headingRef={headingRef} />;
}
