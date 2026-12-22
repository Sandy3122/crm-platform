// A small stand-in for `tailwind-merge` (M11-16: the same job in a fraction of the size, which keeps the app inside its
// 560 kB script budget). The group names, the values each group accepts and the conflict table follow tailwind-merge 3.x
// (MIT licence, Dany Castillo).
//
// What it does: when one class list holds two classes that set the same style, the later one wins and the earlier one
// is dropped (`cn('px-2 text-sm', props.className)` with `px-4` in the props keeps `px-4`). Two classes clash only when
// their modifiers match too (`hover:px-4` never removes `px-2`), and `!` keeps its own slot.
//
// What it does not do: it covers the groups the app and its shadcn components use, not every Tailwind group (no
// masks, perspective, container queries, logical sizes and the like). A class it does not know is kept and never
// removes another, so a gap means two clashing classes both reach the page and the CSS order decides. The one real
// risk is the other way round: a class it knows wrongly (placed in a group tailwind-merge does not use) could remove
// a class that tailwind-merge keeps. `class-merge.test.ts` guards that by comparing both functions on every pair of
// class lists found in the source files (plain strings, template strings and multi-line lists) and on a list of edge
// cases, so a new component that needs a rule not written here turns that test red.

const isNumber = (v: string) => !!v && !Number.isNaN(Number(v));
const TSHIRT = /^(\d+(\.\d+)?)?(xs|sm|md|lg|xl)$/;
const LENGTH =
  /\d+(%|px|r?em|[sdl]?v([hwib]|min|max)|pt|pc|in|cm|mm|cap|ch|ex|r?lh|cq(w|h|i|b|min|max))|\b(calc|min|max|clamp)\(.+\)|^0$/;
const COLOR_FN = /^(rgba?|hsla?|hwb|(ok)?(lab|lch)|color-mix|color|light-dark)\(.+\)$/;
const SHADOW = /^(inset_)?-?((\d+)?\.?(\d+)[a-z]+|0)_-?((\d+)?\.?(\d+)[a-z]+|0)/;
const IMAGE = /^(url|image|image-set|cross-fade|element|(repeating-)?(linear|radial|conic)-gradient)\(.+\)$/;
const ARB = /^\[(?:(\w[\w-]*):)?(.+)\]$/i;
const VAR = /^\((?:(\w[\w-]*):)?(.+)\)$/i;

/** `[label:value]`: true when it has a label from `labels`, or no label and a value that passes `onValue`. */
function val(v: string, labels: string[], onValue: (x: string) => boolean): boolean {
  const m = ARB.exec(v);
  return !!m && (m[1] ? labels.includes(m[1]) : onValue(m[2] as string));
}
/** `(label:--var)`: true when it has a label from `labels`, or no label and `bare` is set. */
function vr(v: string, labels: string[], bare = false): boolean {
  const m = VAR.exec(v);
  return !!m && (m[1] ? labels.includes(m[1]) : bare);
}
const never = () => false;
const always = () => true;

/** The kinds of value a class can take after its prefix; rows below name them as `#key`. */
const CHECK: Record<string, (v: string) => boolean> = {
  n: isNumber,
  i: (v) => !!v && Number.isInteger(Number(v)),
  f: (v) => /^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(v),
  sp: (v) => v === 'px' || isNumber(v),
  ts: (v) => TSHIRT.test(v),
  pc: (v) => v.endsWith('%') && isNumber(v.slice(0, -1)),
  scr: (v) => v.startsWith('screen-') && TSHIRT.test(v.slice(7)),
  a: (v) => ARB.test(v),
  av: (v) => ARB.test(v) || VAR.test(v),
  al: (v) => val(v, ['length'], (x) => LENGTH.test(x) && !COLOR_FN.test(x)) || vr(v, ['length']),
  an: (v) => val(v, ['number'], isNumber),
  aw: (v) => val(v, ['number', 'weight'], always) || vr(v, ['number', 'weight'], true),
  af: (v) => val(v, ['family-name'], never) || vr(v, ['family-name']),
  ap: (v) => val(v, ['position', 'percentage'], never) || vr(v, ['position', 'percentage']),
  as: (v) => val(v, ['length', 'size', 'bg-size'], never) || vr(v, ['length', 'size', 'bg-size']),
  ai: (v) => val(v, ['image', 'url'], (x) => IMAGE.test(x)) || vr(v, ['image', 'url']),
  ash: (v) => val(v, ['shadow'], (x) => SHADOW.test(x)) || vr(v, ['shadow'], true),
  bgi: (v) =>
    /^(?:linear-(?:to-(?:t|tr|r|br|b|bl|l|tl)|\d+|\[.+\]|\(.+\))|radial(?:-\[.+\]|-\(.+\))?|conic(?:-\d+|-\[.+\]|-\(.+\))?)$/.test(
      v,
    ),
  plain: (v) => !ARB.test(v) && !VAR.test(v),
  any: always,
};

