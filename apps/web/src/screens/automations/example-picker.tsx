// "New automation" (M16-08d B6): a dialog on the list page, its own lazy chunk. It offers "Start empty" first (a name and what starts
// it; the draft holds one wait, `emptyDefinition`, because the server takes no draft without a step) and then the examples. The server gives the examples as whole
// definitions with the rows that are still empty (`needs`); the words are here, by the example's code. A copy is made as a draft
// (POST /v1/workflows), so it is off until it is published, and the builder opens on it. The four first examples need nothing;
// "Answer a new lead" sends the business's own message, so the dialog asks for its template and language first and puts them
// into the step before the copy is made. Nothing typed here is kept: the name and the choices live in this dialog.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, unwrap } from '@/api/client';
import { ApiError, problemMessage } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { SelectField } from '@/records/form-fields';
import { RecordProblem } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { TemplateFields } from '../settings/template-fields';
import { LIST_PATH, ROOT, useCatalogue, useKeyedSend } from './data';
import { emptyDefinition } from './model';
import { triggerWord } from './run-words';

const NAME_MAX = 120;
const BLANK = '__empty';
const DEFAULT_START = 'inquiry.created';
const CARD =
  'items-start gap-3 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3 outline-none data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-[color:var(--color-focus)] data-[selected]:border-[var(--color-accent)]';
const MUTED = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const startName = (k: string): string => (k === BLANK ? '' : exampleWords(k).title);

interface Example {
  key: string;
  entity_type: string;
  trigger_event: string;
  definition: Record<string, unknown>;
  needs: { setup_id: string; row_id: string; field: string }[];
}

/** The words of an example, by its code. A code this list does not know is still listed, by its code, never hidden. */
export function exampleWords(key: string): { title: string; about: string } {
  const lead = lower(entityLabel('inquiry', 'one'));
  const Lead = entityLabel('inquiry', 'one');
  const task = lower(entityLabel('task', 'one'));
  switch (key) {
    case 'google_lead':
      return {
        title: t('example.google.title', '{Lead} from Google', { Lead }),
        about: t(
          'example.google.about',
          'When a new {lead} comes from Google ads, a call {task} is made, due within an hour.',
          { lead, task },
        ),
      };
    case 'facebook_lead':
      return {
        title: t('example.facebook.title', '{Lead} from Facebook', { Lead }),
        about: t(
          'example.facebook.about',
          'When a new {lead} comes from Facebook or Instagram ads, a call {task} is made, due within an hour.',
          { lead, task },
        ),
      };
    case 'lead_without_source':
      return {
        title: t('example.nosource.title', '{Lead} without a source', { Lead }),
        about: t(
          'example.nosource.about',
          'When a new {lead} has no known source, a follow-up {task} to find it out is made, due within a day.',
          { lead, task },
        ),
      };
    case 'repeated_lead':
      return {
        title: t('example.repeated.title', 'Repeated {lead}', { lead }),
        about: t('example.repeated.about', 'When the same {contact} asks again, staff are told.', {
          contact: lower(entityLabel('contact', 'one')),
        }),
      };
    case 'answer_new_lead':
      return {
        title: t('example.answer.title', 'Answer a new {lead}', { lead }),
        about: t(
          'example.answer.about',
          'Answers a new {lead} with your own WhatsApp message within a day of the request. Needs a utility template.',
          { lead },
        ),
      };
    default:
      return { title: key.replace(/_/g, ' '), about: '' };
  }
}

/** The definition with the template and language the person picked put into the step that waits for them. */
export function fillNeeds(example: Example, picked: { template: string; language: string }): unknown {
  const copy = structuredClone(example.definition) as {
    setups?: { id: string; steps: { id: string; params?: Record<string, unknown> }[] }[];
  };
  for (const n of example.needs) {
    const step = copy.setups?.find((s) => s.id === n.setup_id)?.steps.find((s) => s.id === n.row_id);
    if (step && (n.field === 'template' || n.field === 'language'))
      step.params = { ...(step.params ?? {}), [n.field]: picked[n.field] };
  }
  return copy;
}

const asksTemplate = (e: Example): boolean => e.needs.some((n) => n.field === 'template');

