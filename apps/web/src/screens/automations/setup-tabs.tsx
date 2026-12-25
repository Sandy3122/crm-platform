// The tabs of a Setup (M16-08d): one tab per Setup in their running order, a mark (with hidden words) on a tab that has a
// mistake, and "Add Setup" after them. The tabs scroll sideways when there are many. The menu of a Setup (rename, copy, move
// earlier or later, remove) is not inside a tab: it is in the panel, so a tab holds only its name. At a limit the add button stays
// focusable and says why it does nothing.
import { AlertCircle, MoreHorizontal, Plus } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { t } from '@/records/t';
import { setupMenuWords, setupTabName, tabMistakeWords } from './words';

export interface TabInfo {
  id: string;
  title: string;
  /** the Setup has a mistake (not complete, or refused by the server) */
  mistake: boolean;
}

export function SetupTabs({
  setups,
  selected,
  onSelect,
  onAdd,
  limitMessage,
  readOnly,
  renderPanel,
}: {
  setups: readonly TabInfo[];
  selected: string;
  onSelect: (id: string) => void;
  onAdd: () => void;
  /** set when no more Setups can be added: the sentence that says so */
  limitMessage: string | null;
  readOnly: boolean;
  renderPanel: (id: string) => ReactNode;
}) {
  const hintId = useId();
  const strip = useRef<HTMLDivElement>(null);
  // the strip scrolls sideways: the selected tab (a Setup just added or copied) is brought into view, also on a phone. Only the
  // strip moves, never the page, and not at the first draw
  const first = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the selected tab moves the strip
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    requestAnimationFrame(() => {
      const tab = strip.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      const list = tab?.closest<HTMLElement>('[role="tablist"]');
      if (!tab || !list) return;
      const t = tab.getBoundingClientRect();
      const l = list.getBoundingClientRect();
      if (t.left < l.left) list.scrollLeft -= l.left - t.left;
      else if (t.right > l.right) list.scrollLeft += t.right - l.right;
    });
  }, [selected]);
  return (
    <Tabs selectedKey={selected} onSelectionChange={(key) => onSelect(String(key))}>
      <div ref={strip} className="flex flex-wrap items-center gap-2">
        <TabList
          aria-label={t('builder.tabs.label', 'Setups')}
          className="min-w-0 max-w-full flex-1 overflow-x-auto"
        >
          {setups.map((s, i) => (
            <Tab key={s.id} id={s.id} className="shrink-0">
              <span className="flex max-w-56 items-center gap-1.5">
                <span className="truncate">{setupTabName(i + 1, s.title)}</span>
                {s.mistake ? (
                  <>
                    <Icon
                      icon={AlertCircle}
                      name="AlertCircle"
                      className="size-3.5 shrink-0 text-[var(--color-danger)]"
                    />
                    <span className="sr-only">{tabMistakeWords()}</span>
                  </>
                ) : null}
              </span>
            </Tab>
          ))}
        </TabList>
        {readOnly ? null : (
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              data-add-setup=""
              aria-describedby={limitMessage ? hintId : undefined}
              onPress={() => {
                if (!limitMessage) onAdd();
              }}
              className={limitMessage ? 'opacity-60' : undefined}
            >
              <Icon icon={Plus} name="Plus" className="size-4" />
              {setupMenuWords.add()}
            </Button>
          </div>
        )}
      </div>
      {limitMessage ? (
        <p id={hintId} className="pt-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {limitMessage}
        </p>
      ) : null}
      {setups.map((s) => (
        <TabPanel key={s.id} id={s.id}>
          {renderPanel(s.id)}
        </TabPanel>
      ))}
    </Tabs>
  );
}

/** The menu of one Setup: rename, copy, move earlier, move later, remove. A button with its own name, so it is no tab. */
export function SetupMenu({
  position,
  total,
  canRemove,
  copyReason,
  onRename,
  onCopy,
  onMove,
  onRemove,
}: {
  position: number;
  total: number;
  canRemove: boolean;
  /** why a copy is not possible (a limit), or null */
  copyReason: string | null;
  onRename: () => void;
  onCopy: () => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}) {
  return (
    <DropdownMenu>
      <Button
        variant="outline"
        size="sm"
        aria-label={t('builder.menu.label', 'Actions for Setup {n}', { n: position })}
      >
        <Icon icon={MoreHorizontal} name="MoreHorizontal" className="size-4" />
      </Button>
      <DropdownMenuContent placement="bottom end">
        <DropdownMenuItem onAction={onRename}>{setupMenuWords.rename()}</DropdownMenuItem>
        <DropdownMenuItem isDisabled={copyReason !== null} onAction={onCopy}>
          {setupMenuWords.copy()}
        </DropdownMenuItem>
        <DropdownMenuItem isDisabled={position <= 1} onAction={() => onMove(-1)}>
          {setupMenuWords.moveEarlier()}
        </DropdownMenuItem>
        <DropdownMenuItem isDisabled={position >= total} onAction={() => onMove(1)}>
          {setupMenuWords.moveLater()}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive isDisabled={!canRemove} onAction={onRemove}>
          {setupMenuWords.remove()}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
