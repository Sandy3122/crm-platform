// The 24-hour window as a small chip beside the name in the thread's header (M15-IX-7): a clock and the time left ("22h",
// "45m"), or a lock and "Window closed" (the list badge's words). It comes from the window state the conversation answer already carries and counts down
// on the platform clock once a minute, with no new read. The chip says the time in short; a screen reader hears the whole
// sentence ("Reply window open, 21 h 40 min left"). The closed window keeps its banner above the messages as well.
import { Clock, Lock } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';
import { useNow } from '../calendar/clock';
import { windowChipText } from './composer-text';
import { timeLeftWords } from './words';

export function WindowChip({ open, expiresAt }: { open: boolean; expiresAt: string | null | undefined }) {
  const now = useNow();
  const left = open && expiresAt ? (Date.parse(expiresAt) - now) / 60_000 : 0;
  const full = open
    ? t('inbox.window.open', 'Reply window open, {left}', { left: timeLeftWords(left) })
    : t('inbox.window.chip.closedFull', 'Reply window closed');
  // the last hour reads as a warning; the words and the icon say the same, so colour is never the only signal
  const variant = !open ? 'secondary' : left < 60 ? 'warning' : 'success';
  return (
    <Badge
      variant={variant}
      // `window-open` is the thread's open-window marker (the closed one is the banner's)
      data-state={open ? 'window-open' : undefined}
      data-window-chip={open ? 'open' : 'closed'}
      title={full}
      className="shrink-0 gap-1 tabular-nums"
    >
      <Icon icon={open ? Clock : Lock} name={open ? 'Clock' : 'Lock'} className="size-3.5" />
      <span aria-hidden="true">{windowChipText(open, left)}</span>
      <span className="sr-only">{full}</span>
    </Badge>
  );
}
