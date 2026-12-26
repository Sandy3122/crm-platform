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
import { Plug, RefreshCw, Trash2 } from 'lucide-react';
import { type RefObject, useRef, useState } from 'react';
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
import { QUIET, QueryBody } from './parts';
import { type Disconnected, disconnect, useAdWrite, usePlatforms } from './results-data';
import {
  CannotSend,
  ConnectionBadge,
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
import { connectionSentence, platformName, purposeHelp, purposeTitle, waitingLine } from './results-words';
import { when } from './words';

type Sheet = { platform: PlatformKey; purpose: Purpose; connection?: AdConnection };
type Removing = { platform: PlatformKey; purpose: Purpose; id: string };

/* ---- one connection ---- */

function Row({
  p,
  purpose,
  onConnect,
  onRemove,
}: {
  p: AdPlatformRow;
  purpose: Purpose;
  onConnect: (connection: AdConnection | undefined) => void;
  onRemove: (connection: AdConnection) => void;
}) {
  const can = useCanChange();
  const c = connectionFor(p, purpose);
  const state = connectionState(c);
  const meta = p.platform === 'meta';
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
          <Fact term={t('ads.results.fact.account', 'Dataset number')}>
            <bdi dir="ltr">{c.account_id}</bdi>
          </Fact>
          {c.wa_account_id ? (
            <Fact term={t('ads.results.fact.waAccount', 'WhatsApp business account')}>
              <bdi dir="ltr">{c.wa_account_id}</bdi>
            </Fact>
          ) : null}
          <Fact term={t('ads.results.fact.token', 'Token')}>
            {c.token_set
              ? t('ads.results.fact.token.set', 'Set')
              : t('ads.results.fact.token.none', 'Not set')}
          </Fact>
        </dl>
      ) : null}
      {can && (meta || c) ? (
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
          {c ? (
            <Button variant="outline" data-remove={c.id} onPress={() => onRemove(c)}>
              <Icon icon={Trash2} name="Trash2" className="size-4" />
              {t('ads.results.action.remove', 'Remove')}
              <span className="sr-only">{`: ${title}`}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
      {!meta && !c ? (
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
  onRemove,
}: {
  p: AdPlatformRow;
  onConnect: (purpose: Purpose, connection: AdConnection | undefined) => void;
  onRemove: (purpose: Purpose, connection: AdConnection) => void;
}) {
  return (
    <RecordSection
      title={platformName(p.platform)}
      description={waitingLine(p.waiting, p.checking)}
      stacked
      data-platform={p.platform}
    >
      {p.sending_available ? null : <CannotSend platform={p.platform} />}
      {p.platform === 'meta' ? <MetaChecklist folded /> : null}
      <ul className="flex flex-col">
        {PURPOSES[p.platform].map((purpose) => (
          <Row
            key={purpose}
            p={p}
            purpose={purpose}
            onConnect={(c) => onConnect(purpose, c)}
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
  const sheetPlatform = rows.find((p) => p.platform === sheet?.platform);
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
          <div className="flex flex-col gap-4">
            {can ? null : <ViewOnlyNote />}
            {rows.map((p) => (
              <PlatformCard
                key={p.platform}
                p={p}
                onConnect={(purpose, connection) =>
                  setSheet({ platform: p.platform, purpose, ...(connection ? { connection } : {}) })
                }
                onRemove={(purpose, c) => setRemoving({ platform: p.platform, purpose, id: c.id })}
              />
            ))}
            {platforms.dataUpdatedAt > 0 ? <DataAsOf value={new Date(platforms.dataUpdatedAt)} /> : null}
          </div>
        </ManageContext.Provider>
      </QueryBody>
      <FormSheet
        open={sheet !== null}
        onClose={() => setSheet(null)}
        title={
          sheet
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
        {sheet ? (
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
