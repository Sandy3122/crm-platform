// The authenticator prompt (step-up, PADR-102 point 5). Opened by the fetch client when an action is refused 403
// `step_up_required`; a good code here lets the client repeat that action once. One dialog for the whole console.

import { OpsError } from '@ops/api/client';
import { auth } from '@ops/api/ops';
import { CodeField, isSixDigits } from '@ops/components/code-field';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { stepUp } from '@ops/session/step-up';
import { type FormEvent, useRef, useState, useSyncExternalStore } from 'react';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';

export function StepUpDialog() {
  const open = useSyncExternalStore(stepUp.subscribe, stepUp.isOpen);
  return open ? <StepUpForm /> : null;
}

function StepUpForm() {
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const close = () => {
    if (!busy) stepUp.settle(false);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!isSixDigits(code)) {
      setFieldError(t('ops.stepUp.codeRequired', 'Enter the 6-digit code from your authenticator app.'));
      input.current?.focus();
      return;
    }
    setFieldError(undefined);
    setFailure(null);
    setBusy(true);
    try {
      await auth.stepUp(code);
      stepUp.settle(true);
    } catch (err) {
      setBusy(false);
      setCode('');
      const words = problemWords(err);
      if (err instanceof OpsError && err.code === 'totp_invalid') setFieldError(words);
      else setFailure(words);
      input.current?.focus();
    }
  };

  return (
    <DialogContent isOpen onOpenChange={(o) => (o ? undefined : close())} isDismissable={!busy}>
      <form onSubmit={submit} noValidate>
        <DialogHeader>
          <DialogTitle>{t('ops.stepUp.title', 'Confirm it is you')}</DialogTitle>
          <DialogDescription>
            {t(
              'ops.stepUp.description',
              'This action needs a fresh code from your authenticator app. A code you enter now covers the next 10 minutes.',
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 pt-4">
          <FormErrorSummary message={failure} />
          <CodeField
            name="step-up-code"
            label={t('ops.stepUp.label', 'Authenticator code')}
            value={code}
            onChange={(v) => {
              setCode(v);
              setFieldError(undefined);
            }}
            error={fieldError}
            inputRef={input}
            autoFocus
          />
        </div>
        <DialogFooter>
          <Button variant="ghost" onPress={close} isDisabled={busy}>
            {t('ops.stepUp.cancel', 'Cancel')}
          </Button>
          <Button type="submit" isDisabled={busy}>
            {busy ? <Spinner size="sm" tone="current" decorative /> : null}
            {t('ops.stepUp.submit', 'Confirm')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
