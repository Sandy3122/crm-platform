// What is in trouble inside one business, one line per code: the count as a sentence and its age said as its source counts it. Used in the
// System health table and in the section on a business's page. Counts and ages only (the server sends nothing else).

import type { HealthCode, HealthEntry } from '@ops/api/health';
import { ageSentence, ageWord, healthSentence } from '@ops/lib/health-words';

/** "oldest 3 hours ago", "last heard 2 days ago"...: the sentence translated whole, the age in its own <bdi>. */
export function AgeOf({ code, seconds }: { code: HealthCode; seconds: number | null }) {
  if (seconds === null) return null;
  const [before, after] = ageSentence(code).split('{age}');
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
              <AgeOf code={s.code} seconds={s.oldestSeconds} />
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
