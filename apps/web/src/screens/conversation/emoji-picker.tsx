// The emoji picker of the composer (M15-IX-7), a lazy chunk loaded the first time the emoji button is pressed. A search
// box (focused on opening) and a grid of the common emoji by group; Tab moves into the grid, the arrow keys move through it,
// Enter or a click puts the emoji in the message. Escape closes the picker (with text in the search box it clears it first).
// What is typed in the search box stays in this component's state: never in an address, a query key or storage.
import { useMemo, useState } from 'react';
import { Header, ListBox, ListBoxItem, ListBoxSection, useFilter } from 'react-aria-components';
import { CommandEmpty, CommandInput } from '@/components/ui/command';
import { t } from '@/records/t';
import { EMOJI, type Emoji, type EmojiGroup, GROUPS } from './emoji-data';

const groupWord = (group: EmojiGroup | 'found'): string => {
  switch (group) {
    case 'smileys':
      return t('inbox.emoji.group.smileys', 'Smileys');
    case 'gestures':
      return t('inbox.emoji.group.gestures', 'Hands and gestures');
    case 'symbols':
      return t('inbox.emoji.group.symbols', 'Hearts and symbols');
    case 'objects':
      return t('inbox.emoji.group.objects', 'Objects and events');
    case 'nature':
      return t('inbox.emoji.group.nature', 'Nature and food');
    default:
      return t('inbox.emoji.group.found', 'Results');
  }
};

const ALL: Emoji[] = GROUPS.flatMap((g) => EMOJI[g]);

export default function EmojiPicker({ onPick }: { onPick: (emoji: string) => void }) {
  const [query, setQuery] = useState('');
  const { contains } = useFilter({ sensitivity: 'base' });
  const term = query.trim();
  const sections = useMemo(
    () =>
      term === ''
        ? GROUPS.map((g) => ({ id: g as EmojiGroup | 'found', items: EMOJI[g] }))
        : [
            {
              id: 'found' as const,
              items: ALL.filter((e) => e.char === term || contains(e.words, term)),
            },
          ].filter((s) => s.items.length > 0),
    [term, contains],
  );
  const label = t('inbox.emoji', 'Emoji');
  return (
    <div className="flex flex-col">
      <CommandInput
        aria-label={t('inbox.emoji.search', 'Search emoji')}
        placeholder={t('inbox.emoji.search', 'Search emoji')}
        value={query}
        onChange={setQuery}
      />
      <ListBox
        aria-label={label}
        layout="grid"
        items={sections}
        onAction={(key) => onPick(String(key))}
        renderEmptyState={() => (
          <CommandEmpty>{t('inbox.emoji.none', 'No emoji match your search.')}</CommandEmpty>
        )}
        className="max-h-64 overflow-y-auto p-1 outline-none"
      >
        {(section) => (
          <ListBoxSection id={section.id} className="grid grid-cols-8 gap-0.5 pb-1">
            <Header className="col-span-full px-1 py-1 text-[length:var(--text-xs)] font-medium text-[color:var(--color-muted)]">
              {groupWord(section.id)}
            </Header>
            {section.items.map((e) => (
              // the name is the character itself: a screen reader says the emoji's own name in the person's language
              <ListBoxItem
                key={e.char}
                id={e.char}
                textValue={e.words}
                className="flex size-8 cursor-default items-center justify-center rounded-[var(--radius-control)] text-[length:var(--text-lg)] outline-none data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)] data-[focused]:bg-[var(--color-canvas)] data-[hovered]:bg-[var(--color-canvas)]"
              >
                {e.char}
              </ListBoxItem>
            ))}
          </ListBoxSection>
        )}
      </ListBox>
    </div>
  );
}
