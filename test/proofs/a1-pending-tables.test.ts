// Proof A1, pending-table guard (PADR-003; Definition of Done item 2): every table that the uncommitted migration
// (migrations/current.sql) creates must be named in at least one A1 proof file, so a new tenant table cannot reach a
// commit without its isolation tests. This replaces the per-milestone "no pending table" guards, which only watched
// their own milestone's migration. Reading the files is enough here: the proofs themselves run the tests.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CREATE_TABLE = /create table (?:if not exists )?(\w+\.\w+)/gi;

describe('A1 pending tables', () => {
  it('every table created in migrations/current.sql is named in an A1 proof', () => {
    const pending = [
      ...new Set(
        [...readFileSync('migrations/current.sql', 'utf8').matchAll(CREATE_TABLE)].map((m) => m[1] as string),
      ),
    ];
    const proofs = readdirSync('test/proofs')
      .filter((f) => /^a1-.*\.test\.ts$/.test(f) && f !== 'a1-pending-tables.test.ts')
      .map((f) => readFileSync(`test/proofs/${f}`, 'utf8'))
      .join('\n');
    const unproven = pending.filter(
      (table) => !proofs.includes(`'${table}'`) && !proofs.includes(`${table}`),
    );
    expect(unproven, 'tables with no A1 proof naming them').toEqual([]);
  });

  it('the guard sees a table that no proof names (it fails on purpose)', () => {
    const sql = 'create table inbound.never_proven_table (tenant_id uuid);';
    const found = [...sql.matchAll(CREATE_TABLE)].map((m) => m[1]);
    expect(found).toEqual(['inbound.never_proven_table']);
    const proofs = readdirSync('test/proofs')
      .filter((f) => /^a1-.*\.test\.ts$/.test(f) && f !== 'a1-pending-tables.test.ts')
      .map((f) => readFileSync(`test/proofs/${f}`, 'utf8'))
      .join('\n');
    expect(proofs.includes('inbound.never_proven_table')).toBe(false);
  });
});