export default function ExamplePicker({ onClose }: { onClose: () => void }) {
  const list = useQuery({
    queryKey: [ROOT, 'examples'],
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/workflow-examples', { params: { query: { entity_type: 'inquiry' } } }),
        )
      ).examples as Example[],
  });
  const heading = useId();
  const nameBox = useRef<HTMLDivElement>(null);
  const templateBox = useRef<HTMLDivElement>(null);
  // a refusal puts the focus on what has to change, after the message has been drawn
  const focusIn = (box: React.RefObject<HTMLDivElement | null>) =>
    requestAnimationFrame(() => {
      const target = box.current?.querySelector<HTMLElement>('input, button');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'center' });
    });
  const [key, setKey] = useState<string>(BLANK);
  const [start, setStart] = useState(DEFAULT_START);
  const catalogue = useCatalogue();
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [picked, setPicked] = useState({ template: '', language: '' });
  const [message, setMessage] = useState<string | null>(null);
  const send = useKeyedSend();
  const pending = send.pending;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const chosen = list.data?.find((e) => e.key === key) ?? null;
  const blank = key === BLANK;
  const needsTemplate = chosen !== null && asksTemplate(chosen);
  const lead = lower(entityLabel('inquiry', 'one'));

  const choose = (next: string) => {
    setKey(next);
    setMessage(null);
    setNameError(null);
    // the name starts as the example's own, and is changed only while the person has not typed one
    setName((current) => (current === '' || current === startName(key) ? startName(next) : current));
  };

  const create = async () => {
    if ((!chosen && !blank) || pending) return;
    const trimmed = name.trim();
    if (trimmed === '') {
      setNameError(t('example.name.required', 'Give the automation a name.'));
      focusIn(nameBox);
      return;
    }
    if (chosen && needsTemplate && (picked.template === '' || picked.language === '')) {
      setMessage(t('example.template.required', 'Pick the template this message uses first.'));
      focusIn(templateBox);
      return;
    }
    setMessage(null);
    setNameError(null);
    const body = {
      name: trimmed,
      trigger_event: chosen ? chosen.trigger_event : start,
      definition: (chosen
        ? needsTemplate
          ? fillNeeds(chosen, picked)
          : chosen.definition
        : emptyDefinition()) as never,
      allow_chained: false,
    };
    // one key for one body: a press that is repeated after an answer that never came makes the same copy once
    const sent = await send.send(body, async (key) =>
      unwrap(await api().POST('/v1/workflows', { params: { header: { 'Idempotency-Key': key } }, body })),
    );
    if (!sent) return;
    if (sent.ok) {
      void queryClient.invalidateQueries({ queryKey: [ROOT, 'list'] });
      toast(t('example.created', 'Draft made. It is off until you publish it.'));
      onClose();
      void navigate(`${LIST_PATH}?workflow=${sent.value.id}`);
      return;
    }
    const error = sent.error;
    if (error instanceof ApiError && error.fieldErrors.some((f) => f.field === 'name')) {
      setNameError(
        error.fieldErrors.some((f) => f.code === 'name_reserved')
          ? t('example.name.reserved', 'This name is kept for the platform. Choose another.')
          : t('example.name.taken', 'An automation already has this name. Choose another.'),
      );
      focusIn(nameBox);
    } else
      setMessage(
        error instanceof ApiError
          ? problemMessage(error)
          : t(
              'form.offline',
              'We could not reach the server. Check your connection and press the button again.',
            ),
      );
  };

  return (
    <DialogContent
      isOpen
      isDismissable={false}
      isKeyboardDismissDisabled={pending}
      onOpenChange={(open) => !open && !pending && onClose()}
    >
      <DialogHeader>
        <DialogTitle>{t('example.title', 'New automation')}</DialogTitle>
        <DialogDescription>
          {t('example.description', 'It is made as a draft and stays off until you publish it.')}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-6 pt-4">
        <FormErrorSummary message={message} />
        <div ref={nameBox}>
          <Field
            label={t('example.name', 'Name of the new automation')}
            value={name}
            onChange={(v) => {
              setName(v);
              setNameError(null);
            }}
            isInvalid={nameError !== null}
            errorMessage={nameError ?? ''}
            maxLength={NAME_MAX}
          >
            <Input />
          </Field>
        </div>
        <h3 id={heading} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {t('example.list', 'How to start')}
        </h3>
        <RadioGroup aria-labelledby={heading} value={key} onChange={choose} className="flex flex-col gap-2">
          <Radio value={BLANK} className={CARD}>
            <span className="flex flex-col gap-0.5">
              <span className="font-medium text-[var(--color-ink)]">{t('example.blank', 'Start empty')}</span>
              <span className={MUTED}>
                {t('example.blank.about', 'Name it, choose what starts it, then add the steps.')}
              </span>
            </span>
          </Radio>
          {(list.data ?? []).map((e) => {
            const words = exampleWords(e.key);
            return (
              <Radio key={e.key} value={e.key} className={CARD}>
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium text-[var(--color-ink)]">{words.title}</span>
                  {words.about ? <span className={MUTED}>{words.about}</span> : null}
                </span>
              </Radio>
            );
          })}
        </RadioGroup>
        {blank ? (
          <SelectField
            name="start"
            label={t('example.start', 'What starts it')}
            value={start}
            isDisabled={catalogue.status !== 'success'}
            options={(catalogue.data?.triggers ?? [{ event_type: start }]).map((x) => ({
              id: x.event_type,
              label: triggerWord(x.event_type),
            }))}
            onChange={setStart}
          />
        ) : null}
        {needsTemplate ? (
          <div ref={templateBox}>
            <TemplateFields
              category="transactional"
              about={lead}
              template={picked.template}
              language={picked.language}
              onChange={setPicked}
            />
          </div>
        ) : null}
        {list.status === 'pending' ? (
          <div aria-hidden="true" className="flex flex-col gap-2">
            {['a', 'b'].map((k) => (
              <Skeleton key={k} className="h-12 w-full" />
            ))}
          </div>
        ) : list.status === 'error' ? (
          <RecordProblem error={list.error} onRetry={() => void list.refetch()} />
        ) : null}
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={pending}>
          {t('form.cancel', 'Cancel')}
        </Button>
        <Button isDisabled={pending} onPress={() => void create()}>
          {pending ? <Spinner decorative size="sm" tone="current" /> : null}
          {t('example.create', 'Make a draft')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
