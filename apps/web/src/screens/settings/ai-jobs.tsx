// Settings > AI assistant > Jobs (M15-IX group C, PADR-110 point 3). For each job (chat summary, reply draft, writing help, automatic
// reply): the provider, the model (read from the provider with the saved key: GET /v1/ai/keys/{provider}/models) and an on/off switch.
// A model the provider does not list is still saved; the warnings of the answer say what will not work yet and never stop the save.
import { useId, useState } from 'react';
import { ApiError } from '@/api/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select, SelectItem } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { t } from '@/records/t';
import { HEADING, PANEL, QUIET } from '../ads/parts';
import { aiCode, aiCodeWords } from '../conversation/ai-words';
import {
  type AiJob,
  type AiSetup,
  JOBS,
  type JobName,
  PROVIDERS,
  type Provider,
  saveJob,
  useAiModels,
} from './ai-data';
import { useAiRun } from './ai-run';
import { Warnings } from './ai-warnings';
import { jobName, providerName } from './ai-words';

const ERROR = 'text-[length:var(--text-sm)] text-[color:var(--color-danger)]';

/** The provider and the model of one job (the model list is read from the provider with the saved key). Shared by the job cards and the automatic reply. */
export function ProviderModel({
  setup,
  provider,
  model,
  busy,
  onProvider,
  onModel,
}: {
  setup: AiSetup;
  provider: Provider | null;
  model: string;
  busy: boolean;
  onProvider: (p: Provider) => void;
  onModel: (m: string) => void;
}) {
  const hasKey = provider !== null && setup.providers.some((p) => p.provider === provider && p.key !== null);
  const models = useAiModels(provider, hasKey);
  const listed = models.data ?? [];
  // the saved model is always offered, so a model the list does not name (or cannot be read) is not lost
  const options =
    model !== '' && !listed.some((m) => m.id === model) ? [{ id: model, name: null }, ...listed] : listed;
  const why =
    provider === null
      ? t('ai.job.pickProvider', 'Choose a provider first.')
      : !hasKey
        ? t('ai.job.noKey', 'Save a key for this provider above to choose from its models.')
        : models.isPending
          ? t('ai.job.loadingModels', 'Loading the models…')
          : models.isError
            ? models.error instanceof ApiError && aiCode(models.error) !== null
              ? aiCodeWords(aiCode(models.error) as string)
              : t('ai.job.modelsError', 'The models could not be loaded. Try again in a moment.')
            : null;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Select
        label={t('ai.job.provider', 'Provider')}
        selectedKey={provider}
        isDisabled={busy}
        placeholder={t('ai.job.choose', 'Choose')}
        onSelectionChange={(key) => onProvider(String(key) as Provider)}
      >
        {PROVIDERS.map((p) => (
          <SelectItem key={p} id={p} textValue={providerName(p)}>
            {providerName(p)}
          </SelectItem>
        ))}
      </Select>
      <Select
        label={t('ai.job.model', 'Model')}
        selectedKey={model === '' ? null : model}
        isDisabled={busy || provider === null || (options.length === 0 && model === '')}
        placeholder={t('ai.job.choose', 'Choose')}
        description={why ?? undefined}
        onSelectionChange={(key) => onModel(String(key))}
      >
        {options.map((m) => (
          <SelectItem key={m.id} id={m.id} textValue={m.name ?? m.id}>
            <span dir="ltr">{m.name ?? m.id}</span>
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

function JobCard({ job, setup }: { job: AiJob; setup: AiSetup }) {
  const [provider, setProvider] = useState<Provider | null>(job.provider);
  const [model, setModel] = useState(job.model ?? '');
  const [enabled, setEnabled] = useState(job.enabled);
  const [fresh, setFresh] = useState<string[] | null>(null);
  const { busy, message, run } = useAiRun();
  const headingId = useId();
  const words = jobName(job.job);
  const dirty = provider !== job.provider || model !== (job.model ?? '') || enabled !== job.enabled;
  const ready = provider !== null && model !== '';
  const warnings = fresh ?? job.warnings;
  const save = async () => {
    if (!provider || model === '' || busy) return;
    const done = await run(() => saveJob(job.job, { provider, model, enabled }));
    if (!done) return;
    setFresh(done.data?.warnings ?? []);
    toast(t('ai.job.saved', 'Saved.'));
  };
  const touch = () => setFresh(null);
  return (
    <li
      aria-labelledby={headingId}
      data-job={job.job}
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className={HEADING}>
          {words.title}
        </h3>
        <Badge variant={job.enabled ? 'success' : 'secondary'}>
          {job.enabled ? t('ai.job.on', 'On') : t('ai.job.off', 'Off')}
        </Badge>
      </div>
      <p className={QUIET}>{words.help}</p>
      <ProviderModel
        setup={setup}
        provider={provider}
        model={model}
        busy={busy}
        onProvider={(next) => {
          touch();
          if (next !== provider) setModel('');
          setProvider(next);
        }}
        onModel={(m) => {
          touch();
          setModel(m);
        }}
      />
      <Switch
        isSelected={enabled}
        isDisabled={busy}
        onChange={(on) => {
          touch();
          setEnabled(on);
        }}
      >
        {t('ai.job.switch', 'Use this AI help')}
      </Switch>
      <Warnings codes={warnings} />
      {message ? (
        <p role="alert" className={ERROR}>
          {message}
        </p>
      ) : null}
      <div>
        <Button
          size="sm"
          isDisabled={busy || !dirty || !ready}
          aria-label={t('ai.job.saveOf', 'Save {job}', { job: words.title })}
          onPress={() => void save()}
        >
          {t('ai.job.save', 'Save')}
        </Button>
      </div>
    </li>
  );
}

export function JobsPanel({ setup }: { setup: AiSetup }) {
  // the automatic reply has its own section (its provider and model sit with its rules): one place, one state
  const rows = JOBS.filter((j) => j !== 'auto_reply').flatMap(
    (j: JobName) => setup.jobs.find((x) => x.job === j) ?? [],
  );
  return (
    <section aria-labelledby="ai-jobs-h" className={`${PANEL} flex flex-col gap-3`} data-part="jobs">
      <div>
        <h2 id="ai-jobs-h" className={HEADING}>
          {t('ai.jobs.title', 'What the AI does')}
        </h2>
        <p className={QUIET}>
          {t(
            'ai.jobs.help',
            'Choose a provider and a model for each job, then switch it on. The automatic reply has its own section below. Nothing is sent to a customer unless it is on.',
          )}
        </p>
      </div>
      <ul className="grid gap-3 lg:grid-cols-2">
        {rows.map((j) => (
          <JobCard key={j.job} job={j} setup={setup} />
        ))}
      </ul>
    </section>
  );
}
