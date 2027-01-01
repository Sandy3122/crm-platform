// The inbox controls of one thread's header (M15-IX): pin it for yourself, share it with a team, and its chat tags (add from
// the business's closed list, remove with the tag's own button). Each write re-reads the thread and the list's counts;
// a refusal is said in words under the controls. The team menu lists the teams with a person who may see the chat's Location
// (GET /v1/conversations/{id}/assignable) and is drawn only when there is one.
import { useQueryClient } from '@tanstack/react-query';
import { Pin, PinOff, Plus, Users, X } from 'lucide-react';
import { useState } from 'react';
import { apiErrorFrom } from '@/api/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';
import { type AssignableTeam, type Conversation, threadKey } from './data';
import { pin, tagChat, useChatTags, useTeams } from './inbox-data';
import { refusalWords } from './words';

type Result = { response: Response; error?: unknown };

export function ThreadInboxControls({
  thread,
  acting,
  teams: assignable,
  onAssignTeam,
}: {
  thread: Conversation;
  /** an assign, resolve or other action of the header is running */
  acting: boolean;
  /** the teams this chat can be shared with (the thread's assignable read) */
  teams: AssignableTeam[];
  /** share the thread with a team: the header's own assign path (If-Match and the key keeper live there) */
  onAssignTeam: (teamId: string) => void;
}) {
  const queryClient = useQueryClient();
  const teams = useTeams();
  const tags = useChatTags();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (call: () => Promise<Result>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await call();
      if (!result.response.ok) {
        setNotice(refusalWords(await apiErrorFrom(result.response, result.error)));
        return;
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: threadKey(thread.id) }),
        queryClient.invalidateQueries({ queryKey: ['conversations', 'list'] }),
        queryClient.invalidateQueries({ queryKey: ['conversations', 'counts'] }),
      ]);
    } catch (error) {
      setNotice(refusalWords(error));
    } finally {
      setBusy(false);
    }
  };

  const mine = new Set(thread.tag_ids ?? []);
  const all = tags.data ?? [];
  const carried = all.filter((tag) => mine.has(tag.id));
  const addable = all.filter((tag) => !tag.retired && !mine.has(tag.id));
  const team = (teams.data ?? []).find((x) => x.id === thread.assignee_team_id);
  const pinned = thread.pinned === true;

  return (
    <div className="flex flex-col gap-1.5" data-part="inbox-controls">
      <div className="flex flex-wrap items-center gap-2">
        {thread.pinned === undefined ? null : (
          <Button
            size="sm"
            variant="outline"
            data-action="pin"
            isDisabled={busy}
            aria-pressed={pinned}
            onPress={() => void run(() => pin(thread.id, !pinned))}
          >
            <Icon icon={pinned ? PinOff : Pin} name={pinned ? 'PinOff' : 'Pin'} className="size-4" />
            {pinned ? t('inbox.unpin', 'Unpin') : t('inbox.pin', 'Pin')}
          </Button>
        )}
        {assignable.length > 0 ? (
          <DropdownMenu>
            <Button size="sm" variant="outline" data-action="assign-team" isDisabled={acting || busy}>
              <Icon icon={Users} name="Users" className="size-4" />
              {t('inbox.assignTeam', 'Share with a team…')}
            </Button>
            <DropdownMenuContent
              aria-label={t('inbox.assignTeam.menu', 'Teams')}
              placement="bottom start"
              onAction={(key) => onAssignTeam(String(key))}
            >
              {assignable.map((x) => (
                <DropdownMenuItem key={x.id} id={x.id} textValue={x.name}>
                  {x.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {addable.length > 0 ? (
          <DropdownMenu>
            <Button size="sm" variant="outline" data-action="add-tag" isDisabled={busy}>
              <Icon icon={Plus} name="Plus" className="size-4" />
              {t('inbox.addTag', 'Add tag')}
            </Button>
            <DropdownMenuContent
              aria-label={t('inbox.addTag.menu', 'Chat tags')}
              placement="bottom start"
              onAction={(key) => void run(() => tagChat(thread.id, String(key), true))}
            >
              {addable.map((tag) => (
                <DropdownMenuItem key={tag.id} id={tag.id} textValue={tag.label}>
                  {tag.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {team || carried.length > 0 ? (
        <ul className="flex flex-wrap items-center gap-1.5" aria-label={t('inbox.tags', 'Tags and team')}>
          {team ? (
            <li>
              <Badge variant="secondary">{t('inbox.team.badge', 'Team: {team}', { team: team.name })}</Badge>
            </li>
          ) : null}
          {carried.map((tag) => (
            <li key={tag.id}>
              <Badge variant="outline" className="gap-1 pe-0.5">
                {tag.label}
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-5"
                  isDisabled={busy}
                  aria-label={t('inbox.removeTag', 'Remove the tag {tag}', { tag: tag.label })}
                  onPress={() => void run(() => tagChat(thread.id, tag.id, false))}
                >
                  <Icon icon={X} name="X" className="size-3" />
                </Button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      {notice ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
