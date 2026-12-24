// M16-08a1 criterion "no code reads a definition's steps past the one function": src/platform/automation/setups.ts is the
// ONLY file that may read the `steps` or `setups` of a stored automation definition (setupsOf, placedStepsOf, singleSetupSteps).
// If another file read them, it would see only the old form, or only the first Setup, and an automation in the new form would
// be checked, exported or run without its Setup 2 (rights, consent, anchors, retention and the export would miss it).
//
// How it looks (the files are read as syntax, as test/outbound-boundary.test.ts does; types, comments and names do not count).
// A file other than setups.ts is reported when it has
//   R1  `<x>.steps` or `<x>.setups` where `<x>` is called definition, draft_definition, def or d (also after `as`, `!`, `?.`):
//       `wf.definition.steps`, `definition?.steps`, `(row.draft_definition as WorkflowDefinition).steps`, `d.steps`;
//   R2  a cast or a parameter named like a definition whose type spells out `steps` / `setups`:
//       `x.definition as { steps: Step[] }`, `(definition: { steps: readonly Step[] })`;
//   R3  `const { steps } = <a definition>`;
//   R4  the text 'steps' or 'setups' alone as a string: `['steps', 'emits'].includes(k)`, `'steps' in d`, `d['steps']`;
//   R5  SQL text that reaches into it: `-> 'steps'`, `->> 'setups'`, `#> '{steps,0}'`, `$.steps`, `jsonb_path_query(.. steps ..)`,
//       a JSON text `{"steps":[]}`.
// Allowed WRITERS (below): they put the word in a string to write or to describe a definition; they are exempt from R4 and R5
// only, so a read of `.steps` in them is still reported.
// Not reported on purpose: other things called steps (a run's steps in retention, `shape.steps` of the reminders, the restore's
// stages, the data-migration steps), the name `steps` as an object key or a variable, an error field named in `bad('steps', ..)`
// or `{ field: 'steps' }`, and every type (`Pick<WorkflowDefinition, 'steps'>`).
// WHAT IT CANNOT SEE: an alias (`const x = definition; x.steps`), a receiver with another name (`row.json.steps`, `r.steps` of a
// SQL row), a key built at run time (`d[k]`, `Object.keys(d)`), a read through another library (`_.get(d, 'st' + 'eps')`),
// definitions in JSON, YAML or `.sql` files, and the web app (apps/web). It is a net for the usual ways to slip, not a proof;
// the proof is the behaviour tests (test/workflow-setups.test.ts) and the review.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** The one file that reads a definition's steps. */
const THE_FUNCTION = 'src/platform/automation/setups.ts';
/** Files that write or describe a definition in a string (exempt from R4 and R5 only), each with the reason. */
const ALLOWED_WRITERS: Record<string, string> = {
  'src/platform/automation/starters.ts': 'inserts the starter drafts as the text {"steps":[]}',
  'src/platform/automation/routes.ts':
    'the HTTP body schema names `steps` until the contract opens (M16-08d)',
};

const WORDS = new Set(['steps', 'setups']);
const DEFINITION_NAMES = new Set(['definition', 'draft_definition', 'def', 'd']);
const SQL_READ =
  /\$\.(steps|setups)\b|->>?\s*'(steps|setups)'|#>>?\s*'\{[^}]*\b(steps|setups)\b|jsonb_path_query[^)]*\b(steps|setups)\b|"(steps|setups)"\s*:/;

/** The last name of an expression, through parentheses, `!`, `as` and `?.`: `a.b.definition` is `definition`. */
function lastName(e: ts.Expression): string | undefined {
  let x: ts.Expression = e;
  for (;;) {
    if (
      ts.isParenthesizedExpression(x) ||
      ts.isNonNullExpression(x) ||
      ts.isAsExpression(x) ||
      ts.isSatisfiesExpression(x)
    )
      x = x.expression;
    else if (ts.isTypeAssertionExpression(x)) x = x.expression;
    else break;
  }
  if (ts.isIdentifier(x)) return x.text;
  if (ts.isPropertyAccessExpression(x)) return x.name.text;
  if (ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression))
    return x.argumentExpression.text;
  return undefined;
}
const hasWordMember = (t: ts.TypeNode | undefined): boolean =>
  t !== undefined &&
  ts.isTypeLiteralNode(t) &&
  t.members.some(
    (m) =>
      m.name !== undefined &&
      (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) &&
      WORDS.has(m.name.text),
  );

