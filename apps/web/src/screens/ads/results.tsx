// Ads > What is sent (M16-12b). API: /v1/ad-results/platforms and /v1/ad-results/rules (`ad_results.view` to read,
// `ad_results.manage` to change). Per platform: the mode (off, test, live), what is shared (hashed phone and e-mail, website
// leads, stages an automation sets), which Locations send, and the rules "when this happens, send this name".
//
// Everything is off for a new business. Going live asks first and only new results from that moment are sent. Switching on a
// hashed phone number or e-mail asks first too, because personal data (as a one-way code) leaves the CRM. Both, and Connect, ask for
// a second factor verified in the last 10 minutes: the dialog says so with the link, and the person presses the button again.
// A platform's own rules are notes with words, never a stop (owner's rule). When this system cannot send to a platform yet
// (`sending_available` false) the page says so and every save says "Saved. Nothing is sent yet."
//
// Designed states: loading, error with Try again, refused (403), empty rules, saving (a pending switch), 412 (read again, said in
// words), step-up, data as of. The browser has no list of rights, so the controls show for everyone with `ad_results.view`.
import { type RefObject, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { components } from '@/api/schema.gen';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Switch } from '@/components/ui/switch';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { textLink } from '@/records/link-style';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { QUIET, QueryBody } from './parts';
import { changePlatform, goLive, useAdWrite, usePlatforms, useRules } from './results-data';
import {
  CannotSend,
  ManageContext,
  MetaChecklist,
  Notes,
  Problem,
  stepUpAction,
  useCanChange,
  ViewOnlyNote,
  Warning,
} from './results-parts';
import { type AdPlatformRow, type AdRule, PLATFORMS, type PlatformKey, waysOf } from './results-rules';
import { RulesSection } from './results-rules-table';
import {
  connectionSentence,
  hashPersonal,
  modeNotSending,
  modePartlySending,
  openConnections,
  platformName,
  savedNothingSent,
  upperFirst,
  wayTrouble,
} from './results-words';
import { when } from './words';

type Change = components['schemas']['AdResultPlatformChange'];
type Switches = 'send_phone_hash' | 'send_email_hash' | 'send_website_leads' | 'automation_stages';

/** One save of the platform's setting, with the version it was made from. `typed`: nothing typed, so the step-up words are short. */
function useChange(p: AdPlatformRow) {
  const [stepUp, setStepUp] = useState(false);
  const write = useAdWrite<Change, AdPlatformRow>({
    recordId: p.platform,
    version: p.version,
    send: changePlatform(p.platform),
    row: true,
    onStepUp: setStepUp,
  });
  return { write, stepUp, setStepUp };
}

const savedWords = (p: AdPlatformRow, said: string): string =>
  p.sending_available ? said : savedNothingSent();

/* ---- mode ---- */

/** What the server calls `connection_not_working` and `no_connection_*`: this page words it itself and then leaves them out. */
const TROUBLE_CODES = ['connection_not_working', 'no_connection_main', 'no_connection_whatsapp'];

interface Trouble {
  /** every way that has a rule in force is broken: nothing is sent */
  all: boolean;
  lines: string[];
}

/**
 * The ways of the mode in force that cannot send, each in a sentence, or null when none is broken (or no rule is in force: the
 * server's own `no_rule` note says that). Same rule as the server's warnings: per way a rule in force uses.
 */
function troubleOf(p: AdPlatformRow, rules: readonly AdRule[]): Trouble | null {
  const ways = waysOf(p, rules);
  const broken = ways.filter((w) => w.state !== 'working');
  if (broken.length === 0) return null;
  return {
    all: broken.length === ways.length,
    lines: broken.map((w) =>
      wayTrouble(
        w.purpose,
        w.state,
        connectionSentence(w.state, {
          platform: p.platform,
          code: w.connection?.health_code ?? null,
          waiting: p.waiting,
          since: w.connection ? when(w.connection.connected_at) : '',
        }),
        ways.length > 1,
      ),
    ),
  };
}

const modeName = (mode: string): string =>
  mode === 'live'
    ? t('ads.results.mode.live', 'Live')
    : mode === 'test'
      ? t('ads.results.mode.test', 'Test')
      : t('ads.results.mode.off', 'Off');

