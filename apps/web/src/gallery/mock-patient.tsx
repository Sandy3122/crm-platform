import {
  Calendar,
  ChevronRight,
  Clock,
  Inbox,
  LayoutDashboard,
  Lock,
  LogOut,
  Mail,
  MessageSquare,
  Phone,
  Settings,
  Shield,
  Users,
} from 'lucide-react';

import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Separator } from '@/components/ui/separator';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';

const PATIENT = {
  name: 'Raj Patel',
  initials: 'RP',
  id: 'PT-10042',
  phone: '+971 50 XXX XXXX',
  email: 'r***@email.com',
  dob: '12 Mar 1988',
  gender: 'Male',
  uniteId: 'UNT-88421',
  insurance: 'AXA Gulf — Gold',
  registeredDate: '15 Sep 2026',
  lastVisit: '10 Oct 2026',
};

const KEY_FACTS = [
  { label: 'Allergies', value: 'Penicillin', variant: 'danger' as const },
  { label: 'Medical notes', value: 'Hypertension — controlled', variant: 'warning' as const },
  { label: 'Balance', value: 'AED 0.00', variant: 'default' as const },
  { label: 'Loyalty', value: '3 visits', variant: 'secondary' as const },
];

const BOOKINGS = [
  {
    id: 'BK-4403',
    date: '26 Oct 2026',
    time: '10:00',
    type: 'Root canal',
    provider: 'Dr. Hana',
    status: 'confirmed' as const,
    amount: 'AED 1,200',
  },
  {
    id: 'BK-4320',
    date: '10 Oct 2026',
    time: '09:30',
    type: 'Check-up',
    provider: 'Dr. Hana',
    status: 'completed' as const,
    amount: 'AED 350',
  },
  {
    id: 'BK-4215',
    date: '15 Sep 2026',
    time: '11:00',
    type: 'Consultation',
    provider: 'Dr. Lina',
    status: 'completed' as const,
    amount: 'AED 150',
  },
];

const ENQUIRIES = [
  { id: 'ENQ-2201', date: '15 Sep 2026', source: 'Walk-in', status: 'converted' as const, assignee: 'Huda' },
];

const CONSENT_RECORDS = [
  {
    id: 'CON-301',
    type: 'Treatment consent',
    signed: '15 Sep 2026',
    expiry: '15 Sep 2027',
    status: 'active' as const,
  },
  {
    id: 'CON-302',
    type: 'WhatsApp messaging',
    signed: '15 Sep 2026',
    expiry: '—',
    status: 'active' as const,
  },
];

const TIMELINE = [
  { id: 'TL-1', date: '25 Oct 2026', time: '10:40', text: 'WhatsApp message received', actor: 'System' },
  {
    id: 'TL-2',
    date: '10 Oct 2026',
    time: '10:15',
    text: 'Check-up completed — no issues found',
    actor: 'Dr. Hana',
  },
  {
    id: 'TL-3',
    date: '10 Oct 2026',
    time: '09:30',
    text: 'Patient arrived for check-up',
    actor: 'Front desk',
  },
  { id: 'TL-4', date: '15 Sep 2026', time: '11:45', text: 'Treatment consent signed', actor: 'Raj P.' },
  { id: 'TL-5', date: '15 Sep 2026', time: '11:30', text: 'WhatsApp consent given', actor: 'Raj P.' },
  {
    id: 'TL-6',
    date: '15 Sep 2026',
    time: '11:00',
    text: 'Initial consultation with Dr. Lina',
    actor: 'Dr. Lina',
  },
  {
    id: 'TL-7',
    date: '15 Sep 2026',
    time: '10:30',
    text: 'Patient registered from walk-in enquiry',
    actor: 'Front desk',
  },
];

