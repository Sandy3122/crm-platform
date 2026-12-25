// One incoming webhook (M16-07, A4), as a guided page of four steps: 1 copy the address and the secret, 2 send a test,
// 3 match the fields, 4 switch on. Later the same page shows the state, the secrets, the matching and the deliveries that
// did not become a lead. The page reads the source again every 5 seconds while it waits for its first test (not while the
// tab is hidden). The secret is shown once, in a dialog, and is never kept: not in the cache, the address, the title or
// storage. Switching on and every other choice that may surprise is saved and worded as a warning, never refused here;
// the server decides every write, and a refusal is said in words.
import { CircleCheck, KeyRound, Pause, Pencil, Play, RotateCw, Trash2 } from 'lucide-react';
import { type RefObject, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError } from '@/api/errors';
import { VersionConflict } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { FormSheet } from '@/records/form-sheet';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { CopyValue, Note } from '../settings/webhooks-parts';
import {
  changeSource,
  endOldSecret,
  removeSource,
  retryAll,
  rotateSecret,
  type Source,
  type SourceWithSecret,
  useSource,
  useSourceWrite,
  useWebhookEntries,
} from './incoming-data';
import { SourceForm } from './incoming-form';
import { FieldStep } from './incoming-map';
import { H2, HowToSend, PANEL, QUIET, QueryBody, SecretDialog, StateBadge } from './incoming-parts';
import {
  addressOf,
  INCOMING_PATH,
  isTruncated,
  lastRefusal,
  ofSource,
  secretsOf,
  sourceState,
} from './incoming-rules';
import { StuckLeads } from './incoming-stuck';
import {
  categoryWords,
  isolate,
  leadsWord,
  leadWord,
  refusalWords,
  stateSentence,
  warningTitle,
  warningWords,
  when,
} from './incoming-words';

/** Opening a source puts the focus on its heading once; a page that lost the focus while it loaded takes it back. */
function useFocusWhenLost(ref: RefObject<HTMLHeadingElement | null>) {
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const now = document.activeElement;
      if (!now || now === document.body) ref.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [ref]);
}

const DESCRIPTION = () =>
  t(
    'incoming.detail.description',
    'Receive {leads} from any website or tool that can send a request. Four steps get it working.',
    { leads: leadsWord() },
  );