/** One-word classes and the group they set. */
const WORDS: [string, string][] = [
  [
    'display',
    'block inline-block inline flex inline-flex table inline-table table-caption table-cell table-column table-column-group table-footer-group table-header-group table-row-group table-row flow-root grid inline-grid contents list-item hidden',
  ],
  ['container', 'container'],
  ['sr', 'sr-only not-sr-only'],
  ['isolation', 'isolate isolation-auto'],
  ['position', 'static fixed absolute relative sticky'],
  ['visibility', 'visible invisible collapse'],
  ['font-smoothing', 'antialiased subpixel-antialiased'],
  ['font-style', 'italic not-italic'],
  ['fvn-normal', 'normal-nums'],
  ['fvn-ordinal', 'ordinal'],
  ['fvn-slashed-zero', 'slashed-zero'],
  ['fvn-figure', 'lining-nums oldstyle-nums'],
  ['fvn-spacing', 'proportional-nums tabular-nums'],
  ['fvn-fraction', 'diagonal-fractions stacked-fractions'],
  ['text-decoration', 'underline overline line-through no-underline'],
  ['text-transform', 'uppercase lowercase capitalize normal-case'],
  ['text-overflow', 'truncate text-ellipsis text-clip'],
  ['ring-w-inset', 'ring-inset'],
  ['space-x-reverse', 'space-x-reverse'],
  ['space-y-reverse', 'space-y-reverse'],
  ['divide-x-reverse', 'divide-x-reverse'],
  ['divide-y-reverse', 'divide-y-reverse'],
  ['translate-none', 'translate-none'],
  ['scale-3d', 'scale-3d'],
  ['touch-pz', 'touch-pinch-zoom'],
];

const SP = '#av #sp';
const SIZE = 'auto full dvw dvh lvw lvh svw svh min max fit #f #av #sp';
const INSET = 'full auto #f #av #sp';
const POS =
  'center top bottom left right top-left left-top top-right right-top bottom-right right-bottom bottom-left left-bottom';
const BLEND =
  'normal multiply screen overlay darken lighten color-dodge color-burn hard-light soft-light difference exclusion hue saturation color luminosity';
const ALIGN = 'start end center stretch center-safe end-safe';
const SPREAD = 'start end center between around evenly stretch baseline center-safe end-safe';
const CORNERS = 'none full #ts #av';
const SIDES = ['x', 'y', 's', 'e', 'bs', 'be', 't', 'r', 'b', 'l'];

const LIT = new Map<string, string>();
const RULES = new Map<string, { group: string; checks: ((v: string) => boolean)[] }[]>();

/**
 * Registers `prefixes` (space separated): `values` are the words (`word`: the class `prefix-word`), `_` (the bare
 * prefix) and `#kind` checks that can follow the prefix. The group is `group`, or the prefix itself.
 * Rows of one prefix are tried in the order they are added, as in tailwind-merge (colours, which accept anything, last).
 */
function add(values: string, prefixes: string, group?: string): void {
  for (const prefix of prefixes.split(' ')) {
    const g = group ?? prefix;
    const checks: ((v: string) => boolean)[] = [];
    for (const token of values.split(' ')) {
      if (token === '_') LIT.set(prefix, g);
      else if (token[0] === '#') checks.push(CHECK[token.slice(1)] as (v: string) => boolean);
      else LIT.set(`${prefix}-${token}`, g);
    }
    if (checks.length) RULES.set(prefix, [...(RULES.get(prefix) ?? []), { group: g, checks }]);
  }
}

