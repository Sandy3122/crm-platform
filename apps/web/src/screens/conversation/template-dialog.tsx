// "Send a template" (M4-09): a dialog over the thread, a lazy chunk. The templates are read when it opens (never with the
// thread), only the ones the API says may be sent are listed, each with its category. The API gives no variable names, so
// the pick is sent with `body_values: {}` (a recorded limitation: a template with variables is refused by the provider).
// A refusal stays in the dialog as words, so another template can be picked.
import { useState } from 'react';
import { ApiError, problemMessage } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { ErrorState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { t } from '@/records/t';
import { useTemplates } from './data';
import { languageName, refusalWords, templateTitle } from './words';

type Body = { template_name: string; language: string; body_values: Record<string, string> };

const keyOf = (name: string, language: string) => `${name}\u0000${language}`;

export default function TemplateDialog({
  id,
  reason,
  optedOut,
  detached = false,
  send,
  onClose,
}: {
  id: string;
  /** why the dialog opened by itself (the window closed), or null when the person pressed the button */
  reason: string | null;
  optedOut: boolean;
  /** the thread has no person any more: a refusal of a closed thread is then said in the detached words */
  detached?: boolean;
  send: (body: Body) => Promise<{ error: unknown; skipped: boolean }>;
  onClose: () => void;
}) {
  const templates = useTemplates(id, true);
  const [picked, setPicked] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const rows = templates.data ?? [];

  const submit = async () => {
    const chosen = rows.find((r) => keyOf(r.name, r.language) === picked);
    if (!chosen || pending) return;
    setMessage(null);
    setPending(true);
    try {
      const out = await send({ template_name: chosen.name, language: chosen.language, body_values: {} });
      if (out.skipped) return;
      if (out.error) {
        setMessage(refusalWords(out.error, { detached }));
        return;
      }
      toast(t('inbox.template.queued', 'Template queued to send'));
      onClose();
    } finally {
      setPending(false);
    }
  };

  return (
    <DialogContent
      isOpen
      isDismissable={false}
      isKeyboardDismissDisabled={pending}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('inbox.template.title', 'Send a template')}</DialogTitle>
        <DialogDescription>
          {t(
            'inbox.template.description',
            'Only approved templates that can be sent on this conversation are listed.',
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pt-4">
        {reason ? (
          <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
            {reason}
          </p>
        ) : null}
        <FormErrorSummary message={message} />
        {templates.isPending ? (
          <div aria-hidden="true" className="flex flex-col gap-2">
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-6 w-1/2" />
          </div>
        ) : templates.isError ? (
          <ErrorState
            title={t('inbox.template.error', 'Templates could not be loaded.')}
            description={templates.error instanceof ApiError ? problemMessage(templates.error) : undefined}
            onRetry={() => void templates.refetch()}
          />
        ) : rows.length === 0 ? (
          <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t('inbox.template.none', 'No templates can be sent on this conversation.')}
          </p>
        ) : (
          <RadioGroup
            aria-label={t('inbox.template.group', 'Templates')}
            value={picked ?? ''}
            onChange={(v) => {
              setPicked(v);
              setMessage(null);
            }}
          >
            {rows.map((r) => {
              const marketing = r.category === 'marketing';
              const blocked = marketing && optedOut;
              return (
                <Radio
                  key={keyOf(r.name, r.language)}
                  value={keyOf(r.name, r.language)}
                  isDisabled={blocked}
                  className="rounded-[var(--radius-control)] border border-[var(--color-line)] p-2"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="break-words font-medium">{templateTitle(r.name)}</span>
                    <span className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                      {[
                        languageName(r.language),
                        marketing
                          ? t('inbox.template.marketing', 'Marketing')
                          : t('inbox.template.transactional', 'Transactional'),
                        blocked ? t('inbox.template.blocked', 'Not available: opted out of marketing') : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </Radio>
              );
            })}
          </RadioGroup>
        )}
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={pending}>
          {t('form.cancel', 'Cancel')}
        </Button>
        <Button isDisabled={picked === null || pending} onPress={() => void submit()}>
          {pending ? <Spinner decorative size="sm" tone="current" /> : null}
          {t('inbox.template.send', 'Send template')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
