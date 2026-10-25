import { useEffect, useState } from 'react';
import {
  CalendarDays,
  Inbox,
  LayoutDashboard,
  MessageSquare,
  Moon,
  Settings,
  Sun,
  Users,
} from 'lucide-react';
import { Dialog, Modal, ModalOverlay } from 'react-aria-components';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Icon } from '@/components/ui/icon';

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  return (
    <ModalOverlay
      isOpen={open}
      onOpenChange={onOpenChange}
      isDismissable
      className="fixed inset-0 z-50 bg-[color-mix(in_srgb,var(--color-ink)_40%,transparent)] transition-opacity duration-[var(--duration-fast)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
    >
      <Modal className="fixed start-1/2 top-[min(20vh,160px)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 transition-[opacity,transform] duration-[var(--duration-normal)] data-[entering]:scale-95 data-[entering]:opacity-0 data-[exiting]:scale-95 data-[exiting]:opacity-0">
        <Dialog
          aria-label="Command palette"
          className="overflow-hidden rounded-[var(--radius-dialog)] border border-[var(--color-line)] bg-[var(--color-surface)] shadow-[var(--shadow-elevated)] outline-none"
        >
          <Command>
            <CommandInput aria-label="Search or go to…" />
            <CommandList
              items={[]}
              renderEmptyState={() => (
                <CommandEmpty>No results found.</CommandEmpty>
              )}
            >
              <CommandGroup heading="Navigation">
                <CommandItem textValue="Today" onAction={() => onOpenChange(false)}>
                  <Icon icon={LayoutDashboard} name="LayoutDashboard" className="size-4" />
                  <span>Today</span>
                </CommandItem>
                <CommandItem textValue="Inbox" onAction={() => onOpenChange(false)}>
                  <Icon icon={Inbox} name="Inbox" className="size-4" />
                  <span>Inbox</span>
                </CommandItem>
                <CommandItem textValue="Calendar" onAction={() => onOpenChange(false)}>
                  <Icon icon={CalendarDays} name="CalendarDays" className="size-4" />
                  <span>Calendar</span>
                </CommandItem>
                <CommandItem textValue="Patients" onAction={() => onOpenChange(false)}>
                  <Icon icon={Users} name="Users" className="size-4" />
                  <span>Patients</span>
                </CommandItem>
                <CommandItem textValue="Enquiries" onAction={() => onOpenChange(false)}>
                  <Icon icon={MessageSquare} name="MessageSquare" className="size-4" />
                  <span>Enquiries</span>
                </CommandItem>
                <CommandItem textValue="Settings" onAction={() => onOpenChange(false)}>
                  <Icon icon={Settings} name="Settings" className="size-4" />
                  <span>Settings</span>
                </CommandItem>
              </CommandGroup>
              <CommandGroup heading="Actions">
                <CommandItem textValue="Toggle theme" onAction={() => {
                  const html = document.documentElement;
                  const current = html.dataset['theme'];
                  html.dataset['theme'] = current === 'dark' ? 'light' : 'dark';
                  onOpenChange(false);
                }}>
                  <Icon icon={Sun} name="Sun" className="size-4" />
                  <span>Toggle theme</span>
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
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  return { open, setOpen };
}
