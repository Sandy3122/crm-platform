// Platform -> Settings -> AI providers (M15-IX group C, PADR-110 points 2 and 8): the platform-wide AI switch and one switch for
// each AI provider. AI is off for every business until an owner turns on the platform and a provider; each business still needs its
// own key and its own switches. A change needs a reason (a ticket is optional) and is applied at once by the API and within 30
// seconds by the workers, so queued automatic replies stop within the minute. Owners only (the page is behind the owner gate).

import { type AiSwitches, type AiSwitchName, platform } from '@ops/api/platform';
import { PageStates } from '@ops/components/page-states';
import { checkReason, type ReasonProblems, reasonBody } from '@ops/lib/platform';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { type FormEvent, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ActionButton, ReasonFields, Result, Section, useFocusInvalid, useLoad, When } from './parts';

const nameOf = (n: AiSwitchName): string => {
  switch (n) {
    case 'platform':
      return t('ops.platform.ai.platform', 'All AI on the platform');
    case 'anthropic':
      return t('ops.platform.ai.anthropic', 'Anthropic (Claude)');
    case 'openai':
      return t('ops.platform.ai.openai', 'OpenAI');
    case 'gemini':
      return t('ops.platform.ai.gemini', 'Google Gemini');
    case 'openrouter':
      return t('ops.platform.ai.openrouter', 'OpenRouter');
  }
};

/** What switching this one means, before the owner confirms. */
const effectOf = (n: AiSwitchName, on: boolean): string => {
  if (n === 'platform')
    return on
      ? t(
          'ops.platform.ai.platformOn',
          'AI can run for the businesses that have their own key and switches. A provider must be on as well.',
        )
      : t(
          'ops.platform.ai.platformOff',
          'Every AI call of every business stops at once, and queued automatic replies stop within the minute.',
        );
  return on
    ? t(
        'ops.platform.ai.providerOn',
        'Businesses can use this provider for their AI jobs, if the platform switch is on and they saved a key.',
      )
    : t(
        'ops.platform.ai.providerOff',
        'Businesses that use this provider lose their AI help and automatic replies until it is switched on again.',
      );
};

export function AiProviders() {
  const [state, reload] = useLoad(platform.aiSwitches);
  return (
    <Section
      title={t('ops.platform.ai.title', 'AI providers')}
      description={t(
        'ops.platform.ai.description',
        'AI is off for every business until an owner turns on the platform switch and a provider. A business still needs its own key and its own switches.',
      )}
    >
      {state.kind === 'loading' && <PageStates state={{ kind: 'loading' }} />}
      {state.kind === 'error' && <PageStates state={{ kind: 'error', onRetry: reload }} />}
      {state.kind === 'ready' && <Rows data={state.data} onChanged={reload} />}
    </Section>
  );
}

function Rows({ data, onChanged }: { data: AiSwitches; onChanged: () => void }) {
  const [change, setChange] = useState<{ name: AiSwitchName; on: boolean } | null>(null);
  const rows: { name: AiSwitchName; enabled: boolean; changedAt: string | null }[] = [
    { name: 'platform', enabled: data.platformEnabled, changedAt: data.platformChangedAt },
    ...data.providers.map((p) => ({ name: p.provider, enabled: p.enabled, changedAt: p.changedAt })),
  ];
  return (
    <>
      <ul
        aria-label={t('ops.platform.ai.list', 'AI switches')}
        className="flex flex-col divide-y divide-[var(--color-line)]"
      >
        {rows.map((r) => (
          <li key={r.name} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium">{nameOf(r.name)}</span>
                <Badge variant={r.enabled ? 'success' : 'secondary'}>
                  {r.enabled ? t('ops.platform.ai.on', 'On') : t('ops.platform.ai.off', 'Off')}
                </Badge>
              </div>
              <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {r.changedAt ? (
                  <>
                    {t('ops.platform.ai.changed', 'Last changed')} <When iso={r.changedAt} />
                  </>
                ) : (
                  t('ops.platform.ai.neverChanged', 'Never switched on: off by default.')
                )}
              </span>
            </div>
            <Button
              variant={r.enabled ? 'destructive' : 'outline'}
              size="sm"
              aria-label={
                r.enabled
                  ? t('ops.platform.ai.turnOffOf', 'Turn off {name}', { name: nameOf(r.name) })
                  : t('ops.platform.ai.turnOnOf', 'Turn on {name}', { name: nameOf(r.name) })
              }
              onPress={() => setChange({ name: r.name, on: !r.enabled })}
            >
              {r.enabled ? t('ops.platform.ai.turnOff', 'Turn off') : t('ops.platform.ai.turnOn', 'Turn on')}
            </Button>
          </li>
        ))}
      </ul>
      {change && (
        <SwitchDialog
          name={change.name}
          on={change.on}
          onClose={() => setChange(null)}
          onDone={() => {
            setChange(null);
            onChanged();
          }}
        />
      )}
    </>
  );
}

function SwitchDialog({
  name,
  on,
  onClose,
  onDone,
}: {
  name: AiSwitchName;
  on: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const invalid = useFocusInvalid();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const p = checkReason({ reason, ticket }, false);
    setProblems(p);
    if (Object.keys(p).length > 0) {
      invalid.refuse();
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await platform.setAiSwitch(name, on, reasonBody({ reason, ticket }));
      onDone();
    } catch (err) {
      setBusy(false);
      setFailure(problemWords(err));
    }
  };
  return (
    <DialogContent
      isOpen
      onOpenChange={(o) => (o || busy ? undefined : onClose())}
      isDismissable={!busy}
      role="alertdialog"
    >
      <form ref={invalid.ref} onSubmit={submit} noValidate>
        <DialogHeader>
          <DialogTitle>
            {on
              ? t('ops.platform.ai.onTitle', 'Turn on {name}?', { name: nameOf(name) })
              : t('ops.platform.ai.offTitle', 'Turn off {name}?', { name: nameOf(name) })}
          </DialogTitle>
          <DialogDescription>{effectOf(name, on)}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 pt-4">
          {failure && (
            <Result tone="problem" focusKey={failure}>
              {failure}
            </Result>
          )}
          <ReasonFields
            name={`ai-${name}`}
            reason={reason}
            ticket={ticket}
            onReason={setReason}
            onTicket={setTicket}
            problems={problems}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onPress={onClose} isDisabled={busy}>
            {t('ops.platform.cancel', 'Cancel')}
          </Button>
          <ActionButton type="submit" variant={on ? 'default' : 'destructive'} busy={busy}>
            {on ? t('ops.platform.ai.turnOn', 'Turn on') : t('ops.platform.ai.turnOff', 'Turn off')}
          </ActionButton>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