/** Leaving Live asks first: results from then until the next Go live are never sent. */
function StopLiveDialog({
  p,
  next,
  onClose,
  fallbackFocus,
}: {
  p: AdPlatformRow;
  next: 'off' | 'test' | null;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const { write, stepUp, setStepUp } = useChange(p);
  const platform = platformName(p.platform);
  const close = () => {
    write.reset();
    setStepUp(false);
    onClose();
  };
  return (
    <ConfirmDialog
      open={next !== null}
      onClose={close}
      title={t('ads.results.stop.title', 'Stop live sending?')}
      description={t(
        'ads.results.stop.description',
        'Results from now until you go live again are never sent.',
      )}
      confirmLabel={t('ads.results.stop.confirm', 'Stop live sending')}
      pendingLabel={t('ads.results.stop.pending', 'Stopping…')}
      destructive
      write={write}
      {...(stepUp ? { action: stepUpAction(true) } : {})}
      fallbackFocus={fallbackFocus}
      onConfirm={() => {
        if (!next) return;
        setStepUp(false);
        void write.submit({ mode: next }).then((saved) => {
          if (!saved) return;
          toast(
            savedWords(
              p,
              next === 'off'
                ? t('ads.results.mode.savedOff', 'Sending to {platform} is off.', { platform })
                : t('ads.results.mode.savedTest', 'Test mode is on for {platform}.', { platform }),
            ),
          );
          close();
        });
      }}
    />
  );
}

function ModeSection({
  p,
  trouble,
  onGoLive,
  modeRef,
  focusMode,
}: {
  p: AdPlatformRow;
  trouble: Trouble | null;
  onGoLive: () => void;
  modeRef: RefObject<HTMLDivElement | null>;
  /** the chosen radio of the mode: where focus goes after a save, never to the page or a disabled button */
  focusMode: () => HTMLElement | null;
}) {
  const can = useCanChange();
  const { write, stepUp, setStepUp } = useChange(p);
  // a radio only chooses; "Save mode" saves. Arrow keys pass over radios and must never save each one they pass.
  const [picked, setPicked] = useState<{ base: string; value: string } | null>(null);
  const [stopping, setStopping] = useState<'off' | 'test' | null>(null);
  // a choice made over an older mode counts for nothing once the mode has changed behind it
  const chosen = picked && picked.base === p.mode ? picked.value : p.mode;
  const setPick = (value: string | null) => setPicked(value === null ? null : { base: p.mode, value });
  const platform = platformName(p.platform);
  const [refocus, setRefocus] = useState(false);
  useEffect(() => {
    if (!refocus || write.pending) return;
    focusMode()?.focus();
    setRefocus(false);
  }, [refocus, write.pending, focusMode]);
  const save = () => {
    if (chosen === p.mode) return;
    if (chosen === 'live') return onGoLive();
    if (p.mode === 'live') return setStopping(chosen as 'off' | 'test');
    setStepUp(false);
    void write.submit({ mode: chosen as 'off' | 'test' }).then((saved) => {
      if (!saved) return;
      setRefocus(true);
      toast(
        savedWords(
          p,
          chosen === 'off'
            ? t('ads.results.mode.savedOff', 'Sending to {platform} is off.', { platform })
            : t('ads.results.mode.savedTest', 'Test mode is on for {platform}.', { platform }),
        ),
      );
    });
  };
  const since =
    p.mode === 'live' && p.live_since
      ? t('ads.results.mode.liveSince', 'Live since {when}. Only results from then on are sent.', {
          when: when(p.live_since),
        })
      : p.mode === 'test' && p.test_since
        ? t('ads.results.mode.testSince', 'In test mode since {when}.', { when: when(p.test_since) })
        : null;
  const label = t('ads.results.mode.title', 'Mode');
  return (
    <RecordSection title={label} description={since ?? undefined} stacked data-section="mode">
      {p.sending_available ? null : <CannotSend platform={p.platform} />}
      {trouble && p.mode !== 'off' ? (
        <Warning id="connection_not_working">
          {trouble.all ? (
            <p>{modeNotSending(p.mode, trouble.lines.join(' '))}</p>
          ) : (
            <>
              <p>{modePartlySending()}</p>
              <ul className="list-disc ps-5">
                {trouble.lines.map((l) => (
                  <li key={l}>{upperFirst(l)}</li>
                ))}
              </ul>
            </>
          )}
          <Link to="/ads/connections" className={textLink} data-open-connections>
            {openConnections()}
          </Link>
        </Warning>
      ) : null}
      {can ? (
        <div ref={modeRef} className="flex flex-col gap-3">
          <RadioGroup
            aria-label={label}
            value={chosen}
            onChange={setPick}
            isDisabled={write.pending}
            className="gap-3"
          >
            <Radio value="off">
              <span className="flex flex-col">
                <span>{modeName('off')}</span>
                <span className={QUIET}>
                  {t('ads.results.mode.off.help', 'Nothing is sent. This is how every business starts.')}
                </span>
              </span>
            </Radio>
            <Radio value="test">
              <span className="flex flex-col">
                <span>{modeName('test')}</span>
                <span className={QUIET}>
                  {t(
                    'ads.results.mode.test.help',
                    'Nothing counts as a real result: Meta takes it in your test dataset, Google only checks it.',
                  )}
                </span>
              </span>
            </Radio>
            <Radio value="live">
              <span className="flex flex-col">
                <span>{modeName('live')}</span>
                <span className={QUIET}>
                  {t(
                    'ads.results.mode.live.help',
                    'Results are sent to {platform} as they happen. A sent result cannot be taken back.',
                    { platform },
                  )}
                </span>
              </span>
            </Radio>
          </RadioGroup>
          <div>
            <Button data-save-mode isDisabled={chosen === p.mode || write.pending} onPress={save}>
              {t('ads.results.mode.save', 'Save mode')}
            </Button>
          </div>
        </div>
      ) : (
        <p data-mode-now={p.mode}>{t('ads.results.mode.now', 'Mode: {mode}', { mode: modeName(p.mode) })}</p>
      )}
      <Problem message={write.message} action={stepUpAction(stepUp)} />
      <StopLiveDialog p={p} next={stopping} onClose={() => setStopping(null)} fallbackFocus={focusMode} />
    </RecordSection>
  );
}

/* ---- go live ---- */

function GoLiveDialog({
  p,
  open,
  onClose,
  fallbackFocus,
}: {
  p: AdPlatformRow;
  open: boolean;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const [stepUp, setStepUp] = useState(false);
  const write = useAdWrite<object, AdPlatformRow>({
    recordId: p.platform,
    version: p.version,
    send: goLive(p.platform),
    row: true,
    onStepUp: setStepUp,
  });
  const platform = platformName(p.platform);
  const close = () => {
    write.reset();
    setStepUp(false);
    onClose();
  };
  return (
    <ConfirmDialog
      open={open}
      onClose={close}
      title={t('ads.results.live.title', 'Go live with {platform}?', { platform })}
      description={t(
        'ads.results.live.description',
        'Only new results from now on are sent. A sent result cannot be taken back.',
      )}
      confirmLabel={t('ads.results.live.confirm', 'Go live')}
      pendingLabel={t('ads.results.live.pending', 'Going live…')}
      write={write}
      {...(stepUp ? { action: stepUpAction(true) } : {})}
      fallbackFocus={fallbackFocus}
      onConfirm={() => {
        setStepUp(false);
        void write.submit({}).then((done) => {
          if (!done) return;
          toast(
            savedWords(
              p,
              t('ads.results.live.done', '{platform} is live. Only new results are sent.', { platform }),
            ),
          );
          close();
        });
      }}
    >
      <Notes codes={p.warnings} label={t('ads.results.live.notes', 'Notes before you go live')} />
      {p.platform === 'meta' ? <MetaChecklist /> : null}
    </ConfirmDialog>
  );
}

/* ---- what is shared ---- */

function SwitchRow({
  id,
  label,
  help,
  selected,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  help: string;
  selected: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  const can = useCanChange();
  if (!can)
    return (
      <div className="flex flex-col gap-0.5" data-switch={id}>
        <p className="text-[var(--color-ink)]">
          {label}: {selected ? t('ads.results.isOn', 'On') : t('ads.results.isOff', 'Off')}
        </p>
        <p className={QUIET}>{help}</p>
      </div>
    );
  return (
    <div className="flex flex-col gap-0.5">
      <Switch
        isSelected={selected}
        isDisabled={disabled}
        onChange={onChange}
        aria-describedby={`${id}-help`}
        data-switch={id}
      >
        {label}
      </Switch>
      <p id={`${id}-help`} className={`${QUIET} ps-11`}>
        {help}
      </p>
    </div>
  );
}

function HashDialog({
  p,
  kind,
  onClose,
  fallbackFocus,
}: {
  p: AdPlatformRow;
  kind: 'send_phone_hash' | 'send_email_hash' | null;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const { write, stepUp, setStepUp } = useChange(p);
  const phone = kind === 'send_phone_hash';
  const platform = platformName(p.platform);
  const close = () => {
    write.reset();
    setStepUp(false);
    onClose();
  };
  return (
    <ConfirmDialog
      open={kind !== null}
      onClose={close}
      title={
        phone
          ? t('ads.results.hash.phone.title', 'Send hashed phone numbers to {platform}?', { platform })
          : t('ads.results.hash.email.title', 'Send hashed e-mail addresses to {platform}?', { platform })
      }
      description={
        phone
          ? t(
              'ads.results.hash.phone.description',
              'From now on each result also carries the customer’s phone number as a one-way code (a hash). The number itself is never sent.',
              { platform },
            )
          : t(
              'ads.results.hash.email.description',
              'From now on each result also carries the customer’s e-mail address as a one-way code (a hash). The address itself is never sent.',
              { platform },
            )
      }
      confirmLabel={t('ads.results.hash.confirm', 'Switch on')}
      pendingLabel={t('ads.results.hash.pending', 'Switching on…')}
      write={write}
      {...(stepUp ? { action: stepUpAction(true) } : {})}
      fallbackFocus={fallbackFocus}
      onConfirm={() => {
        if (!kind) return;
        setStepUp(false);
        void write.submit({ [kind]: true } as Change).then((done) => {
          if (!done) return;
          toast(savedWords(p, t('ads.results.hash.done', 'Switched on.')));
          close();
        });
      }}
    >
      <Warning id="hash-personal">
        <p>{hashPersonal(p.platform)}</p>
      </Warning>
      {p.platform === 'google' ? (
        <Notes codes={['google_hash_medical']} label={t('ads.results.hash.notes', 'Notes about this')} />
      ) : null}
    </ConfirmDialog>
  );
}

function SharedSection({
  p,
  onHash,
}: {
  p: AdPlatformRow;
  onHash: (k: 'send_phone_hash' | 'send_email_hash') => void;
}) {
  const { write, stepUp, setStepUp } = useChange(p);
  const leads = lower(entityLabel('inquiry', 'many'));
  const platform = platformName(p.platform);
  const save = (key: Switches, on: boolean) => {
    setStepUp(false);
    void write.submit({ [key]: on } as Change).then((saved) => {
      if (saved) toast(savedWords(p, t('ads.results.shared.saved', 'Saved.')));
    });
  };
  const rows: { key: Switches; label: string; help: string }[] = [
    {
      key: 'send_phone_hash',
      label: t('ads.results.shared.phone', 'Send the phone number as a one-way code'),
      help: t(
        'ads.results.shared.phone.help',
        'Helps {platform} match the customer. A hash is a scrambled form of the number: the number itself is never sent. Off by default.',
        { platform },
      ),
    },
    {
      key: 'send_email_hash',
      label: t('ads.results.shared.email', 'Send the e-mail address as a one-way code'),
      help: t(
        'ads.results.shared.email.help',
        'The same, for the e-mail address. The address itself is never sent. Off by default.',
      ),
    },
    {
      key: 'send_website_leads',
      label: t('ads.results.shared.website', 'Also send results for {leads} from your website', { leads }),
      help: t(
        'ads.results.shared.website.help',
        'Only {leads} that arrived through an ad click. Without it, only {leads} from the platform’s own forms or chats are sent.',
        { leads },
      ),
    },
    {
      key: 'automation_stages',
      label: t('ads.results.shared.automation', 'Also send when an automation moves the stage'),
      help: t(
        'ads.results.shared.automation.help',
        'Off: only a move made by someone on your team sends a result. On: a stage an automation sets counts too.',
      ),
    },
  ];
  const selected = (key: Switches): boolean => (key === 'automation_stages' ? p.automation_stages : p[key]);
  return (
    <RecordSection title={t('ads.results.shared.title', 'What is shared')} stacked data-section="shared">
      <div className="flex flex-col gap-4">
        {rows.map((r) => (
          <SwitchRow
            key={r.key}
            id={`shared-${p.platform}-${r.key}`}
            label={r.label}
            help={r.help}
            selected={selected(r.key)}
            disabled={write.pending}
            onChange={(on) =>
              on && (r.key === 'send_phone_hash' || r.key === 'send_email_hash')
                ? onHash(r.key)
                : save(r.key, on)
            }
          />
        ))}
      </div>
      <Problem message={write.message} action={stepUpAction(stepUp)} />
    </RecordSection>
  );
}

/* ---- Locations ---- */

function LocationsSection({ p }: { p: AdPlatformRow }) {
  const can = useCanChange();
  const { write, stepUp, setStepUp } = useChange(p);
  const locations = useLocations();
  const label = t('ads.results.locations.title', 'Locations');
  return (
    <RecordSection
      title={label}
      description={t(
        'ads.results.locations.description',
        'Only a Location that is on sends. Switching one on starts it from that moment.',
      )}
      stacked
      data-section="locations"
    >
      {p.locations.length === 0 ? (
        <p className={QUIET}>{t('ads.results.locations.none', 'There is no Location yet.')}</p>
      ) : (
        <ul aria-label={label} className="flex flex-col gap-3">
          {p.locations.map((l) => {
            const name = locations.nameOf(l.location_id) ?? t('ads.results.locations.unnamed', 'A Location');
            return (
              <li key={l.location_id}>
                {can ? (
                  <Switch
                    isSelected={l.enabled}
                    isDisabled={write.pending}
                    data-location={l.location_id}
                    onChange={(enabled) => {
                      setStepUp(false);
                      void write
                        .submit({ locations: [{ location_id: l.location_id, enabled }] })
                        .then((saved) => {
                          if (saved) toast(savedWords(p, t('ads.results.locations.saved', 'Saved.')));
                        });
                    }}
                  >
                    {name}
                  </Switch>
                ) : (
                  <p>
                    {name}: {l.enabled ? t('ads.results.isOn', 'On') : t('ads.results.isOff', 'Off')}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Problem message={write.message} action={stepUpAction(stepUp)} />
    </RecordSection>
  );
}

/* ---- one platform ---- */

function PlatformPanel({
  p,
  headingRef,
}: {
  p: AdPlatformRow;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const [live, setLive] = useState(false);
  const [hash, setHash] = useState<'send_phone_hash' | 'send_email_hash' | null>(null);
  const fallback = () => headingRef.current;
  const modeRef = useRef<HTMLDivElement>(null);
  const focusMode = () =>
    modeRef.current?.querySelector<HTMLElement>('input[type="radio"]:checked') ?? headingRef.current;
  const rules = useRules();
  const trouble = troubleOf(p, rules.data ?? []);
  return (
    <div className="flex flex-col gap-4 pt-4" data-platform={p.platform}>
      <Notes
        codes={trouble ? p.warnings.filter((c) => !TROUBLE_CODES.includes(c)) : p.warnings}
        label={t('ads.results.notes', 'Notes about {platform}', { platform: platformName(p.platform) })}
      />
      <ModeSection
        p={p}
        trouble={trouble}
        onGoLive={() => setLive(true)}
        modeRef={modeRef}
        focusMode={focusMode}
      />
      <SharedSection p={p} onHash={setHash} />
      <LocationsSection p={p} />
      <RulesSection platform={p.platform} sending={p.sending_available} headingRef={headingRef} />
      <GoLiveDialog p={p} open={live} onClose={() => setLive(false)} fallbackFocus={focusMode} />
      <HashDialog p={p} kind={hash} onClose={() => setHash(null)} fallbackFocus={fallback} />
    </div>
  );
}

/* ---- the page ---- */

export function Component() {
  const platforms = usePlatforms();
  const [tab, setTab] = useState<PlatformKey>('meta');
  const heading = useRef<HTMLHeadingElement>(null);
  const rows = platforms.data?.rows ?? [];
  const can = platforms.data?.canChange !== false;
  return (
    <SettingsPage
      title={t('ads.results.title', 'What is sent')}
      description={t(
        'ads.results.description',
        'Choose which results go back to the ad platform, and when. Everything is off until you switch it on.',
      )}
      headingRef={heading}
    >
      <QueryBody
        resource={t('ads.results.thisPage', 'ad results')}
        query={platforms}
        isEmpty={rows.length === 0}
        empty={null}
        loading="card"
        rows={4}
      >
        <ManageContext.Provider value={can}>
          {can ? null : <ViewOnlyNote />}
          <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(k as PlatformKey)}>
            <TabList aria-label={t('ads.results.platforms', 'Ad platform')}>
              {PLATFORMS.map((k) => (
                <Tab key={k} id={k}>
                  {platformName(k)}
                </Tab>
              ))}
            </TabList>
            {rows.map((p) => (
              <TabPanel key={p.platform} id={p.platform}>
                <PlatformPanel p={p} headingRef={heading} />
              </TabPanel>
            ))}
          </Tabs>
        </ManageContext.Provider>
        {platforms.dataUpdatedAt > 0 ? (
          <div className="mt-4">
            <DataAsOf value={new Date(platforms.dataUpdatedAt)} />
          </div>
        ) : null}
      </QueryBody>
    </SettingsPage>
  );
}