interface Finding {
  rule: 'R1' | 'R2' | 'R3' | 'R4' | 'R5';
  line: number;
  text: string;
}

/** What reads a definition's steps in one file (path relative to the repository root, with `/`). Empty for the one function. */
function readsOfSteps(path: string, source: string): Finding[] {
  if (path === THE_FUNCTION) return [];
  const writer = path in ALLOWED_WRITERS;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const out: Finding[] = [];
  const add = (rule: Finding['rule'], node: ts.Node) =>
    out.push({
      rule,
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      text: node.getText(file).replaceAll(/\s+/g, ' ').slice(0, 90),
    });
  const visit = (node: ts.Node): void => {
    // R2 looks at a type that is written out, so it comes before types are skipped
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && hasWordMember(node.type))
      add('R2', node);
    if (
      ts.isParameter(node) &&
      ts.isIdentifier(node.name) &&
      DEFINITION_NAMES.has(node.name.text) &&
      hasWordMember(node.type)
    )
      add('R2', node);
    if (ts.isTypeNode(node)) return; // `Pick<WorkflowDefinition, 'steps'>`, interfaces and property signatures are not reads
    if (
      ts.isPropertyAccessExpression(node) &&
      WORDS.has(node.name.text) &&
      DEFINITION_NAMES.has(lastName(node.expression) ?? '')
    )
      add('R1', node);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      DEFINITION_NAMES.has(lastName(node.initializer) ?? '') &&
      node.name.elements.some((el) => WORDS.has((el.propertyName ?? el.name).getText(file)))
    )
      add('R3', node);
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const parent = node.parent;
      const named =
        (ts.isCallExpression(parent) &&
          ts.isIdentifier(parent.expression) &&
          parent.expression.text === 'bad' &&
          parent.arguments[0] === node) ||
        (ts.isPropertyAssignment(parent) && parent.name.getText(file) === 'field');
      if (!writer) {
        if (ts.isStringLiteralLike(node) && WORDS.has(node.text) && !named && !ts.isImportDeclaration(parent))
          add('R4', node);
        if (SQL_READ.test(node.text)) add('R5', node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/** Every TypeScript file under src/ and tools/ of `root` that is not a test, read. */
function scanTree(root: string): string[] {
  const found: string[] = [];
  for (const dir of ['src', 'tools']) {
    let names: string[];
    try {
      names = readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' });
    } catch {
      continue; // no such folder in a small test tree
    }
    for (const name of names
      .filter((n) => /\.(ts|tsx|mts|cts)$/.test(n) && !/\.test\.tsx?$/.test(n) && !n.includes('node_modules'))
      .sort()) {
      const rel = relative(root, join(root, dir, name))
        .split('\\')
        .join('/');
      for (const f of readsOfSteps(rel, readFileSync(join(root, dir, name), 'utf8')))
        found.push(`${rel}:${f.line} ${f.rule} ${f.text}`);
    }
  }
  return found;
}

describe('only setups.ts reads the steps of a stored definition (M16-08a1)', () => {
  it('no file of src/ or tools/ but the one function reads them', () => {
    // each line is a file, its line, the rule and the text: move that read into setups.ts or go through setupsOf / placedStepsOf / singleSetupSteps
    expect(scanTree(join(import.meta.dirname, '..'))).toEqual([]);
  });

  it('names each way to read, in a file that is not the one function', () => {
    const reads = [
      'const s = wf.definition.steps;',
      'const s = definition?.steps;',
      'for (const x of d.steps) use(x);',
      'const n = (row.draft_definition as WorkflowDefinition).steps.length;',
      'const s = (w.definition as { steps: Step[] }).steps;',
      'const { steps } = w.definition as { steps: Step[] };',
      'const { steps: all } = definition;',
      'function f(definition: { steps: readonly Step[] }) {}',
      "const known = ['steps', 'emits'].includes(key);",
      "if ('steps' in d) use();",
      "const s = definition['steps'];",
      'const s = d.setups;',
      "const q = sql`select ${def} -> 'steps' -> 0`;",
      "const q = sql`select definition ->> 'setups' from platform.workflow`;",
      "const q = sql`select definition #> '{steps,0}' from x`;",
      "const q = sql`jsonb_path_query(d.def, '$.steps[*].params.role_id')`;",
      'const q = "select 1 from w where definition -> \'steps\' is not null";',
      'const q = sql`insert into w (definition) values (\'{"steps":[]}\')`;',
    ];
    for (const code of reads)
      expect(readsOfSteps('src/platform/automation/engine.ts', code), code).not.toEqual([]);
  });

  it('does not report other things called steps, types, comments, object keys or an error field', () => {
    const fine = [
      'const n = shape.steps.length;',
      'const first = reminderShape(x).steps[0];',
      'const s = r.steps?.[i];',
      'let steps = 0; steps += n; log({ count: steps });',
      'return { steps: [send] };',
      'const d = JSON.stringify({ steps: [] });',
      'interface ReminderShape { steps: ReminderStep[]; other: boolean }',
      "type Some = Pick<WorkflowDefinition, 'steps' | 'emits'>;",
      "bad('steps', 'required');",
      "throw new ProblemError('bad_request', { errors: [{ field: 'steps', code }] });",
      '// definition.steps is read in setups.ts',
      "const msg = 'These steps are only for a closed one.';",
      'const p = pinned?.steps[Number(run.step_index)];',
      'for (const s of steps) check(s);',
      'const q = sql`select count(*) from platform.workflow_run_step where run_id = ${id}`;',
    ];
    for (const code of fine)
      expect(readsOfSteps('src/platform/automation/engine.ts', code), code).toEqual([]);
  });

  it('the one function may read them; the same code anywhere else is reported', () => {
    const code = 'export const all = (definition: any) => definition.steps ?? definition.setups;';
    expect(readsOfSteps('src/platform/automation/setups.ts', code)).toEqual([]);
    expect(readsOfSteps('src/platform/automation/engine.ts', code).map((f) => f.rule)).toEqual(['R1', 'R1']);
    expect(readsOfSteps('src/platform/restore/reminders.ts', code)).not.toEqual([]);
    expect(readsOfSteps('tools/ops/anything.ts', code)).not.toEqual([]);
  });

  it('the named writers may name the word in a string, and still may not read', () => {
    const json = 'const v = sql`insert into w (definition) values (${\'{"steps":[]}\'})`;';
    const schema = "const body = { required: ['steps'], properties: { steps: {} } };";
    expect(readsOfSteps('src/platform/automation/starters.ts', json)).toEqual([]);
    expect(readsOfSteps('src/platform/automation/routes.ts', schema)).toEqual([]);
    expect(readsOfSteps('src/platform/automation/engine.ts', json)).not.toEqual([]); // anyone else: reported
    expect(readsOfSteps('src/platform/automation/engine.ts', schema)).not.toEqual([]);
    for (const writer of Object.keys(ALLOWED_WRITERS))
      expect(
        readsOfSteps(writer, 'const s = wf.definition.steps;').map((f) => f.rule),
        writer,
      ).toEqual(['R1']);
  });

  it('on a tree on disk, a planted read is found by file and line, a test file is not looked at, and a clean tree is clean', () => {
    const root = mkdtempSync(join(tmpdir(), 'crm-steps-reader-'));
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    try {
      put('src/platform/automation/setups.ts', 'export const x = (definition: any) => definition.steps;\n');
      put('src/platform/automation/clean.ts', 'export const y = 1;\n// definition.steps\n');
      put('tools/ops/helper.ts', 'export const z = (steps: number[]) => steps.length;\n');
      put('src/platform/automation/clean.test.ts', 'export const t = (wf: any) => wf.definition.steps;\n');
      expect(scanTree(root)).toEqual([]);
      put(
        'src/platform/restore/planted.ts',
        'const a = 1;\nexport const b = (wf: any) => wf.definition.steps;\n',
      );
      put(
        'tools/ops/planted-sql.ts',
        "export const q = sql`select definition -> 'steps' from platform.workflow`;\n",
      );
      expect(scanTree(root)).toEqual([
        expect.stringMatching(/^src\/platform\/restore\/planted\.ts:2 R1 /),
        expect.stringMatching(/^tools\/ops\/planted-sql\.ts:1 R5 /),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
