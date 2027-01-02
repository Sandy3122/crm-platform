// Small pieces of the Lead log (M15-L5): the result badge (a word and an icon, never colour alone) and the source cell.
import {
  Ban,
  CircleCheck,
  CircleX,
  Clock,
  Eraser,
  Globe,
  Link2,
  Loader,
  Megaphone,
  MessageCircle,
  MousePointerClick,
  Server,
  Trash2,
  Webhook,
} from 'lucide-react';
import type { ComponentType } from 'react';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import type { LogResult } from './lead-log-rules';
import { isolate, resultName, resultShort, sourceKindName, withHttpWords } from './lead-log-words';

type Variant = NonNullable<BadgeProps['variant']>;
type Glyph = ComponentType<{ className?: string }>;

/** The word of a badge is in the ink colour (contrast); the icon keeps the colour of its kind. */
const TONE: Record<Variant, string> = {
  default: 'text-[var(--color-accent)]',
  secondary: 'text-[var(--color-muted)]',
  outline: 'text-[var(--color-ink)]',
  success: 'text-[var(--color-success)]',
  warning: 'text-[var(--color-warning)]',
  danger: 'text-[var(--color-danger)]',
};

const RESULT: Record<LogResult, { variant: Variant; icon: Glyph; name: string }> = {
  lead_made: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  lead_linked: { variant: 'success', icon: Link2, name: 'Link2' },
  processing: { variant: 'secondary', icon: Loader, name: 'Loader' },
  waiting: { variant: 'warning', icon: Clock, name: 'Clock' },
  failed: { variant: 'danger', icon: CircleX, name: 'CircleX' },
  refused: { variant: 'danger', icon: Ban, name: 'Ban' },
  spam: { variant: 'secondary', icon: Trash2, name: 'Trash2' },
  erased: { variant: 'secondary', icon: Eraser, name: 'Eraser' },
  dismissed: { variant: 'secondary', icon: Ban, name: 'Ban' },
  no_lead: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
};

/** The result in words with its icon; `http` adds the status we answered the sender ("· 202"). */
export function ResultBadge({
  result,
  http,
  short = false,
}: {
  result: LogResult;
  http?: number | null;
  /** the short word (the list's status pill); the full one is its accessible name */
  short?: boolean;
}) {
  const b = RESULT[result] ?? RESULT.processing;
  return (
    <Badge
      variant={b.variant}
      data-log-result={result}
      className="gap-1 whitespace-nowrap text-[var(--color-ink)]"
    >
      <Icon icon={b.icon} name={b.name} className={`size-3.5 ${TONE[b.variant]}`} />
      {short ? (
        <>
          <span aria-hidden="true">{resultShort(result)}</span>
          <span className="sr-only">{resultName(result)}</span>
        </>
      ) : (
        resultName(result)
      )}
      {http ? <span className="tabular-nums text-[var(--color-muted)]">{withHttpWords(http)}</span> : null}
    </Badge>
  );
}

const SOURCE_ICON: Record<string, { icon: Glyph; name: string }> = {
  website_form: { icon: Globe, name: 'Globe' },
  server_form: { icon: Server, name: 'Server' },
  incoming_webhook: { icon: Webhook, name: 'Webhook' },
  meta_lead_ad: { icon: Megaphone, name: 'Megaphone' },
  whatsapp: { icon: MessageCircle, name: 'MessageCircle' },
  website_tracking: { icon: MousePointerClick, name: 'MousePointerClick' },
};

/** The kind of source with its icon, and the name the business gave it under it. */
export function SourceCell({ source }: { source: { kind: string; name: string | null } }) {
  const g = SOURCE_ICON[source.kind] ?? SOURCE_ICON.website_form;
  return (
    <div className="flex items-start gap-2">
      <Icon
        icon={g?.icon ?? Globe}
        name={g?.name ?? 'Globe'}
        className="mt-0.5 size-4 shrink-0 text-[var(--color-muted)]"
      />
      <div className="min-w-0">
        <span className="font-medium text-[var(--color-ink)]">{sourceKindName(source.kind)}</span>
        {source.name ? (
          <span className="block break-words text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {isolate(source.name)}
          </span>
        ) : null}
      </div>
    </div>
  );
}
