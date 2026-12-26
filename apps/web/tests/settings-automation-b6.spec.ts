// M16-08d B6: the history of runs by Setup with the condition that stopped one, "New automation" (start empty or from an example), and the warning before a
// stage, a field or a choice that an automation uses is retired. A real browser against a mocked API; synthetic data only.
// Five tests (the budget of a screen is ten): the last only takes the sample screenshots in dark and right to left. The message
// step for a lead is tested in the builder spec.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import {
  automationsApi,
  builderReads,
  detail,
  draftApi,
  draftView,
  run,
  whatsappReads,
  wid,
  workflow,
} from './support/automations';
import { chooseOption, shot, themedPage } from './support/forms';
import { forbidden, id, json, list, mockApi, page1, stage } from './support/synthetic';

const LIST = '/automations/workflows';
const ONE = `${LIST}?workflow=${wid(1)}`;

const condition = (cid: string, city: string) => ({
  id: cid,
  type: 'condition',
  kind: 'field',
  field: 'inquiry.city',
  op: 'in',
  values: [city],
});
const TWO_SETUPS = {
  setups: [
    {
      id: 'setup_a',
      title: 'Paris',
      mode: 'all',
      conditions: [condition('c_a', 'Paris')],
      steps: [{ id: 'w1', type: 'wait', durationMs: 3_600_000 }],
    },
    {
      id: 'setup_b',
      title: 'Facebook',
      mode: 'all',
      conditions: [condition('c_b', 'Lyon')],
      steps: [{ id: 'w2', type: 'wait', durationMs: 3_600_000 }],
    },
  ],
};

