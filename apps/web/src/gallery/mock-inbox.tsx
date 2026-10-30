import {
  Calendar,
  Check,
  CheckCheck,
  ChevronRight,
  Clock,
  Inbox,
  LayoutDashboard,
  Lock,
  LogOut,
  MessageSquare,
  Paperclip,
  Phone,
  Search,
  Send,
  Settings,
  Shield,
  User,
  Users,
} from 'lucide-react';

import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Separator } from '@/components/ui/separator';
import { Textarea } from '@/components/ui/textarea';

const CONVERSATIONS = [
  {
    id: 'C-101',
    patient: 'Sara M.',
    initials: 'SM',
    lastMessage: 'Thank you, I will be there at 9:30',
    time: '2 min',
    unread: false,
    category: 'booking' as const,
  },
  {
    id: 'C-102',
    patient: 'Raj P.',
    initials: 'RP',
    lastMessage: 'Is the root canal going to hurt?',
    time: '18 min',
    unread: true,
    category: 'clinical' as const,
  },
  {
    id: 'C-103',
    patient: 'Fatima A.',
    initials: 'FA',
    lastMessage: 'Can you send me the insurance form?',
    time: '45 min',
    unread: true,
    category: 'admin' as const,
  },
  {
    id: 'C-104',
    patient: 'Omar H.',
    initials: 'OH',
    lastMessage: 'I need to reschedule my extraction',
    time: '1 hr',
    unread: true,
    category: 'booking' as const,
  },
  {
    id: 'C-105',
    patient: 'Ahmad K.',
    initials: 'AK',
    lastMessage: 'See you tomorrow morning',
    time: '3 hr',
    unread: false,
    category: 'booking' as const,
  },
  {
    id: 'C-106',
    patient: 'Priya S.',
    initials: 'PS',
    lastMessage: 'What are the whitening options?',
    time: '5 hr',
    unread: false,
    category: 'enquiry' as const,
  },
];

const THREAD_MESSAGES = [
  {
    id: 'M-1',
    direction: 'in' as const,
    text: 'Hello, I have an appointment tomorrow for a root canal. I am a bit nervous about it.',
    time: '10:12 AM',
    status: 'read' as const,
  },
  {
    id: 'M-2',
    direction: 'out' as const,
    text: 'Hello Raj! No need to worry — Dr. Hana is very experienced and will ensure you are comfortable throughout the procedure. We use local anaesthesia so you will not feel any pain during the treatment.',
    time: '10:15 AM',
    status: 'delivered' as const,
  },
  {
    id: 'M-3',
    direction: 'in' as const,
    text: 'That is reassuring. How long does it usually take?',
    time: '10:18 AM',
    status: 'read' as const,
  },
  {
    id: 'M-4',
    direction: 'out' as const,
    text: 'A root canal typically takes 60–90 minutes. Dr. Hana will take an X-ray first, then proceed with the treatment. You should plan to be here for about 2 hours total including the check-in.',
    time: '10:22 AM',
    status: 'delivered' as const,
  },
  {
    id: 'M-5',
    direction: 'in' as const,
    text: 'Is the root canal going to hurt?',
    time: '10:40 AM',
    status: 'read' as const,
  },
];

const PATIENT_CONTEXT = {
  name: 'Raj P.',
  initials: 'RP',
  phone: '+971 50 XXX XXXX',
  email: 'r***@email.com',
  nextBooking: 'Tomorrow 10:00 — Root canal — Dr. Hana',
  consent: 'Treatment consent signed',
  enquiry: 'Walk-in enquiry (2026-09-15)',
  lastVisit: '2026-10-10 — Check-up',
};

const categoryLabel: Record<string, string> = {
  booking: 'Booking',
  clinical: 'Clinical',
  admin: 'Admin',
  enquiry: 'Enquiry',
};

