import { getLocalTimeZone, today } from '@internationalized/date';
import {
  Bold,
  Calendar as CalendarIcon,
  Copy,
  Edit,
  Inbox,
  Italic,
  Plus,
  Search,
  Settings,
  Trash2,
  User,
} from 'lucide-react';
import { useState } from 'react';

import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
  Breadcrumbs,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import { Checkbox } from '@/components/ui/checkbox';
import { ComboBox, ComboBoxItem } from '@/components/ui/combobox';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command';
import { DatePicker, DateRangePicker } from '@/components/ui/date-picker';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import {
  EmptyState,
  EmptyStateAction,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Kbd } from '@/components/ui/kbd';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { Select, SelectItem } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { Toaster, toast } from '@/components/ui/toast';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';

type Density = 'comfortable' | 'compact';
type Dir = 'ltr' | 'rtl';

function ThemeToggle({ theme, onToggle }: { theme: 'light' | 'dark'; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="px-3 py-1 text-[length:var(--text-sm)] rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[color:var(--color-ink)]"
    >
      {theme === 'light' ? 'Dark' : 'Light'}
    </button>
  );
}

function GallerySection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4">
      <h2 className="text-[length:var(--text-xl)] font-semibold text-[color:var(--color-ink)] border-b border-[var(--color-line)] pb-2">
        {title}
      </h2>
      <div className="space-y-6">{children}</div>
    </section>
  );
}

function GalleryItem({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-muted)]">{label}</h3>
      <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
        {children}
      </div>
    </div>
  );
}

export function Component() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [density, setDensity] = useState<Density>('comfortable');
  const [dir, setDir] = useState<Dir>('ltr');

  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    document.documentElement.setAttribute('data-theme', next);
  };

  const toggleDensity = () => {
    setDensity((d) => (d === 'comfortable' ? 'compact' : 'comfortable'));
  };

  const toggleDir = () => {
    const next = dir === 'ltr' ? 'rtl' : 'ltr';
    setDir(next);
    document.documentElement.dir = next;
  };

  return (
    <div
      className={`min-h-dvh bg-[var(--color-canvas)] text-[color:var(--color-ink)] ${density === 'compact' ? 'density-compact' : 'density-comfortable'}`}
      dir={dir}
    >
      <Toaster />
      <header className="sticky top-0 z-50 border-b border-[var(--color-line)] bg-[color-mix(in_srgb,var(--color-surface)_85%,transparent)] px-6 py-3 backdrop-blur-xl">
        <div className="flex items-center justify-between">
          <h1 className="text-[length:var(--text-2xl)] font-semibold tracking-tight">Component Gallery</h1>
          <div className="flex items-center gap-2">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            <button
              type="button"
              onClick={toggleDensity}
              className="px-3 py-1.5 text-[length:var(--text-sm)] font-medium rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[color:var(--color-ink)] shadow-[var(--shadow-button)] transition-controls duration-[var(--duration-fast)] hover:bg-[var(--color-canvas)] active:scale-[0.98]"
            >
              {density === 'comfortable' ? 'Compact' : 'Comfortable'}
            </button>
            <button
              type="button"
              onClick={toggleDir}
              className="px-3 py-1.5 text-[length:var(--text-sm)] font-medium rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[color:var(--color-ink)] shadow-[var(--shadow-button)] transition-controls duration-[var(--duration-fast)] hover:bg-[var(--color-canvas)] active:scale-[0.98]"
            >
              {dir === 'ltr' ? 'RTL' : 'LTR'}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-6 py-8 space-y-12">
        <ButtonGallery />
        <InputGallery />
        <TextareaGallery />
        <SelectGallery />
        <ComboboxGallery />
        <CheckboxGallery />
        <RadioGroupGallery />
        <SwitchGallery />
        <SegmentedGallery />
        <LabelFieldGallery />
        <DialogGallery />
        <SheetGallery />
        <PopoverGallery />
        <DropdownMenuGallery />
        <TooltipGallery />
        <TabsGallery />
        <BreadcrumbGallery />
        <SeparatorGallery />
        <TableGallery />
        <BadgeGallery />
        <AvatarGallery />
        <SkeletonGallery />
        <SpinnerGallery />
        <EmptyStateGallery />
        <KbdGallery />
        <ToastGallery />
        <CommandGallery />
        <CalendarGallery />
        <ScrollAreaGallery />
      </main>
    </div>
  );
}

