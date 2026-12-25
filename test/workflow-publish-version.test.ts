// M16-08d, after the independent review: a publish goes live with the draft its editor saw, or not at all. A opens draft D1, B
// saves D2, A presses Publish: with the version A read (`If-Match`, the ETag of GET /v1/workflows/{id}) that is 412 and nothing
// goes live. Over HTTP, on real PostgreSQL 18. Synthetic data only; time from the TestClock; order forced by a held lock, never
// by a sleep.
//
//   1  a stale version is 412 `precondition_failed`: nothing live, no new version, no audit entry, no waiting run ended
//   2  the version the editor read publishes (also in its weak form); a malformed one is 412, as on the draft save
//   3  without If-Match the stored draft is published, as before (API clients)
//   4  a save, or a rename, that commits while a publish with the version is running: the publish is 412 and never puts a
//      draft live that its version did not name; and a save and a publish sent at the same moment, repeated
//   5  another business's automation is 404, with the header as without
//   6  a publish answers the ETag of the row as it left it: the next save with it works, after somebody else's save it is 412;
//      a replayed save or publish (same Idempotency-Key) answers the ETag of its original answer, not today's
//   7  a pause, an archive or the circuit breaker's pause that commits while a publish runs is never undone: the publish is
//      refused (412 with the version, 400 `stale` without) and rolls back; the same for a resume after another pause and a
//      rename after an archive (a status only changes from the one that was read; archive is final)
//
// Not covered: the words of any refusal; a publish that races a second publish (workflow-lifecycle tests).
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  type Answer,
  BUILDER,
  bootHttp,
  call,
  type Http,
  type Json,
  sessionFor,
} from './support/workflow-http.ts';
import { HOUR, step, type World, wait, world } from './support/workflow-lead.ts';