function Step({
  n,
  title,
  done,
  children,
}: {
  n: number;
  title: string;
  done: boolean;
  children: React.ReactNode;
}) {
  const id = `step-${n}-h`;
  return (
    <section aria-labelledby={id} data-step={n} className={`${PANEL} flex flex-col gap-3`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className={H2}>
          {t('incoming.step', '{n}. {title}', { n, title })}
        </h2>
        {done ? (
          <Badge variant="success" className="gap-1" data-step-done>
            <Icon icon={CircleCheck} name="CircleCheck" className="size-3.5" />
            {t('incoming.step.done', 'Done')}
          </Badge>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function SecretsStep({ source, onSecret }: { source: Source; onSecret: (made: SourceWithSecret) => void }) {
  const { current, replaced } = secretsOf(source.secrets);
  const [asking, setAsking] = useState<'rotate' | 'end' | null>(null);
  const rotate = useSourceWrite<Record<string, never>, SourceWithSecret>({
    id: source.id,
    version: source.version,
    send: rotateSecret(source.id),
  });
  const end = useSourceWrite<Record<string, never>, Source>({
    id: source.id,
    version: source.version,
    send: endOldSecret(source.id),
  });
  return (
    <>
      {source.public_id === '' ? null : (
        <CopyValue
          value={addressOf(window.location.origin, source.public_id)}
          label={t('incoming.address.label', 'the address')}
        />
      )}
      <HowToSend />
      <ul aria-label={t('incoming.secrets', 'Secrets')} className="flex flex-col gap-1" data-secrets>
        {current ? (
          <li className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <Icon icon={KeyRound} name="KeyRound" className="size-4 text-[var(--color-muted)]" />
            {t('incoming.secret.current', 'Current secret, made {when}. Its value is not shown again.', {
              when: isolate(when(current.created_at)),
            })}
          </li>
        ) : (
          <li className={QUIET} data-no-secret>
            {t('incoming.secret.none', 'This incoming webhook has no secret. Make one to receive {leads}.', {
              leads: leadsWord(),
            })}
          </li>
        )}
        {replaced ? (
          <li
            className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
            data-replaced-secret
          >
            <Icon icon={KeyRound} name="KeyRound" className="size-4 text-[var(--color-muted)]" />
            {t('incoming.secret.replacedLine', 'Replaced secret, works until {when}.', {
              when: isolate(when(replaced.expires_at)),
            })}
          </li>
        ) : null}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onPress={() => setAsking('rotate')}>
          <Icon icon={RotateCw} name="RotateCw" className="size-4" />
          {t('incoming.secret.new', 'New secret')}
        </Button>
        {replaced ? (
          <Button variant="ghost" size="sm" onPress={() => setAsking('end')}>
            {t('incoming.secret.end', 'Stop the old secret now')}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={asking === 'rotate'}
        onClose={() => {
          rotate.reset();
          setAsking(null);
        }}
        title={t('incoming.rotate.title', 'Make a new secret?')}
        description={t(
          'incoming.rotate.description',
          'The new secret works at once and is shown once. The old secret works for 24 more hours, so you have time to change your tool.',
        )}
        confirmLabel={t('incoming.rotate.confirm', 'Make new secret')}
        pendingLabel={t('incoming.rotate.pending', 'Making…')}
        write={rotate}
        onReload={() => void rotate.reload()}
        fallbackFocus={() => document.querySelector<HTMLElement>('h1')}
        onConfirm={() =>
          void rotate.submit({}).then((made) => {
            if (!made) return;
            setAsking(null);
            onSecret(made);
          })
        }
      />
      <ConfirmDialog
        open={asking === 'end'}
        onClose={() => {
          end.reset();
          setAsking(null);
        }}
        title={t('incoming.end.title', 'Stop the old secret now?')}
        description={t(
          'incoming.end.description',
          'A tool that still uses the old secret is refused at once. Do this when the old secret leaked.',
        )}
        confirmLabel={t('incoming.end.confirm', 'Stop old secret')}
        pendingLabel={t('incoming.end.pending', 'Stopping…')}
        destructive
        write={end}
        onReload={() => void end.reload()}
        fallbackFocus={() => document.querySelector<HTMLElement>('h1')}
        onConfirm={() =>
          void end.submit({}).then((done) => {
            if (!done) return;
            setAsking(null);
            toast(t('incoming.end.done', 'Old secret stopped'));
          })
        }
      />
    </>
  );
}

function Loaded({
  source,
  headingRef,
  stale,
  removed,
  stopped,
  onCheckAgain,
}: {
  source: Source;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** the last read of this page failed: what shows is the last one that worked */
  stale: { retry: () => void } | null;
  /** the last read answered 404: somebody removed this webhook, and what shows is the last version read */
  removed: boolean;
  /** the 30 minutes of asking for a first test are over */
  stopped: boolean;
  onCheckAgain: () => void;
}) {
  useFocusWhenLost(headingRef);
  const navigate = useNavigate();
  const locations = useLocations();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [fresh, setFresh] = useState<SourceWithSecret | null>(null);
  const state = sourceState(source);
  const refusal = lastRefusal(source);
  const stuck = useWebhookEntries();
  const stuckHere = stuck.data ? ofSource(stuck.data.data, source.id).length : 0;
  // 100 at most are read over all incoming webhooks: when more wait, some of this one's may be out of sight
  const canTryAll = stuckHere > 0 || isTruncated(stuck.data);
  const on = source.status === 'active';
  const toggle = useSourceWrite<{ status: 'active' | 'paused' }, Source>({
    id: source.id,
    version: source.version,
    send: changeSource(source.id),
  });
  const remove = useSourceWrite<Record<string, never>, unknown>({
    id: source.id,
    version: source.version,
    send: removeSource(source.id),
  });
  const again = useSourceWrite<Record<string, never>, { queued: number }>({ send: retryAll(source.id) });
  const secrets = secretsOf(source.secrets);

  const flip = async () => {
    const done = await toggle.submit({ status: on ? 'paused' : 'active' });
    if (done)
      toast(
        on
          ? t('incoming.paused', 'Paused. New deliveries are refused.')
          : t('incoming.switchedOn', 'Switched on. New deliveries become {leads}.', { leads: leadsWord() }),
      );
  };

  const tryAll = async () => {
    const done = await again.submit({});
    if (done)
      toast(
        done.queued === 0
          ? t('incoming.retryAll.none', 'Nothing to try again.')
          : t(
              'incoming.retryAll.done',
              '{count, plural, one {# delivery is} other {# deliveries are}} queued to be tried again.',
              {
                count: done.queued,
              },
            ),
      );
  };

  const refusalNote = refusal ? (
    <Note
      tone="warning"
      state={`refused-${refusal.code}`}
      title={refusalWords(refusal.code, refusal.at).title}
    >
      <p>{refusalWords(refusal.code, refusal.at).body}</p>
    </Note>
  ) : null;
  // each box sits in the step it is about: a wrong secret in 1, a delivery too large in 2, one while paused in 4
  const noteFor = (...codes: string[]) => (refusal && codes.includes(refusal.code) ? refusalNote : null);
  const warningNote =
    source.warnings.length > 0 ? (
      <Note tone="warning" state="warnings" title={warningTitle()}>
        <ul className="flex flex-col gap-1">
          {source.warnings.map((w) => (
            <li key={w}>{warningWords(w)}</li>
          ))}
        </ul>
      </Note>
    ) : null;

  return (
    <SettingsPage
      headingRef={headingRef}
      title={source.name}
      description={DESCRIPTION()}
      actions={
        <>
          <Button variant="outline" onPress={() => setEditing(true)}>
            <Icon icon={Pencil} name="Pencil" className="size-4" />
            {t('incoming.edit', 'Edit')}
          </Button>
          <Button variant="outline" isPending={toggle.pending} onPress={() => void flip()}>
            <Icon icon={on ? Pause : Play} name={on ? 'Pause' : 'Play'} className="size-4" />
            {on ? t('incoming.pause', 'Pause') : t('incoming.switchOn', 'Switch on')}
          </Button>
        </>
      }
    >
      {toggle.conflict ? (
        <VersionConflict onReload={() => void toggle.reload()} />
      ) : toggle.message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {toggle.message}
        </p>
      ) : null}
      <section aria-label={t('incoming.state', 'State')} className={`${PANEL} flex flex-col gap-3`}>
        <div className="flex flex-wrap items-center gap-3">
          <StateBadge state={state} />
          <p
            role="status"
            data-state-text
            className="min-w-0 flex-1 text-[length:var(--text-sm)] text-[var(--color-ink)]"
          >
            {stateSentence(state, source.last_received_at)}
          </p>
        </div>
        <p className={QUIET}>
          {t('incoming.facts', '{category}. Its {leads} go to {location}.', {
            category: categoryWords(source.source_category),
            leads: leadsWord(),
            location: isolate(
              locations.nameOf(source.location_id) ?? t('incoming.facts.location', 'its Location'),
            ),
          })}
        </p>
      </section>
      {removed ? (
        <p role="status" data-state="removed" className={`${QUIET} flex flex-wrap items-center gap-2`}>
          {t(
            'incoming.removed.byOthers',
            'Someone removed this incoming webhook. What you see is the last version read.',
          )}
          <Link
            to={INCOMING_PATH}
            className="rounded-[var(--radius-control)] font-medium text-[var(--color-accent)] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
          >
            {t('incoming.removed.back', 'Back to the list')}
          </Link>
        </p>
      ) : stale ? (
        <p role="status" data-state="stale" className={`${QUIET} flex flex-wrap items-center gap-2`}>
          {t('incoming.stale', 'We could not refresh this page. What you see may be out of date.')}
          <Button variant="ghost" size="sm" onPress={stale.retry}>
            {t('incoming.stale.retry', 'Try again')}
          </Button>
        </p>
      ) : null}
      <Step
        n={1}
        title={t('incoming.step1', 'Copy the address and the secret')}
        done={secrets.current !== null}
      >
        <SecretsStep source={source} onSecret={setFresh} />
        {noteFor('wrong_secret')}
      </Step>
      <Step n={2} title={t('incoming.step2', 'Send a test')} done={source.tests_received > 0}>
        <p className={QUIET}>
          {t(
            'incoming.step2.help',
            'Most tools have a "Send test" button: press it. If your tool signs what it sends (the webhook-signature header), use the secret as the signing key. While this is in test mode a delivery makes no {lead}; the page keeps its field names so you can match them.',
            { lead: leadWord() },
          )}
        </p>
        <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-ink)]" data-test-state>
          {source.tests_received === 0
            ? stopped
              ? t('incoming.step2.stopped', 'We stopped checking after 30 minutes.')
              : t(
                  'incoming.step2.waiting',
                  'Waiting for a test. This page checks every few seconds while it is open.',
                )
            : t(
                'incoming.step2.got',
                '{count, plural, one {# test} other {# tests}} received, the last {when}.',
                {
                  count: source.tests_received,
                  when: isolate(when(source.last_test_at)),
                },
              )}
        </p>
        {source.tests_received === 0 && stopped ? (
          <div>
            <Button variant="outline" size="sm" onPress={onCheckAgain}>
              <Icon icon={RotateCw} name="RotateCw" className="size-4" />
              {t('incoming.step2.again', 'Check again')}
            </Button>
          </div>
        ) : null}
        {noteFor('too_large', 'other')}
      </Step>
      <Step
        n={3}
        title={t('incoming.step3', 'Match the fields')}
        done={source.tests_received > 0 && source.warnings.length === 0}
      >
        {warningNote}
        <FieldStep source={source} />
      </Step>
      <Step n={4} title={t('incoming.step4', 'Switch on')} done={on}>
        <p className={QUIET}>
          {on
            ? t(
                'incoming.step4.on',
                'This incoming webhook is on. Every delivery with the right secret becomes a {lead}.',
                {
                  lead: leadWord(),
                },
              )
            : t(
                'incoming.step4.off',
                'Switching on makes every delivery with the right secret a {lead}. You can switch on before a test. The page then lists what to check.',
                { lead: leadWord() },
              )}
        </p>
        <p className={QUIET}>
          {t(
            'incoming.step4.test',
            'After switching on, a test that makes no {lead} carries the header X-Webhook-Test: true.',
            { lead: leadWord() },
          )}
        </p>
        {on ? null : (
          <div>
            <Button isPending={toggle.pending} onPress={() => void flip()}>
              <Icon icon={Play} name="Play" className="size-4" />
              {t('incoming.switchOn', 'Switch on')}
            </Button>
          </div>
        )}
        {noteFor('paused')}
      </Step>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className={H2}>
            {t('incoming.stuck.title', 'Deliveries that did not become a {lead}', { lead: leadWord() })}
          </h2>
          {canTryAll ? (
            <Button variant="outline" size="sm" isPending={again.pending} onPress={() => void tryAll()}>
              <Icon icon={RotateCw} name="RotateCw" className="size-4" />
              {t('incoming.retryAll', 'Try all again')}
            </Button>
          ) : null}
        </div>
        {again.message ? (
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {again.message}
          </p>
        ) : null}
        <StuckLeads sourceId={source.id} />
      </div>
      <div className={`${PANEL} flex flex-wrap items-center justify-between gap-3`}>
        <p className={QUIET}>
          {t(
            'incoming.remove.help',
            'Removing stops every secret at once. The address then answers like an unknown one.',
          )}
        </p>
        <Button variant="outline" onPress={() => setRemoving(true)}>
          <Icon icon={Trash2} name="Trash2" className="size-4" />
          {t('incoming.remove', 'Remove')}
        </Button>
      </div>
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('incoming.edit.title', 'Edit incoming webhook')}
        description={t(
          'incoming.edit.description',
          'Change what it is called, where it goes or its limit. The secret stays the same.',
        )}
        fields={5}
      >
        <SourceForm
          source={source}
          onClose={() => setEditing(false)}
          onSaved={() => toast(t('incoming.saved', 'Saved'))}
        />
      </FormSheet>
      <ConfirmDialog
        open={removing}
        onClose={() => {
          remove.reset();
          setRemoving(false);
        }}
        title={t('incoming.remove.title', 'Remove {name}?', { name: isolate(source.name) })}
        description={t(
          'incoming.remove.description',
          "Your tool's {leads} are refused from then on. Its field matching and the deliveries it kept stay on record.",
          { leads: leadsWord() },
        )}
        confirmLabel={t('incoming.remove.confirm', 'Remove incoming webhook')}
        pendingLabel={t('incoming.remove.pending', 'Removing…')}
        destructive
        write={remove}
        onReload={() => void remove.reload()}
        fallbackFocus={() => document.querySelector<HTMLElement>('h1')}
        onConfirm={() =>
          void remove.submit({}).then((done) => {
            if (done === null) return;
            setRemoving(false);
            toast(t('incoming.removed', 'Incoming webhook removed'));
            navigate(INCOMING_PATH);
          })
        }
      />
      <SecretDialog
        open={fresh !== null}
        secret={fresh?.secret ?? null}
        address={addressOf(window.location.origin, source.public_id)}
        replaced
        onDone={() => setFresh(null)}
      />
    </SettingsPage>
  );
}

export function SourceView({
  id,
  headingRef,
}: {
  id: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const { query, stopped, checkAgain } = useSource(id);
  const gone = query.isError && query.error instanceof ApiError && query.error.status === 404;
  // a read that fails after one worked keeps the page (a secret on screen must not vanish): the last data stays, with a note
  if (!query.data) {
    return (
      <SettingsPage
        headingRef={headingRef}
        title={t('incoming.detail.title', 'Incoming webhook')}
        description={DESCRIPTION()}
      >
        <div className={PANEL}>
          <QueryBody query={query} isEmpty={false} empty={null}>
            {null}
          </QueryBody>
        </div>
      </SettingsPage>
    );
  }
  return (
    <Loaded
      source={query.data}
      headingRef={headingRef}
      stale={query.isError && !gone ? { retry: () => void query.refetch() } : null}
      removed={gone}
      stopped={stopped}
      onCheckAgain={() => {
        checkAgain();
        void query.refetch();
      }}
    />
  );
}
