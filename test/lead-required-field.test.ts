// M16-03a, the defect found while planning: a business makes one of its own lead fields required; a lead from a Meta form, a
// website form or the form API fills ANOTHER own field of the lead but not that one. The lead must be created. Today the
// create refuses it (`required`), the processing retries and gives up, and the person is lost. A person of staff creating a
// lead still has to fill the field. Real PostgreSQL 18; the composed intake with its permission catalogue (without one no
// custom value is written at all, which would hide the defect). Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { type ContactCtx, createContact, findContactsByPoint } from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx, listInquiriesOfContact } from '../src/modules/inquiry/index.ts';
import { registerFormSubmissionRoute } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { catalogueFor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import type { LeadIntakeRequest } from '../src/platform/inbound/port.ts';
import { Grants } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeServiceClient, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-12-24T09:00:00Z');
const permissions = buildPermissionCatalogue();
let t: TestDb;
let api: ApiHarness;
let runtime: Runtime;
let pool: WorkerPool;
let A: Tenant;
let formKey: string;
let token: string;
let required: { id: string };
let optional: { id: string };
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };

beforeAll(async () => {
  t = await createTestDb();
  runtime = composeRuntime(t.db, clock);
  api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions,
    rateLimit: { partnerPerMinute: 100_000, uiPerMinute: 100_000, preAuthPerMinute: 100_000 },
    configure: (s) => registerFormSubmissionRoute(s.app, s.pipeline, { clock, registry: runtime.registry }),
  });
  A = await makeTenant(t.db, 'Required Field A', 'AE');
  formKey = `site-req-${uuidv7()}`;
  await t.db.withTenant(A.tenantId, async (tx) => {
    // two own lead fields with no permission of their own (the only kind an integration may write)
    optional = await createFieldDefinition(tx, clock, permissions, actor, {
      entityType: 'inquiry',
      key: 'best_time_to_call',
      label: 'Best time to call',
      type: 'text',
      permission: null,
    });
    required = await createFieldDefinition(tx, clock, permissions, actor, {
      entityType: 'inquiry',
      key: 'preferred_branch',
      label: 'Preferred branch',
      type: 'text',
      permission: null,
      required: true,
    });
    const form = await createHostedForm(tx, { formKey, allowedOrigins: ['https://site-req.example.com'] });
    await setFieldMapping(
      tx,
      { hostedFormId: form },
      HOSTED_FORM_ID,
      'best_time',
      { kind: 'inquiry_field', fieldKey: 'best_time_to_call' },
      clock.now(),
    );
  });
  await makeServiceClient(t.db, A.tenantId, 'site-req', ['forms.submit']);
  token = await api.token({ tenantId: A.tenantId, clientId: 'site-req' });
  pool = new WorkerPool(t.db, runtime.registry, clock, { pool: 'b', workerId: 'req', concurrency: 1 });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const drain = async () => {
  for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
};
const inquiriesOfPhone = (phone: string) =>
  t.db.withTenant(A.tenantId, async (tx) => {
    const ids = await findContactsByPoint(tx, { kind: 'phone', value: phone });
    return (await Promise.all(ids.map((id) => listInquiriesOfContact(tx, id)))).flat();
  });
const request = (
  tx: TenantTx,
  phone: string,
  o: {
    sourceCategory: LeadIntakeRequest['sourceCategory'];
    consentSource: LeadIntakeRequest['consentSource'];
  },
): LeadIntakeRequest => ({
  tx,
  registry: runtime.registry,
  correlationId: uuidv7(),
  channel: 'website',
  intake: {
    contact: { fullName: 'Synthetic Required Person', firstName: null, lastName: null, phone, email: null },
    identified: true,
    inquiryFields: [{ fieldKey: 'best_time_to_call', value: 'Mornings' }], // the OTHER own field is filled
    locationId: null,
    locationFrom: 'none',
    consents: [],
    unmapped: [],
  },
  sourceCategory: o.sourceCategory,
  attribution: { formId: null, adId: null, adsetId: null, campaignId: null, organic: false },
  leadRef: o.sourceCategory === 'website' ? 'sub-0000771' : '9420771',
  consentSource: o.consentSource,
  submittedAt: clock.now(),
});

describe('a required lead field that is empty never stops a lead from outside', () => {
  it('a Meta form lead and a website form lead are created, with the other field filled and the required one empty', async () => {
    const intake = createLeadIntake({ clock, permissions });
    for (const [phone, o] of [
      ['+971500077101', { sourceCategory: 'meta_ads', consentSource: 'meta_lead_form' }],
      ['+971500077102', { sourceCategory: 'website', consentSource: 'website_form' }],
    ] as const) {
      const r = await t.db.withTenant(A.tenantId, (tx) => intake.createLead(request(tx, phone, o)));
      expect(r.outcome, phone).toBe('created');
      const [lead] = await inquiriesOfPhone(phone);
      expect(lead?.customValues, phone).toMatchObject({ [optional.id]: 'Mornings' });
      expect(Object.keys(lead?.customValues ?? {}), phone).not.toContain(required.id);
    }
  });

  it('a form API submission (POST /v1/form-submissions) is processed to a lead, not tried again until dead', async () => {
    const r = await capture(`${api.base}/v1/form-submissions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
      },
      body: JSON.stringify({
        form_key: formKey,
        submission_id: 'sub-0000772',
        fields: { full_name: 'Synthetic Api Person', phone: '+971500077103', best_time: 'Evenings' },
      }),
    });
    expect(r.status, r.body).toBe(202);
    await drain();
    const [lead] = await inquiriesOfPhone('+971500077103');
    expect(lead?.customValues).toMatchObject({ [optional.id]: 'Evenings' });
    const dead = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (await tx.db.selectFrom('platform.work_item').select('state').where('state', '=', 'dead').execute())
          .length,
    );
    expect(dead).toBe(0);
  });

  it('a person of staff creating a lead must still fill it; with it filled the lead is created', async () => {
    const ctx = (tx: TenantTx): InquiryCtx =>
      ({
        tx,
        clock,
        registry: runtime.registry,
        actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
        origin: 'user',
      }) as ContactCtx as InquiryCtx;
    const staff = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' as const } }]);
    const create = (values: Record<string, string>) =>
      t.db.withTenant(A.tenantId, async (tx) => {
        const p = await createContact(ctx(tx) as ContactCtx, {
          name: 'Staff Required Person',
          locationId: A.locationIds[0] as string,
        });
        return createInquiry(ctx(tx), {
          contactId: p.id,
          locationId: A.locationIds[0] as string,
          custom: {
            changes: values,
            grants: staff,
            catalogue: await catalogueFor(tx, permissions, 'inquiry'),
          },
        });
      });
    await expect(create({ [optional.id]: 'Mornings' })).rejects.toMatchObject({ code: 'required' });
    const ok = await create({ [optional.id]: 'Mornings', [required.id]: 'Marina' });
    expect(ok.customValues).toMatchObject({ [required.id]: 'Marina' });
  });
});
