// An action that runs at once on a record (M1-18c2): reopen a deal, reopen an activity. Not a form and not
// confirmed (DESIGN_SYSTEM.md, "Confirming an action"). It is useWrite without If-Match: these routes take no
// precondition header (an activity's carry `expected_version` in the body, from the caller). Returns the hook's write
// state, a message to draw under the record's header (a refusal in words, with Reload after a 412) and a ref for
// the button: after a refusal focus goes to the message, after Reload back to the button, so it never falls to the page.
import { RefreshCw } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { t } from './t';
import { useWrite, type WriteHeaders } from './write';

type Written = { id: string; version: number };

export function useRecordAction<B extends object>(opts: {
  resource: string;
  recordId: string;
  also?: readonly (readonly unknown[])[];
  /** the screen's own words for a refusal (it can use the tenant's record words); null for the default */
  messageFor?: Parameters<typeof useWrite>[0]['messageFor'];
  send: (body: B, headers: WriteHeaders) => ReturnType<Parameters<typeof useWrite<B, Written>>[0]['send']>;
}): {
  write: ReturnType<typeof useWrite<B, Written>>;
  banner: ReactNode;
  buttonRef: React.RefObject<HTMLButtonElement | null>;
} {
  const write = useWrite<B, Written>({
    resource: opts.resource,
    recordId: opts.recordId,
    precondition: 'none',
    place: () => null,
    ...(opts.also ? { also: opts.also } : {}),
    ...(opts.messageFor ? { messageFor: opts.messageFor } : {}),
    send: opts.send,
  });
  const bannerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (write.failures > 0) bannerRef.current?.focus();
  }, [write.failures]);
  const reload = async () => {
    await write.reload();
    buttonRef.current?.focus();
  };
  const banner = write.message ? (
    <FormErrorSummary
      ref={bannerRef}
      message={write.message}
      action={
        write.conflict ? (
          <Button size="sm" variant="outline" onPress={() => void reload()} isDisabled={write.reloading}>
            <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
            {t('form.reload', 'Reload')}
          </Button>
        ) : undefined
      }
    />
  ) : null;
  return { write, banner, buttonRef };
}