for (const [group, words] of WORDS) for (const w of words.split(' ')) LIT.set(w, group);

add('auto square #f #av video', 'aspect');
add('#n auto #av #ts', 'columns');
add('slice clone', 'box-decoration');
add('border content', 'box');
add('right left none start end', 'float');
add('left right both none start end', 'clear');
add('contain cover fill none scale-down', 'object', 'object-fit');
add(`${POS} #av`, 'object', 'object-position');
add('auto hidden clip visible scroll', 'overflow overflow-x overflow-y');
add('auto contain none', 'overscroll overscroll-x overscroll-y');
add(INSET, 'inset inset-x inset-y inset-bs inset-be top right bottom left');
add(INSET, 'inset-s start', 'start');
add(INSET, 'inset-e end', 'end');
add('auto #i #av', 'z');
add(`${INSET} #ts`, 'basis');
add('row row-reverse col col-reverse', 'flex', 'flex-direction');
add('nowrap wrap wrap-reverse', 'flex', 'flex-wrap');
add('auto initial none #n #f #a', 'flex');
add('_ #n #av', 'grow shrink');
add('first last none #i #av', 'order');
add('none subgrid #i #av', 'grid-cols grid-rows');
add('auto #i #av', 'col', 'col-start-end');
add('auto #i #av', 'row', 'row-start-end');
add('full #i #av', 'col-span', 'col-start-end');
add('full #i #av', 'row-span', 'row-start-end');
add('auto #i #av', 'col-start col-end row-start row-end');
add('row col dense row-dense col-dense', 'grid-flow');
add('auto min max fr #av', 'auto-cols auto-rows');
add(
  SP,
  'p px py ps pe pbs pbe pt pr pb pl gap gap-x gap-y space-x space-y indent border-spacing border-spacing-x border-spacing-y scroll-m scroll-mx scroll-my scroll-ms scroll-me scroll-mbs scroll-mbe scroll-mt scroll-mr scroll-mb scroll-ml scroll-p scroll-px scroll-py scroll-ps scroll-pe scroll-pbs scroll-pbe scroll-pt scroll-pr scroll-pb scroll-pl',
);
add(`auto ${SP}`, 'm mx my ms me mbs mbe mt mr mb ml');
add(`normal ${SPREAD}`, 'justify', 'justify-content');
add(`normal ${ALIGN}`, 'justify-items');
add(`auto ${ALIGN}`, 'justify-self place-self');
add(`normal ${SPREAD}`, 'content', 'align-content');
add('none #av', 'content');
add(SPREAD, 'place-content');
add(`${ALIGN} baseline`, 'place-items');
add(`${ALIGN} baseline baseline-last`, 'items', 'align-items');
add(`auto ${ALIGN} baseline baseline-last`, 'self', 'align-self');
add(SIZE, 'size');
add(`screen #ts ${SIZE}`, 'w');
add(`screen none #ts ${SIZE}`, 'min-w');
add(`screen none prose #scr #ts ${SIZE}`, 'max-w');
add(`screen lh ${SIZE}`, 'h');
add(`screen lh none ${SIZE}`, 'min-h max-h');
add('base #ts #al', 'text', 'font-size');
add('left center right justify start end', 'text', 'text-alignment');
add('wrap nowrap balance pretty', 'text', 'text-wrap');
add('thin extralight light normal medium semibold bold extrabold black #aw', 'font', 'font-weight');
add('#af #plain', 'font', 'font-family');
add('tighter tight normal wide wider widest #av', 'tracking');
add('none #n #an #av', 'line-clamp');
add(`none tight snug normal relaxed loose ${SP}`, 'leading');
add('none #av', 'list-image');
add('inside outside', 'list', 'list-style-position');
add('disc decimal none #av', 'list', 'list-style-type');
add('solid dashed dotted double wavy', 'decoration', 'text-decoration-style');
add('from-font auto #n #al', 'decoration', 'text-decoration-thickness');
add('auto #n #av', 'underline-offset');
add('baseline top middle bottom text-top text-bottom sub super #av', 'align', 'vertical-align');
add('normal nowrap pre pre-line pre-wrap break-spaces', 'whitespace');
add('normal words all keep', 'break');
add('break-word anywhere normal', 'wrap');
add('none manual auto', 'hyphens');
add('fixed local scroll', 'bg', 'bg-attachment');
add('border padding content text', 'bg-clip');
add('border padding content', 'bg-origin');
add(`${POS} #ap`, 'bg', 'bg-position');
add('#av', 'bg-position');
add('no-repeat repeat repeat-x repeat-y repeat-space repeat-round', 'bg', 'bg-repeat');
add('auto cover contain #as', 'bg', 'bg-size');
add('#av', 'bg-size');
add('none #bgi #ai', 'bg', 'bg-image');
for (const p of ['from', 'via', 'to']) add('#pc #al', p, `${p}-pos`);
add(
  `_ ${CORNERS}`,
  'rounded rounded-s rounded-e rounded-t rounded-r rounded-b rounded-l rounded-ss rounded-se rounded-ee rounded-es rounded-tl rounded-tr rounded-br rounded-bl',
);
add('_ #n #al', 'divide-x divide-y');
add('solid dashed dotted double hidden none', 'divide', 'divide-style');
add('solid dashed dotted double hidden none', 'border', 'border-style');
add('collapse separate', 'border', 'border-collapse');
for (const side of ['', ...SIDES])
  add('_ #n #al', side ? `border-${side}` : 'border', `border-w${side && `-${side}`}`);
