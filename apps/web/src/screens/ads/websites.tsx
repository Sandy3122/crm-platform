// Ads > Websites (M16-07). API: /v1/tracking/websites (`tracking.manage`; reading also `integrations.view`). A website is a
// place on the web where the CRM's tracking script runs: it tells the CRM which ad a visitor came from, so a {lead} that
// the visitor later sends is saved with it.
//
// The list shows each website with its state in words and an icon. A website opens in the same page (`?website=<id>`: an id
// and nothing else, so no name, key or address is ever in the web address or the title; the Back link works). Add and
// edit open in a side sheet. There is no delete: a website that should stop saving visits is paused.
//
// Designed states: loading, empty, error with a retry, refused (403: a sentence, no buttons), a person who may only read
// (no Add, Edit or Pause), never seen, working, paused, saving, 412 (Reload, what was typed stays), a search box above 20.
// The browser has no list of a person's rights; `useMayChangeTracking` (data.ts) asks the one read that needs the right.
import { Globe, Pause, Pencil, Play, Plus } from 'lucide-react';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { VersionConflict } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { scriptTag } from '../settings/lead-forms-rules';
import { CopyValue, Fact } from '../settings/webhooks-parts';
import {
  changeWebsite,
  useMayChangeTracking,
  useWebsite,
  useWebsites,
  useWebsiteWrite,
  type Website,
} from './data';
import { NoMatch, PANEL, QUIET, QueryBody, SearchBox, StateBadge } from './parts';
import {
  isWebsiteId,
  keepsVisits,
  matching,
  needsSearch,
  WEBSITE_PARAM,
  WEBSITES_PATH,
  websiteState,
} from './rules';
import { WebsiteForm } from './websites-form';
import {
  CONSENT_LINE,
  codeLineHelp,
  codeLineTitle,
  codeLineTrouble,
  consentHelp,
  consentTitle,
  modeHelp,
  modeName,
  modeNote,
  stateSentence,
} from './words';

type HeadingRef = RefObject<HTMLHeadingElement | null>;

/**
 * Opening a website (from the list, or after adding one) puts keyboard focus on the page heading. The page swaps its
 * content while the website loads, and the heading it focused is then replaced by a new one: the new page takes the focus
 * when it has been left on nothing, and never when the person has already moved on.
 */
function useFocusHeading(active: boolean) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => ref.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [active]);
  return ref;
}

function useFocusWhenLost(ref: HeadingRef) {
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const now = document.activeElement;
      if (!now || now === document.body) ref.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [ref]);
}

const PAGE_DESCRIPTION = () =>
  t(
    'ads.websites.description',
    'Connect your website so the CRM knows which ad a visitor came from. You copy one line of code into your website.',
  );

/** A person who may look but not change: said once, in words, instead of buttons that would fail. */
function ReadOnlyNote() {
  return (
    <p className={QUIET} data-hint="read-only">
      {t(
        'ads.websites.readOnly',
        'You can see your websites but not change them. Ask an administrator for the right to manage tracking.',
      )}
    </p>
  );
}

/* ---- the list ---- */

function Row({ site }: { site: Website }) {
  const state = websiteState(site);
  return (
    <li
      data-website-id={site.id}
      className="flex flex-col gap-3 border-b border-[var(--color-line)] py-4 first:pt-0 last:border-b-0 last:pb-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
            <Icon icon={Globe} name="Globe" className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="min-w-0 break-words font-medium text-[var(--color-ink)]">
              <Link
                to={`${WEBSITES_PATH}?${WEBSITE_PARAM}=${site.id}`}
                data-manage={site.id}
                className={textLink}
              >
                {site.name}
              </Link>
            </h2>
            <p className={QUIET}>{stateSentence(state, site.last_seen_at)}</p>
          </div>
        </div>
        <StateBadge state={state} />
      </div>
      <ul aria-label={t('ads.websites.addresses', 'Website addresses')} className="flex flex-col gap-0.5">
        {site.allowed_origins.map((o) => (
          <li key={o} className="break-all text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <bdi dir="ltr">{o}</bdi>
          </li>
        ))}
      </ul>
    </li>
  );
}

