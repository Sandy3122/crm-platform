// A minimal external booking system and message channel for platform proofs (A3). The full Unite
// simulator (PADR-046/047 scenarios, proof A9) is built with the adapter; this one models only what
// the queue guarantees depend on: a create that succeeds while the caller never records it.
import { randomUUID } from 'node:crypto';

export class FakeBookingSystem {
  readonly appointments = new Map<string, { id: string; clientRef: string; slot: string }>();
  creates = 0;
  async create(clientRef: string, slot: string): Promise<string> {
    this.creates++;
    const id = `ext-${randomUUID().slice(0, 8)}`;
    this.appointments.set(id, { id, clientRef, slot });
    return id;
  }
  /** reconcile: find what a lost response created (PADR-047: reconcile before retry) */
  async findByClientRef(clientRef: string): Promise<string | undefined> {
    return [...this.appointments.values()].find((a) => a.clientRef === clientRef)?.id;
  }
}

export class FakeChannel {
  readonly sent: { to: string; key: string }[] = [];
  readonly #keys = new Set<string>();
  /** the channel deduplicates nothing; the platform's execution key must */
  async send(to: string, executionKey: string): Promise<void> {
    this.sent.push({ to, key: executionKey });
    this.#keys.add(executionKey);
  }
}

/** A promise that never settles: a worker stuck forever, as if the process had died. */
export const forever = () => new Promise<never>(() => undefined);
