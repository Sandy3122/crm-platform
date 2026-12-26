// Zero-token helper for the /orchestrate pipeline (docs/build/ORCHESTRATION.md).
// Everything here is a fact that git, the task files or the file list can answer, so no model needs to be paid to
// work it out. Read-only: it never edits, commits or pushes.
//
//   node tools/orchestrate/run.ts preflight <TASK-ID>   can the task start? (git order, dependencies, gates, tier)
//   node tools/orchestrate/run.ts reviewers [<TASK-ID>]  which reviewers the changed files need
//   node tools/orchestrate/run.ts milestone <M1>         is the milestone complete and ready to release to prod?
//   node tools/orchestrate/run.ts done <TASK-ID>         mechanical definition-of-done checks before commit
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface TaskInfo {
  id: string;
  file: string;
  title: string;
  status: string;
  statusKind: 'todo' | 'done' | 'in-progress' | 'waived' | 'other';
  dependsOn: string[];
  ownWordsGate: string | null;
  reviewers: string;
  unchecked: string[];
  checked: number;
  text: string;
}

const ID = /\b[A-Z][A-Z0-9]*-\d+[a-z]?\b/g;

export function statusKind(status: string): TaskInfo['statusKind'] {
  const s = status.trim().toLowerCase();
  if (s.startsWith('done')) return 'done';
  if (s.startsWith('todo')) return 'todo';
  if (s.startsWith('in progress')) return 'in-progress';
  if (s.startsWith('waived')) return 'waived';
  return 'other';
}

export function parseTask(id: string, file: string, markdown: string): TaskInfo | null {
  const lines = markdown.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## ${id} `) || l === `## ${id}`);
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end < 0) end = lines.length;
  const section = lines.slice(start, end);
  const text = section.join('\n');
  const statusLine = section.find((l) => l.startsWith('Status:')) ?? '';
  const status = (statusLine.match(/^Status:\s*([^·]*)/)?.[1] ?? '').trim();
  const depends = statusLine.match(/Depends on:\s*([^·]*)/)?.[1] ?? '';
  return {
    id,
    file,
    title: (section[0] ?? '').replace(/^##\s*/, ''),
    status,
    statusKind: statusKind(status),
    dependsOn: depends.match(ID) ?? [],
    ownWordsGate: statusLine.match(/gate:\s*own-words\s*([^·]*)/)?.[1]?.trim() ?? null,
    reviewers: section.find((l) => l.startsWith('Reviewers:')) ?? '',
    unchecked: section.filter((l) => /^\s*- \[ \]/.test(l)).map((l) => l.trim().slice(0, 140)),
    checked: section.filter((l) => /^\s*- \[x\]/i.test(l)).length,
    text,
  };
}

