// Rollup-kind registry (PADR-052, 034). Every rollup kind has a platform definition version and declares the
// business events that make it dirty; recomputation runs only in pool d. Events are freshness signals only:
// reporting maps an event to the rollup keys (old and new) and marks them dirty; one pending recompute per key.
import type { Pool } from '../work/index.ts';

export interface RollupKind {
  name: string;
  module: string;
  /** bumped whenever the definition changes; part of every rollup key and cache key */
  definitionVersion: number;
  /** business event types that can change the numbers */
  dirtyingEvents: string[];
  /** platform dimensions of the key besides period and Location */
  dimensions: string[];
  pool: Extract<Pool, 'd'>;
}

export class RollupRegistry {
  readonly #kinds = new Map<string, RollupKind>();

  register(k: RollupKind): this {
    validateRollupKind(k);
    if (this.#kinds.has(k.name)) throw new Error(`rollup kind "${k.name}" is already registered`);
    this.#kinds.set(k.name, k);
    return this;
  }

  get(name: string): RollupKind {
    const k = this.#kinds.get(name);
    if (!k) throw new Error(`unknown rollup kind "${name}"`);
    return k;
  }

  list(): RollupKind[] {
    return [...this.#kinds.values()];
  }

  /** Which kinds an event makes dirty. */
  affectedBy(eventType: string): RollupKind[] {
    return this.list().filter((k) => k.dirtyingEvents.includes(eventType));
  }
}

export function validateRollupKind(k: RollupKind): void {
  if (!/^[a-z][a-z0-9_.]*$/.test(k.name)) throw new Error(`rollup kind name "${k.name}" must be a code`);
  if (!Number.isInteger(k.definitionVersion) || k.definitionVersion < 1) {
    throw new Error(`rollup kind "${k.name}" needs a definition version of 1 or more`);
  }
  if (k.dirtyingEvents.length === 0)
    throw new Error(`rollup kind "${k.name}" must declare its dirtying events`);
  if (k.pool !== 'd') throw new Error(`rollup kind "${k.name}" recomputes in pool d only`);
}
