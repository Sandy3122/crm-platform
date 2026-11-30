// A sentence with values that may run the other way (a month name, a number list) inside text that reads right to left
// or left to right. Each such value is wrapped in <bdi>, so it keeps its own direction and does not reorder the words
// around it (a month in Arabic inside an English sentence, or a number list inside an Arabic one). The sentence stays
// ONE message: the values go in as placeholders and the words around them are the translator's.
import { Fragment, type ReactNode } from 'react';
import { t } from '@/records/t';

const MARK = '\u0001';
const PART = new RegExp(`${MARK}([A-Za-z0-9_]+)${MARK}`, 'g');

export function isolated(
  id: string,
  message: string,
  values: Record<string, string | number>,
  isolate: readonly string[],
): ReactNode {
  const marked: Record<string, string | number> = { ...values };
  for (const name of isolate) marked[name] = `${MARK}${name}${MARK}`;
  const text = t(id, message, marked);
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(PART)) {
    const name = m[1] ?? '';
    if (m.index > last) out.push(<Fragment key={`t${n}`}>{text.slice(last, m.index)}</Fragment>);
    out.push(<bdi key={`b${n}`}>{values[name]}</bdi>);
    last = m.index + m[0].length;
    n++;
  }
  if (last < text.length) out.push(<Fragment key={`t${n}`}>{text.slice(last)}</Fragment>);
  return out;
}
