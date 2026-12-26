// The one channel between the console's open tabs (same origin only). Two messages: activity, so the idle timer counts
// work in any tab, and signed_out, so signing out (by hand, at the idle limit or on a 401) ends the session on every
// tab at once. Nothing personal is sent: a time, or the word.
const CHANNEL = 'crm-ops-activity';

export type TabMessage = { kind: 'activity'; at: number } | { kind: 'signed_out' };

let channel: BroadcastChannel | null = null;
const listeners = new Set<(message: TabMessage) => void>();

function open(): BroadcastChannel | null {
  if (channel || typeof BroadcastChannel !== 'function') return channel;
  channel = new BroadcastChannel(CHANNEL);
  // Node (the unit tests) would otherwise wait for the channel before exiting; browsers have no unref
  (channel as BroadcastChannel & { unref?: () => void }).unref?.();
  channel.onmessage = (e: MessageEvent<unknown>) => {
    const message = parse(e.data);
    if (!message) return;
    for (const l of listeners) l(message);
  };
  return channel;
}

/** Only the two shapes above are read; anything else on the channel is ignored. */
export function parse(data: unknown): TabMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const { kind, at } = data as { kind?: unknown; at?: unknown };
  if (kind === 'signed_out') return { kind };
  if (kind === 'activity' && typeof at === 'number' && Number.isFinite(at)) return { kind, at };
  return null;
}

export const tabs = {
  post(message: TabMessage): void {
    open()?.postMessage(message);
  },
  subscribe(listener: (message: TabMessage) => void): () => void {
    open();
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
