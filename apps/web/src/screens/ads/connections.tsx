// Ads > Connections (M16-12b). API: /v1/ad-results/platforms and /v1/ad-results/connections (`ad_results.view` to read,
// `ad_results.manage` to change). Where results are sent: per platform the datasets this business has connected, each with its
// state in words and an icon, the time it was connected, whether its token is set (never the token itself), and what to do.
//
// Meta has three: the dataset for results, a test dataset for test mode, and one for WhatsApp ads. Google shows what is there; it
// is connected by our team until its sign-in comes (M16-14a). Connect, Replace token and Remove ask for a second factor verified
// in the last 10 minutes; the sheet or dialog says so, with the link, and keeps what was typed. A platform's own rules are notes,
// never a stop. When this system cannot send to a platform yet (`sending_available` false) the card says so plainly.
//
// Designed states: loading, error with Try again, refused (403: a sentence, no buttons), not connected, connected, needs a new
// token, access ended (per code), blocked, saving, 412 (read again, typed text kept), data as of. The browser has no list of a
// person's rights, so the buttons show for everyone with `ad_results.view` and a refusal of a write is said in words.

import { useQueryClient } from '@tanstack/react-query';
import { Plug, RefreshCw, Trash2 } from 'lucide-react';
import {
  createContext,
  lazy,
  type RefObject,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'react-router';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { FormSheet } from '@/records/form-sheet';
import { t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { Fact } from '../settings/webhooks-parts';
import { ConnectionForm } from './connection-form';
import { GoogleForm } from './google-form';
import { endPick } from './google-lists-data';
import { QUIET, QueryBody } from './parts';
import { type Disconnected, disconnect, ROOT, useAdWrite, usePlatforms } from './results-data';
import {
  CannotSend,
  ConnectionBadge,
  GoogleChecklist,
  ManageContext,
  MetaChecklist,
  stepUpAction,
  useCanChange,
  ViewOnlyNote,
} from './results-parts';
import {
  type AdConnection,
  type AdPlatformRow,
  connectionFor,
  connectionState,
  type PlatformKey,
  PURPOSES,
  type Purpose,
} from './results-rules';
import {
  connectionSentence,
  type GoogleReturn,
  googleReturnWords,
  googleSheetTitle,
  isGoogleReturn,
  listTitle,
  platformName,
  purposeHelp,
  purposeTitle,
  waitingLine,
} from './results-words';
import { when } from './words';

// "Choose from a list" (M16-14c) is its own chunk, loaded only when the sheet opens
const GoogleLists = lazy(() => import('./google-lists'));
/** The server says Google approved "Choose from a list" (header `Ad-Result-Lists: google`); otherwise nothing of it is drawn. */
const ListsContext = createContext(false);

type Sheet = {
  platform: PlatformKey;
  purpose: Purpose;
  connection?: AdConnection;
  /** the sheet is "Choose from a list"; `start` accounts: the person just came back from Google with the wider access */
  list?: 'intro' | 'accounts';
};
type Removing = { platform: PlatformKey; purpose: Purpose; id: string };

/* ---- one connection ---- */

function Row({
  p,
  purpose,
  onConnect,
  onList,
  onRemove,
}: {
  p: AdPlatformRow;
  purpose: Purpose;
  onConnect: (connection: AdConnection | undefined) => void;
  onList: (connection: AdConnection | undefined) => void;
  onRemove: (connection: AdConnection) => void;
}) {
  const can = useCanChange();
  const lists = useContext(ListsContext);
  const c = connectionFor(p, purpose);
  const state = connectionState(c);
  const meta = p.platform === 'meta';
  const google = p.platform === 'google';
  // this system has no Google client: the sign-in cannot start, so no button is drawn (the server says so with a warning)
  const notSetUp = google && p.warnings.includes('google_sign_in_not_available');
  const title = purposeTitle(p.platform, purpose);
  return (
    <li
      data-connection={`${p.platform}-${purpose}`}
      className="flex flex-col gap-3 border-b border-[var(--color-line)] py-4 first:pt-0 last:border-b-0 last:pb-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h3 className="min-w-0 break-words font-medium text-[var(--color-ink)]">{title}</h3>
          <p className={QUIET}>{purposeHelp(p.platform, purpose)}</p>
        </div>
        <ConnectionBadge state={state} />
      </div>
      <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]" data-connection-say>
        {connectionSentence(state, {
          platform: p.platform,
          code: c?.health_code ?? null,
          waiting: p.waiting,
          since: c ? when(c.connected_at) : '',
        })}
      </p>
      {c ? (
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-[length:var(--text-sm)] sm:grid-cols-3">
          <Fact
            term={
              google
                ? t('ads.google.fact.account', 'Google Ads account number')
                : t('ads.results.fact.account', 'Dataset number')
            }
          >
            <bdi dir="ltr">{c.account_id}</bdi>
          </Fact>
          {c.wa_account_id ? (
            <Fact term={t('ads.results.fact.waAccount', 'WhatsApp business account')}>
              <bdi dir="ltr">{c.wa_account_id}</bdi>
            </Fact>
          ) : null}
          {google ? (
            <Fact term={t('ads.google.fact.signIn', 'Google sign-in')}>
              {c.token_set
                ? t('ads.google.fact.signIn.kept', 'Kept')
                : t('ads.google.fact.signIn.none', 'Not kept')}
            </Fact>
          ) : (
            <Fact term={t('ads.results.fact.token', 'Token')}>
              {c.token_set
                ? t('ads.results.fact.token.set', 'Set')
                : t('ads.results.fact.token.none', 'Not set')}
            </Fact>
          )}
        </dl>
      ) : null}
      {can && (meta || c || (google && !notSetUp)) ? (
        <div className="flex flex-wrap items-center gap-2">
          {meta ? (
            <Button
              variant={state === 'not_connected' || state === 'needs_token' ? 'default' : 'outline'}
              data-connect={`${p.platform}-${purpose}`}
              onPress={() => onConnect(c)}
            >
              <Icon icon={c ? RefreshCw : Plug} name={c ? 'RefreshCw' : 'Plug'} className="size-4" />
              {c
                ? state === 'needs_token'
                  ? t('ads.results.action.newToken', 'Enter a new token')
                  : t('ads.results.action.replace', 'Replace token')
                : t('ads.results.action.connect', 'Connect')}
            </Button>
          ) : null}
          {google && !notSetUp ? (
            <Button
              variant={state === 'working' ? 'outline' : 'default'}
              data-connect={`${p.platform}-${purpose}`}
              onPress={() => onConnect(c)}
            >
              <Icon icon={c ? RefreshCw : Plug} name={c ? 'RefreshCw' : 'Plug'} className="size-4" />
              {c
                ? t('ads.google.action.again', 'Sign in again')
                : t('ads.google.action.signIn', 'Sign in with Google')}
            </Button>
          ) : null}
          {google && !notSetUp && lists ? (
            <Button variant="outline" data-list={`${p.platform}-${purpose}`} onPress={() => onList(c)}>
              {listTitle()}
            </Button>
          ) : null}
          {c ? (
            <Button variant="outline" data-remove={c.id} onPress={() => onRemove(c)}>
              <Icon icon={Trash2} name="Trash2" className="size-4" />
              {t('ads.results.action.remove', 'Remove')}
              <span className="sr-only">{`: ${title}`}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
      {notSetUp ? (
        <p className={QUIET} data-hint="google-not-set-up">
          {t('ads.results.google.none', 'Google sign-in is not set up on this system yet.')}
        </p>
      ) : null}
    </li>
  );
}

function PlatformCard({
  p,
  onConnect,
  onList,
  onRemove,
  returned,
  onDismiss,
}: {
  p: AdPlatformRow;
  /** how the last sign-in at Google ended; shown at the top of the Google card */
  returned: GoogleReturn | null;
  onDismiss: () => void;
  onConnect: (purpose: Purpose, connection: AdConnection | undefined) => void;
  onList: (connection: AdConnection | undefined) => void;
  onRemove: (purpose: Purpose, connection: AdConnection) => void;
}) {
  const noteRef = useRef<HTMLDivElement>(null);
  // the card appears with the message already set, or the message arrives later: either way focus goes to it
  useEffect(() => {
    if (returned) noteRef.current?.focus();
  }, [returned]);
  return (
    <RecordSection
      title={platformName(p.platform)}
      description={waitingLine(p.waiting, p.checking)}
      stacked
      data-platform={p.platform}
    >
      {p.sending_available ? null : <CannotSend platform={p.platform} />}
      {p.platform === 'google' && returned ? (
        <div
          ref={noteRef}
          tabIndex={-1}
          role="status"
          data-google-return={returned}
          className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          <p className="min-w-0 flex-1">{googleReturnWords(returned, p.sending_available)}</p>
          <Button size="sm" variant="outline" onPress={onDismiss}>
            {t('ads.google.return.dismiss', 'Dismiss')}
          </Button>
        </div>
      ) : null}
      {p.platform === 'meta' ? <MetaChecklist folded /> : null}
      {p.platform === 'google' ? <GoogleChecklist folded /> : null}
      <ul className="flex flex-col">
        {PURPOSES[p.platform].map((purpose) => (
          <Row
            key={purpose}
            p={p}
            purpose={purpose}
            onConnect={(c) => onConnect(purpose, c)}
            onList={onList}
            onRemove={(c) => onRemove(purpose, c)}
          />
        ))}
      </ul>
    </RecordSection>
  );
}

/* ---- remove ---- */

function RemoveDialog({
  target,
  platforms,
  onClose,
  fallbackFocus,
}: {
  target: Removing | null;
  platforms: readonly AdPlatformRow[];
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const [stepUp, setStepUp] = useState(false);
  const p = platforms.find((x) => x.platform === target?.platform);
  const c = p?.connections.find((x) => x.id === target?.id);
  const write = useAdWrite<object, Disconnected>({
    ...(target ? { recordId: target.id } : {}),
    ...(c ? { version: c.version } : {}),
    send: disconnect(target?.id ?? ''),
    row: true,
    gone: true,
    onStepUp: setStepUp,
  });
  const close = () => {
    write.reset();
    setStepUp(false);
    onClose();
  };
  const platform = target ? platformName(target.platform) : '';
  return (
    <ConfirmDialog
      open={target !== null}
      onClose={close}
      title={t('ads.results.remove.title', 'Remove this connection?')}
      description={t(
        'ads.results.remove.description',
        'Waiting results stop. The token is deleted here. What was already sent stays at {platform}.',
        { platform },
      )}
      confirmLabel={t('ads.results.remove.confirm', 'Remove connection')}
      pendingLabel={t('ads.results.remove.pending', 'Removing…')}
      destructive
      write={write}
      {...(stepUp ? { action: stepUpAction(true) } : {})}
      fallbackFocus={fallbackFocus}
      onConfirm={() => {
        setStepUp(false);
        void write.submit({}).then((done) => {
          if (!done || !target) return;
          const ended = t(
            'ads.results.remove.done',
            '{count, plural, =0 {Removed. No waiting results ended.} one {Removed. # waiting result ended.} other {Removed. # waiting results ended.}}',
            { count: done.results_ended },
          );
          const off =
            done.mode === 'off' && p && p.mode !== 'off'
              ? ` ${t('ads.results.remove.off', 'Sending to {platform} is now off.', { platform })}`
              : '';
          toast(`${ended}${off}`);
          close();
        });
      }}
    />
  );
}

/* ---- the page ---- */

export function Component() {
  const platforms = usePlatforms();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [removing, setRemoving] = useState<Removing | null>(null);
  const heading: RefObject<HTMLHeadingElement | null> = useRef<HTMLHeadingElement>(null);
  const rows = platforms.data?.rows ?? [];
  const can = platforms.data?.canChange !== false;
  // the way back from Google: ?google=connected|cancelled|failed|lists_refused. One calm sentence, the parameter is removed from the
  // address (it is a code, but the address should stay clean), the page is read again and focus goes to the message in the card.
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [returned, setReturned] = useState<GoogleReturn | null>(null);
  const back = params.get('google');
  // `pick`: Google gave the wider access, so the list opens at the accounts as soon as the page has read the connections
  const [pick, setPick] = useState(false);
  useEffect(() => {
    if (back === null) return;
    if (back === 'pick') setPick(true);
    if (isGoogleReturn(back)) {
      setReturned(back);
      void queryClient.invalidateQueries({ queryKey: [ROOT] });
    }
    const next = new URLSearchParams(params);
    next.delete('google');
    setParams(next, { replace: true });
  }, [back, params, setParams, queryClient]);
  // every way out of "Choose from a list" (Cancel, the close button, Escape) ends the unfinished pick at Google's side too
  const closeSheet = () => {
    if (sheet?.list) endPick();
    setSheet(null);
  };
  const sheetPlatform = rows.find((p) => p.platform === sheet?.platform);
  useEffect(() => {
    if (!pick || rows.length === 0) return;
    const google = rows.find((p) => p.platform === 'google');
    const connection = google ? connectionFor(google, 'results') : undefined;
    setPick(false);
    setSheet({
      platform: 'google',
      purpose: 'results',
      list: 'accounts',
      ...(connection ? { connection } : {}),
    });
  }, [pick, rows]);
  return (
    <SettingsPage
      title={t('ads.connections.title', 'Connections')}
      description={t(
        'ads.connections.description',
        'Where your results are sent. A token is kept safe here and is never shown again.',
      )}
      headingRef={heading}
    >
      <QueryBody
        resource={t('ads.results.thisPage', 'ad results')}
        query={platforms}
        isEmpty={false}
        empty={null}
      >
        <ManageContext.Provider value={can}>
          <ListsContext.Provider value={platforms.data?.lists === true}>
            <div className="flex flex-col gap-4">
              {can ? null : <ViewOnlyNote />}
              {rows.map((p) => (
                <PlatformCard
                  key={p.platform}
                  p={p}
                  onConnect={(purpose, connection) =>
                    setSheet({ platform: p.platform, purpose, ...(connection ? { connection } : {}) })
                  }
                  onList={(connection) =>
                    setSheet({
                      platform: 'google',
                      purpose: 'results',
                      list: 'intro',
                      ...(connection ? { connection } : {}),
                    })
                  }
                  onRemove={(purpose, c) => setRemoving({ platform: p.platform, purpose, id: c.id })}
                  returned={returned}
                  onDismiss={() => setReturned(null)}
                />
              ))}
              {platforms.dataUpdatedAt > 0 ? <DataAsOf value={new Date(platforms.dataUpdatedAt)} /> : null}
            </div>
          </ListsContext.Provider>
        </ManageContext.Provider>
      </QueryBody>
      <FormSheet
        open={sheet !== null}
        onClose={closeSheet}
        title={
          sheet?.list
            ? listTitle()
            : sheet?.platform === 'google'
              ? googleSheetTitle(sheet.connection !== undefined)
              : sheet
                ? sheet.connection
                  ? t('ads.results.connect.replaceTitle', 'Replace token: {name}', {
                      name: purposeTitle(sheet.platform, sheet.purpose),
                    })
                  : t('ads.results.connect.title', 'Connect: {name}', {
                      name: purposeTitle(sheet.platform, sheet.purpose),
                    })
                : ''
        }
        fields={3}
      >
        {sheet?.list ? (
          <Suspense
            fallback={
              <p role="status" className="p-6 text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t('ads.google.list.loadingSheet', 'Loading…')}
              </p>
            }
          >
            <GoogleLists
              key={`list-${sheet.connection?.id ?? 'new'}`}
              {...(sheet.connection ? { connection: sheet.connection } : {})}
              start={sheet.list}
              sendingAvailable={sheetPlatform?.sending_available ?? false}
              onClose={closeSheet}
              onTypeNumbers={() =>
                setSheet({
                  platform: 'google',
                  purpose: 'results',
                  ...(sheet.connection ? { connection: sheet.connection } : {}),
                })
              }
            />
          </Suspense>
        ) : sheet?.platform === 'google' ? (
          <GoogleForm
            key={`google-${sheet.connection?.id ?? 'new'}`}
            {...(sheet.connection ? { connection: sheet.connection } : {})}
            onClose={closeSheet}
          />
        ) : sheet ? (
          <ConnectionForm
            key={`${sheet.platform}-${sheet.purpose}`}
            platform={sheet.platform}
            purpose={sheet.purpose}
            {...(sheet.connection ? { connection: sheet.connection } : {})}
            sendingAvailable={sheetPlatform?.sending_available ?? false}
            onClose={() => setSheet(null)}
          />
        ) : null}
      </FormSheet>
      <RemoveDialog
        target={removing}
        platforms={rows}
        onClose={() => setRemoving(null)}
        fallbackFocus={() => heading.current}
      />
    </SettingsPage>
  );
}
