// M4-05 repository-rule checks for the inbound processor: the platform never imports a module (the port is the seam),
// the keyword list lives in exactly one file, the kind declares every WorkKind field, and the composition root wires
// the real identity port into both the API and the worker.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { inboundProcessKind } from '../src/platform/inbound/process.ts';
import { validateKind, WorkRegistry } from '../src/platform/work/index.ts';

const dir = join(import.meta.dirname, '..', 'src', 'platform', 'inbound');
const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
const text = (f: string) => readFileSync(join(dir, f), 'utf8');

describe('M4-05 rules', () => {
  it('the port file exists in src/platform/inbound', () => {
    expect(files).toContain('port.ts');
  });

  it('src/platform/inbound/*.ts imports nothing from src/modules', () => {
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const imports = text(f).match(/from\s+['"][^'"]+['"]/g) ?? [];
      expect(
        imports.filter((i) => /modules\//.test(i)),
        `${f} imports a module`,
      ).toEqual([]);
    }
  });

  it('the opt-out and opt-in keyword list lives in exactly one file of src/platform/inbound', () => {
    const holders = files.filter((f) => /unsubscribe/i.test(text(f)));
    expect(holders).toHaveLength(1);
    expect(holders[0]).not.toBe('process.ts');
  });

  it('inboundProcessKind takes the clock and the wiring and declares every WorkKind field', () => {
    expect(inboundProcessKind.length).toBe(2);
    const clock = new TestClock('2026-11-21T09:00:00Z');
    const kind = inboundProcessKind(clock, {
      port: () => undefined,
      bus: () => new EventBus(new WorkRegistry(), clock),
    });
    for (const field of [
      'name',
      'pool',
      'priority',
      'orderingKey',
      'expiry',
      'pause',
      'retry',
      'leaseMs',
      'timeoutMs',
      'deadLetterOwner',
      'handler',
    ])
      expect(kind, field).toHaveProperty(field);
    expect(validateKind(kind)).toEqual([]);
    expect(kind.pause).toEqual({ maintenance: 'hold', suspended: 'run' }); // M11-07 (PADR-098): processed while suspended
  });

  it('the composition root passes the real identity port to both compose.ts and worker.ts', () => {
    for (const f of ['compose.ts', 'worker.ts'])
      expect(
        readFileSync(join(import.meta.dirname, '..', 'src', 'app', f), 'utf8'),
        `${f} must wire createInboundIdentity`,
      ).toContain('createInboundIdentity');
  });
});
