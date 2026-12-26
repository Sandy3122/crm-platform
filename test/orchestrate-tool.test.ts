import { describe, expect, it } from 'vitest';
import {
  forbiddenInMessage,
  milestoneTasks,
  parseTask,
  reviewersFromPaths,
  statusKind,
  tierFromTask,
} from '../tools/orchestrate/run.ts';

const FILE = `# Tasks

## M9-01 First
Status: done 2026-11-01 · Depends on: — · Context: PADR-001
Acceptance:
- [x] one thing
Reviewers: \`isolation-auditor\`.

## M9-02 Second thing
Status: todo · Depends on: M9-01, M8-03b · gate: own-words Domain modeling · Context: PADR-014
Steps: add a migration and a tenant table.
Acceptance:
- [x] done part
- [ ] open part
Reviewers: \`isolation-auditor\`, \`migration-reviewer\`.

## M9-03 Third
Status: todo · Depends on: M9-02
`;

describe('orchestrate tool', () => {
  it('reads one task section, its dependencies, gate and open boxes', () => {
    const t = parseTask('M9-02', 'x.md', FILE);
    expect(t?.statusKind).toBe('todo');
    expect(t?.dependsOn).toEqual(['M9-01', 'M8-03b']);
    expect(t?.ownWordsGate).toBe('Domain modeling');
    expect(t?.checked).toBe(1);
    expect(t?.unchecked).toHaveLength(1);
    expect(t?.text).not.toContain('Third');
  });

  it('treats a dash as no dependencies and returns null for an unknown task', () => {
    expect(parseTask('M9-01', 'x.md', FILE)?.dependsOn).toEqual([]);
    expect(parseTask('M9-99', 'x.md', FILE)).toBeNull();
  });

  it('classifies status words', () => {
    expect(statusKind('done 2026-11-09 (Claude Code)')).toBe('done');
    expect(statusKind('in progress (Claude Code)')).toBe('in-progress');
    expect(statusKind('waived by the owner')).toBe('waived');
    expect(statusKind('blocked')).toBe('other');
  });

  it('picks tier L for isolation-heavy work and M for ordinary work', () => {
    expect(tierFromTask('Steps: add a migration and RLS')).toBe('L');
    expect(tierFromTask('Steps: new work kind for imports')).toBe('L');
    expect(tierFromTask('Steps: a list screen and its copy')).toBe('M');
  });

  it('names only the reviewers the changed files need', () => {
    const names = (p: string[], text = '') => reviewersFromPaths(p, text).map((r) => r.reviewer);
    expect(names(['docs/build/TASKS-M1.md'])).toEqual([]);
    expect(names(['migrations/current.sql'])).toEqual(['isolation-auditor', 'migration-reviewer']);
    expect(names(['src/modules/company/routes.ts'])).toEqual(['isolation-auditor']);
    expect(names(['apps/web/src/pages/a.tsx', 'apps/web/src/api/schema.gen.ts'])).toEqual(['ui-reviewer']);
    expect(names(['apps/web/src/api/schema.gen.ts'])).toEqual([]);
    expect(names(['apps/ops/src/pages/sign-in.tsx'])).toEqual(['ui-reviewer']);
    expect(names(['src/modules/x/y.ts'], 'proof A7 reaches PASS')).toEqual(['independent-reviewer']);
  });

  it('flags AI and co-author lines in commit text', () => {
    expect(forbiddenInMessage('Fix a thing\n\nCo-Authored-By: Someone')).toEqual(['Co-Authored-By line']);
    expect(forbiddenInMessage('Fix a thing\n\nGenerated with a tool')).toEqual(['"Generated with" line']);
    expect(forbiddenInMessage('Fix a thing in simple words')).toEqual([]);
  });

  it('lists the tasks of a milestone file with their status', () => {
    const tasks = milestoneTasks(FILE);
    expect(tasks.map((t) => t.id)).toEqual(['M9-01', 'M9-02', 'M9-03']);
    expect(tasks.filter((t) => t.statusKind === 'done')).toHaveLength(1);
  });
});
