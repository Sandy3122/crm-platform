// Time only through this interface (claude/14 build principle 9; PADR-051): business decisions read
// the platform clock and pass it to SQL as a parameter, so tests can move time.

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class TestClock implements Clock {
  #now: number;
  constructor(start: Date | string = '2026-01-05T09:00:00Z') {
    this.#now = new Date(start).getTime();
  }
  now(): Date {
    return new Date(this.#now);
  }
  advance(ms: number): void {
    if (ms < 0) throw new Error('TestClock only moves forward');
    this.#now += ms;
  }
  set(to: Date | string): void {
    const t = new Date(to).getTime();
    if (t < this.#now) throw new Error('TestClock only moves forward');
    this.#now = t;
  }
}