function Sidebar({ active }: { active: string }) {
  const items = [
    { id: 'today', label: 'Today', icon: LayoutDashboard, count: 0 },
    { id: 'inbox', label: 'Inbox', icon: MessageSquare, count: 3 },
    { id: 'calendar', label: 'Calendar', icon: Calendar, count: 0 },
    { id: 'patients', label: 'Patients', icon: Users, count: 0 },
    { id: 'enquiries', label: 'Enquiries', icon: Inbox, count: 0 },
    { id: 'settings', label: 'Settings', icon: Settings, count: 0 },
  ];
  return (
    <aside className="flex w-56 shrink-0 flex-col border-e border-[var(--color-line)] bg-[var(--color-surface)]">
      <div className="p-4">
        <p className="text-[length:var(--text-sm)] font-semibold text-[color:var(--color-ink)]">
          CRM Platform
        </p>
        <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">Marina Branch</p>
      </div>
      <Separator />
      <nav className="flex-1 p-2 space-y-0.5">
        {items.map((item) => (
          <a
            key={item.id}
            href={`#${item.id}`}
            className={`flex items-center gap-2 rounded-[var(--radius-control)] px-3 py-2 text-[length:var(--text-sm)] ${
              active === item.id
                ? 'bg-[var(--color-accent)] text-[color:var(--color-canvas)]'
                : 'text-[color:var(--color-ink)] hover:bg-[var(--color-canvas)]'
            }`}
          >
            <Icon icon={item.icon} name={item.label} className="size-4" />
            <span className="flex-1">{item.label}</span>
            {item.count > 0 && (
              <Badge variant="danger" className="text-xs">
                {item.count}
              </Badge>
            )}
          </a>
        ))}
      </nav>
      <Separator />
      <div className="p-2 space-y-0.5">
        <a
          href="#lock"
          className="flex items-center gap-2 rounded-[var(--radius-control)] px-3 py-2 text-[length:var(--text-sm)] text-[color:var(--color-ink)] hover:bg-[var(--color-canvas)]"
        >
          <Icon icon={Lock} name="Lock" className="size-4" />
          Lock
        </a>
        <a
          href="#logout"
          className="flex items-center gap-2 rounded-[var(--radius-control)] px-3 py-2 text-[length:var(--text-sm)] text-[color:var(--color-ink)] hover:bg-[var(--color-canvas)]"
        >
          <Icon icon={LogOut} name="Log out" className="size-4" />
          Log out
        </a>
      </div>
    </aside>
  );
}

function TopBar() {
  return (
    <header className="flex h-12 items-center justify-between border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4">
      <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-1 text-[length:var(--text-sm)] text-[color:var(--color-muted)] w-80">
        <Icon icon={Search} name="Search" className="size-4" />
        <span>Search or go to... Ctrl K</span>
      </div>
      <div className="flex items-center gap-3">
        <span className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">Location:</span>
        <Button variant="outline" size="sm">
          Marina
          <Icon icon={ChevronRight} name="Switch" className="size-3 rotate-90" />
        </Button>
        <Avatar size="sm">
          <AvatarFallback>HA</AvatarFallback>
        </Avatar>
      </div>
    </header>
  );
}

function ConversationList() {
  return (
    <div className="flex w-80 shrink-0 flex-col border-e border-[var(--color-line)] bg-[var(--color-surface)]">
      <div className="p-3 border-b border-[var(--color-line)]">
        <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-1.5 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
          <Icon icon={Search} name="Search conversations" className="size-4" />
          <span>Search conversations...</span>
        </div>
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1) */}
      <section className="flex-1 overflow-auto" tabIndex={0} aria-label="Conversations">
        {CONVERSATIONS.map((conv) => (
          <a
            key={conv.id}
            href={`#conv-${conv.id}`}
            className={`flex items-start gap-3 px-3 py-3 border-b border-[var(--color-line)] hover:bg-[var(--color-canvas)] ${
              conv.id === 'C-102' ? 'bg-[var(--color-canvas)]' : ''
            }`}
          >
            <Avatar size="sm">
              <AvatarFallback>{conv.initials}</AvatarFallback>
            </Avatar>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between">
                <span
                  className={`text-[length:var(--text-sm)] ${conv.unread ? 'font-semibold' : 'font-medium'}`}
                >
                  {conv.patient}
                </span>
                <span className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
                  {conv.time}
                </span>
              </div>
              <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)] truncate mt-0.5">
                {conv.lastMessage}
              </p>
              <div className="flex items-center gap-2 mt-1">
                <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                  {categoryLabel[conv.category]}
                </Badge>
                {conv.unread && <span className="size-2 rounded-full bg-[var(--color-accent)]" />}
              </div>
            </div>
          </a>
        ))}
      </section>
    </div>
  );
}

