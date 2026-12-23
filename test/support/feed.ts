// For tests of the feed's numbering, cursors and purge, whose entries name records that do not exist: every entry is shown
// to any caller with changes.view. Who sees what is tested with the app's own rules (test/feed-visibility.test.ts, A5 (2)).
import { feedRules } from '../../src/app/feed-rules.ts';
import type { FeedRules } from '../../src/platform/feed/index.ts';

export const showEveryEntry = Object.fromEntries(
  Object.keys(feedRules).map((type) => [
    type,
    {
      permissions: ['changes.view'],
      readable: async (_tx: unknown, _caller: unknown, ids: string[]) => new Set(ids),
    },
  ]),
) as unknown as FeedRules;
