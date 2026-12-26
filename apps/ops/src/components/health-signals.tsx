// What is in trouble inside one business, one line per code: the count as a sentence and the age of the oldest. Used in the
// System health table and in the section on a business's page. Counts and ages only (the server sends nothing else).

import type { HealthEntry } from '@ops/api/health';
import { ageWord, healthSentence } from '@ops/lib/health-words';
import { t } from '@ops/lib/t';

/** "oldest 3 hours ago" (or "3 hours ago" under an Oldest heading), the age isolated from the sentence's direction. */
export function OldestAge({ seconds, bare = false }: { seconds: number | null; bare?: boolean }) {
  if (seconds === null) return null;
  // the sentence is translated whole; the age goes in as its own <bdi>
  const words = bare
    ? t('ops.health.ago', '{age} ago', { age: '\u0000' })
    : t('ops.health.oldest', 'oldest {age} ago', { age: '\u0000' });
  const [before, after] = words.split('\u0000');
  return (
    <span className="text-[var(--color-muted)]">
      {before}
      <bdi>{ageWord(seconds)}</bdi>
      {after}
    </span>
  );
}

export function HealthSignals({ signals }: { signals: readonly HealthEntry[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {signals.map((s) => (
        <li key={s.code} className="flex flex-wrap items-baseline gap-x-2">
          <span>{healthSentence(s.code, s.count)}</span>
          {s.oldestSeconds !== null ? (
            <span className="text-[length:var(--text-sm)]">
              <OldestAge seconds={s.oldestSeconds} />
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
