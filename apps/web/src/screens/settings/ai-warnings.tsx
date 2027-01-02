// The "Things to check" list of Settings > AI assistant (M15-IX group C): what does not work yet, with an icon and a visible heading so
// colour is never the only signal. A warning never blocks a save (owner, 2026-12-23).
import { AlertTriangle } from 'lucide-react';
import { useId } from 'react';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';
import { warningWords } from './ai-words';

export function Warnings({ codes }: { codes: readonly string[] }) {
  const id = useId();
  if (codes.length === 0) return null;
  return (
    <section aria-labelledby={id} data-part="warnings" className="flex flex-col gap-1">
      <p
        id={id}
        className="flex items-center gap-2 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]"
      >
        <Icon
          icon={AlertTriangle}
          name="AlertTriangle"
          className="size-4 text-[color:var(--color-warning)]"
        />
        {t('ai.warnings', 'Things to check')}
      </p>
      <ul className="ms-6 flex list-disc flex-col gap-1 text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
        {codes.map((w) => (
          <li key={w}>{warningWords(w)}</li>
        ))}
      </ul>
    </section>
  );
}