add('solid dashed dotted double none hidden', 'outline', 'outline-style');
add('#n #av', 'outline-offset');
add('_ #n #al', 'outline', 'outline-w');
add('_ #n #al', 'ring', 'ring-w');
add('_ #n #al', 'inset-ring', 'inset-ring-w');
add('#n #al', 'ring-offset', 'ring-offset-w');
add('_ inner none #ts #ash', 'shadow');
add('none #ts #ash', 'inset-shadow text-shadow');
add('_ none #ts #ash', 'drop-shadow');
add(
  '#n #av',
  'opacity brightness contrast hue-rotate saturate backdrop-brightness backdrop-contrast backdrop-hue-rotate backdrop-opacity backdrop-saturate',
);
add(BLEND, 'mix-blend bg-blend');
add('_ none #av', 'filter backdrop-filter');
add('_ none #ts #av', 'blur backdrop-blur');
add('_ #n #av', 'grayscale invert sepia backdrop-grayscale backdrop-invert backdrop-sepia');
add('_ all colors opacity shadow transform none #av', 'transition');
add('normal discrete', 'transition', 'transition-behavior');
add('initial #n #av', 'duration');
add('linear initial in out in-out #av', 'ease');
add('#n #av', 'delay');
add('none spin ping pulse bounce #av', 'animate');
add('none #n #av', 'rotate rotate-x rotate-y rotate-z scale scale-x scale-y scale-z');
add('#n #av', 'skew skew-x skew-y');
add('_ none gpu cpu #av', 'transform');
add('3d flat', 'transform', 'transform-style');
add(`${POS} #av`, 'origin');
add('full #f #av #sp', 'translate translate-x translate-y translate-z');
add('none auto', 'appearance');
add('fixed content', 'field-sizing');
add('auto none', 'pointer-events');
add('_ none y x', 'resize');
add('auto smooth', 'scroll', 'scroll-behavior');
add('start end center align-none', 'snap', 'snap-align');
add('normal always', 'snap', 'snap-stop');
add('none x y both', 'snap', 'snap-type');
add('mandatory proximity', 'snap', 'snap-strictness');
add('auto none manipulation', 'touch');
add('x left right', 'touch-pan', 'touch-x');
add('y up down', 'touch-pan', 'touch-y');
add('none text all auto', 'select');
add('auto scroll contents transform #av', 'will-change');
add(
  'auto default pointer wait text move help not-allowed none context-menu progress cell crosshair vertical-text alias copy no-drop grab grabbing all-scroll col-resize row-resize n-resize e-resize s-resize w-resize ne-resize nw-resize se-resize sw-resize ew-resize ns-resize nesw-resize nwse-resize zoom-in zoom-out #av',
  'cursor',
);
add('#n #al #an', 'stroke', 'stroke-w');
// colours accept any value, so they come last for their prefix
add('#any', 'text', 'text-color');
add('#any', 'bg', 'bg-color');
add('#any', 'placeholder', 'placeholder-color');
add('#any', 'border', 'border-color');
for (const side of SIDES) add('#any', `border-${side}`, `border-color-${side}`);
add('#any', 'divide', 'divide-color');
add('#any', 'outline', 'outline-color');
add('#any', 'ring', 'ring-color');
add('#any', 'ring-offset', 'ring-offset-color');
add('#any', 'inset-ring', 'inset-ring-color');
add('#any', 'shadow', 'shadow-color');
add('#any', 'inset-shadow', 'inset-shadow-color');
add('#any', 'text-shadow', 'text-shadow-color');
add('#any', 'drop-shadow', 'drop-shadow-color');
add('#any', 'decoration', 'text-decoration-color');
add('#any', 'accent caret');
add('none #any', 'fill stroke');
for (const p of ['from', 'via', 'to']) add('#any', p, `${p}-color`);