export function milestoneTasks(markdown: string): { id: string; statusKind: TaskInfo['statusKind'] }[] {
  const ids = markdown.split('\n').flatMap((l) => l.match(/^## ([A-Z][A-Z0-9]*-\d+[a-z]?)\b/)?.[1] ?? []);
  return ids.flatMap((id) => {
    const t = parseTask(id, '', markdown);
    return t ? [{ id, statusKind: t.statusKind }] : [];
  });
}

export type Tier = 'M' | 'L';

// Tier L = the task touches isolation, migrations, work kinds, proofs or gates: the strong (and costly) models are
// worth it. Tier M = ordinary module work: cheaper models, fewer reviewers.
export function tierFromTask(text: string): Tier {
  const heavy =
    /\b(migration|row.level security|RLS|tenant table|new table|work kind|proof [AB]\d+|crm_\w+ role|BYPASSRLS|tools\/checks|release gate)\b/i;
  return heavy.test(text) ? 'L' : 'M';
}

export interface ReviewerNeed {
  reviewer: string;
  why: string;
}

export function reviewersFromPaths(paths: string[], taskText = ''): ReviewerNeed[] {
  const out: ReviewerNeed[] = [];
  const any = (re: RegExp) => paths.some((p) => re.test(p));
  const only = (re: RegExp) =>
    paths
      .filter((p) => re.test(p))
      .slice(0, 3)
      .join(', ');
  const iso =
    /^(migrations\/|tools\/db\/|src\/platform\/(db|tenancy|work|search|feed|cache|files|authz|events)\/|src\/.*\/routes\.ts$)/;
  if (any(iso)) out.push({ reviewer: 'isolation-auditor', why: only(iso) });
  const mig = /^migrations\/(current\.sql|committed\/)/;
  if (any(mig)) out.push({ reviewer: 'migration-reviewer', why: only(mig) });
  const ui = /^apps\/(web|ops)\/src\/(?!.*\.gen\.ts$)/;
  if (any(ui)) out.push({ reviewer: 'ui-reviewer', why: only(ui) });
  if (
    /\bproof [AB]\d+\b.*\bPASS\b|\bPASS\b.*\bproof [AB]\d+\b|milestone done|stage complete/is.test(taskText)
  ) {
    out.push({
      reviewer: 'independent-reviewer',
      why: 'the task claims a proof PASS, a milestone or a stage',
    });
  }
  return out;
}

export function forbiddenInMessage(message: string): string[] {
  const hits: string[] = [];
  if (/co-authored-by/i.test(message)) hits.push('Co-Authored-By line');
  if (/generated with|🤖/i.test(message)) hits.push('"Generated with" line');
  return hits;
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

function findTask(id: string): TaskInfo | null {
  const dir = 'docs/build';
  for (const f of readdirSync(dir).filter((n) => /^TASKS-.*\.md$/.test(n))) {
    const t = parseTask(id, join(dir, f), readFileSync(join(dir, f), 'utf8'));
    if (t) return t;
  }
  return null;
}

type Mark = 'PASS' | 'FAIL' | 'WARN';
const rows: string[] = [];
const row = (mark: Mark, name: string, detail: string) => rows.push(`${mark.padEnd(4)}  ${name}: ${detail}`);

function preflight(id: string): number {
  const task = findTask(id);
  if (!task) {
    row('FAIL', 'task', `${id} not found in docs/build/TASKS-*.md`);
    return finish();
  }
  const branch = run('git', ['branch', '--show-current']).out;
  run('git', ['fetch', 'origin']);
  const dirty = run('git', ['status', '--short'])
    .out.split('\n')
    .filter((l) => l && !l.endsWith('.DS_Store'));
  row(
    dirty.length === 0 ? 'PASS' : 'FAIL',
    'working tree',
    dirty.length === 0 ? 'clean' : `${dirty.length} changed files`,
  );

  const ready = run('bash', ['tools/git/branches.sh', 'ready']);
  row(
    ready.ok ? 'PASS' : 'FAIL',
    'branches:ready',
    ready.ok ? `ok on ${branch}` : ready.out.split('\n').slice(0, 3).join(' | '),
  );

  const prs = run('gh', ['pr', 'list', '--state', 'open', '--json', 'number,headRefName']);
  if (!prs.ok) row('WARN', 'open pull requests', 'gh not available or not signed in');
  else {
    const list = JSON.parse(prs.out || '[]') as { number: number; headRefName: string }[];
    row(
      list.length === 0 ? 'PASS' : 'WARN',
      'open pull requests',
      list.map((p) => `#${p.number} ${p.headRefName}`).join(', ') || 'none',
    );
  }

  row(task.statusKind === 'todo' ? 'PASS' : 'FAIL', 'task status', task.status || '(none)');
  for (const dep of task.dependsOn) {
    const d = findTask(dep);
    const merged = run('git', ['log', 'origin/main', '--oneline', '-1', `--grep=${dep}`]).out;
    const finished = d !== null && (d.statusKind === 'done' || d.statusKind === 'waived');
    // A finished task with no commit that names it (an own-words check, a waived task) is a WARN, not a block.
    const mark: Mark = finished ? (merged ? 'PASS' : 'WARN') : 'FAIL';
    row(
      mark,
      `depends on ${dep}`,
      d
        ? `status ${d.statusKind}, ${merged ? 'in origin/main' : 'no commit in origin/main names it (own-words check or waived?)'}`
        : 'not found',
    );
  }
  if (task.ownWordsGate) {
    const stage = existsSync('docs/status/STAGE17.md') ? readFileSync('docs/status/STAGE17.md', 'utf8') : '';
    const recorded = stage.toLowerCase().includes(task.ownWordsGate.toLowerCase().slice(0, 20));
    row(
      task.statusKind === 'waived' || recorded ? 'PASS' : 'WARN',
      'own-words gate',
      `${task.ownWordsGate} (${recorded ? 'recorded' : 'not found in STAGE17: ask the owner'})`,
    );
  } else row('PASS', 'own-words gate', 'none');

  const container = run('docker', ['ps', '--filter', 'name=postgres', '--format', '{{.Names}}']).out;
  const dbUp = container !== '' || run('pg_isready', ['-p', '54318']).ok;
  row(
    dbUp ? 'PASS' : 'WARN',
    'database',
    dbUp ? 'running' : 'not found (start it before tests: docker compose up -d, or npm run db:local)',
  );
  row('PASS', 'tier', `${tierFromTask(task.text)} (L = strong models and full reviewers; M = cheaper path)`);
  row('PASS', 'reviewers named by the task', task.reviewers.replace(/^Reviewers:\s*/, '') || '(none named)');
  return finish();
}

function changedPaths(): string[] {
  const a = run('git', ['diff', '--name-only', 'origin/main...HEAD']).out;
  const b = run('git', ['status', '--porcelain'])
    .out.split('\n')
    .map((l) => l.slice(3));
  return [...new Set([...a.split('\n'), ...b].filter(Boolean))];
}

function reviewers(id: string | undefined): number {
  const task = id ? findTask(id) : null;
  for (const r of reviewersFromPaths(changedPaths(), task?.text)) row('PASS', r.reviewer, r.why);
  if (rows.length === 0) row('PASS', 'reviewers', 'none needed by the changed files');
  return finish();
}

function done(id: string): number {
  const task = findTask(id);
  if (!task) {
    row('FAIL', 'task', `${id} not found`);
    return finish();
  }
  row(
    task.unchecked.length === 0 && task.checked > 0 ? 'PASS' : 'FAIL',
    'acceptance boxes',
    `${task.checked} ticked, ${task.unchecked.length} open${task.unchecked[0] ? `: ${task.unchecked[0]}` : ''}`,
  );
  const dirty = run('git', ['status', '--short'])
    .out.split('\n')
    .filter((l) => l && !l.endsWith('.DS_Store'));
  const bad = dirty.filter(
    (l) => /(^|\/)\.env|\.orchestration\/|settings\.local\.json/.test(l) && !l.startsWith('??'),
  );
  row(
    bad.length === 0 ? 'PASS' : 'FAIL',
    'files that must not be committed',
    bad.join(', ') || 'none staged or modified',
  );
  const log = run('git', ['log', 'origin/main..HEAD', '--format=%an <%ae>%x1f%B%x1e'])
    .out.split('\x1e')
    .map((c) => c.trim()) // git adds a newline after each record: without this every record after the first starts with it
    .filter(Boolean);
  const badAuthor = log.filter((c) => !c.startsWith('Seeram Sandeep <seeram87@gmail.com>')).length;
  const badText = log.flatMap((c) => forbiddenInMessage(c));
  row(
    badAuthor === 0 ? 'PASS' : 'FAIL',
    'commit author',
    `${log.length} commits, ${badAuthor} with another author`,
  );
  row(
    badText.length === 0 ? 'PASS' : 'FAIL',
    'commit text',
    badText.join(', ') || 'no AI or co-author lines',
  );
  const paths = changedPaths();
  const docs = paths.some((p) => /^docs\/(build|status)\//.test(p));
  row(
    docs ? 'PASS' : 'WARN',
    'task and status files',
    docs ? 'touched in this branch' : 'not touched: update the task file, STAGE17 and PROOFS',
  );
  const req = reviewersFromPaths(paths, task.text).map((r) => r.reviewer);
  row('PASS', 'reviewers required', req.join(', ') || 'none');
  row('PASS', 'files changed', `${paths.length}; commits should be 2-3 files each`);
  return finish();
}

function milestone(m: string): number {
  const file = join('docs/build', `TASKS-${m}.md`);
  if (!existsSync(file)) {
    row('FAIL', 'milestone file', `${file} not found`);
    return finish();
  }
  run('git', ['fetch', 'origin']);
  const tasks = milestoneTasks(readFileSync(file, 'utf8'));
  const open = tasks.filter((t) => t.statusKind !== 'done' && t.statusKind !== 'waived').map((t) => t.id);
  row(
    open.length === 0 && tasks.length > 0 ? 'PASS' : 'FAIL',
    'tasks done',
    `${tasks.length - open.length} of ${tasks.length}${open.length ? `; open: ${open.join(', ')}` : ''}`,
  );
  const unmerged = tasks
    .filter((t) => t.statusKind === 'done' || t.statusKind === 'waived')
    .filter((t) => run('git', ['log', 'origin/main', '--oneline', '-1', `--grep=${t.id}`]).out === '')
    .map((t) => t.id);
  row(
    unmerged.length === 0 ? 'PASS' : 'WARN',
    'done tasks named in origin/main',
    unmerged.length
      ? `no commit names: ${unmerged.join(', ')} (own-words checks or waived tasks have none)`
      : 'all',
  );
  const prod = run('git', ['rev-parse', '--verify', '-q', 'origin/prod']);
  if (!prod.ok) row('PASS', 'prod branch', 'does not exist yet: the first release creates it from main');
  else {
    const ff = run('git', ['merge-base', '--is-ancestor', 'origin/prod', 'origin/main']).ok;
    const ahead = run('git', ['rev-list', '--count', 'origin/prod..origin/main']).out;
    row(
      ff ? 'PASS' : 'FAIL',
      'prod can fast-forward',
      ff
        ? `main is ${ahead} commits ahead of prod`
        : 'prod has commits that are not in main: stop and ask the owner',
    );
  }
  row(
    'PASS',
    'next step',
    'independent-reviewer (milestone), then steward prod mode; deployment stays with the owner',
  );
  return finish();
}

function finish(): number {
  console.log(rows.join('\n'));
  return rows.some((r) => r.startsWith('FAIL')) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, id] = process.argv.slice(2);
  let code = 2;
  if (cmd === 'preflight' && id) code = preflight(id);
  else if (cmd === 'reviewers') code = reviewers(id);
  else if (cmd === 'done' && id) code = done(id);
  else if (cmd === 'milestone' && id) code = milestone(id);
  else console.error('usage: run.ts preflight <ID> | reviewers [<ID>] | done <ID> | milestone <M>');
  process.exit(code);
}
