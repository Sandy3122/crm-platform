// class-merge.ts stands in for tailwind-merge. This proves they agree: on the class lists written in the source files
// (a base from a shared component against any list that could be passed to it, and lists of one file against each
// other; plain strings, template strings and multi-line lists), and on a list of edge cases. A class the stand-in
// does not know is kept, so a gap shows up here as a difference.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { twMerge } from 'tailwind-merge';
import { describe, expect, it } from 'vitest';
import { mergeClasses } from './class-merge';

const SRC = join(import.meta.dirname, '..');

/** Prose, import paths and bare identifiers also look like class lists; a real list has two words or a value. */
const SINGLE =
  /^(flex|grid|block|hidden|inline|relative|absolute|fixed|sticky|static|truncate|italic|underline|uppercase|lowercase|capitalize|border|rounded|shadow|transition|outline|ring|resize|sr-only|isolate|contents|visible|invisible|grow|shrink|container)$/;
function isClassList(list: string): boolean {
  const tokens = list.split(/\s+/);
  if (list.includes(',') && !/\[[^\]]*,[^\]]*\]/.test(list)) return false; // a CSS selector list, not classes
  if (tokens.length > 1)
    return (
      tokens.every((t) => /^[!a-z0-9[(:-][\w:\-[\]()/.,%!&>*=+#"' @~|$^]*$/.test(t) && !/^[A-Z]/.test(t)) &&
      tokens.some((t) => /[-:[]/.test(t))
    );
  const t = list.replace(/^(?:[\w-]+:|\[[^\]]+\]:)+/, '');
  return SINGLE.test(t) || /(?:-\d|-\[|-\(|\/\d)/.test(t);
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.tsx?$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * The class lists inside one string literal. A template string with `${...}` is cut at each expression and a class
 * that touches an expression (`bg-${tone}`) is left out; a multi-line string is read as one list.
 */
function listsIn(literal: string): string[] {
  const parts = literal.split(/\$\{[^}]*\}/);
  const lists: string[] = [];
  parts.forEach((part, i) => {
    const tokens = part.split(/\s+/).filter(Boolean);
    if (i > 0 && !/^\s/.test(part)) tokens.shift();
    if (i < parts.length - 1 && !/\s$/.test(part)) tokens.pop();
    lists.push(tokens.join(' '));
  });
  return lists;
}

/** Every string in the source that looks like a list of classes, with the file it is in. */
function classLists(): { file: string; list: string }[] {
  const found = new Map<string, { file: string; list: string }>();
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(['"`])((?:(?!\1)[^\\])*?)\1/g)) {
      const literal = m[2] ?? '';
      if (literal.length > 1200 || (m[1] !== '`' && literal.includes('\n'))) continue;
      for (const list of listsIn(literal)) {
        if (!list || list.length > 400) continue;
        if (!/^[\w:\-[\]()/.,%!&>*=+#"' @~|$^]+$/.test(list)) continue;
        if (!isClassList(list)) continue;
        found.set(`${file}|${list}`, { file, list });
      }
    }
  }
  return [...found.values()];
}

/** Classes that can clash share a first word (`px-2` and `p-4`, `top-0` and `inset-0`): lists are paired by it. */
const FAMILY: Record<string, string> = {
  ...Object.fromEntries(['px', 'py', 'ps', 'pe', 'pbs', 'pbe', 'pt', 'pr', 'pb', 'pl'].map((k) => [k, 'p'])),
  ...Object.fromEntries(['mx', 'my', 'ms', 'me', 'mbs', 'mbe', 'mt', 'mr', 'mb', 'ml'].map((k) => [k, 'm'])),
  ...Object.fromEntries(['top', 'right', 'bottom', 'left', 'start', 'end'].map((k) => [k, 'inset'])),
  ...Object.fromEntries(['w', 'h', 'size', 'min', 'max'].map((k) => [k, 'size'])),
  ...Object.fromEntries(['basis', 'grow', 'shrink'].map((k) => [k, 'flex'])),
  ...Object.fromEntries(['leading', 'text'].map((k) => [k, 'text'])),
  ...Object.fromEntries(['divide', 'border', 'rounded', 'ring', 'outline', 'shadow'].map((k) => [k, k])),
  ...Object.fromEntries(
    [
      'tabular',
      'proportional',
      'normal',
      'ordinal',
      'slashed',
      'lining',
      'oldstyle',
      'diagonal',
      'stacked',
    ].map((k) => [k, 'fvn']),
  ),
  ...Object.fromEntries(['truncate', 'whitespace', 'break', 'wrap'].map((k) => [k, 'text'])),
  ...Object.fromEntries(
    ['hidden', 'block', 'inline', 'table', 'grid', 'contents', 'flow', 'list', 'line'].map((k) => [
      k,
      'display',
    ]),
  ),
  ...Object.fromEntries(['translate', '-translate'].map((k) => [k, 'translate'])),
};
function families(list: string): Set<string> {
  const out = new Set<string>();
  for (const token of list.split(' ')) {
    const base = token.replace(/^(?:[\w-]+:|\[[^\]]+\]:|\[&[^\]]*\]:)+/, '').replace(/^[!-]+/, '');
    const first = base.split('-')[0] ?? '';
    out.add(FAMILY[first] ?? first);
    if (first === 'flex') out.add('display');
  }
  return out;
}

/** Pairs `a b` of lists that share a family, once each, so the loop is short. */
function pairsByFamily(lists: string[]): string[] {
  const byFamily = new Map<string, string[]>();
  for (const list of new Set(lists))
    for (const f of families(list)) byFamily.set(f, [...(byFamily.get(f) ?? []), list]);
  const pairs = new Set<string>();
  for (const group of byFamily.values()) for (const a of group) for (const b of group) pairs.add(`${a} ${b}`);
  return [...pairs];
}

/** The classes the two functions treat differently, for a readable failure. */
function differences(pairs: string[]): string[] {
  const out = new Set<string>();
  for (const p of pairs) {
    const a = new Set(twMerge(p).split(' '));
    const b = new Set(mergeClasses(p).split(' '));
    for (const t of a)
      if (!b.has(t)) out.add(`dropped here, kept by tailwind-merge: ${t}  [${p.slice(0, 120)}]`);
    for (const t of b)
      if (!a.has(t)) out.add(`kept here, dropped by tailwind-merge: ${t}  [${p.slice(0, 120)}]`);
  }
  return [...out].slice(0, 12);
}

const differing = (pairs: string[]) => pairs.filter((p) => twMerge(p) !== mergeClasses(p));

describe('mergeClasses agrees with tailwind-merge', () => {
  const lists = classLists();

  it('finds the class lists it is meant to compare, including template and multi-line strings', () => {
    expect(lists.length).toBeGreaterThan(500);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text under test is a template string's source
    expect(listsIn('px-2 ${x} py-1 bg-${tone} text-sm')).toEqual(['px-2', 'py-1', 'text-sm']);
    expect(listsIn('flex\n  items-center\n  gap-2')).toEqual(['flex items-center gap-2']);
  });

  it('on every shared-component base against every class list in the app', { timeout: 60_000 }, () => {
    const bases = [
      ...new Set(lists.filter((l) => /\/components\/(ui|patterns)\//.test(l.file)).map((l) => l.list)),
    ];
    const all = [...new Set(lists.map((l) => l.list))];
    const bad: string[] = [];
    for (const a of bases) {
      const own = families(a);
      for (const b of all) if ([...families(b)].some((f) => own.has(f))) bad.push(`${a} ${b}`);
    }
    expect(differences(differing(bad))).toEqual([]);
  });

  it('on every pair of class lists inside one file', { timeout: 60_000 }, () => {
    const byFile = new Map<string, string[]>();
    for (const l of lists) byFile.set(l.file, [...(byFile.get(l.file) ?? []), l.list]);
    const bad: string[] = [];
    for (const group of byFile.values()) bad.push(...differing(pairsByFamily(group)));
    expect(differences(bad)).toEqual([]);
  });

  it('on the edge cases', () => {
    const cases = [
      'px-2 px-4',
      'p-2 px-4 py-1',
      'px-4 p-2',
      'hover:px-2 px-4',
      'hover:px-2 hover:px-4',
      'hover:focus:px-2 focus:hover:px-4',
      'before:px-2 after:px-4',
      '!px-2 px-4',
      'px-2! px-4',
      'text-sm text-lg',
      'text-sm/6 text-lg',
      'text-sm leading-6 text-lg/7',
      'text-[length:var(--text-sm)] text-sm',
      'text-[var(--color-ink)] text-[color:var(--color-muted)]',
      'text-[var(--color-ink)] text-sm',
      'text-red-500 text-center text-xs',
      'text-red-500/50 text-blue-500',
      'bg-red-500 bg-[var(--color-surface)] bg-none',
      'bg-[color-mix(in_srgb,var(--c)_12%,transparent)] bg-white',
      'border border-2 border-b border-[var(--x)]',
      'border-[length:2px] border-[color:var(--c)] border-solid',
      'border-x-2 border-s-4 border-red-500 border-x-red-500',
      'rounded rounded-lg rounded-t-md rounded-[var(--r)]',
      'rounded-t-md rounded',
      'flex inline-flex block hidden',
      'flex-1 grow shrink-0 basis-0',
      'gap-2 gap-x-4 gap-y-1',
      'gap-x-4 gap-2',
      'w-full w-1/2 w-[10px]',
      'size-4 w-3 h-5',
      'w-3 size-4',
      'min-w-0 max-w-sm',
      '-mt-1 mt-2 -ms-1',
      'inset-0 top-1 start-2 inset-x-1',
      'ring ring-2 ring-red-500 ring-offset-2 ring-offset-white',
      'outline outline-2 outline-none outline-red-500 outline-offset-2',
      'shadow shadow-md shadow-[var(--s)] shadow-red-500 shadow-[0_0_1px_red]',
      'font-medium font-semibold font-sans font-[500]',
      'tabular-nums normal-nums',
      'truncate text-ellipsis whitespace-nowrap',
      'opacity-50 opacity-100',
      'translate-x-1 translate-y-1 -translate-x-2',
      'transition transition-colors duration-200 ease-in',
      'overflow-hidden overflow-x-auto overflow-y-visible',
      'cursor-pointer cursor-default',
      'items-center items-start justify-center justify-between',
      'grid-cols-2 grid-cols-[1fr_2fr] col-span-2 col-start-1',
      'z-10 z-50 z-[100]',
      '[&>svg]:size-4 [&>svg]:size-5',
      '[mask-type:alpha] [mask-type:luminance]',
      'data-[focused]:bg-red-500 data-[focused]:bg-blue-500 bg-green-500',
      'group-hover:text-sm text-lg',
      'unknown-class another-one px-2 px-3',
      'flex  flex',
      '',
      '  px-2  ',
      'leading-6 text-lg',
      'text-sm leading-5 text-base',
      'leading-tight text-sm/6',
      'border-x-2 border-0',
      'border-y border-2',
      'border-r-2 border-0',
      'border-l border-x-0',
      'border-x-red-500 border-blue-500',
      'border-t-red-500 border-blue-500',
      'border-b border-y-0',
      'space-x-2 space-x-4',
      'space-y-2 space-y-4',
      'ease-in ease-out',
      'delay-100 delay-200',
      'origin-top origin-left',
      'aspect-square aspect-video',
      'line-clamp-2 line-clamp-3',
      'order-1 order-2',
      'grid-rows-2 grid-rows-3',
      'row-span-2 row-span-3',
      'col-end-2 col-end-3',
      'place-items-center place-items-start',
      'content-center content-start',
      'justify-items-center justify-items-start',
      'self-start self-end',
      'left-0 left-2',
      'right-0 end-0',
      'font-[Inter] font-bold',
      'flex-[2] flex-1',
      'scale-x-100 -scale-x-100',
      'rtl:-scale-x-100 rtl:scale-x-100',
      'text-body text-muted-foreground',
      'tracking-wide tracking-tight',
      'italic not-italic',
      'px-2 pe-4',
      'ps-2 px-4',
      'inset-s-0 inset-0',
      'size-4 size-5',
      'rtl:rotate-180 rotate-0',
      'dark:bg-x dark:bg-y',
      'data-[state=open]:animate-in data-[state=closed]:animate-out',
      'animate-in fade-in-0 animate-out',
      'zoom-in-95 zoom-out-95',
      'fade-in-0 fade-out-0',
      'slide-in-from-top-2 slide-in-from-bottom-2',
      'text-[13px] text-sm',
      'text-[length:var(--x)] text-[var(--y)]',
      'bg-[url(/x.png)] bg-red-500',
      'h-dvh h-svh',
      'min-h-dvh min-h-0',
      'max-w-screen-sm max-w-md',
      'outline-hidden outline-none',
      'outline-0 outline-2',
      'ring-0 ring-offset-0 ring-1',
      'shadow-xs shadow-none',
      'rounded-md rounded-[inherit]',
      'rounded-e-md rounded-e-none',
      'rounded-s-md rounded-ss-none',
      'transition-[color,box-shadow] transition-none',
      'transition-discrete transition-normal',
      'will-change-transform will-change-auto',
      'top-[50%] top-1/2',
      'gap-1.5 gap-2',
      'p-[3px] p-1',
      'size-(--x) size-4',
      'field-sizing-content field-sizing-fixed',
      'backdrop-blur-sm backdrop-blur',
      'shrink-0 flex-none',
      'basis-full flex-1',
      'grow-0 flex-1',
      'truncate whitespace-normal',
      'text-ellipsis truncate',
      'overflow-hidden text-ellipsis truncate',
      'sr-only not-sr-only',
      'hidden md:block',
      'md:hidden md:flex',
      'group-hover/item:px-2 group-hover/item:px-4',
      'text-balance text-wrap',
      'break-words wrap-break-word',
      'wrap-anywhere break-all',
      'decoration-2 decoration-red-500',
      'underline-offset-4 underline-offset-2',
      'accent-red-500 accent-blue-500',
      'caret-red-500 caret-blue-500',
      'scroll-my-1 scroll-my-2',
      'scroll-py-1 scroll-py-2',
      'tabular-nums proportional-nums',
      'opacity-0 opacity-[.5]',
      'cursor-[grab] cursor-pointer',
      'select-none select-text',
      'touch-none touch-auto',
      'appearance-none appearance-auto',
      'contain-strict contain-none',
      'isolate isolation-auto',
      'mix-blend-multiply mix-blend-normal',
      'list-inside list-outside',
      'pointer-events-none pointer-events-auto',
      'w-auto w-full',
      'in-data-[x]:px-2 in-data-[x]:px-3',
      'not-first:mt-2 not-first:mt-4',
      'nth-2:px-1 nth-2:px-2',
      'text-start text-end',
      '-mt-px mt-0',
      'inline-size-4',
      'bg-linear-to-r bg-none',
      'font-mono font-sans',
      '!font-bold font-normal',
      'font-bold! !font-normal',
      'rounded-l-md rounded-tl-none',
      'border-s border-e border-x-0',
      'border-e-0 border-x',
      'ring-inset ring-0',
      'inset-ring inset-ring-2',
      'inset-shadow-sm inset-shadow-none',
      'drop-shadow drop-shadow-md',
      'text-shadow-sm text-shadow-none',
      'animate-pulse animate-spin',
      'animate-in animate-out',
      'animate-none animate-in',
      'bg-[url(/a.svg)] bg-[var(--c)]',
      'bg-[image:var(--g)] bg-red-500',
      'text-[var(--text-sm)] text-[var(--color-ink)]',
      'text-[length:var(--text-sm)] text-[var(--color-ink)]',
      'px-2 hover:px-4 rtl:px-1 rtl:px-3',
      'dark:hover:bg-a hover:dark:bg-b',
      'font-[var(--w)] font-semibold',
      'font-[Inter] font-[Roboto]',
      'leading-[var(--x)] text-[length:var(--text-sm)]',
      'container container',
    ];
    for (const c of cases) expect(mergeClasses(c), c).toBe(twMerge(c));
  });
});