/** The group a class (without modifiers, `!` or `/postfix`) sets, or undefined for a class we do not know. */
export function groupOf(base: string): string | undefined {
  const c = base.startsWith('-') && base.length > 1 ? base.slice(1) : base;
  if (c.startsWith('[') && c.endsWith(']')) return `arbitrary..${c.slice(1, c.indexOf(':'))}`;
  const word = LIT.get(c);
  if (word) return word;
  for (let i = c.lastIndexOf('-'); i > 0; i = c.lastIndexOf('-', i - 1)) {
    const value = c.slice(i + 1);
    for (const rule of RULES.get(c.slice(0, i)) ?? [])
      if (rule.checks.some((check) => check(value))) return rule.group;
  }
  return undefined;
}

const CONFLICTS: Record<string, string> = {
  overflow: 'overflow-x overflow-y',
  overscroll: 'overscroll-x overscroll-y',
  inset: 'inset-x inset-y inset-bs inset-be start end top right bottom left',
  'inset-x': 'start end right left',
  'inset-y': 'inset-bs inset-be top bottom',
  flex: 'basis grow shrink',
  gap: 'gap-x gap-y',
  p: 'px py ps pe pbs pbe pt pr pb pl',
  px: 'ps pe pr pl',
  py: 'pbs pbe pt pb',
  m: 'mx my ms me mbs mbe mt mr mb ml',
  mx: 'ms me mr ml',
  my: 'mbs mbe mt mb',
  size: 'w h',
  'font-size': 'leading',
  'fvn-normal': 'fvn-ordinal fvn-slashed-zero fvn-figure fvn-spacing fvn-fraction',
  'fvn-ordinal': 'fvn-normal',
  'fvn-slashed-zero': 'fvn-normal',
  'fvn-figure': 'fvn-normal',
  'fvn-spacing': 'fvn-normal',
  'fvn-fraction': 'fvn-normal',
  'line-clamp': 'display overflow',
  rounded:
    'rounded-s rounded-e rounded-t rounded-r rounded-b rounded-l rounded-ss rounded-se rounded-ee rounded-es rounded-tl rounded-tr rounded-br rounded-bl',
  'rounded-s': 'rounded-ss rounded-es',
  'rounded-e': 'rounded-se rounded-ee',
  'rounded-t': 'rounded-tl rounded-tr',
  'rounded-r': 'rounded-tr rounded-br',
  'rounded-b': 'rounded-br rounded-bl',
  'rounded-l': 'rounded-tl rounded-bl',
  'border-spacing': 'border-spacing-x border-spacing-y',
  'border-w':
    'border-w-x border-w-y border-w-s border-w-e border-w-bs border-w-be border-w-t border-w-r border-w-b border-w-l',
  'border-w-x': 'border-w-s border-w-e border-w-r border-w-l',
  'border-w-y': 'border-w-bs border-w-be border-w-t border-w-b',
  'border-color':
    'border-color-x border-color-y border-color-s border-color-e border-color-bs border-color-be border-color-t border-color-r border-color-b border-color-l',
  'border-color-x': 'border-color-s border-color-e border-color-r border-color-l',
  'border-color-y': 'border-color-bs border-color-be border-color-t border-color-b',
  translate: 'translate-x translate-y translate-none',
  'translate-none': 'translate translate-x translate-y translate-z',
  'scroll-m':
    'scroll-mx scroll-my scroll-ms scroll-me scroll-mbs scroll-mbe scroll-mt scroll-mr scroll-mb scroll-ml',
  'scroll-mx': 'scroll-ms scroll-me scroll-mr scroll-ml',
  'scroll-my': 'scroll-mbs scroll-mbe scroll-mt scroll-mb',
  'scroll-p':
    'scroll-px scroll-py scroll-ps scroll-pe scroll-pbs scroll-pbe scroll-pt scroll-pr scroll-pb scroll-pl',
  'scroll-px': 'scroll-ps scroll-pe scroll-pr scroll-pl',
  'scroll-py': 'scroll-pbs scroll-pbe scroll-pt scroll-pb',
  touch: 'touch-x touch-y touch-pz',
  'touch-x': 'touch',
  'touch-y': 'touch',
  'touch-pz': 'touch',
};

