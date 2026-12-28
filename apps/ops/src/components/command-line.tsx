// A command line to run on the operations host (M17-10): wrapped, never a scrolling box, so it reads fully by keyboard and
// screen reader, with a Copy button (Async Clipboard API). The button names what it copies; one status beside it is the
// visible confirmation and the announcement, and it clears itself after a moment. Ids only: never a name.

import { t } from '@ops/lib/t';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

let lastMessage = '';

export function CommandLine({ line, label }: { line: string; label: string }) {
  const [message, setMessage] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    let next: string;
    try {
      await navigator.clipboard.writeText(line);
      next = t('ops.command.copied', 'Copied');
    } catch {
      next = t('ops.command.copyFailed', 'Copy failed. Select the text and copy it.');
    }
    // a repeated message gets a no-break space, so a screen reader reads it again
    if (next === lastMessage) next += '\u00A0';
    lastMessage = next;
    clearTimeout(timer.current);
    setMessage(next);
    timer.current = setTimeout(() => setMessage(''), 2500);
  };

  return (
    <div className="flex flex-col gap-1">
      <pre
        dir="ltr"
        className="whitespace-pre-wrap break-words rounded-[var(--radius-control)] bg-[var(--color-canvas)] p-2 font-mono text-[length:var(--text-sm)]"
      >
        {line}
      </pre>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onPress={copy}
          aria-label={t('ops.command.copyNamed', 'Copy: {label}', { label })}
        >
          {t('ops.command.copy', 'Copy')}
        </Button>
        <span role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {message}
        </span>
      </div>
    </div>
  );
}

/** Command lines in the order they are run: a numbered list, each with its purpose and its Copy button. */
export function CommandList({ commands }: { commands: readonly { label: string; line: string }[] }) {
  return (
    <ol className="flex list-decimal flex-col gap-3 ps-5">
      {commands.map((c) => (
        <li key={c.line} className="ps-1">
          <div className="flex flex-col gap-1">
            <span>{c.label}</span>
            <CommandLine line={c.line} label={c.label} />
          </div>
        </li>
      ))}
    </ol>
  );
}

/** What the parts in angle brackets mean (the same for every command line). */
export function CommandHelp() {
  return (
    <p className="text-[var(--color-muted)]">
      {t(
        'ops.command.placeholders',
        'Replace the parts in angle brackets: <handle> is your own operator name on the operations host, <ticket> is the ticket that asked for this, like OPS-1234.',
      )}
    </p>
  );
}
