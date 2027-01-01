// One write at a time for a part of Settings > AI assistant: a refusal is kept for the part to show in words, and the set-up is
// read again after a save. The call's own answer is handed back, so a key that was sent is not kept here.
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiErrorFrom } from '@/api/errors';
import { AI_REFUSED } from '../conversation/ai-actions';
import { AI_ROOT } from './ai-data';
import { saveRefusalWords } from './ai-words';

type Answer<D> = { data?: D; error?: unknown; response: Response };

export function useAiRun() {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  /** Resolves `{ data }` when the server accepted the write, null when it refused (the words are in `message`). */
  const run = async <D>(call: () => Promise<Answer<D>>): Promise<{ data: D | undefined } | null> => {
    if (busy) return null;
    setBusy(true);
    setMessage(null);
    try {
      const r = await call();
      if (!r.response.ok) {
        setMessage(saveRefusalWords(await apiErrorFrom(r.response, r.error)));
        return null;
      }
      // a save may be the setup that was missing: the inbox asks the AI again
      void queryClient.invalidateQueries({ queryKey: AI_REFUSED });
      await queryClient.invalidateQueries({ queryKey: [AI_ROOT, 'setup'] });
      return { data: r.data };
    } catch (error) {
      setMessage(saveRefusalWords(error));
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { busy, message, run, clear: () => setMessage(null) };
}
