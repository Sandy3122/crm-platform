// "Choose from a list" (M16-14c), the content of one sheet and its own lazy chunk. Three steps and a result:
//   1. Intro: one plain sentence about the wider access Google will ask for, then "Continue to Google" (a second sign-in with no
//      numbers). Google brings the person back to /ads/connections?google=pick, and this sheet opens at step 2. A person who is
//      already connected may also use that sign-in for the accounts it reaches.
//   2. The accounts the person reaches, as a list to choose one from (managers and test accounts are named; an account below a
//      manager says so).
//   3. The conversion actions of that account, and which account owns them; "Save account" keeps the choice (a second factor
//      verified in the last 10 minutes, the connection's version when one is shown).
// The lists are read live and never kept (google-lists-data.ts). The daily limit, 2-step verification, "no access" and "Google did
// not answer" each have their words and none blocks typing the numbers, which works as before. Cancel ends the pick at once.
import { useQueryClient } from '@tanstack/react-query';
import { CircleCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import {
  endPick,
  type GoogleAccount,
  type GoogleAccounts,
  type GoogleActions,
  savePick,
  startWiderSignIn,
  useGoogleAccounts,
  useGoogleActions,
} from './google-lists-data';
import {
  actionTypeWords,
  type ListFailure,
  listFailure,
  listWarningWords,
  truncatedWords,
  widerPasskeyWords,
  widerWords,
} from './google-lists-words';
import { ROOT, useAdWrite } from './results-data';
import { Notes, stepUpAction } from './results-parts';
import { type AdConnection, type AdPlatformRow, connectionFor } from './results-rules';
import { savedNothingSent } from './results-words';

type Step = 'intro' | 'accounts' | 'actions' | 'done';
type Made = { warnings: string[] };

/** The same account can sit under two managers, so a choice is the manager and the account together. */
const keyOf = (a: GoogleAccount): string => `${a.login_account_id ?? ''}/${a.id}`;
/** how far an account below a manager is moved in (levels 0 to 3) */
const INDENT = ['ps-0', 'ps-4', 'ps-8', 'ps-12'] as const;

const NOTE =
  'flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]';
const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

function Lines({ codes }: { codes: readonly string[] }) {
  if (codes.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1" data-list-notes>
      {codes.map((c) => (
        <li key={c} className={QUIET}>
          {listWarningWords(c)}
        </li>
      ))}
    </ul>
  );
}

/** A refused read: the sentence, the way to a second factor where it is asked for, and a button to read again. */
function Failure({ failure, onAgain }: { failure: ListFailure; onAgain: () => void }) {
  if (failure.kind === 'needs_wider') return null;
  return (
    <div role="alert" className={NOTE} data-list-failure={failure.kind}>
      <div className="flex flex-col gap-2">
        <p>
          {failure.kind === 'second_factor'
            ? t(
                'ads.google.list.err.secondFactor',
                'This needs a second factor verified in the last 10 minutes. Verify it, then read the list again.',
              )
            : failure.text}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" onPress={onAgain}>
            {t('ads.google.list.again', 'Read again')}
          </Button>
          {failure.kind === 'second_factor' ? stepUpAction(true) : null}
        </div>
      </div>
    </div>
  );
}

function AccountName({ a }: { a: GoogleAccount }) {
  return (
    <span className={`flex min-w-0 flex-col ${INDENT[Math.min(Math.max(a.level, 0), 3)]}`}>
      <span className="flex flex-wrap items-center gap-2">
        <span className="break-words font-medium">{a.name || t('ads.google.list.unnamed', 'No name')}</span>
        {a.manager ? <Badge variant="secondary">{t('ads.google.list.manager', 'Manager')}</Badge> : null}
        {a.test_account ? <Badge variant="outline">{t('ads.google.list.test', 'Test account')}</Badge> : null}
      </span>
      <span className={QUIET}>
        <bdi dir="ltr">{a.id}</bdi>
        {a.login_account_id
          ? ` · ${t('ads.google.list.through', 'through manager {id}', { id: a.login_account_id })}`
          : ''}
      </span>
    </span>
  );
}

export default function GoogleLists({
  connection,
  start,
  sendingAvailable,
  onClose,
  onTypeNumbers,
}: {
  /** the Google connection that is shown, as it was when the sheet opened: its version goes with the save */
  connection?: AdConnection;
  /** `accounts`: the person just came back from Google with the wider access */
  start: 'intro' | 'accounts';
  sendingAvailable: boolean;
  onClose: () => void;
  /** opens the sheet where the numbers are typed (the pick ends first) */
  onTypeNumbers: () => void;
}) {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>(start);
  const [notice, setNotice] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [needChoice, setNeedChoice] = useState(false);
  // the connection's version goes with the save; "Reload" after a 412 takes the newest one (as the numbers form does)
  const [base, setBase] = useState<{ id: string; version: number } | null>(
    connection ? { id: connection.id, version: connection.version } : null,
  );
  const [leaving, setLeaving] = useState(false);
  const [made, setMade] = useState<Made | null>(null);

  const accounts = useGoogleAccounts(step === 'accounts');
  const picked = (accounts.data as GoogleAccounts | undefined)?.data.find((a) => keyOf(a) === chosen) ?? null;
  const actions = useGoogleActions(
    step === 'actions' && picked ? picked.id : null,
    picked?.login_account_id ?? null,
  );

  // no access yet (no pick, no usable sign-in): back to the first step, with the reason
  // (the conversion actions step too: the pick may end while the list is open)
  const accountsFailure = accounts.error ? listFailure(accounts.error) : null;
  const actionsFailure = actions.error ? listFailure(actions.error) : null;
  const lost = accountsFailure?.kind === 'needs_wider' || actionsFailure?.kind === 'needs_wider';
  useEffect(() => {
    if (lost) {
      setStep('intro');
      setNotice(
        t(
          'ads.google.list.needsWider',
          'Google has not given the wider access yet, or the 30 minutes ended. Continue to Google to give it.',
        ),
      );
    }
  }, [lost]);

  const wider = useAdWrite<object, { address: string }>({
    send: startWiderSignIn,
    inSheet: true,
    typed: 'ask',
    onStepUp: setStepUp,
  });
  const save = useAdWrite<{ account_id: string; login_account_id?: string | null }, Made>({
    ...(base ? { recordId: base.id, version: base.version } : {}),
    send: savePick,
    inSheet: true,
    typed: 'kept',
    onStepUp: setStepUp,
  });

  // the page ends the pick for every way out of the sheet (Cancel, the close button, Escape)
  const cancel = () => {
    queryClient.removeQueries({ queryKey: ['google-lists'] });
    onClose();
  };

  const goGoogle = async () => {
    setStepUp(false);
    const answer = await wider.submit({});
    if (!answer) return;
    let https = false;
    try {
      https = new URL(answer.address).protocol === 'https:';
    } catch {
      https = false;
    }
    if (!https) return;
    setLeaving(true);
    window.location.assign(answer.address);
  };

  // 412 or 428: read the page again; the next save carries the newest version of the connection (or none, when it is gone)
  const reloadVersion = async () => {
    await save.refresh();
    const google = queryClient
      .getQueryData<{ rows: AdPlatformRow[] }>([ROOT, 'platforms'])
      ?.rows.find((p) => p.platform === 'google');
    const latest = google ? connectionFor(google, 'results') : undefined;
    setBase(latest ? { id: latest.id, version: latest.version } : null);
    save.reset();
  };

  const typeNumbers = () => {
    if (step !== 'intro') endPick();
    queryClient.removeQueries({ queryKey: ['google-lists'] });
    onTypeNumbers();
  };
  const typeNumbersButton = (
    <div>
      <Button variant="link" size="sm" data-type-numbers onPress={typeNumbers}>
        {t('ads.google.list.typeNumbers', 'Type the numbers instead')}
      </Button>
    </div>
  );

  if (step === 'done' && made) {
    return (
      <div className="flex flex-1 flex-col gap-4 p-6">
        <p role="status" className="flex items-start gap-2 font-medium text-[var(--color-ink)]">
          <Icon
            icon={CircleCheck}
            name="CircleCheck"
            className="mt-0.5 size-4 shrink-0 text-[var(--color-success)]"
          />
          <span>
            {sendingAvailable
              ? t('ads.google.list.saved', 'Saved. The first result will show whether it works.')
              : savedNothingSent()}
          </span>
        </p>
        <Notes codes={made.warnings} label={t('ads.results.connect.notes', 'Notes about this connection')} />
        <div className="mt-auto flex justify-end">
          <Button onPress={onClose}>{t('ads.results.connect.done', 'Done')}</Button>
        </div>
      </div>
    );
  }

  if (step === 'intro') {
    return (
      <SheetForm
        write={wider}
        {...(stepUp ? { action: stepUpAction(true) } : {})}
        submitLabel={
          leaving
            ? t('ads.google.sheet.leaving', 'Going to Google…')
            : t('ads.google.list.continue', 'Continue to Google')
        }
        pendingLabel={t('ads.google.sheet.pending', 'Starting…')}
        onSubmit={() => {
          if (!leaving) void goGoogle();
        }}
        onCancel={cancel}
        onReload={() => undefined}
      >
        {notice ? (
          <p role="status" className={NOTE} data-list-notice>
            {notice}
          </p>
        ) : null}
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">{widerWords()}</p>
        <p className={QUIET}>{widerPasskeyWords()}</p>
        {connection ? (
          <div>
            <Button
              variant="outline"
              data-list-current
              onPress={() => {
                setNotice(null);
                // an answer that was refused is not kept: this reads the list afresh
                queryClient.removeQueries({ queryKey: ['google-lists'] });
                setStep('accounts');
              }}
            >
              {t('ads.google.list.current', 'Use my current sign-in instead')}
            </Button>
            <p className={`${QUIET} mt-1`}>
              {t(
                'ads.google.list.current.help',
                'Lists only the account you are connected with and the accounts under it. It needs a second factor.',
              )}
            </p>
          </div>
        ) : null}
        {typeNumbersButton}
      </SheetForm>
    );
  }

  const list = accounts.data as GoogleAccounts | undefined;
  const acts = actions.data as GoogleActions | undefined;

  return (
    <SheetForm
      write={save}
      {...(stepUp ? { action: stepUpAction(true) } : {})}
      submitLabel={
        step === 'accounts' ? t('ads.google.list.next', 'Next') : t('ads.google.list.save', 'Save account')
      }
      pendingLabel={t('ads.google.list.saving', 'Saving…')}
      cancelLabel={t('ads.google.list.cancel', 'Cancel')}
      onSubmit={() => {
        if (step === 'accounts') {
          if (picked) setStep('actions');
          else setNeedChoice(true);
          return;
        }
        if (!picked) return;
        setStepUp(false);
        void save
          .submit({
            account_id: picked.id,
            ...(picked.login_account_id ? { login_account_id: picked.login_account_id } : {}),
          })
          .then((answer) => {
            if (!answer) return;
            setMade(answer);
            setStep('done');
            void queryClient.invalidateQueries({ queryKey: [ROOT] });
          });
      }}
      onCancel={cancel}
      onReload={() => void reloadVersion()}
    >
      <p className={QUIET}>
        {t(
          'ads.google.list.intro',
          'Nothing is changed until you save. You have 30 minutes. The lists are read from Google now and are not kept.',
        )}
      </p>

      {step === 'accounts' ? (
        <>
          {accounts.isFetching ? (
            <p role="status" className={QUIET}>
              {t('ads.google.list.loading', 'Asking Google for your accounts…')}
            </p>
          ) : null}
          {accountsFailure ? (
            <Failure failure={accountsFailure} onAgain={() => void accounts.refetch()} />
          ) : null}
          {list ? (
            <>
              <Lines codes={list.warnings} />
              {list.truncated ? <p className={QUIET}>{truncatedWords()}</p> : null}
              {list.data.length === 0 ? (
                <p data-list-empty className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                  {t(
                    'ads.google.list.empty',
                    'Google shows no account for this sign-in. Type the number instead.',
                  )}
                </p>
              ) : (
                <RadioGroup
                  aria-label={t('ads.google.list.accounts', 'Google Ads accounts')}
                  value={chosen ?? ''}
                  onChange={(v) => {
                    setChosen(v);
                    setNeedChoice(false);
                  }}
                  className="gap-3"
                >
                  {list.data.map((a) => (
                    <Radio key={keyOf(a)} value={keyOf(a)} data-account={a.id}>
                      <AccountName a={a} />
                    </Radio>
                  ))}
                </RadioGroup>
              )}
            </>
          ) : null}
          {needChoice ? (
            <p role="alert" className={NOTE} data-list-choose>
              {t('ads.google.list.choose', 'Choose an account')}
            </p>
          ) : null}
        </>
      ) : (
        <>
          {picked ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
              <bdi dir="ltr">{picked.id}</bdi> {picked.name ? `· ${picked.name}` : ''}
            </p>
          ) : null}
          {actions.isFetching ? (
            <p role="status" className={QUIET}>
              {t('ads.google.list.loadingActions', 'Asking Google for the conversion actions…')}
            </p>
          ) : null}
          {actionsFailure ? (
            <Failure failure={actionsFailure} onAgain={() => void actions.refetch()} />
          ) : null}
          {acts ? (
            <>
              <Lines codes={acts.warnings} />
              {acts.owner_id !== picked?.id ? (
                <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]" data-list-owner>
                  {t(
                    'ads.google.list.owner',
                    'The conversion actions belong to account {owner}, so that account is the one that is saved.',
                    { owner: acts.owner_id },
                  )}
                </p>
              ) : null}
              {acts.data.length === 0 ? (
                <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]" data-list-empty>
                  {t(
                    'ads.google.list.noActions',
                    'This account has no conversion action that is on. Make one in Google Ads. You can still save the account.',
                  )}
                </p>
              ) : (
                <>
                  <p className={QUIET}>
                    {t(
                      'ads.google.list.useName',
                      'In a rule, type one of these names under “Name sent”.',
                    )}
                  </p>
                  <ul className="flex flex-col gap-3" data-list-actions>
                    {acts.data.map((x) => (
                      <li key={x.id} className="flex flex-col gap-0.5" data-action={x.id}>
                        <span className="break-words font-medium text-[var(--color-ink)]">{x.name}</span>
                        <span className={QUIET}>
                          {[
                            actionTypeWords(x.type),
                            x.click_window_days
                              ? t('ads.google.list.window', 'click window {days} days', {
                                  days: x.click_window_days,
                                })
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                        <Lines codes={x.warnings} />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {acts.truncated ? <p className={QUIET}>{truncatedWords()}</p> : null}
            </>
          ) : null}
          <div>
            <Button variant="outline" size="sm" onPress={() => setStep('accounts')}>
              {t('ads.google.list.back', 'Back to the accounts')}
            </Button>
          </div>
        </>
      )}
      {typeNumbersButton}
    </SheetForm>
  );
}
