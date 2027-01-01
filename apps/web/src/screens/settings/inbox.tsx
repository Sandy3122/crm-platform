// Settings > Inbox > Inbox setup (M15-IX group A, owner 2027-01-01): the message preview switch, each person's availability,
// automatic sharing per Location, the teams and their people, and the business's chat tags. API: GET /v1/inbox/settings,
// /v1/inbox/availability, /v1/teams, /v1/conversation-tags (a person who may use the inbox may read them) and their writes
// (`inbox.manage`; a person's own availability needs only the inbox). The browser has no list of a person's rights: every
// control is drawn and a refusal (403) is said in words where it happened.
// People are listed by their sign-in address: availability carries it for a staff caller; a team's member picker reads
// GET /v1/members (needs `members.manage`), and without it a team shows how many people it has and says who may change it.
// A team is deleted through the one Delete dialog (PADR-107): an automatic-sharing rule that names it blocks the delete.
// Quick replies (group B, schema 115): the canned texts the message box offers with "/"; per Location or for all of them
// (`inbox.manage` changes them; a quick reply is deleted through the same Delete dialog). Below schema 115 the section says
// "not available yet" in calm words, never an error.
import { useQueryClient } from '@tanstack/react-query';
import { Pencil, Trash2 } from 'lucide-react';
import { type FormEvent, type RefObject, useId, useRef, useState } from 'react';
import { api } from '@/api/client';
import { ApiError, apiErrorFrom } from '@/api/errors';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { NAME_ONLY, Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { DeleteDialog } from '@/records/delete-dialog';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import { HEADING, PANEL, QUIET, SectionProblem } from '../ads/parts';
import { useMembers, useMyMembership } from '../conversation/data';
import {
  createChatTag,
  createTeam,
  INBOX_ROOT,
  renameTeam,
  setAvailable,
  setPreview,
  setSharing,
  type Team,
  teamMember,
  updateChatTag,
  useAvailability,
  useChatTags,
  useInboxSettings,
  useTeams,
} from '../conversation/inbox-data';
import {
  createQuickReply,
  notReady,
  type QuickReply,
  updateQuickReply,
  useQuickReplies,
} from '../conversation/notes-data';
import { cleanShortcut, SHORTCUT_OK } from '../conversation/notes-rules';
import { notYetWords, refusalWords } from '../conversation/words';
import { SettingsPage } from './frame';

type Result = { response: Response; error?: unknown };
const ERROR = 'text-[length:var(--text-sm)] text-[color:var(--color-danger)]';

/** One write at a time per section; a refusal is kept for the section to show; the inbox reads are read again after it. */
function useRun(words: (error: unknown) => string = refusalWords) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const run = async (call: () => Promise<Result>, done?: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setMessage(null);
    try {
      const result = await call();
      if (!result.response.ok) {
        setMessage(words(await apiErrorFrom(result.response, result.error)));
        return false;
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [INBOX_ROOT] }),
        queryClient.invalidateQueries({ queryKey: ['conversations'] }),
      ]);
      if (done) toast(done);
      return true;
    } catch (error) {
      setMessage(words(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, message, run };
}

function Problem({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className={ERROR}>
      {message}
    </p>
  ) : null;
}

function PreviewPanel() {
  const settings = useInboxSettings();
  const { busy, message, run } = useRun();
  return (
    <section aria-labelledby="preview-h" className={`${PANEL} flex flex-col gap-3`} data-part="preview">
      <h2 id="preview-h" className={HEADING}>
        {t('settings.inbox.preview.title', 'Message preview')}
      </h2>
      {settings.status === 'pending' ? (
        <LoadingState variant="card" rows={1} />
      ) : settings.status === 'error' ? (
        <SectionProblem error={settings.error} onRetry={() => void settings.refetch()} />
      ) : (
        <div className="flex flex-col gap-1">
          <Switch
            isSelected={settings.data.message_preview}
            isDisabled={busy}
            aria-describedby="preview-help"
            onChange={(on) =>
              void run(
                () => setPreview(on),
                on
                  ? t('settings.inbox.preview.on', 'The chat list now shows the last message.')
                  : t('settings.inbox.preview.off', 'The chat list no longer shows the last message.'),
              )
            }
          >
            {t('settings.inbox.preview.label', 'Show the last message in the chat list')}
          </Switch>
          <p id="preview-help" className={`${QUIET} ps-11`}>
            {t(
              'settings.inbox.preview.help',
              'A photo, voice note or file shows as its kind. The text shows only to people who may read the chat. Turn this off and the list shows names and times only.',
            )}
          </p>
          <Problem message={message} />
        </div>
      )}
    </section>
  );
}

function AvailabilityPanel() {
  const list = useAvailability();
  const me = useMyMembership();
  const { members } = useMembers();
  const { busy, message, run } = useRun();
  // the name comes with the row (a staff caller's read); the members list is the fallback for an older answer
  const nameOf = (id: string, shown: string | null | undefined) =>
    id === me.data
      ? t('settings.inbox.available.you', 'You')
      : (shown ?? members.find((m) => m.id === id)?.email ?? null);
  return (
    <section
      aria-labelledby="available-h"
      className={`${PANEL} flex flex-col gap-3`}
      data-part="availability"
    >
      <div>
        <h2 id="available-h" className={HEADING}>
          {t('settings.inbox.available.title', 'Available for new chats')}
        </h2>
        <p className={QUIET}>
          {t(
            'settings.inbox.available.help',
            'Automatic sharing gives new chats only to people who are available. Turn it off while away.',
          )}
        </p>
      </div>
      {list.status === 'pending' ? (
        <LoadingState variant="list" rows={2} />
      ) : list.status === 'error' ? (
        <SectionProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <ul className="flex flex-col gap-2">
          {list.data.map((row) => {
            const who = nameOf(row.membership_id, row.display_name);
            return (
              <li key={row.membership_id}>
                <Switch
                  isSelected={row.available}
                  isDisabled={busy}
                  onChange={(on) => void run(() => setAvailable(row.membership_id, on))}
                >
                  {who ?? t('settings.inbox.available.someone', 'A team member')}
                </Switch>
              </li>
            );
          })}
        </ul>
      )}
      <Problem message={message} />
    </section>
  );
}

function SharingRow({
  rule,
  teams,
  busy,
  run,
}: {
  rule: { location_id: string; mode: 'off' | 'round_robin'; team_id: string | null };
  teams: Team[];
  busy: boolean;
  run: ReturnType<typeof useRun>['run'];
}) {
  const locations = useLocations();
  const placeId = useId();
  const ANY = '__any__';
  // a rule for a Location the person's own list does not have (outside their access): said so, never left blank
  const place =
    locations.nameOf(rule.location_id) ??
    t('settings.inbox.sharing.unknownLocation', 'A Location outside your access');
  return (
    <li>
      {/* one group per Location, named by the Location (a fieldset is the native group) */}
      <fieldset
        aria-labelledby={placeId}
        className="grid min-w-0 gap-2 sm:grid-cols-[1fr_12rem_14rem] sm:items-end"
      >
        <span id={placeId} className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
          {place}
        </span>
        <Select
          label={t('settings.inbox.sharing.mode', 'Sharing')}
          selectedKey={rule.mode}
          isDisabled={busy}
          onSelectionChange={(key) =>
            void run(() =>
              setSharing(rule.location_id, key === 'round_robin' ? 'round_robin' : 'off', rule.team_id),
            )
          }
        >
          <SelectItem id="off">{t('settings.inbox.sharing.off', 'Off')}</SelectItem>
          <SelectItem id="round_robin">{t('settings.inbox.sharing.turns', 'Take turns')}</SelectItem>
        </Select>
        <Select
          label={t('settings.inbox.sharing.team', 'Among')}
          selectedKey={rule.team_id ?? ANY}
          isDisabled={busy}
          onSelectionChange={(key) =>
            void run(() => setSharing(rule.location_id, rule.mode, key === ANY ? null : String(key)))
          }
        >
          <SelectItem id={ANY}>{t('settings.inbox.sharing.anyone', 'Everyone at the Location')}</SelectItem>
          {teams.map((x) => (
            <SelectItem key={x.id} id={x.id}>
              {x.name}
            </SelectItem>
          ))}
        </Select>
      </fieldset>
    </li>
  );
}

function SharingPanel() {
  const settings = useInboxSettings();
  const teams = useTeams();
  const { busy, message, run } = useRun();
  return (
    <section aria-labelledby="sharing-h" className={`${PANEL} flex flex-col gap-3`} data-part="sharing">
      <div>
        <h2 id="sharing-h" className={HEADING}>
          {t('settings.inbox.sharing.title', 'Automatic sharing of new chats')}
        </h2>
        <p className={QUIET}>
          {t(
            'settings.inbox.sharing.help',
            'A new chat at a Location goes to the next available person who may see that Location, taking turns. A chat someone already assigned is never moved.',
          )}
        </p>
      </div>
      {settings.status === 'pending' ? (
        <LoadingState variant="list" rows={2} />
      ) : settings.status === 'error' ? (
        <SectionProblem error={settings.error} onRetry={() => void settings.refetch()} />
      ) : settings.data.auto_assign.length === 0 ? (
        <p className={QUIET}>
          {t(
            'settings.inbox.sharing.none',
            'No Locations to set up yet. Once the business has a Location, choose here how its new chats are shared.',
          )}
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {settings.data.auto_assign.map((rule) => (
            <SharingRow key={rule.location_id} rule={rule} teams={teams.data ?? []} busy={busy} run={run} />
          ))}
        </ul>
      )}
      <Problem message={message} />
    </section>
  );
}

function TeamRow({ team, focusAfter }: { team: Team; focusAfter: RefObject<HTMLInputElement | null> }) {
  const { members, available } = useMembers();
  const { busy, message, run } = useRun();
  const [name, setName] = useState(team.name);
  const [deleting, setDeleting] = useState(false);
  const inTeam = new Set(team.member_ids);
  const rename = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() && name.trim() !== team.name)
      void run(() => renameTeam(team.id, name.trim()), t('settings.inbox.teams.renamed', 'Team renamed.'));
  };
  return (
    <li className="flex flex-col gap-2 border-t border-[var(--color-line)] pt-3 first:border-t-0 first:pt-0">
      <form onSubmit={rename} className="flex flex-wrap items-end gap-2">
        <Field
          label={t('settings.inbox.teams.name', 'Team name')}
          value={name}
          onChange={setName}
          maxLength={60}
          className="min-w-0 flex-1"
        >
          <Input />
        </Field>
        <Button type="submit" size="sm" variant="outline" isDisabled={busy || name.trim() === team.name}>
          {t('settings.inbox.teams.rename', 'Rename')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          isDisabled={busy}
          aria-label={t('settings.inbox.teams.delete', 'Delete the team {team}', { team: team.name })}
          onPress={() => setDeleting(true)}
        >
          <Icon icon={Trash2} name="Trash2" className="size-4" />
        </Button>
        <Badge variant="secondary">
          {t('settings.inbox.teams.count', '{count, plural, one {# person} other {# people}}', {
            count: team.member_ids.length,
          })}
        </Badge>
      </form>
      {available ? (
        <fieldset className="flex flex-col gap-1">
          <legend className={`${QUIET} mb-1`}>
            {t('settings.inbox.teams.people', 'People in this team')}
          </legend>
          {members.map((m) => (
            <Checkbox
              key={m.id}
              isSelected={inTeam.has(m.id)}
              isDisabled={busy}
              onChange={(on) => void run(() => teamMember(team.id, m.id, on))}
            >
              {m.email}
            </Checkbox>
          ))}
        </fieldset>
      ) : (
        <p className={QUIET}>
          {t(
            'settings.inbox.teams.peopleWho',
            'Only a person who manages people can choose who is in a team. Ask an administrator.',
          )}
        </p>
      )}
      <Problem message={message} />
      <DeleteDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        name={team.name}
        thing={t('settings.inbox.teams.thing', 'team')}
        resource={INBOX_ROOT}
        also={[['conversations']]}
        remove={(h) =>
          api().DELETE('/v1/teams/{id}', {
            params: { path: { id: team.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
          })
        }
        warnings={[
          t(
            'settings.inbox.teams.delete.chats',
            'Chats shared with this team leave it. A chat assigned to a person stays with that person.',
          ),
        ]}
        fallbackFocus={() => focusAfter.current}
      />
    </li>
  );
}

function TeamsPanel() {
  const teams = useTeams();
  const { busy, message, run } = useRun();
  const [name, setName] = useState('');
  const newTeam = useRef<HTMLInputElement>(null);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    if (await run(() => createTeam(name.trim()), t('settings.inbox.teams.added', 'Team added.'))) setName('');
  };
  return (
    <section aria-labelledby="teams-h" className={`${PANEL} flex flex-col gap-3`} data-part="teams">
      <div>
        <h2 id="teams-h" className={HEADING}>
          {t('settings.inbox.teams.title', 'Teams')}
        </h2>
        <p className={QUIET}>
          {t(
            'settings.inbox.teams.help',
            'Share a chat with a team, and let automatic sharing take turns among one team. A person must be able to see the Location to be given its chats.',
          )}
        </p>
      </div>
      <form onSubmit={(e) => void add(e)} className="flex flex-wrap items-end gap-2">
        <Field
          label={t('settings.inbox.teams.new', 'New team')}
          value={name}
          onChange={setName}
          maxLength={60}
          className="min-w-0 flex-1"
        >
          <Input ref={newTeam} />
        </Field>
        <Button type="submit" size="sm" isDisabled={busy || !name.trim()}>
          {t('settings.inbox.teams.add', 'Add team')}
        </Button>
      </form>
      <Problem message={message} />
      {teams.status === 'pending' ? (
        <LoadingState variant="list" rows={2} />
      ) : teams.status === 'error' ? (
        <SectionProblem error={teams.error} onRetry={() => void teams.refetch()} />
      ) : teams.data.length === 0 ? (
        <p className={QUIET}>{t('settings.inbox.teams.none', 'No teams yet.')}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {teams.data.map((x) => (
            <TeamRow key={`${x.id}:${x.version}`} team={x} focusAfter={newTeam} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ChatTagsPanel() {
  const tags = useChatTags();
  const { busy, message, run } = useRun();
  const [label, setLabel] = useState('');
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!label.trim()) return;
    if (await run(() => createChatTag(label.trim()), t('settings.inbox.tags.added', 'Tag added.')))
      setLabel('');
  };
  return (
    <section aria-labelledby="chat-tags-h" className={`${PANEL} flex flex-col gap-3`} data-part="chat-tags">
      <div>
        <h2 id="chat-tags-h" className={HEADING}>
          {t('settings.inbox.tags.title', 'Chat tags')}
        </h2>
        <p className={QUIET}>
          {t(
            'settings.inbox.tags.help',
            'The tags people can put on a chat, and filter the inbox by. A retired tag stays on the chats that carry it.',
          )}
        </p>
      </div>
      <form onSubmit={(e) => void add(e)} className="flex flex-wrap items-end gap-2">
        <Field
          label={t('settings.inbox.tags.new', 'New tag')}
          value={label}
          onChange={setLabel}
          maxLength={60}
          className="min-w-0 flex-1"
        >
          <Input />
        </Field>
        <Button type="submit" size="sm" isDisabled={busy || !label.trim()}>
          {t('settings.inbox.tags.add', 'Add tag')}
        </Button>
      </form>
      <Problem message={message} />
      {tags.status === 'pending' ? (
        <LoadingState variant="list" rows={2} />
      ) : tags.status === 'error' ? (
        <SectionProblem error={tags.error} onRetry={() => void tags.refetch()} />
      ) : tags.data.length === 0 ? (
        <p className={QUIET}>{t('settings.inbox.tags.none', 'No chat tags yet.')}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {tags.data.map((tag) => (
            <li key={tag.id} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
                {tag.label}
              </span>
              {tag.retired ? (
                <Badge variant="secondary">{t('settings.inbox.tags.retired', 'Retired')}</Badge>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                isDisabled={busy}
                onPress={() => void run(() => updateChatTag(tag.id, { retired: !tag.retired }))}
              >
                {tag.retired
                  ? t('settings.inbox.tags.restore', 'Restore')
                  : t('settings.inbox.tags.retire', 'Retire')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const ALL = '__all__';

/** A quick reply's refusal in words: the shortcut is the thing that is usually wrong. */
function quickWords(error: unknown): string {
  if (error instanceof ApiError) {
    const f = error.fieldErrors[0];
    if (f?.code === 'already_used')
      return t('settings.inbox.quick.used', 'That shortcut is already used here. Pick another.');
    if (f?.field === 'shortcut')
      return t(
        'settings.inbox.quick.badShortcut',
        'A shortcut uses lowercase letters, digits, - and _ (up to 32), and starts with a letter or digit.',
      );
    if (f?.field === 'body')
      return t('settings.inbox.quick.badBody', 'Write the text of the quick reply (up to 4096 characters).');
  }
  return refusalWords(error);
}

/** The fields of a quick reply: new, or one being changed (then `reply` holds the current values). */
function QuickForm({
  reply,
  busy,
  onSave,
  onCancel,
}: {
  reply?: QuickReply;
  busy: boolean;
  onSave: (v: { shortcut: string; body: string; location_id: string | null }) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const locations = useLocations();
  const [shortcut, setShortcut] = useState(reply?.shortcut ?? '');
  const [body, setBody] = useState(reply?.body ?? '');
  const [place, setPlace] = useState(reply?.location_id ?? ALL);
  const clean = cleanShortcut(shortcut);
  const valid = SHORTCUT_OK.test(clean) && body.trim() !== '';
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    const ok = await onSave({ shortcut: clean, body, location_id: place === ALL ? null : place });
    if (ok && !reply) {
      setShortcut('');
      setBody('');
    }
  };
  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2">
      <div className="grid gap-2 sm:grid-cols-[12rem_1fr]">
        <Field
          label={t('settings.inbox.quick.shortcut', 'Shortcut')}
          description={t('settings.inbox.quick.shortcutHelp', 'Typed after / in a chat')}
          value={shortcut}
          onChange={setShortcut}
          maxLength={33}
        >
          <Input dir="ltr" autoCapitalize="none" spellCheck={false} />
        </Field>
        <Field
          label={t('settings.inbox.quick.text', 'Text')}
          value={body}
          onChange={setBody}
          maxLength={4096}
        >
          <Textarea dir="auto" rows={3} />
        </Field>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Select
          className="w-56"
          label={t('settings.inbox.quick.place', 'Location')}
          selectedKey={place}
          isDisabled={busy}
          onSelectionChange={(key) => setPlace(String(key))}
        >
          <SelectItem id={ALL}>{t('settings.inbox.quick.allPlaces', 'All Locations')}</SelectItem>
          {[...locations.byId.values()].map((l) => (
            <SelectItem key={l.id} id={l.id}>
              {l.name}
            </SelectItem>
          ))}
        </Select>
        <Button type="submit" size="sm" isDisabled={busy || !valid}>
          {reply ? t('settings.inbox.quick.save', 'Save') : t('settings.inbox.quick.add', 'Add quick reply')}
        </Button>
        {onCancel ? (
          <Button size="sm" variant="outline" isDisabled={busy} onPress={onCancel}>
            {t('settings.inbox.quick.cancel', 'Cancel')}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function QuickRow({
  reply,
  busy,
  run,
  focusAfter,
}: {
  reply: QuickReply;
  busy: boolean;
  run: ReturnType<typeof useRun>['run'];
  focusAfter: RefObject<HTMLElement | null>;
}) {
  const locations = useLocations();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const edit = useRef<HTMLButtonElement>(null);
  const place =
    reply.location_id === null
      ? t('settings.inbox.quick.allPlaces', 'All Locations')
      : (locations.nameOf(reply.location_id) ??
        t('settings.inbox.sharing.unknownLocation', 'A Location outside your access'));
  return (
    <li className="flex flex-col gap-2 border-t border-[var(--color-line)] pt-3 first:border-t-0 first:pt-0">
      {editing ? (
        <QuickForm
          reply={reply}
          busy={busy}
          onCancel={() => {
            setEditing(false);
            queueMicrotask(() => edit.current?.focus());
          }}
          onSave={async (v) => {
            const ok = await run(
              () => updateQuickReply(reply.id, v),
              t('settings.inbox.quick.saved', 'Quick reply saved.'),
            );
            if (ok) setEditing(false);
            return ok;
          }}
        />
      ) : (
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
              <span dir="ltr">/{reply.shortcut}</span>
              <Badge variant="secondary">{place}</Badge>
            </p>
            <p
              dir="auto"
              className="line-clamp-3 whitespace-pre-wrap break-words text-[length:var(--text-sm)] text-[color:var(--color-muted)]"
            >
              {reply.body}
            </p>
          </div>
          <TooltipTrigger delay={300}>
            <Button
              ref={edit}
              size="sm"
              variant="outline"
              isDisabled={busy}
              aria-label={t('settings.inbox.quick.edit', 'Edit /{shortcut}', { shortcut: reply.shortcut })}
              {...NAME_ONLY}
              onPress={() => setEditing(true)}
            >
              <Icon icon={Pencil} name="Pencil" className="size-4" />
            </Button>
            <Tooltip>{t('settings.inbox.quick.editTip', 'Edit')}</Tooltip>
          </TooltipTrigger>
          <TooltipTrigger delay={300}>
            <Button
              size="sm"
              variant="outline"
              isDisabled={busy}
              aria-label={t('settings.inbox.quick.delete', 'Delete /{shortcut}', {
                shortcut: reply.shortcut,
              })}
              {...NAME_ONLY}
              onPress={() => setDeleting(true)}
            >
              <Icon icon={Trash2} name="Trash2" className="size-4" />
            </Button>
            <Tooltip>{t('settings.inbox.quick.deleteTip', 'Delete')}</Tooltip>
          </TooltipTrigger>
        </div>
      )}
      <DeleteDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        name={`/${reply.shortcut}`}
        thing={t('settings.inbox.quick.thing', 'quick reply')}
        resource={INBOX_ROOT}
        remove={(h) =>
          api().DELETE('/v1/quick-replies/{id}', {
            params: { path: { id: reply.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
          })
        }
        fallbackFocus={() => focusAfter.current}
      />
    </li>
  );
}

function QuickRepliesPanel() {
  const list = useQuickReplies(true);
  const { busy, message, run } = useRun(quickWords);
  const top = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby="quick-h" className={`${PANEL} flex flex-col gap-3`} data-part="quick-replies">
      <div>
        <h2 id="quick-h" ref={top} tabIndex={-1} className={`${HEADING} outline-none`}>
          {t('settings.inbox.quick.title', 'Quick replies')}
        </h2>
        <p className={QUIET}>
          {t(
            'settings.inbox.quick.help',
            'Type / and the shortcut in a chat, or press the quick replies button. The text goes into the message box so you can edit it before sending.',
          )}
        </p>
      </div>
      {list.isError && notReady(list.error) ? (
        <p role="status" className={QUIET}>
          {notYetWords()}
        </p>
      ) : (
        <>
          <h3 className="text-[length:var(--text-sm)] font-semibold text-[color:var(--color-ink)]">
            {t('settings.inbox.quick.addTitle', 'Add a quick reply')}
          </h3>
          <QuickForm
            busy={busy}
            onSave={(v) =>
              run(() => createQuickReply(v), t('settings.inbox.quick.added', 'Quick reply added.'))
            }
          />
          <Problem message={message} />
          {list.status === 'pending' ? (
            <LoadingState variant="list" rows={2} />
          ) : list.status === 'error' ? (
            <SectionProblem error={list.error} onRetry={() => void list.refetch()} />
          ) : list.data.length === 0 ? (
            <p className={QUIET}>{t('settings.inbox.quick.none', 'No quick replies yet.')}</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {list.data.map((r) => (
                <QuickRow key={`${r.id}:${r.version}`} reply={r} busy={busy} run={run} focusAfter={top} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

export function Component() {
  return (
    <SettingsPage
      title={t('settings.inbox.title', 'Inbox setup')}
      description={t(
        'settings.inbox.description',
        'Teams, automatic sharing of new chats, chat tags, quick replies and what the chat list shows.',
      )}
    >
      <div className="flex flex-col gap-4">
        <PreviewPanel />
        <AvailabilityPanel />
        <SharingPanel />
        <TeamsPanel />
        <ChatTagsPanel />
        <QuickRepliesPanel />
      </div>
    </SettingsPage>
  );
}
