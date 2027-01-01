// The inbox parts of one thread's header (M15-IX): pin it for yourself, share it with a team, and its chat tags (add from
// the business's closed list, remove with the tag's own button). The pin, "Share with a team…" and "Add chat tag" live in the
// header's "…" menu (thread.tsx); the team and the chat tags show as chips under the name line. Each write re-reads the
// thread and the list's counts; a refusal is said in words under the header's actions. The team menu lists the teams with a
// person who may see the chat's Location (GET /v1/conversations/{id}/assignable) and is offered only when there is one.
import { useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useState } from 'react';
import { apiErrorFrom } from '@/api/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';
import { type Conversation, threadKey } from './data';
import { pin, tagChat, useChatTags, useTeams } from './inbox-data';
import { refusalWords } from './words';

type Result = { response: Response; error?: unknown };

/**
 * The pin, the team and the chat tags of one thread, with one write at a time and its refusal in words. `thread` is null
 * while the thread is read (the hook is called before the header draws).
 */
export function useChatInbox(thread: Conversation | null) {
  const queryClient = useQueryClient();
  const teams = useTeams();
  const tags = useChatTags();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (call: () => Promise<Result>) => {
    if (busy || !thread) return;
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

  const mine = new Set(thread?.tag_ids ?? []);
  const all = tags.data ?? [];
  const pinned = thread?.pinned === true;
  const id = thread?.id ?? '';
  return {
    busy,
    notice,
    /** the thread answer says whether it is pinned (an older database does not): only then can it be pinned */
    canPin: thread !== null && thread.pinned !== undefined,
    pinned,
    carried: all.filter((tag) => mine.has(tag.id)),
    addable: all.filter((tag) => !tag.retired && !mine.has(tag.id)),
    team: (teams.data ?? []).find((x) => x.id === thread?.assignee_team_id) ?? null,
    togglePin: () => void run(() => pin(id, !pinned)),
    addTag: (tagId: string) => void run(() => tagChat(id, tagId, true)),
    removeTag: (tagId: string) => void run(() => tagChat(id, tagId, false)),
  };
}

export type ChatInbox = ReturnType<typeof useChatInbox>;

/** The team the chat is shared with and its chat tags, as chips; each tag has its own remove button. */
export function ChatChips({ inbox }: { inbox: ChatInbox }) {
  const { team, carried, busy } = inbox;
  if (!team && carried.length === 0) return null;
  return (
    <ul
      className="flex flex-wrap items-center gap-1.5"
      aria-label={t('inbox.tags', 'Chat tags and team')}
      data-part="chat-chips"
    >
      {team ? (
        <li>
          <Badge variant="secondary">{t('inbox.team.badge', 'Team: {team}', { team: team.name })}</Badge>
        </li>
      ) : null}
      {carried.map((tag) => (
        <li key={tag.id}>
          <Badge variant="outline" className="gap-0.5 pe-0">
            <span dir="auto">{tag.label}</span>
            <Button
              size="icon"
              variant="ghost"
              className="size-6"
              isDisabled={busy}
              aria-label={t('inbox.removeTag', 'Remove the tag {tag}', { tag: tag.label })}
              onPress={() => inbox.removeTag(tag.id)}
            >
              <Icon icon={X} name="X" className="size-3" />
            </Button>
          </Badge>
        </li>
      ))}
    </ul>
  );
}

/** A refused pin, share or tag, in words. */
export function ChatNotice({ inbox }: { inbox: ChatInbox }) {
  return inbox.notice ? (
    <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
      {inbox.notice}
    </p>
  ) : null;
}
