import {
  AlertCircle,
  Calendar,
  ChevronRight,
  Clock,
  Inbox,
  LayoutDashboard,
  Lock,
  LogOut,
  MessageSquare,
  Search,
  Settings,
  Users,
} from 'lucide-react';

import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Separator } from '@/components/ui/separator';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

const BOOKINGS = [
  {
    id: 'BK-4401',
    time: '09:00',
    patient: 'Ahmad K.',
    initials: 'AK',
    type: 'Check-up',
    provider: 'Dr. Hana',
    status: 'arrived' as const,
    amount: 'AED 350',
  },
  {
    id: 'BK-4402',
    time: '09:30',
    patient: 'Sara M.',
    initials: 'SM',
    type: 'Cleaning',
    provider: 'Dr. Rami',
    status: 'confirmed' as const,
    amount: 'AED 200',
  },
  {
    id: 'BK-4403',
    time: '10:00',
    patient: 'Raj P.',
    initials: 'RP',
    type: 'Root canal',
    provider: 'Dr. Hana',
    status: 'in-progress' as const,
    amount: 'AED 1,200',
  },
  {
    id: 'BK-4404',
    time: '10:30',
    patient: 'Fatima A.',
    initials: 'FA',
    type: 'Consultation',
    provider: 'Dr. Lina',
    status: 'confirmed' as const,
    amount: 'AED 150',
  },
  {
    id: 'BK-4405',
    time: '11:00',
    patient: 'Omar H.',
    initials: 'OH',
    type: 'Extraction',
    provider: 'Dr. Rami',
    status: 'confirmed' as const,
    amount: 'AED 500',
  },
  {
    id: 'BK-4406',
    time: '11:30',
    patient: 'Priya S.',
    initials: 'PS',
    type: 'Whitening',
    provider: 'Dr. Hana',
    status: 'confirmed' as const,
    amount: 'AED 800',
  },
  {
    id: 'BK-4407',
    time: '14:00',
    patient: 'Ali N.',
    initials: 'AN',
    type: 'Check-up',
    provider: 'Dr. Lina',
    status: 'no-show' as const,
    amount: 'AED 350',
  },
];

const ATTENTION = [
  { id: 'ATT-1', patient: 'Raj P.', reason: 'Consent form incomplete', priority: 'warning' as const },
  { id: 'ATT-2', patient: 'Ali N.', reason: 'No-show — needs rescheduling', priority: 'danger' as const },
  { id: 'ATT-3', patient: 'Fatima A.', reason: 'Insurance pre-auth pending', priority: 'warning' as const },
];

const statusBadge: Record<
  string,
  { variant: 'default' | 'success' | 'warning' | 'danger' | 'secondary'; label: string }
> = {
  arrived: { variant: 'success', label: 'Arrived' },
  confirmed: { variant: 'default', label: 'Confirmed' },
  'in-progress': { variant: 'warning', label: 'In progress' },
  'no-show': { variant: 'danger', label: 'No-show' },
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

export function Component() {
  return (
    <div className="flex h-screen bg-[var(--color-canvas)] text-[color:var(--color-ink)]">
      <Sidebar active="today" />
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar />
        <main className="flex-1 overflow-auto p-6">
          <div className="mb-6">
            <h1 className="text-[length:var(--text-2xl)] font-semibold">Today</h1>
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              Saturday, 25 October 2026 — Marina Branch
            </p>
          </div>

          <div className="grid grid-cols-3 gap-4 mb-8">
            <StatCard label="Bookings" value="7" sub="2 arrived, 1 in progress" />
            <StatCard label="Revenue expected" value="AED 3,550" sub="vs. AED 4,200 last Saturday" />
            <StatCard label="Needs attention" value="3" sub="consent, no-show, insurance" />
          </div>

          {ATTENTION.length > 0 && (
            <section className="mb-8">
              <h2 className="text-[length:var(--text-lg)] font-semibold mb-3 flex items-center gap-2">
                <Icon
                  icon={AlertCircle}
                  name="Attention"
                  className="size-5 text-[color:var(--color-danger)]"
                />
                Needs attention
              </h2>
              <div className="space-y-2">
                {ATTENTION.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-3"
                  >
                    <Badge variant={item.priority}>
                      {item.priority === 'danger' ? 'Urgent' : 'Action needed'}
                    </Badge>
                    <span className="text-[length:var(--text-sm)] font-medium">{item.patient}</span>
                    <span className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                      {item.reason}
                    </span>
                    <Button variant="ghost" size="sm" className="ms-auto">
                      View
                    </Button>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section>
            <h2 className="text-[length:var(--text-lg)] font-semibold mb-3">Today&apos;s bookings</h2>
            <div className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Patient</TableHead>
                    <TableHead>Treatment</TableHead>
                    <TableHead>Provider</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-end">Amount</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {BOOKINGS.map((bk) => {
                    const s = statusBadge[bk.status] ?? { variant: 'secondary' as const, label: bk.status };
                    return (
                      <TableRow key={bk.id}>
                        <TableCell className="font-medium">
                          <div className="flex items-center gap-1.5">
                            <Icon
                              icon={Clock}
                              name="Time"
                              className="size-3.5 text-[color:var(--color-muted)]"
                            />
                            {bk.time}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <Avatar size="sm">
                              <AvatarFallback>{bk.initials}</AvatarFallback>
                            </Avatar>
                            {bk.patient}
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
          </section>
        </main>
      </div>
    </div>
  );
}

function StatCard({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
      <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">{label}</p>
      <p className="text-[length:var(--text-2xl)] font-semibold mt-1">{value}</p>
      <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)] mt-1">{sub}</p>
    </div>
  );
}