function ThreadView() {
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-2">
        <div className="flex items-center gap-3">
          <Avatar size="sm">
            <AvatarFallback>RP</AvatarFallback>
          </Avatar>
          <div>
            <p className="text-[length:var(--text-sm)] font-semibold">Raj P.</p>
            <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
              WhatsApp — last seen 10:40 AM
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" aria-label="Call">
            <Icon icon={Phone} name="Call" className="size-4" />
          </Button>
          <Button variant="ghost" size="icon" aria-label="Patient profile">
            <Icon icon={User} name="Patient profile" className="size-4" />
          </Button>
        </div>
      </div>

      <section
        className="flex-1 overflow-auto p-4 space-y-3 bg-[var(--color-canvas)]"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1)
        tabIndex={0}
        aria-label="Messages"
      >
        {THREAD_MESSAGES.map((msg) => (
          <div key={msg.id} className={`flex ${msg.direction === 'out' ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[70%] rounded-[var(--radius-panel)] px-3 py-2 ${
                msg.direction === 'out'
                  ? 'bg-[var(--color-accent)] text-[color:var(--color-canvas)]'
                  : 'bg-[var(--color-surface)] border border-[var(--color-line)]'
              }`}
            >
              <p className="text-[length:var(--text-sm)]">{msg.text}</p>
              <div
                className={`flex items-center justify-end gap-1 mt-1 ${
                  msg.direction === 'out'
                    ? 'text-[color:var(--color-on-accent)]'
                    : 'text-[color:var(--color-muted)]'
                }`}
              >
                <span className="text-[length:var(--text-xs)]">{msg.time}</span>
                {msg.direction === 'out' && (
                  <Icon
                    icon={msg.status === 'delivered' ? CheckCheck : Check}
                    name={msg.status}
                    className="size-3"
                  />
                )}
              </div>
            </div>
          </div>
        ))}
      </section>

      <div className="border-t border-[var(--color-line)] bg-[var(--color-surface)] p-3">
        <div className="flex items-center gap-2 mb-2 text-[length:var(--text-xs)]">
          <Badge variant="success" className="text-[10px]">
            <Icon icon={Shield} name="Consent" className="size-3 me-0.5" />
            Consent given
          </Badge>
          <Badge variant="default" className="text-[10px]">
            <Icon icon={Clock} name="Window" className="size-3 me-0.5" />
            Window open — 18 hr left
          </Badge>
          <Badge variant="secondary" className="text-[10px]">
            Clinical
          </Badge>
        </div>
        <div className="flex items-end gap-2">
          <Button variant="ghost" size="icon" className="shrink-0" aria-label="Attach file">
            <Icon icon={Paperclip} name="Attach" className="size-4" />
          </Button>
          <Textarea aria-label="Message" className="min-h-10 max-h-32 resize-none" defaultValue="" />
          <Button size="icon" className="shrink-0" aria-label="Send message">
            <Icon icon={Send} name="Send" className="size-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}

function PatientContextPanel() {
  return (
    <aside
      className="flex w-72 shrink-0 flex-col border-s border-[var(--color-line)] bg-[var(--color-surface)] overflow-auto"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1)
      tabIndex={0}
      aria-label="Patient context"
    >
      <div className="p-4 text-center border-b border-[var(--color-line)]">
        <Avatar size="lg" className="mx-auto mb-2">
          <AvatarFallback className="text-lg">RP</AvatarFallback>
        </Avatar>
        <p className="text-[length:var(--text-sm)] font-semibold">{PATIENT_CONTEXT.name}</p>
        <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
          {PATIENT_CONTEXT.phone}
        </p>
        <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
          {PATIENT_CONTEXT.email}
        </p>
      </div>

      <div className="p-4 space-y-4">
        <div>
          <p className="text-[length:var(--text-xs)] font-semibold text-[color:var(--color-muted)] uppercase tracking-wider mb-1">
            Next booking
          </p>
          <div className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] p-2">
            <Icon icon={Calendar} name="Booking" className="size-4 text-[color:var(--color-accent)] mt-0.5" />
            <p className="text-[length:var(--text-xs)]">{PATIENT_CONTEXT.nextBooking}</p>
          </div>
        </div>

        <div>
          <p className="text-[length:var(--text-xs)] font-semibold text-[color:var(--color-muted)] uppercase tracking-wider mb-1">
            Consent
          </p>
          <div className="flex items-center gap-2">
            <Icon icon={Shield} name="Consent" className="size-4 text-[color:var(--color-success)]" />
            <span className="text-[length:var(--text-xs)]">{PATIENT_CONTEXT.consent}</span>
          </div>
        </div>

        <div>
          <p className="text-[length:var(--text-xs)] font-semibold text-[color:var(--color-muted)] uppercase tracking-wider mb-1">
            Enquiry
          </p>
          <p className="text-[length:var(--text-xs)]">{PATIENT_CONTEXT.enquiry}</p>
        </div>

        <div>
          <p className="text-[length:var(--text-xs)] font-semibold text-[color:var(--color-muted)] uppercase tracking-wider mb-1">
            Last visit
          </p>
          <p className="text-[length:var(--text-xs)]">{PATIENT_CONTEXT.lastVisit}</p>
        </div>

        <Separator />

        <div className="space-y-1">
          <Button variant="outline" size="sm" className="w-full justify-start">
            <Icon icon={User} name="Profile" className="size-4 me-2" />
            Open patient record
          </Button>
          <Button variant="outline" size="sm" className="w-full justify-start">
            <Icon icon={Calendar} name="Book" className="size-4 me-2" />
            Book appointment
          </Button>
        </div>
      </div>
    </aside>
  );
}

export function Component() {
  return (
    <div className="flex h-screen bg-[var(--color-canvas)] text-[color:var(--color-ink)]">
      <Sidebar active="inbox" />
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar />
        <div className="flex flex-1 overflow-hidden">
          <ConversationList />
          <ThreadView />
          <PatientContextPanel />
        </div>
      </div>
    </div>
  );
}