test.describe('B6 screens', () => {
  test('the history is narrowed to one Setup, and a run names the condition that stopped it', async ({ page }) => {
    const asked: (string | null)[] = [];
    const runs = (route: import('@playwright/test').Route) => {
      const setup = new URL(route.request().url()).searchParams.get('setup_id');
      asked.push(setup);
      const rows =
        setup === 'setup_b'
          ? []
          : [run(1, { workflow_version: 2, state: 'exited', reason: 'setup_not_matched', setup_id: 'setup_a' })];
      return json({ data: rows, next_cursor: null })(route);
    };
    const draft = draftApi(draftView({ trigger_event: 'inquiry.created', definition: TWO_SETUPS }));
    await mockApi(page, {
      ...automationsApi(),
      '/v1/workflows/:id': json(detail(1, { trigger_event: 'inquiry.created', definition: TWO_SETUPS })),
      '/v1/workflows/:id/versions': list([]),
      [`/v1/workflows/${wid(1)}/versions/2`]: json({
        version: 2,
        trigger_event: 'inquiry.created',
        allow_chained: false,
        content_hash: 'a'.repeat(64),
        published_at: '2026-11-20T10:00:00.000Z',
        published_by: null,
        definition: TWO_SETUPS,
      }),
      '/v1/workflows/:id/runs': runs,
      '/v1/workflows/:id/runs/:id': json({
        ...run(1, { workflow_version: 2, setup_id: 'setup_a' }),
        steps: [{ step_id: 'c_a', outcome_code: 'setup_condition_false', created_at: '2026-12-01T09:01:00.000Z' }],
      }),
      ...builderReads(draft),
    });
    await page.goto(ONE);
    await expect(page.getByText('Setup 1: Paris').last()).toBeVisible();
    // the second Setup has no run you can see: the server was asked for it, and the page says so
    await chooseOption(page, page.locator('main'), 'Show runs of this Setup', 'Setup 2: Facebook');
    await expect(page.getByText('No run you can see belongs to that Setup.')).toBeVisible();
    expect(asked).toContain('setup_b');
    await chooseOption(page, page.locator('main'), 'Show runs of this Setup', 'Every Setup');
    await page.getByRole('button', { name: 'Show what happened in this run' }).first().click();
    await expect(page.getByText('This condition was not true')).toBeVisible();
    await expect(page.getByText(/The condition that was not true: ".*Paris.*"\./)).toBeVisible();
  });

  test('an example is copied as a draft, and the one that sends a message asks for its template first', async ({ page }) => {
    const examples = {
      examples: [
        {
          key: 'google_lead',
          entity_type: 'inquiry',
          trigger_event: 'inquiry.created',
          definition: {
            setups: [
              {
                id: 'setup_1',
                title: '',
                mode: 'all',
                conditions: [],
                steps: [{ id: 's1', type: 'action', action: 'create_task', params: { type_code: 'call_google_lead' } }],
              },
            ],
          },
          needs: [],
        },
        {
          key: 'answer_new_lead',
          entity_type: 'inquiry',
          trigger_event: 'inquiry.created',
          definition: {
            setups: [
              {
                id: 'setup_1',
                title: '',
                mode: 'none',
                conditions: [],
                steps: [
                  {
                    id: 's1',
                    type: 'action',
                    action: 'send_message',
                    params: { template: '', language: '', category: 'transactional' },
                  },
                ],
              },
            ],
          },
          needs: [
            { setup_id: 'setup_1', row_id: 's1', field: 'template' },
            { setup_id: 'setup_1', row_id: 's1', field: 'language' },
          ],
        },
      ],
    };
    const made = recordWrites(
      byMethod({
        GET: page1([workflow(1)]),
        POST: json({ id: wid(7) }, 201),
      }),
    );
    const draft = draftApi(draftView({ trigger_event: 'inquiry.created' }));
    await mockApi(page, {
      ...automationsApi(),
      ...whatsappReads(),
      '/v1/workflows': made,
      '/v1/workflow-examples': json(examples),
      '/v1/workflows/:id': json(detail(7, { status: 'draft', version: 0, trigger_event: 'inquiry.created' })),
      '/v1/workflows/:id/versions': list([]),
      '/v1/workflows/:id/runs': page1([]),
      ...builderReads(draft),
    });
    await page.goto(LIST);
    await page.getByRole('button', { name: 'New automation' }).click();
    const dialog = page.getByRole('dialog', { name: 'New automation' });
    // "Start empty" first, then the examples; the empty one is chosen at first and its name is up to the person
    await expect(dialog.getByRole('radio')).toHaveCount(3);
    await expect(dialog.getByRole('radio').first()).toBeChecked();
    await expect(dialog.getByLabel('Name of the new automation')).toHaveValue('');
    await page.waitForTimeout(500);
    await shot(page, 'b6-examples');
    // the name starts as the example's own; the copy is a draft, so nothing runs
    await dialog.getByText('Lead from Google', { exact: true }).click();
    await expect(dialog.getByLabel('Name of the new automation')).toHaveValue('Lead from Google');
    // the one that sends a message needs a template: the button stays on the screen and says so
    await dialog.getByText('Answer a new lead', { exact: true }).click();
    await expect(dialog.getByLabel('Name of the new automation')).toHaveValue('Answer a new lead');
    await dialog.getByRole('button', { name: 'Make a draft' }).click();
    await expect(dialog.getByText('Pick the template this message uses first.')).toBeVisible();
    expect(made.sent).toHaveLength(0);
    await chooseOption(page, dialog, 'Template', 'test_visit_reminder (English)');
    await dialog.getByRole('button', { name: 'Make a draft' }).click();
    await expect(page).toHaveURL(new RegExp(`workflow=${wid(7)}$`));
    expectWrite(made.sent[0], {
      method: 'POST',
      path: '/v1/workflows',
      body: {
        name: 'Answer a new lead',
        trigger_event: 'inquiry.created',
        allow_chained: false,
        definition: {
          setups: [
            {
              id: 'setup_1',
              title: '',
              mode: 'none',
              conditions: [],
              steps: [
                {
                  id: 's1',
                  type: 'action',
                  action: 'send_message',
                  params: { template: 'test_visit_reminder', language: 'en', category: 'transactional' },
                },
              ],
            },
          ],
        },
      },
    });
    expect(made.sent[0]?.headers['idempotency-key']).toBeTruthy();
  });

  test('retiring a stage or a field that an automation uses names it first, and goes on only when asked', async ({ page: first }) => {
    let page = first;
    const uses = json({
      used: true,
      automations: [{ id: wid(1), name: 'Welcome new leads', status: 'paused', in: ['published'], where: ['condition'] }],
    });
    const stages = recordWrites(
      byMethod({
        GET: list([stage(1, 'open', 'Test new'), stage(2, 'won', 'Test booked')]),
        PATCH: json({ id: id('stage', 1), version: 2 }),
      }),
    );
    await mockApi(page, { '/v1/inquiry-stages': stages, '/v1/inquiry-stages/:id': stages, '/v1/workflow-uses': uses });
    await page.goto('/settings/lead-settings/stages');
    await page.getByRole('button', { name: 'Retire Test new' }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Retire Test new\?/ }));
    await expect(dialog).toContainText('Automations use this');
    await expect(dialog).toContainText('Welcome new leads (paused): a condition, in the running version');
    // nothing was sent: the person decides
    expect(stages.sent).toHaveLength(0);
    await page.waitForTimeout(500);
    await shot(page, 'b6-retire-used');
    await dialog.getByRole('button', { name: 'Retire anyway' }).click();
    await expect.poll(() => stages.sent.length).toBe(1);
    expectWrite(stages.sent[0], {
      method: 'PATCH',
      path: `/v1/inquiry-stages/${id('stage', 1)}`,
      ifMatch: '"1"',
      body: { retired: true },
    });
    // a person without the right to see automations is told only that running ones may use it, and the retire is not blocked
    const hidden = recordWrites(byMethod({ GET: list([stage(1, 'open', 'Test new')]), PATCH: json({ id: id('stage', 1), version: 2 }) }));
    page = await page.context().newPage();
    await mockApi(page, {
      '/v1/inquiry-stages': hidden,
      '/v1/inquiry-stages/:id': hidden,
      '/v1/workflow-uses': json({ used: true, automations: [] }),
    });
    await page.goto('/settings/lead-settings/stages');
    await page.getByRole('button', { name: 'Retire Test new' }).click();
    await expect(page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Retire Test new\?/ }))).toContainText(
      'Running automations may use this',
    );
    // a look-up that fails is said in the dialog, and the retire still goes on when asked
    page = await page.context().newPage();
    const free = recordWrites(byMethod({ GET: list([stage(1, 'open', 'Test new')]), PATCH: json({ id: id('stage', 1), version: 2 }) }));
    await mockApi(page, { '/v1/inquiry-stages': free, '/v1/inquiry-stages/:id': free, '/v1/workflow-uses': forbidden });
    await page.goto('/settings/lead-settings/stages');
    await page.getByRole('button', { name: 'Retire Test new' }).click();
    await expect(page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Retire Test new\?/ }))).toContainText(
      'We could not check which automations use this.',
    );
    expect(free.sent).toHaveLength(0);
    await page.getByRole('button', { name: 'Retire anyway' }).click();
    await expect.poll(() => free.sent.length).toBe(1);

    // a field: the archive window names the automations under its warning, and the archive still goes on when asked
    page = await page.context().newPage();
    const field = {
      id: id('contact', 71),
      key: 'field_1',
      label: 'Test field 1',
      field_type: 'text',
      required: false,
      options: [],
      filterable: false,
      classification: 'normal',
      status: 'active',
      etag: '"1"',
    };
    const fields = recordWrites(
      byMethod({
        GET: (route) =>
          json({ data: new URL(route.request().url()).searchParams.get('entity_type') === 'contact' ? [field] : [] })(route),
        PATCH: json({ ...field, status: 'archived', etag: '"2"' }),
      }),
    );
    await mockApi(page, {
      '/v1/custom-field-definitions': fields,
      '/v1/custom-field-definitions/:id': fields,
      '/v1/workflow-uses': uses,
    });
    await page.goto('/settings/customisation/custom-fields');
    await page.getByRole('button', { name: 'Archive Test field 1' }).click();
    const archive = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Archive "Test field 1"\?/ }));
    await expect(archive).toContainText('Welcome new leads (paused): a condition, in the running version');
    await archive.getByRole('button', { name: 'Archive field' }).click();
    await expect.poll(() => fields.sent.length).toBe(1);
  });

  test('a new automation starts empty: a name and a start, then a step is added, saved and read again; no right, no button', async ({ page }) => {
    const empty = {
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'none',
          conditions: [],
          steps: [{ id: 'wait_placeholder', type: 'wait', durationMs: 3_600_000 }],
        },
      ],
    };
    const made = recordWrites(byMethod({ GET: page1([]), POST: json({ id: wid(7) }, 201) }));
    const draft = draftApi(draftView({ trigger_event: 'booking.created', definition: empty }));
    const reads = (d: typeof draft) => ({
      ...automationsApi(),
      '/v1/workflows': made,
      '/v1/workflow-examples': json({ examples: [] }),
      '/v1/workflows/:id': json(detail(7, { status: 'draft', version: 0, trigger_event: 'booking.created', definition: empty })),
      '/v1/workflows/:id/versions': list([]),
      '/v1/workflows/:id/runs': page1([]),
      ...builderReads(d),
    });
    await mockApi(page, reads(draft));
    await page.goto(LIST);
    // the empty list offers the same button as the header
    await expect(page.getByText('No automations yet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'New automation' })).toHaveCount(2);
    await page.getByRole('button', { name: 'New automation' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New automation' });
    // the name comes first, then "How to start" with its choices; a missing name is said and takes the focus
    await expect(dialog.getByRole('heading', { name: 'How to start' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Make a draft' }).click();
    await expect(dialog.getByText('Give the automation a name.')).toBeVisible();
    await expect(dialog.getByLabel('Name of the new automation')).toBeFocused();
    await dialog.getByLabel('Name of the new automation').fill('My own');
    await chooseOption(page, dialog, 'What starts it', 'When a booking is made');
    // two presses make one draft
    const make = dialog.getByRole('button', { name: 'Make a draft' });
    await make.dblclick();
    await expect(page).toHaveURL(new RegExp(`workflow=${wid(7)}$`));
    expect(made.sent).toHaveLength(1);
    expectWrite(made.sent[0], {
      method: 'POST',
      path: '/v1/workflows',
      body: { name: 'My own', trigger_event: 'booking.created', allow_chained: false, definition: empty },
    });
    // not finished: the wait says so (a warning, nothing is blocked); the first step takes the placeholder out
    await expect(page.getByText('This does nothing yet. Add a step.')).toBeVisible();
    await page.getByRole('button', { name: 'Add a step' }).click();
    await page.getByRole('menuitem', { name: /^Create / }).click();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => draft.sent.length).toBe(1);
    const body = draft.sent[0]?.body as { definition: { setups: { steps: { id: string; action?: string }[] }[] } };
    expect(JSON.stringify(body.definition)).not.toContain('wait_placeholder');
    expect(body.definition.setups[0]?.steps.map((x) => x.action ?? x.id)).toEqual(['create_task']);
    // opened again from what was saved: finished, nothing to say
    const again = draftApi(draftView({ trigger_event: 'booking.created', definition: body.definition }));
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockApi(page, reads(again));
    await page.goto(`${LIST}?workflow=${wid(7)}`);
    await expect(page.getByText('Everything is saved')).toBeVisible();
    await expect(page.getByText('This does nothing yet.')).toHaveCount(0);
    // a person who may not make automations gets no button
    const other = await page.context().newPage();
    await mockApi(other, {
      ...automationsApi(),
      ...builderReads(draftApi(draftView())),
      '/v1/workflow-choices': forbidden,
    });
    await other.goto(LIST);
    await expect(other.getByRole('heading', { name: 'Automations', level: 1 })).toBeVisible();
    await expect(other.getByRole('button', { name: 'New automation' })).toHaveCount(0);
  });

  test('the example dialog and the warning in light, dark and right to left', async ({ browser }) => {
    test.setTimeout(60_000);
    for (const [scheme, dir] of [
      ['dark', 'ltr'],
      ['light', 'rtl'],
    ] as const) {
      const { context, page } = await themedPage(browser, scheme, dir, { width: 1100, height: 900 });
      await mockApi(page, {
        ...automationsApi(),
        ...builderReads(draftApi(draftView())),
        '/v1/workflow-examples': json({
          examples: [
            { key: 'google_lead', entity_type: 'inquiry', trigger_event: 'inquiry.created', definition: { setups: [] }, needs: [] },
            { key: 'repeated_lead', entity_type: 'inquiry', trigger_event: 'inquiry.created', definition: { setups: [] }, needs: [] },
          ],
        }),
      });
      await page.goto(LIST);
      await page.getByRole('button', { name: /New automation/ }).click();
      await page.getByRole('dialog').getByRole('radio').nth(1).click({ force: true });
      await page.waitForTimeout(500);
      await shot(page, `b6-examples-${scheme}-${dir}`);
      // the message step of a lead, in the same theme and direction
      const answer = {
        setups: [
          {
            id: 'setup_1',
            title: '',
            mode: 'none',
            conditions: [],
            steps: [
              { id: 'w1', type: 'wait', durationMs: 3_600_000 },
              {
                id: 'send_1',
                type: 'action',
                action: 'send_message',
                guards: [],
                params: { template: 'test_visit_reminder', language: 'en', category: 'transactional', var_1: 'first_name' },
              },
            ],
          },
        ],
      };
      const draft = draftApi(draftView({ trigger_event: 'inquiry.created', definition: answer }));
      await mockApi(page, {
        ...automationsApi(),
        ...whatsappReads(),
        '/v1/workflows/:id': json(detail(1, { trigger_event: 'inquiry.created', definition: answer })),
        '/v1/workflows/:id/versions': list([]),
        '/v1/workflows/:id/runs': page1([]),
        ...builderReads(draft),
      });
      await page.goto(ONE);
      await expect(page.getByText('An answer goes out within a day of the request.')).toBeVisible();
      await expect(page.getByText(/may change while this waits/)).toBeVisible();
      await page.locator('#row-send_1').scrollIntoViewIfNeeded();
      await shot(page, `f3-message-${scheme}-${dir}`);
      await context.close();
    }
    // the dialog on a desktop and on a phone: the name, then "How to start", then the fields of the choice
    for (const [label, size] of [
      ['desktop', { width: 1100, height: 900 }],
      ['phone', { width: 390, height: 780 }],
    ] as const) {
      const { context, page } = await themedPage(browser, 'light', 'ltr', size);
      await mockApi(page, {
        ...automationsApi(),
        ...builderReads(draftApi(draftView())),
        '/v1/workflow-examples': json({
          examples: [
            { key: 'google_lead', entity_type: 'inquiry', trigger_event: 'inquiry.created', definition: { setups: [] }, needs: [] },
          ],
        }),
      });
      await page.goto(LIST);
      await page.getByRole('button', { name: /New automation/ }).first().click();
      const dialog = page.getByRole('dialog', { name: 'New automation' });
      await dialog.getByRole('button', { name: 'Make a draft' }).click();
      await expect(dialog.getByLabel('Name of the new automation')).toBeFocused();
      const name = await dialog.getByLabel('Name of the new automation').boundingBox();
      const how = await dialog.getByRole('heading', { name: 'How to start' }).boundingBox();
      const start = await dialog.getByRole('button', { name: /What starts it/ }).boundingBox();
      expect((name?.y ?? 1) < (how?.y ?? 0) && (how?.y ?? 1) < (start?.y ?? 0)).toBe(true);
      await shot(page, `b6-new-${label}`);
      await context.close();
    }
  });
});