const bookingStatusBadge: Record<string, { variant: 'default' | 'success' | 'secondary'; label: string }> = {
  confirmed: { variant: 'default', label: 'Confirmed' },
  completed: { variant: 'success', label: 'Completed' },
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
      <div className="flex items-center gap-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
        <a href="#patients" className="hover:text-[color:var(--color-ink)]">
          Patients
        </a>
        <Icon icon={ChevronRight} name="breadcrumb" className="size-3" />
        <span className="text-[color:var(--color-ink)] font-medium">{PATIENT.name}</span>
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

function PatientHeader() {
  return (
    <div className="flex items-start justify-between mb-6">
      <div className="flex items-start gap-4">
        <Avatar size="lg">
          <AvatarFallback className="text-lg">{PATIENT.initials}</AvatarFallback>
        </Avatar>
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-[length:var(--text-2xl)] font-semibold">{PATIENT.name}</h1>
            <Badge variant="secondary">{PATIENT.id}</Badge>
          </div>
          <div className="flex items-center gap-4 mt-1 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            <span className="flex items-center gap-1">
              <Icon icon={Phone} name="Phone" className="size-3.5" />
              {PATIENT.phone}
            </span>
            <span className="flex items-center gap-1">
              <Icon icon={Mail} name="Email" className="size-3.5" />
              {PATIENT.email}
            </span>
          </div>
          <div className="flex items-center gap-4 mt-1 text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
            <span>DOB: {PATIENT.dob}</span>
            <span>{PATIENT.gender}</span>
            <span>Unite: {PATIENT.uniteId}</span>
            <span>Insurance: {PATIENT.insurance}</span>
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm">
          <Icon icon={MessageSquare} name="Message" className="size-4 me-1" />
          Message
        </Button>
        <Button size="sm">
          <Icon icon={Calendar} name="Book" className="size-4 me-1" />
          Book appointment
        </Button>
      </div>
    </div>
  );
}

function KeyFacts() {
  return (
    <div className="grid grid-cols-4 gap-3 mb-6">
      {KEY_FACTS.map((fact) => (
        <div
          key={fact.label}
          className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-3"
        >
          <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">{fact.label}</p>
          <div className="mt-1">
            <Badge variant={fact.variant}>{fact.value}</Badge>
          </div>
        </div>
      ))}
    </div>
  );
}

function BookingsTab() {
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] overflow-hidden">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
            <TableHead>Time</TableHead>
            <TableHead>Treatment</TableHead>
            <TableHead>Provider</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-end">Amount</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {BOOKINGS.map((bk) => {
            const s = bookingStatusBadge[bk.status] ?? { variant: 'secondary' as const, label: bk.status };
            return (
              <TableRow key={bk.id}>
                <TableCell className="font-medium">{bk.date}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1.5">
                    <Icon icon={Clock} name="Time" className="size-3.5 text-[color:var(--color-muted)]" />
                    {bk.time}
                  </div>
                </TableCell>
                <TableCell>{bk.type}</TableCell>
                <TableCell>{bk.provider}</TableCell>
                <TableCell>
                  <Badge variant={s.variant}>{s.label}</Badge>
                </TableCell>
                <TableCell className="text-end">{bk.amount}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function EnquiriesTab() {
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] overflow-hidden">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>ID</TableHead>
            <TableHead>Date</TableHead>
            <TableHead>Source</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Assignee</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {ENQUIRIES.map((enq) => (
            <TableRow key={enq.id}>
              <TableCell className="font-medium">{enq.id}</TableCell>
              <TableCell>{enq.date}</TableCell>
              <TableCell>{enq.source}</TableCell>
              <TableCell>
                <Badge variant="success">Converted</Badge>
              </TableCell>
              <TableCell>{enq.assignee}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function ConsentTab() {
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] overflow-hidden">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Type</TableHead>
            <TableHead>Signed</TableHead>
            <TableHead>Expiry</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {CONSENT_RECORDS.map((con) => (
            <TableRow key={con.id}>
              <TableCell className="font-medium">
                <div className="flex items-center gap-2">
                  <Icon icon={Shield} name="Consent" className="size-4 text-[color:var(--color-success)]" />
                  {con.type}
                </div>
              </TableCell>
              <TableCell>{con.signed}</TableCell>
              <TableCell>{con.expiry}</TableCell>
              <TableCell>
                <Badge variant="success">Active</Badge>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function TimelineSection() {
  return (
    <div className="space-y-0">
      {TIMELINE.map((event, index) => (
        <div key={event.id} className="flex gap-3">
          <div className="flex flex-col items-center">
            <div className="size-2 rounded-full bg-[var(--color-accent)] mt-2" />
            {index < TIMELINE.length - 1 && <div className="w-px flex-1 bg-[var(--color-line)]" />}
          </div>
          <div className="pb-4">
            <p className="text-[length:var(--text-sm)]">{event.text}</p>
            <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
              {event.date} at {event.time} — {event.actor}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}

export function Component() {
  return (
    <div className="flex h-screen bg-[var(--color-canvas)] text-[color:var(--color-ink)]">
      <Sidebar active="patients" />
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar />
        <main className="flex-1 overflow-auto p-6">
          <PatientHeader />
          <KeyFacts />

          <div className="flex gap-6">
            <div className="flex-1">
              <Tabs>
                <TabList aria-label="Patient sections">
                  <Tab id="bookings">Bookings</Tab>
                  <Tab id="enquiries">Enquiries</Tab>
                  <Tab id="consent">Consent</Tab>
                </TabList>
                <TabPanel id="bookings" className="mt-3">
                  <BookingsTab />
                </TabPanel>
                <TabPanel id="enquiries" className="mt-3">
                  <EnquiriesTab />
                </TabPanel>
                <TabPanel id="consent" className="mt-3">
                  <ConsentTab />
                </TabPanel>
              </Tabs>
            </div>

            <div className="w-72 shrink-0">
              <h2 className="text-[length:var(--text-sm)] font-semibold mb-3 flex items-center gap-2">
                <Icon icon={Clock} name="Timeline" className="size-4" />
                Timeline
              </h2>
              <TimelineSection />
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