function ButtonGallery() {
  return (
    <GallerySection title="Button">
      <GalleryItem label="Variants">
        <div className="flex flex-wrap items-center gap-3">
          <Button>Default</Button>
          <Button variant="destructive">Destructive</Button>
          <Button variant="outline">Outline</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="link">Link</Button>
        </div>
      </GalleryItem>
      <GalleryItem label="Sizes">
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm">Small</Button>
          <Button size="default">Default</Button>
          <Button size="lg">Large</Button>
          <Button size="icon" aria-label="Add">
            <Icon icon={Plus} name="Plus" className="size-4" />
          </Button>
        </div>
      </GalleryItem>
      <GalleryItem label="States">
        <div className="flex flex-wrap items-center gap-3">
          <Button isDisabled>Disabled</Button>
          <Button variant="outline" isDisabled>
            Disabled Outline
          </Button>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function InputGallery() {
  return (
    <GallerySection title="Input">
      <GalleryItem label="States">
        <div className="flex flex-col gap-3 max-w-sm">
          <Input placeholder="Default input" />
          <Input placeholder="Disabled" disabled />
          <Input type="password" placeholder="Password" />
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function TextareaGallery() {
  return (
    <GallerySection title="Textarea">
      <GalleryItem label="Default">
        <div className="max-w-sm">
          <Textarea placeholder="Type a message..." />
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function SelectGallery() {
  return (
    <GallerySection title="Select">
      <GalleryItem label="Default">
        <div className="max-w-xs">
          <Select placeholder="Choose a fruit">
            <SelectItem id="apple">Apple</SelectItem>
            <SelectItem id="banana">Banana</SelectItem>
            <SelectItem id="cherry">Cherry</SelectItem>
            <SelectItem id="date">Date</SelectItem>
          </Select>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function ComboboxGallery() {
  return (
    <GallerySection title="Combobox">
      <GalleryItem label="Default">
        <div className="max-w-xs">
          <ComboBox placeholder="Search cities...">
            <ComboBoxItem id="london">London</ComboBoxItem>
            <ComboBoxItem id="paris">Paris</ComboBoxItem>
            <ComboBoxItem id="dubai">Dubai</ComboBoxItem>
            <ComboBoxItem id="tokyo">Tokyo</ComboBoxItem>
            <ComboBoxItem id="mumbai">Mumbai</ComboBoxItem>
          </ComboBox>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function CheckboxGallery() {
  return (
    <GallerySection title="Checkbox">
      <GalleryItem label="States">
        <div className="flex flex-col gap-3">
          <Checkbox>Unchecked</Checkbox>
          <Checkbox defaultSelected>Checked</Checkbox>
          <Checkbox isIndeterminate>Indeterminate</Checkbox>
          <Checkbox isDisabled>Disabled</Checkbox>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function RadioGroupGallery() {
  return (
    <GallerySection title="Radio Group">
      <GalleryItem label="Default">
        <RadioGroup defaultValue="comfortable">
          <Radio value="compact">Compact</Radio>
          <Radio value="comfortable">Comfortable</Radio>
          <Radio value="spacious">Spacious</Radio>
        </RadioGroup>
      </GalleryItem>
    </GallerySection>
  );
}

function SwitchGallery() {
  return (
    <GallerySection title="Switch">
      <GalleryItem label="States">
        <div className="flex flex-col gap-3">
          <Switch>Notifications</Switch>
          <Switch defaultSelected>Dark mode</Switch>
          <Switch isDisabled>Disabled</Switch>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function SegmentedGallery() {
  return (
    <GallerySection title="Segmented control">
      <GalleryItem label="One choice of a few (Day | Week)">
        <SegmentedControl aria-label="View" defaultSelectedKeys={['day']}>
          <SegmentedItem id="day">Day</SegmentedItem>
          <SegmentedItem id="week">Week</SegmentedItem>
        </SegmentedControl>
      </GalleryItem>
      <GalleryItem label="Three choices">
        <SegmentedControl aria-label="Range" defaultSelectedKeys={['month']}>
          <SegmentedItem id="week">Week</SegmentedItem>
          <SegmentedItem id="month">Month</SegmentedItem>
          <SegmentedItem id="year">Year</SegmentedItem>
        </SegmentedControl>
      </GalleryItem>
    </GallerySection>
  );
}

function LabelFieldGallery() {
  return (
    <GallerySection title="Label / Field">
      <GalleryItem label="Field layout">
        <div className="flex flex-col gap-4 max-w-sm">
          <Field label="Email address" description="We will never share your email.">
            <Input type="email" placeholder="you@example.com" />
          </Field>
          <Field label="Username" isInvalid errorMessage="Username is already taken.">
            <Input placeholder="johndoe" />
          </Field>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function DialogGallery() {
  return (
    <GallerySection title="Dialog">
      <GalleryItem label="Default">
        <DialogTrigger>
          <Button>Open Dialog</Button>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Confirm action</DialogTitle>
              <DialogDescription>
                Are you sure you want to continue? This action cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" slot="close">
                Cancel
              </Button>
              <Button slot="close">Confirm</Button>
            </DialogFooter>
          </DialogContent>
        </DialogTrigger>
      </GalleryItem>
    </GallerySection>
  );
}

function SheetGallery() {
  return (
    <GallerySection title="Sheet">
      <GalleryItem label="Sides">
        <div className="flex flex-wrap gap-3">
          <Sheet>
            <SheetTrigger>
              <Button variant="outline">Start</Button>
            </SheetTrigger>
            <SheetContent side="start">
              <SheetHeader>
                <SheetTitle>Navigation</SheetTitle>
                <SheetDescription>Side panel from the start edge.</SheetDescription>
              </SheetHeader>
              <SheetFooter>
                <Button variant="outline" slot="close">
                  Close
                </Button>
              </SheetFooter>
            </SheetContent>
          </Sheet>
          <Sheet>
            <SheetTrigger>
              <Button variant="outline">End</Button>
            </SheetTrigger>
            <SheetContent side="end">
              <SheetHeader>
                <SheetTitle>Details</SheetTitle>
                <SheetDescription>Side panel from the end edge.</SheetDescription>
              </SheetHeader>
              <SheetFooter>
                <Button variant="outline" slot="close">
                  Close
                </Button>
              </SheetFooter>
            </SheetContent>
          </Sheet>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function PopoverGallery() {
  return (
    <GallerySection title="Popover">
      <GalleryItem label="Default">
        <PopoverTrigger>
          <Button variant="outline">Open popover</Button>
          <Popover>
            <div className="p-4 space-y-2">
              <p className="text-sm font-medium text-[color:var(--color-ink)]">Dimensions</p>
              <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                Set the dimensions for the layer.
              </p>
            </div>
          </Popover>
        </PopoverTrigger>
      </GalleryItem>
    </GallerySection>
  );
}

function DropdownMenuGallery() {
  return (
    <GallerySection title="Dropdown Menu">
      <GalleryItem label="Default">
        <DropdownMenu>
          <Button variant="outline">Actions</Button>
          <DropdownMenuContent>
            <DropdownMenuLabel>Account</DropdownMenuLabel>
            <DropdownMenuItem id="profile">
              <Icon icon={User} name="User" className="size-4" />
              Profile
            </DropdownMenuItem>
            <DropdownMenuItem id="settings">
              <Icon icon={Settings} name="Settings" className="size-4" />
              Settings
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem id="delete" destructive>
              <Icon icon={Trash2} name="Trash" className="size-4" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </GalleryItem>
    </GallerySection>
  );
}

function TooltipGallery() {
  return (
    <GallerySection title="Tooltip">
      <GalleryItem label="Default">
        <div className="flex gap-4">
          <TooltipTrigger>
            <Button variant="outline" size="icon" aria-label="Bold">
              <Icon icon={Bold} name="Bold" className="size-4" />
            </Button>
            <Tooltip>Bold</Tooltip>
          </TooltipTrigger>
          <TooltipTrigger>
            <Button variant="outline" size="icon" aria-label="Italic">
              <Icon icon={Italic} name="Italic" className="size-4" />
            </Button>
            <Tooltip>Italic</Tooltip>
          </TooltipTrigger>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function TabsGallery() {
  return (
    <GallerySection title="Tabs">
      <GalleryItem label="Default">
        <Tabs>
          <TabList aria-label="Demo tabs">
            <Tab id="account">Account</Tab>
            <Tab id="password">Password</Tab>
            <Tab id="notifications">Notifications</Tab>
          </TabList>
          <TabPanel id="account">
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)] p-4">
              Manage your account settings.
            </p>
          </TabPanel>
          <TabPanel id="password">
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)] p-4">
              Change your password here.
            </p>
          </TabPanel>
          <TabPanel id="notifications">
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)] p-4">
              Configure notification preferences.
            </p>
          </TabPanel>
        </Tabs>
      </GalleryItem>
    </GallerySection>
  );
}

function BreadcrumbGallery() {
  return (
    <GallerySection title="Breadcrumb">
      <GalleryItem label="Default">
        <Breadcrumbs>
          <BreadcrumbItem>
            <BreadcrumbLink href="#">Home</BreadcrumbLink>
            <BreadcrumbSeparator />
          </BreadcrumbItem>
          <BreadcrumbItem>
            <BreadcrumbLink href="#">Patients</BreadcrumbLink>
            <BreadcrumbSeparator />
          </BreadcrumbItem>
          <BreadcrumbItem>
            <BreadcrumbPage>Record</BreadcrumbPage>
          </BreadcrumbItem>
        </Breadcrumbs>
      </GalleryItem>
    </GallerySection>
  );
}

function SeparatorGallery() {
  return (
    <GallerySection title="Separator">
      <GalleryItem label="Horizontal and Vertical">
        <div className="space-y-4">
          <div>
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">Above</p>
            <Separator className="my-2" />
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">Below</p>
          </div>
          <div className="flex items-center gap-4 h-6">
            <span className="text-[length:var(--text-sm)]">Start</span>
            <Separator orientation="vertical" />
            <span className="text-[length:var(--text-sm)]">End</span>
          </div>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function TableGallery() {
  return (
    <GallerySection title="Table">
      <GalleryItem label="Default">
        <Table>
          <TableCaption>Recent appointments</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead>ID</TableHead>
              <TableHead>Patient</TableHead>
              <TableHead>Date</TableHead>
              <TableHead className="text-end">Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>APT-001</TableCell>
              <TableCell>Ahmad K.</TableCell>
              <TableCell>2025-06-15</TableCell>
              <TableCell className="text-end">AED 350</TableCell>
            </TableRow>
            <TableRow>
              <TableCell>APT-002</TableCell>
              <TableCell>Sara M.</TableCell>
              <TableCell>2025-06-16</TableCell>
              <TableCell className="text-end">AED 500</TableCell>
            </TableRow>
            <TableRow>
              <TableCell>APT-003</TableCell>
              <TableCell>Raj P.</TableCell>
              <TableCell>2025-06-17</TableCell>
              <TableCell className="text-end">AED 250</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </GalleryItem>
    </GallerySection>
  );
}

function BadgeGallery() {
  return (
    <GallerySection title="Badge">
      <GalleryItem label="Variants">
        <div className="flex flex-wrap items-center gap-3">
          <Badge>Default</Badge>
          <Badge variant="secondary">Secondary</Badge>
          <Badge variant="outline">Outline</Badge>
          <Badge variant="success">Success</Badge>
          <Badge variant="warning">Warning</Badge>
          <Badge variant="danger">Danger</Badge>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function AvatarGallery() {
  return (
    <GallerySection title="Avatar">
      <GalleryItem label="Sizes and fallback">
        <div className="flex items-center gap-4">
          <Avatar size="sm">
            <AvatarFallback>SM</AvatarFallback>
          </Avatar>
          <Avatar>
            <AvatarImage src="" alt="Demo user" />
            <AvatarFallback>JD</AvatarFallback>
          </Avatar>
          <Avatar size="lg">
            <AvatarFallback>LG</AvatarFallback>
          </Avatar>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function SkeletonGallery() {
  return (
    <GallerySection title="Skeleton">
      <GalleryItem label="Shapes">
        <div className="flex items-center gap-4">
          <Skeleton className="h-12 w-12 rounded-[var(--radius-full)]" />
          <div className="space-y-2">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-32" />
          </div>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function SpinnerGallery() {
  return (
    <GallerySection title="Spinner">
      <GalleryItem label="Sizes">
        <div className="flex items-center gap-6">
          <Spinner size="sm" />
          <Spinner />
          <Spinner size="lg" />
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function EmptyStateGallery() {
  return (
    <GallerySection title="Empty State">
      <GalleryItem label="Default">
        <EmptyState>
          <EmptyStateIcon>
            <Icon icon={Inbox} name="Inbox" className="size-10 text-[color:var(--color-muted)]" />
          </EmptyStateIcon>
          <EmptyStateTitle>No results</EmptyStateTitle>
          <EmptyStateDescription>
            There are no items matching your search. Try adjusting your filters.
          </EmptyStateDescription>
          <EmptyStateAction>
            <Button variant="outline" size="sm">
              Clear filters
            </Button>
          </EmptyStateAction>
        </EmptyState>
      </GalleryItem>
    </GallerySection>
  );
}

function KbdGallery() {
  return (
    <GallerySection title="Kbd">
      <GalleryItem label="Shortcuts">
        <div className="flex flex-wrap items-center gap-4">
          <span className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
            Save: <Kbd>Ctrl</Kbd> + <Kbd>S</Kbd>
          </span>
          <span className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
            Search: <Kbd>Ctrl</Kbd> + <Kbd>K</Kbd>
          </span>
          <span className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
            Undo: <Kbd>Ctrl</Kbd> + <Kbd>Z</Kbd>
          </span>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function ToastGallery() {
  return (
    <GallerySection title="Toast">
      <GalleryItem label="Variants">
        <div className="flex flex-wrap gap-3">
          <Button variant="outline" onPress={() => toast('Default toast notification')}>
            Default
          </Button>
          <Button variant="outline" onPress={() => toast.success('Record saved successfully')}>
            Success
          </Button>
          <Button variant="outline" onPress={() => toast.error('Failed to save record')}>
            Error
          </Button>
          <Button variant="outline" onPress={() => toast.info('New appointment request pending')}>
            Info
          </Button>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function CommandGallery() {
  return (
    <GallerySection title="Command">
      <GalleryItem label="Default">
        <div className="max-w-md">
          <Command>
            <CommandInput aria-label="Command search" />
            <CommandList>
              <CommandEmpty>No results found.</CommandEmpty>
              <CommandGroup heading="Suggestions">
                <CommandItem id="calendar" textValue="Calendar">
                  <Icon icon={CalendarIcon} name="Calendar" className="size-4" />
                  <span>Calendar</span>
                </CommandItem>
                <CommandItem id="search" textValue="Search">
                  <Icon icon={Search} name="Search" className="size-4" />
                  <span>Search</span>
                  <CommandShortcut>
                    <Kbd>Ctrl</Kbd> <Kbd>K</Kbd>
                  </CommandShortcut>
                </CommandItem>
                <CommandItem id="settings" textValue="Settings">
                  <Icon icon={Settings} name="Settings" className="size-4" />
                  <span>Settings</span>
                </CommandItem>
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup heading="Actions">
                <CommandItem id="copy" textValue="Copy">
                  <Icon icon={Copy} name="Copy" className="size-4" />
                  <span>Copy</span>
                </CommandItem>
                <CommandItem id="edit" textValue="Edit">
                  <Icon icon={Edit} name="Edit" className="size-4" />
                  <span>Edit</span>
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

function CalendarGallery() {
  return (
    <GallerySection title="Calendar / Date Picker">
      <GalleryItem label="Calendar">
        <Calendar defaultValue={today(getLocalTimeZone())} />
      </GalleryItem>
      <GalleryItem label="Date Picker">
        <div className="max-w-xs">
          <DatePicker aria-label="Appointment date" />
        </div>
      </GalleryItem>
      <GalleryItem label="Date Range Picker">
        <div className="max-w-sm">
          <DateRangePicker aria-label="Date range" />
        </div>
      </GalleryItem>
    </GallerySection>
  );
}

const scrollItems = Array.from({ length: 20 }, (_, i) => `Item ${i + 1}`);

function ScrollAreaGallery() {
  return (
    <GallerySection title="Scroll Area">
      <GalleryItem label="Default">
        <ScrollArea className="h-48 w-full rounded-[var(--radius-panel)] border border-[var(--color-line)] p-4">
          <div className="space-y-4">
            {scrollItems.map((item) => (
              <p key={item} className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
                {item} — Scrollable content area with custom scrollbar styling.
              </p>
            ))}
          </div>
        </ScrollArea>
      </GalleryItem>
    </GallerySection>
  );
}