let h: Http;
beforeAll(async () => {
  h = await bootHttp();
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

const TRIGGER = 'inquiry.created';
/** letters only: seven random digits in a row look like a phone number, and a typed value that does is refused */
const unique = () =>
  uuidv7()
    .slice(-8)
    .replace(/\d/g, (d) => 'ghijklmnop'[Number(d)] as string);
const ref = (w: World) => `inquiry.cf_${w.field('note_a').id.replaceAll('-', '')}`;
const steps = (w: World, value: string): Json => ({
  steps: [step('s1', 'change_field', { field: ref(w), from: 'value', value })],
});
/** a live definition whose runs wait an hour, so a publish with `cancel_in_flight` has a run to end */
const waiting = (w: World): Json => ({
  steps: [wait('w1', HOUR), step('s1', 'change_field', { field: ref(w), from: 'value', value: 'later' })],
});
const viaCall = (
  cookie: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'GET',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => call(h, cookie, method, path, body, headers);

async function business(label: string) {
  const w = await world(h.lab, `${label}-${unique()}`);
  return { w, a: await sessionFor(h, w, BUILDER), b: await sessionFor(h, w, BUILDER) };
}
const make = async (cookie: string, definition: Json) => {
  const r = await viaCall(cookie, 'POST', '/v1/workflows', {
    name: `publish ${unique()}`,
    trigger_event: TRIGGER,
    definition,
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
};
const save = (cookie: string, id: string, definition: Json, headers: Record<string, string> = {}) =>
  viaCall(cookie, 'PUT', `/v1/workflows/${id}/draft`, { trigger_event: TRIGGER, definition }, headers);
const detail = (cookie: string, id: string) => viaCall(cookie, 'GET', `/v1/workflows/${id}`);
const publish = (cookie: string, id: string, headers: Record<string, string> = {}, body: Json = {}) =>
  viaCall(cookie, 'POST', `/v1/workflows/${id}/publish`, body, headers);
const live = async (cookie: string, id: string) => {
  const d = (await detail(cookie, id)).body;
  return {
    version: d.version as number,
    definition: d.definition as Json | null,
    draft: (d.draft as { definition: Json } | null)?.definition ?? null,
  };
};
const published = async (w: World, id: string) =>
  (
    await w.q<{ n: number }>(
      `select count(*)::int as n from platform.audit_log
        where tenant_id = $1 and action = 'workflow.published' and entity_id = $2`,
      [id],
    )
  )[0]?.n ?? 0;

/** how many backends of this database wait for a lock */
const lockWaiters = async (c: { query: (q: string) => Promise<{ rows: { n: number }[] }> }) =>
  (
    await c.query(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'`,
    )
  ).rows[0]?.n ?? 0;
const until = async (what: string, condition: () => Promise<boolean>) => {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`gave up waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

describe('a publish with the version its editor read', () => {
  it('a stale version is 412: nothing goes live, no new version, no audit entry, no waiting run is ended', async () => {
    const { w, a, b } = await business('publish-stale');
    const live0 = waiting(w);
    const id = await make(a, live0);
    expect((await publish(a, id)).status).toBe(200);
    await w.lead();
    await w.drain();
    const runsBefore = await w.runs(id);
    expect(
      runsBefore.map((r) => r.state),
      'the control: a run waits',
    ).toEqual(['waiting']);

    // A saves D1 and holds its version; B saves D2 after it
    const d1 = steps(w, 'one');
    const d2 = steps(w, 'two');
    const savedByA = await save(a, id, d1, { 'if-match': (await detail(a, id)).etag ?? '' });
    expect(savedByA.status, savedByA.text).toBe(204);
    const seenByA = savedByA.etag ?? '';
    expect(seenByA).not.toBe('');
    expect((await save(b, id, d2)).status).toBe(204);
    const auditBefore = await published(w, id);

    const r = await publish(a, id, { 'if-match': seenByA }, { cancel_in_flight: true });
    expect(r.status, r.text).toBe(412);
    expect(r.body.code).toBe('precondition_failed');
    const after = await live(a, id);
    expect(after.version, 'no new version').toBe(1);
    expect(after.definition, 'D2 did not go live').toEqual(live0);
    expect(after.draft, 'B’s draft is still the draft').toEqual(d2);
    expect((await viaCall(a, 'GET', `/v1/workflows/${id}/versions`)).body.data).toHaveLength(1);
    expect(await published(w, id), 'no audit entry').toBe(auditBefore);
    expect(await w.runs(id), 'the waiting run was not ended').toEqual(runsBefore);
  });

  it('the version the editor read publishes that draft, also in its weak form; a malformed value is 412', async () => {
    for (const form of ['as sent', 'weak'] as const) {
      const { w, a } = await business(`publish-right-${form}`);
      const id = await make(a, steps(w, 'zero'));
      const d1 = steps(w, 'one');
      const saved = await save(a, id, d1, { 'if-match': (await detail(a, id)).etag ?? '' });
      expect(saved.status, saved.text).toBe(204);
      const etag = saved.etag ?? '';
      expect(etag).toBe((await detail(a, id)).etag);

      const malformed = await publish(a, id, { 'if-match': 'not a version' });
      expect(malformed.status, `${form}: ${malformed.text}`).toBe(412);
      expect((await live(a, id)).version, `${form}: nothing published`).toBe(0);

      const r = await publish(a, id, { 'if-match': form === 'weak' ? `W/${etag}` : etag });
      expect(r.status, `${form}: ${r.text}`).toBe(200);
      expect(r.body.version).toBe(1);
      const after = await live(a, id);
      expect(after.definition, `${form}: the draft A saw is live`).toEqual(d1);
      expect(after.draft).toBeNull();
    }
  });

  it('without If-Match the stored draft is published, as before', async () => {
    const { w, a, b } = await business('publish-no-header');
    const id = await make(a, steps(w, 'one'));
    const d2 = steps(w, 'two');
    expect((await save(b, id, d2)).status).toBe(204);
    const r = await publish(a, id);
    expect(r.status, r.text).toBe(200);
    expect((await live(a, id)).definition).toEqual(d2);
  });
});

describe('a save or a rename during a publish with the version', () => {
  it.each([
    ['a save', 'save', true],
    ['a rename', 'rename', true],
    ['a rename, publish without the version', 'rename', false],
  ] as const)(
    '%s that commits after the publish has read the draft and before it writes: with the version the publish is 412 and nothing goes live',
    async (_name, what, withVersion) => {
      const { w, a, b } = await business(`publish-held-${what}-${withVersion}`);
      const d1 = steps(w, 'one');
      const d2 = steps(w, 'two');
      const id = await make(a, d1);
      const seen = (await detail(a, id)).etag ?? '';
      const before = await live(a, id);

      // a second connection holds the next version number of this automation, uncommitted: the publish has read its draft and
      // waits at its own insert of that version. The save or rename commits meanwhile. The holder skips its foreign-key
      // check (`replica`), so it holds no key lock on the automation: a rename changes a unique column and would queue behind it.
      const holder = await h.lab.t.raw('postgres');
      try {
        await holder.query('begin');
        await holder.query(`set local session_replication_role = replica`);
        await holder.query(
          `insert into platform.workflow_version
             (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at)
           values ($1, $2, 1, '{"steps": []}'::jsonb, $3, false, repeat('0', 64), now())`,
          [w.tenant.tenantId, id, TRIGGER],
        );
        const publishing = publish(a, id, withVersion ? { 'if-match': seen } : {});
        await until('the publish to wait for the held version', async () => (await lockWaiters(holder)) >= 1);
        const other =
          what === 'save'
            ? await save(b, id, d2, { 'if-match': seen })
            : await viaCall(
                b,
                'PATCH',
                `/v1/workflows/${id}`,
                { name: `renamed ${unique()}` },
                { 'if-match': seen },
              );
        expect(other.status, `the ${what} commits while the publish waits: ${other.text}`).toBe(204);
        await holder.query('rollback');
        const r = await publishing;
        const after = await live(a, id);
        if (!withVersion) {
          // the control: a rename never stopped a publish without the version, and does not now
          expect(r.status, r.text).toBe(200);
          expect(after.definition).toEqual(d1);
          return;
        }
        expect(r.status, r.text).toBe(412);
        expect(r.body.code).toBe('precondition_failed');
        expect(after.version, 'nothing was published').toBe(before.version);
        expect(after.definition).toEqual(before.definition);
        expect(after.draft, 'the draft is the one written last').toEqual(what === 'save' ? d2 : d1);
        expect(await published(w, id)).toBe(0);
      } finally {
        await holder.query('rollback').catch(() => undefined);
        await holder.end();
      }
    },
  );

  it('a save and a publish sent at the same moment, repeated: the publish never puts live a draft its version did not name', async () => {
    const { w, a, b } = await business('publish-race');
    for (let round = 0; round < 6; round++) {
      const id = await make(a, steps(w, 'zero'));
      const d1 = steps(w, `one ${unique()}`);
      const d2 = steps(w, `two ${unique()}`);
      const saved = await save(a, id, d1, { 'if-match': (await detail(a, id)).etag ?? '' });
      expect(saved.status, saved.text).toBe(204);
      const seen = saved.etag ?? '';
      // B saves without a version (an older screen or client may), so its save is never refused by A's publish
      const [p, s] = await Promise.all([publish(a, id, { 'if-match': seen }), save(b, id, d2)]);
      const after = await live(a, id);
      const where = `round ${round}: publish ${p.status}, save ${s.status}`;
      expect([200, 412], `${where}: ${p.text}`).toContain(p.status);
      expect(s.status, `${where}: ${s.text}`).toBe(204);
      if (p.status === 200) {
        expect(after.definition, `${where}: the draft A saw went live`).toEqual(d1);
        expect(after.draft, `${where}: B’s later draft stays the draft`).toEqual(d2);
      } else {
        expect(after.version, `${where}: nothing went live`).toBe(0);
        expect(after.draft, where).toEqual(d2);
      }
      expect(isDeepStrictEqual(after.definition, d2), `${where}: D2 is never live`).toBe(false);
    }
    // not asserted: how many rounds each side won; the order is the database's
  });
});

describe('another business', () => {
  it('another business’s automation answers 404, with If-Match as without, and nothing goes live', async () => {
    const mine = await business('publish-mine');
    const theirs = await business('publish-theirs');
    const id = await make(mine.a, steps(mine.w, 'one'));
    const etag = (await detail(mine.a, id)).etag ?? '';
    const sent: Record<string, string>[] = [{ 'if-match': etag }, { 'if-match': 'not a version' }, {}];
    for (const headers of sent) {
      const r = await publish(theirs.a, id, headers);
      expect(r.status, `${JSON.stringify(headers)}: ${r.text}`).toBe(404);
    }
    expect((await live(mine.a, id)).version).toBe(0);
    // the control: the owner's own publish with the same version works
    expect((await publish(mine.a, id, { 'if-match': etag })).status).toBe(200);
  });
});

describe('the version a publish and a save answer', () => {
  it('a publish answers its ETag: the next save with it works; after somebody else’s save it is 412 for a save and a publish', async () => {
    for (const between of ['nobody', 'another person saves'] as const) {
      const { w, a, b } = await business(`publish-etag-${between.replaceAll(' ', '-')}`);
      const id = await make(a, steps(w, 'zero'));
      const saved = await save(a, id, steps(w, 'one'), { 'if-match': (await detail(a, id)).etag ?? '' });
      expect(saved.status, saved.text).toBe(204);
      const p = await publish(a, id, { 'if-match': saved.etag ?? '' });
      expect(p.status, p.text).toBe(200);
      expect(p.etag, 'a publish answers a version').toBeTruthy();
      expect(p.body.etag, 'in the header only, not in the body').toBeUndefined();
      expect(p.etag, 'the version of the row as the publish left it').toBe((await detail(a, id)).etag);

      const d2 = steps(w, 'two');
      if (between === 'another person saves') expect((await save(b, id, d2)).status).toBe(204);
      const d3 = steps(w, 'three');
      const next = await save(a, id, d3, { 'if-match': p.etag ?? '' });
      if (between === 'nobody') {
        expect(next.status, next.text).toBe(204);
        expect((await live(a, id)).draft).toEqual(d3);
        continue;
      }
      expect(next.status, next.text).toBe(412);
      const again = await publish(a, id, { 'if-match': p.etag ?? '' });
      expect(again.status, again.text).toBe(412);
      const after = await live(a, id);
      expect(after.draft, 'the other person’s save is kept').toEqual(d2);
      expect(after.version).toBe(1);
    }
  });

  it('a replay of the same key answers the ETag of the original save or publish, not today’s', async () => {
    const { w, a, b } = await business('publish-etag-replay');
    const id = await make(a, steps(w, 'zero'));
    const d1 = steps(w, 'one');
    const saveKey = uuidv7();
    const first = await save(a, id, d1, {
      'if-match': (await detail(a, id)).etag ?? '',
      'idempotency-key': saveKey,
    });
    expect(first.status, first.text).toBe(204);
    expect(first.etag).toBeTruthy();

    const publishKey = uuidv7();
    const published1 = await publish(a, id, { 'if-match': first.etag ?? '', 'idempotency-key': publishKey });
    expect(published1.status, published1.text).toBe(200);
    expect(published1.etag).toBeTruthy();

    // somebody else moves the version on; the replays must not answer it
    expect((await save(b, id, steps(w, 'two'))).status).toBe(204);
    const today = (await detail(a, id)).etag;

    const savedAgain = await save(a, id, d1, { 'if-match': first.etag ?? '', 'idempotency-key': saveKey });
    expect(savedAgain.status, savedAgain.text).toBe(204);
    expect(savedAgain.text).toBe('');
    expect(savedAgain.etag, 'the save’s replay answers its original version').toBe(first.etag);
    expect(savedAgain.etag).not.toBe(today);

    const publishedAgain = await publish(a, id, {
      'if-match': first.etag ?? '',
      'idempotency-key': publishKey,
    });
    expect(publishedAgain.status, publishedAgain.text).toBe(200);
    expect(publishedAgain.etag, 'the publish’s replay answers its original version').toBe(published1.etag);
    expect(publishedAgain.etag).not.toBe(today);
    expect(publishedAgain.body).toEqual(published1.body);
    expect(publishedAgain.body.etag).toBeUndefined();

    // a rename the same way: its replay answers the version of the original rename
    const renameKey = uuidv7();
    const rename = (version: string) =>
      viaCall(
        a,
        'PATCH',
        `/v1/workflows/${id}`,
        { name: 'renamed once' },
        { 'if-match': version, 'idempotency-key': renameKey },
      );
    const renamed = await rename((await detail(a, id)).etag ?? '');
    expect(renamed.status, renamed.text).toBe(204);
    expect(renamed.etag).toBeTruthy();
    expect((await save(b, id, steps(w, 'three'))).status).toBe(204);
    const later = (await detail(a, id)).etag;
    const renamedAgain = await rename(renamed.etag ?? '');
    expect(renamedAgain.status, renamedAgain.text).toBe(204);
    expect(renamedAgain.etag, 'the rename’s replay answers its original version').toBe(renamed.etag);
    expect(renamedAgain.etag).not.toBe(later);
  });
});

describe('a status that changes while a publish, a resume or a rename runs', () => {
  /** the engine's own circuit-breaker pause (engine.ts), run from another connection as it would from a worker */
  const breakerPause = async (id: string) => {
    const c = await h.lab.t.raw('postgres');
    try {
      await c.query(
        `update platform.workflow set status = 'paused', pause_reason = 'circuit_breaker'
          where id = $1 and status = 'active'`,
        [id],
      );
    } finally {
      await c.end();
    }
  };

  it.each([
    ['a pause', 'pause', true],
    ['a pause', 'pause', false],
    ['an archive', 'archive', true],
    ['an archive', 'archive', false],
    ['the circuit breaker', 'breaker', true],
    ['the circuit breaker', 'breaker', false],
  ] as const)(
    '%s (%s) that commits while a publish waits (with the version: %s) stays: the publish is refused and nothing goes live',
    async (_name, what, withVersion) => {
      const { w, a } = await business(`publish-status-${what}-${withVersion}`);
      const live0 = waiting(w);
      const id = await make(a, live0);
      expect((await publish(a, id)).status).toBe(200);
      await w.lead();
      await w.drain();
      expect(
        (await w.runs(id)).map((r) => r.state),
        'the control: a run waits',
      ).toEqual(['waiting']);
      expect((await save(a, id, steps(w, 'two'))).status).toBe(204);
      const seen = (await detail(a, id)).etag ?? '';
      const auditBefore = await published(w, id);

      // the next version number held, uncommitted, from another connection (no key lock: `replica`): the publish has read the
      // row (status `active`) and waits at its own insert of that version
      const holder = await h.lab.t.raw('postgres');
      try {
        await holder.query('begin');
        await holder.query(`set local session_replication_role = replica`);
        await holder.query(
          `insert into platform.workflow_version
             (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at)
           values ($1, $2, 2, '{"steps": []}'::jsonb, $3, false, repeat('0', 64), now())`,
          [w.tenant.tenantId, id, TRIGGER],
        );
        const publishing = publish(a, id, withVersion ? { 'if-match': seen } : {});
        await until('the publish to wait for the held version', async () => (await lockWaiters(holder)) >= 1);
        if (what === 'breaker') await breakerPause(id);
        else {
          const r = await viaCall(a, 'POST', `/v1/workflows/${id}/${what}`);
          expect(r.status, `the ${what} commits while the publish waits: ${r.text}`).toBe(204);
        }
        const runsBetween = await w.runs(id);
        await holder.query('rollback');
        const r = await publishing;

        expect(r.status, r.text).toBe(withVersion ? 412 : 400);
        if (withVersion) expect(r.body.code).toBe('precondition_failed');
        else expect(r.body.errors).toEqual([{ field: 'version', code: 'stale' }]);
        const d = (await detail(a, id)).body;
        expect(d.status, 'the status stays').toBe(what === 'archive' ? 'archived' : 'paused');
        if (what === 'breaker') expect(d.pause_reason).toBe('circuit_breaker');
        expect(d.version, 'no new version').toBe(1);
        expect(d.definition).toEqual(live0);
        expect((await viaCall(a, 'GET', `/v1/workflows/${id}/versions`)).body.data).toHaveLength(1);
        expect(await published(w, id), 'no audit entry of a publish').toBe(auditBefore);
        const runsAfter = await w.runs(id);
        expect(runsAfter, 'the runs are as the other change left them').toEqual(runsBetween);
        if (what === 'archive')
          expect(
            runsAfter.some((x) => x.state === 'waiting'),
            'the runs the archive ended stay ended',
          ).toBe(false);
      } finally {
        await holder.query('rollback').catch(() => undefined);
        await holder.end();
      }
    },
  );

  /** a lock on the automation's row from another connection: the write under test reads the row, then waits at its UPDATE */
  async function holdingTheRow(id: string, write: () => Promise<Answer>, meanwhile: string) {
    const holder = await h.lab.t.raw('postgres');
    try {
      await holder.query('begin');
      await holder.query('select 1 from platform.workflow where id = $1 for update', [id]);
      const writing = write();
      await until('the write to wait for the row', async () => (await lockWaiters(holder)) >= 1);
      await holder.query(meanwhile, [id]);
      await holder.query('commit');
      return await writing;
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
    }
  }

  it('a resume that read a pause, while another resume and the circuit breaker pause it again, leaves the breaker’s pause', async () => {
    const { w, a } = await business('resume-breaker');
    const id = await make(a, steps(w, 'one'));
    expect((await publish(a, id)).status).toBe(200);
    expect((await viaCall(a, 'POST', `/v1/workflows/${id}/pause`)).status).toBe(204);
    // in between: somebody else resumes and the circuit breaker trips again (one commit, the end state of the two)
    const r = await holdingTheRow(
      id,
      () => viaCall(a, 'POST', `/v1/workflows/${id}/resume`),
      `update platform.workflow set status = 'paused', pause_reason = 'circuit_breaker' where id = $1`,
    );
    expect([400, 404, 409], r.text).toContain(r.status);
    const d = (await detail(a, id)).body;
    expect(d.status).toBe('paused');
    expect(d.pause_reason, 'the breaker’s pause is not undone').toBe('circuit_breaker');
  });

  it('a rename that read an active automation, while it is archived, does not rename the archived one', async () => {
    const { w, a } = await business('rename-archive');
    const id = await make(a, steps(w, 'one'));
    expect((await publish(a, id)).status).toBe(200);
    const before = (await detail(a, id)).body;
    const seen = (await detail(a, id)).etag ?? '';
    const r = await holdingTheRow(
      id,
      () => viaCall(a, 'PATCH', `/v1/workflows/${id}`, { name: `renamed ${unique()}` }, { 'if-match': seen }),
      `update platform.workflow set status = 'archived' where id = $1`,
    );
    expect(r.status, r.text).toBe(412);
    const d = (await detail(a, id)).body;
    expect(d.status).toBe('archived');
    expect(d.name, 'archive is final: the name stays').toBe(before.name);
  });
});