function WebsiteList({ headingRef }: { headingRef: HeadingRef }) {
  const query = useWebsites();
  const { known, may, waiting } = useMayChangeTracking();
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const navigate = useNavigate();
  const rows = query.data ?? [];
  const shown = useMemo(
    () => matching(rows, search, (w) => `${w.name} ${w.allowed_origins.join(' ')}`),
    [rows, search],
  );
  const addLabel = t('ads.websites.add', 'Add a website');
  // until the answer is in the button is there but off, so the header does not change size when it arrives
  const add =
    may || waiting ? (
      <Button isDisabled={waiting} onPress={() => setAdding(true)}>
        <Icon icon={Plus} name="Plus" className="size-4" />
        {addLabel}
      </Button>
    ) : null;

  return (
    <SettingsPage
      headingRef={headingRef}
      title={t('ads.websites.title', 'Websites')}
      description={PAGE_DESCRIPTION()}
      {...(query.status === 'success'
        ? { count: rows.length, ...(rows.length > 0 && add ? { actions: add } : {}) }
        : {})}
    >
      {known && !may && query.status === 'success' ? <ReadOnlyNote /> : null}
      <div className={PANEL}>
        <QueryBody
          query={query}
          isEmpty={rows.length === 0}
          empty={
            <EmptyPlace
              icon={Globe}
              iconName="Globe"
              title={t('ads.websites.empty.title', 'No website yet')}
              description={t(
                'ads.websites.empty.description',
                'Add your website and copy one line of code into it.',
              )}
              {...(add ? { action: add } : {})}
            />
          }
        >
          <div className="flex flex-col gap-4">
            {needsSearch(rows.length) ? (
              <SearchBox
                label={t('ads.websites.search', 'Search websites')}
                value={search}
                onChange={setSearch}
              />
            ) : null}
            {shown.length === 0 ? (
              <NoMatch />
            ) : (
              <ul aria-label={t('ads.websites.title', 'Websites')} className="flex flex-col">
                {shown.map((w) => (
                  <Row key={w.id} site={w} />
                ))}
              </ul>
            )}
          </div>
        </QueryBody>
      </div>
      <FormSheet
        open={adding}
        onClose={() => setAdding(false)}
        title={addLabel}
        description={t(
          'ads.websites.add.description',
          'Name your website and say where it lives. The key for the code is made for you.',
        )}
        fields={3}
      >
        <WebsiteForm
          onClose={() => setAdding(false)}
          onSaved={(saved) => {
            toast(t('ads.websites.added', 'Website added. Copy the code into it.'));
            navigate(`${WEBSITES_PATH}?${WEBSITE_PARAM}=${saved.id}`);
          }}
        />
      </FormSheet>
    </SettingsPage>
  );
}

/* ---- one website ---- */

function WebsiteView({ id, headingRef }: { id: string; headingRef: HeadingRef }) {
  const query = useWebsite(id);
  if (query.status !== 'success') {
    return (
      <SettingsPage
        headingRef={headingRef}
        title={t('ads.websites.detail.title', 'Website')}
        description={PAGE_DESCRIPTION()}
      >
        <div className={PANEL}>
          <QueryBody query={query} isEmpty={false} empty={null}>
            {null}
          </QueryBody>
        </div>
      </SettingsPage>
    );
  }
  return <Loaded site={query.data} headingRef={headingRef} />;
}

