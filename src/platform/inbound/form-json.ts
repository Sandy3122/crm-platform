// The JSON body of the two form routes (M16-04): the public hosted form and `POST /v1/form-submissions`.
//
// Fastify refuses a body with a `__proto__` key, or a `constructor` with a `prototype`, anywhere in it (400): a guard against
// code that merges objects. For the answers that stays exactly so. But a visit is an extra that a website can fill with
// anything, and a visit may never change the answer to a form: such keys inside `visit` are removed instead, and the visit is
// read by readVisitEnvelope, which copies known names only. `JSON.parse` itself makes such a key an own property and never
// touches a prototype; the walk below is iterative, so a deeply nested body cannot overflow the stack.
// Nothing here logs: a body is personal data.
import type { FastifyRequest } from 'fastify';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null;

const isPoison = (holder: Obj, key: string): boolean =>
  key === '__proto__' ||
  (key === 'constructor' && isObj(holder[key]) && Object.hasOwn(holder[key] as Obj, 'prototype'));

/** Walks a parsed value; with `remove`, deletes the poisoned keys, else answers whether there is one. */
function walk(root: unknown, remove: boolean): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (!isObj(v)) continue;
    for (const key of Object.keys(v)) {
      if (isPoison(v, key)) {
        if (!remove) return true;
        delete v[key];
        continue;
      }
      if (isObj(v[key])) stack.push(v[key]);
    }
  }
  return false;
}

const badBody = (): Error => Object.assign(new Error('the body is not usable JSON'), { statusCode: 400 });

/** The parsed body: a poisoned key outside `visit` is refused (400, as Fastify does), one inside `visit` removed. */
export function parseFormJson(text: string): unknown {
  let body: unknown;
  try {
    // a leading byte order mark is dropped, as Fastify's own parser does
    body = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw badBody();
  }
  if (!isObj(body) || Array.isArray(body)) {
    if (walk(body, false)) throw badBody();
    return body;
  }
  for (const key of Object.keys(body)) {
    if (key === 'visit') continue;
    if (isPoison(body, key) || walk(body[key], false)) throw badBody();
  }
  if (Object.hasOwn(body, 'visit')) walk(body.visit, true);
  return body;
}

/** Fastify's content-type parser for `application/json` in a form route's own scope. */
export function formJsonParser(
  _req: FastifyRequest,
  text: string,
  done: (err: Error | null, body?: unknown) => void,
): void {
  try {
    done(null, parseFormJson(text));
  } catch (e) {
    done(e instanceof Error ? e : badBody());
  }
}
