import { Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Dialog, Modal, ModalOverlay } from 'react-aria-components';
import { useNavigate } from 'react-router';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Icon } from '@/components/ui/icon';
import { effectiveTheme, setTheme } from '@/lib/theme';
import { NAV, type NavItem } from '@/nav/config';
import { label, msg } from '@/nav/labels';

/** Every page you can open from the keyboard: each module, and the pages inside a group, from the one config. */
function destinations(items: NavItem[], base = ''): { id: string; to: string; item: NavItem }[] {
  return items.flatMap((item) => {
    const to = `${base}/${item.path}`;
    return item.children?.length ? destinations(item.children, to) : [{ id: item.id, to, item }];
  });
}

const DESTINATIONS = destinations(NAV);

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const navigate = useNavigate();
  return (
    <ModalOverlay
      isOpen={open}
      onOpenChange={onOpenChange}
      isDismissable
      className="fixed inset-0 z-50 bg-[color-mix(in_srgb,var(--color-ink)_40%,transparent)] transition-opacity duration-[var(--duration-fast)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
    >
      <Modal className="fixed inset-x-0 top-[min(20dvh,160px)] mx-auto w-[calc(100%-2rem)] max-w-lg transition-[opacity,transform] duration-[var(--duration-normal)] data-[entering]:scale-95 data-[entering]:opacity-0 data-[exiting]:scale-95 data-[exiting]:opacity-0">
        <Dialog
          aria-label={msg({ id: 'palette.title', message: 'Command palette' })}
          className="overflow-hidden rounded-[var(--radius-dialog)] border border-[var(--color-line)] bg-[var(--color-surface)] shadow-[var(--shadow-elevated)] outline-none"
        >
          <Command>
            <CommandInput aria-label={msg({ id: 'palette.search', message: 'Search or go to…' })} />
            <CommandList
              items={[]}
              renderEmptyState={() => (
                <CommandEmpty>{msg({ id: 'palette.empty', message: 'No results found.' })}</CommandEmpty>
              )}
            >
              <CommandGroup heading={msg({ id: 'palette.navigation', message: 'Navigation' })}>
                {DESTINATIONS.map(({ id, to, item }) => (
                  <CommandItem
                    key={id}
                    textValue={label(item.label)}
                    onAction={() => {
                      onOpenChange(false);
                      void navigate(to);
                    }}
                  >
                    <Icon icon={item.icon} name={item.iconName} className="size-4" />
                    <span>{label(item.label)}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
              <CommandGroup heading={msg({ id: 'palette.actions', message: 'Actions' })}>
                <CommandItem
                  textValue={msg({ id: 'palette.toggleTheme', message: 'Toggle theme' })}
                  onAction={() => {
                    setTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
                    onOpenChange(false);
                  }}
                >
                  <Icon icon={Sun} name="Sun" className="size-4" />
                  <span>{msg({ id: 'palette.toggleTheme', message: 'Toggle theme' })}</span>
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

export function useCommandPalette() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        (e.key.toLowerCase() === 'k' || (!/^[a-z]$/i.test(e.key) && e.code === 'KeyK'))
      ) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  return { open, setOpen };
}