const ORDER_SENSITIVE = new Set([
  '*',
  '**',
  'after',
  'backdrop',
  'before',
  'details-content',
  'file',
  'first-letter',
  'first-line',
  'marker',
  'placeholder',
  'selection',
]);

/** Splits `a:b:[c:d]:class/50!` into modifiers, `!`, class and the position of a `/` postfix. */
function parse(token: string) {
  const mods: string[] = [];
  let square = 0;
  let round = 0;
  let start = 0;
  let slash: number | undefined;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (square === 0 && round === 0) {
      if (ch === ':') {
        mods.push(token.slice(start, i));
        start = i + 1;
        continue;
      }
      if (ch === '/') {
        slash = i;
        continue;
      }
    }
    if (ch === '[') square++;
    else if (ch === ']') square--;
    else if (ch === '(') round++;
    else if (ch === ')') round--;
  }
  let base = mods.length === 0 ? token : token.slice(start);
  let important = false;
  if (base.endsWith('!')) {
    base = base.slice(0, -1);
    important = true;
  } else if (base.startsWith('!')) {
    base = base.slice(1);
    important = true;
  }
  return { mods, important, base, postfix: slash !== undefined && slash > start ? slash - start : undefined };
}

/** Modifiers in a fixed order, so `hover:focus:` and `focus:hover:` clash; order-sensitive ones and `[...]` stay put. */
function sortModifiers(mods: string[]): string[] {
  if (mods.length <= 1) return mods;
  const out: string[] = [];
  let run: string[] = [];
  for (const m of mods) {
    if (m[0] === '[' || ORDER_SENSITIVE.has(m)) {
      out.push(...run.sort(), m);
      run = [];
    } else run.push(m);
  }
  out.push(...run.sort());
  return out;
}

/** Joins class lists and drops a class when a later one sets the same style (same modifiers, same `!`). */
export function mergeClasses(list: string): string {
  const taken = new Set<string>();
  const kept: string[] = [];
  const tokens = list.trim().split(/\s+/);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i] as string;
    if (!token) continue;
    const { mods, important, base, postfix } = parse(token);
    const group = (postfix && groupOf(base.slice(0, postfix))) || groupOf(base);
    if (!group) {
      kept.push(token);
      continue;
    }
    const slot = `${sortModifiers(mods).join(':')}${important ? '!' : ''}`;
    if (taken.has(slot + group)) continue;
    taken.add(slot + group);
    for (const other of (CONFLICTS[group] ?? '').split(' ')) if (other) taken.add(slot + other);
    kept.push(token);
  }
  return kept.reverse().join(' ');
}