function Loaded({ site, headingRef }: { site: Website; headingRef: HeadingRef }) {
  const { known, may, waiting } = useMayChangeTracking();
  useFocusWhenLost(headingRef);
  const [editing, setEditing] = useState(false);
  const state = websiteState(site);
  const pause = useWebsiteWrite<{ status: 'active' | 'paused' }>({
    id: site.id,
    version: site.version,
    send: changeWebsite(site.id),
  });
  const keeps = keepsVisits(site);
  const line = scriptTag(window.location.origin, site.public_key);
  const mode = site.consent_mode === 'wait' ? 'wait' : 'immediate';

  const toggle = async () => {
    const done = await pause.submit({ status: keeps ? 'paused' : 'active' });
    if (done) {
      toast(
        keeps
          ? t('ads.websites.paused', 'Website paused. New visits are not saved.')
          : t('ads.websites.resumed', 'Website switched on again.'),
      );
    }
  };

  return (
    <SettingsPage
      headingRef={headingRef}
      title={site.name}
      description={PAGE_DESCRIPTION()}
      actions={
        may || waiting ? (
          <>
            <Button variant="outline" isDisabled={waiting} onPress={() => setEditing(true)}>
              <Icon icon={Pencil} name="Pencil" className="size-4" />
              {t('ads.websites.edit', 'Edit')}
            </Button>
            <Button
              variant="outline"
              isDisabled={waiting}
              isPending={pause.pending}
              onPress={() => void toggle()}
            >
              <Icon icon={keeps ? Pause : Play} name={keeps ? 'Pause' : 'Play'} className="size-4" />
              {keeps ? t('ads.websites.pause', 'Pause') : t('ads.websites.resume', 'Switch on again')}
            </Button>
          </>
        ) : null
      }
    >
      {known && !may ? <ReadOnlyNote /> : null}
      {pause.conflict ? (
        <VersionConflict onReload={() => void pause.reload()} />
      ) : pause.message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {pause.message}
        </p>
      ) : null}
      <section
        aria-label={t('ads.websites.state', 'State')}
        className={`${PANEL} flex flex-wrap items-center gap-3`}
      >
        <StateBadge state={state} />
        <p data-state-text className="min-w-0 flex-1 text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {stateSentence(state, site.last_seen_at)}
        </p>
      </section>
      <section aria-labelledby="script-h" className={`${PANEL} flex flex-col gap-3`}>
        <h2 id="script-h" className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
          {codeLineTitle()}
        </h2>
        <p className={QUIET}>{codeLineHelp()}</p>
        <CopyValue value={line} label={t('ads.websites.script.label', 'the code line')} />
        <p className={QUIET}>{codeLineTrouble()}</p>
      </section>
      {mode === 'wait' ? (
        <section aria-labelledby="consent-h" className={`${PANEL} flex flex-col gap-3`} data-consent-line>
          <h2 id="consent-h" className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
            {consentTitle()}
          </h2>
          <CopyValue
            multiline
            value={CONSENT_LINE}
            label={t('ads.websites.consent.label', 'the consent code')}
          />
          <p className={QUIET}>{consentHelp()}</p>
        </section>
      ) : null}
      <section aria-labelledby="facts-h" className={`${PANEL} flex flex-col gap-3`}>
        <h2 id="facts-h" className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
          {t('ads.websites.facts.title', 'Settings')}
        </h2>
        <dl className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-4">
          <Fact term={t('ads.websites.addresses', 'Website addresses')}>
            <ul className="flex flex-col gap-0.5">
              {site.allowed_origins.map((o) => (
                <li key={o} className="break-all font-normal">
                  <bdi dir="ltr">{o}</bdi>
                </li>
              ))}
            </ul>
          </Fact>
          <Fact term={t('ads.websites.field.mode', 'When to start saving visits')}>
            <span>{modeName(mode)}</span>
            <span className={`${QUIET} block font-normal`}>{modeHelp(mode)}</span>
            <span className={`${QUIET} block font-normal`}>{modeNote()}</span>
          </Fact>
        </dl>
      </section>
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('ads.websites.edit.title', 'Edit website')}
        description={t(
          'ads.websites.edit.description',
          'Change the name, the addresses or when to start. The key stays the same.',
        )}
        fields={3}
      >
        <WebsiteForm
          website={site}
          onClose={() => setEditing(false)}
          onSaved={() => toast(t('ads.websites.saved', 'Website saved'))}
        />
      </FormSheet>
    </SettingsPage>
  );
}

export function Component() {
  const [params] = useSearchParams();
  const raw = params.get(WEBSITE_PARAM);
  const id = isWebsiteId(raw) ? raw : null;
  const headingRef = useFocusHeading(id !== null);
  // back to the list: focus returns to the link of the website that was open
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
  return id ? (
    <WebsiteView key={id} id={id} headingRef={headingRef} />
  ) : (
    <WebsiteList headingRef={headingRef} />
  );
}
