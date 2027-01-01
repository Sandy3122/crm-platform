// Settings > AI assistant (M15-IX group C, PADR-110; needs `ai.assistant.manage`). The business's own AI: a key for each provider
// it uses, a model and a switch for each job, the business's master switch and the automatic reply. The read is GET /v1/ai/settings.
// Its designed states: loading, refused (no permission), "not available yet" (the server is on an older schema: calm words, not an
// error), failed, and the page with the warnings the server sent (a warning says what does not work yet, it never blocks a save).
import { ApiError } from '@/api/errors';
import { LoadingState } from '@/components/patterns/states';
import { t } from '@/records/t';
import { AdsProblem, PANEL } from '../ads/parts';
import { aiNotYetWords } from '../conversation/ai-words';
import { AutoReplyPanel, BusinessSwitch } from './ai-auto-reply';
import { useAiSetup } from './ai-data';
import { JobsPanel } from './ai-jobs';
import { ProvidersPanel } from './ai-keys';
import { warningWords } from './ai-words';
import { SettingsPage } from './frame';

export function Component() {
  const setup = useAiSetup();
  return (
    <SettingsPage
      title={t('ai.title', 'AI assistant')}
      description={t(
        'ai.description',
        'Use your own AI accounts to summarise chats, suggest replies, help staff write and, if you choose, answer customers by itself.',
      )}
    >
      {setup.status === 'pending' ? (
        <LoadingState variant="card" rows={3} />
      ) : setup.status === 'error' ? (
        setup.error instanceof ApiError && setup.error.status === 503 ? (
          <p role="status" className={PANEL}>
            {aiNotYetWords()}
          </p>
        ) : (
          <AdsProblem
            error={setup.error}
            resource={t('ai.resource', 'the AI assistant settings')}
            onRetry={() => void setup.refetch()}
          />
        )
      ) : (
        <div className="flex flex-col gap-4">
          {setup.data.warnings.length > 0 ? (
            <section
              aria-label={t('ai.warnings', 'Things to check')}
              className={`${PANEL} flex flex-col gap-1`}
              data-part="warnings"
            >
              <ul className="flex flex-col gap-1">
                {setup.data.warnings.map((w) => (
                  <li key={w} className="text-[length:var(--text-sm)] text-[color:var(--color-warning)]">
                    {warningWords(w)}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <BusinessSwitch settings={setup.data.settings} />
          <ProvidersPanel setup={setup.data} />
          <JobsPanel setup={setup.data} />
          <AutoReplyPanel settings={setup.data.settings} />
        </div>
      )}
    </SettingsPage>
  );
}
