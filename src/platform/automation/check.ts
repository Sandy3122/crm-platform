// The builder's check of a definition (M16-08d B1; PADR-051, 101): every mistake of a definition that is not saved yet,
// each at its Setup and its row, so the screen can mark the row. A refusal of a save or a publish answers the first
// mistake with `field` and `code` only (the Problem shape is closed); this answers the same codes, all of them, with
// `setup_id` and `row_id`.
//
// One path: every rule here is the rule of the save and the publish, called as it is (`validateDefinitionFrame`,
// `validateStep`, `assertTypedTextAllowed`, `assertActionDraftAllowed`, and the publish checks of publish-check.ts), on
// one row at a time. Nothing is written, nothing is audited, no run starts. Ids and codes only: never a value, never a
// Setup's title.
import type { TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access } from '../policy/index.ts';
import {
  assertNoChainCycle,
  isStepId,
  MAX_STEPS,
  type Step,
  type StoredDefinition,
  validateDefinitionFrame,
  validateStep,
} from './engine.ts';
import {
  assertActionDraftAllowed,
  assertActionParamsPublishable,
  assertAnchorsPublishable,
  assertConditionsPublishable,
  assertTriggerFilterPublishable,
  assertTypedTextAllowed,
  permissionsNeeded,
  placedWarnings,
} from './publish-check.ts';
import type { AutomationRegistry } from './registry.ts';
import { reusedSetupId } from './setup-ids.ts';
import {
  assertSetupsPublishable,
  definitionFormatError,
  placedStepsOf,
  SETUP_LIMITS,
  setupsOf,
} from './setups.ts';

/** One mistake or warning, where it stands. `setup_id` null: about the whole definition; `row_id` null: about the Setup. */
export interface CheckItem {
  setup_id: string | null;
  row_id: string | null;
  field: string;
  code: string;
}

export interface DefinitionCheck {
  /** what refuses the save: the draft cannot be stored like this */
  errors: CheckItem[];
  /** what refuses the publish by this caller (their rights, the fields they may read, what is still there) */
  publish_errors: CheckItem[];
  /** what never refuses anything, but the editor should say */
  warnings: CheckItem[];
}

/** More rows than a definition may ever hold (50 steps and 20 conditions in each of 10 Setups): not judged row by row. */
const MAX_CHECKED_ROWS = SETUP_LIMITS.stepsInAll + SETUP_LIMITS.setups * SETUP_LIMITS.conditionsPerSetup;

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** The first error a check throws, as field and code; null when it passes. Anything that is not a refusal goes on up. */
async function refusalOf(check: () => unknown): Promise<{ field: string; code: string } | null> {
  try {
    await check();
    return null;
  } catch (e) {
    if (!(e instanceof ProblemError)) throw e;
    if (e.code === 'bad_request') return e.extra?.errors?.[0] ?? { field: 'definition', code: 'invalid' };
    // the publish check's 403 names no right; here it names the row whose action needs one the caller lacks
    if (e.code === 'forbidden') return { field: 'steps.action', code: 'forbidden' };
    throw e;
  }
}

/**
 * Checks a definition as the caller would save and publish it. A row is judged on its own, as the save judges it, so a
 * mistake in one row does not hide the next one; the first mistake of each row is named.
 */
export async function checkDefinition(
  tx: TenantTx,
  deps: { access: Access; automation: AutomationRegistry },
  input: { triggerEvent: string; definition: unknown; allowChained?: boolean; workflowId?: string },
): Promise<DefinitionCheck> {
  const { access, automation } = deps;
  // the right of the one who edits a draft: the check tells what the save and the publish would say
  await access.require('workflows.manage');
  const { triggerEvent } = input;
  const definition = input.definition as StoredDefinition;
  const errors: CheckItem[] = [];
  const publishErrors: CheckItem[] = [];
  const chained = input.allowChained === true;
  // the rights of the publish itself, as the publish asks them, first (M16-08d, audit)
  if (!(await access.can('workflows.publish')))
    publishErrors.push({ setup_id: null, row_id: null, field: 'publish', code: 'forbidden' });
  if (chained && !(await access.can('workflows.publish_chained')))
    publishErrors.push({ setup_id: null, row_id: null, field: 'allow_chained', code: 'forbidden' });

  // the definition as a whole: the trigger, the form, its limits, `syncGraceMs`, `emits`, `triggerFilter`
  const frame = await refusalOf(() => validateDefinitionFrame(definition, triggerEvent, automation));
  if (frame) {
    const format = isRecord(definition) ? definitionFormatError(definition, MAX_STEPS) : null;
    errors.push(
      format && format.field === frame.field && format.code === frame.code
        ? { setup_id: format.setupId, row_id: format.rowId, field: frame.field, code: frame.code }
        : { setup_id: null, row_id: null, field: frame.field, code: frame.code },
    );
  }

  const setups = setupsOf(definition);
  const placed = placedStepsOf<Step>(definition);
  if (placed.length <= MAX_CHECKED_ROWS) {
    const entityType = automation.triggers().find((t) => t.eventType === triggerEvent)?.entityType;
    const seen = new Set<string>();
    for (const p of placed) {
      const setupId = setups[p.setupIndex]?.id ?? null;
      const rowId = isRecord(p.step) && typeof p.step.id === 'string' ? p.step.id : null;
      const at = (r: { field: string; code: string }): CheckItem => ({
        setup_id: setupId,
        row_id: rowId,
        ...r,
      });
      if (!isRecord(p.step) || !isStepId(p.step.id) || seen.has(p.step.id)) {
        errors.push(at({ field: 'steps.id', code: 'invalid' }));
        continue;
      }
      seen.add(p.step.id);
      // the row alone, as the save and the publish see it
      const one = { steps: [p.step] } as unknown as StoredDefinition;
      const saveError =
        (await refusalOf(() => validateStep(p.step, triggerEvent, automation))) ??
        (await refusalOf(() => assertTypedTextAllowed(tx, access, one, automation))) ??
        (await refusalOf(() => assertActionDraftAllowed(tx, access, one, automation, triggerEvent)));
      if (saveError) {
        errors.push(at(saveError));
        continue;
      }
      const publishError =
        (await refusalOf(async () => {
          for (const permission of permissionsNeeded(one, automation))
            if (!(await access.can(permission))) throw new ProblemError('forbidden');
        })) ??
        (await refusalOf(() => assertConditionsPublishable(tx, access, one, automation, triggerEvent))) ??
        (await refusalOf(() => assertAnchorsPublishable(tx, access, one, automation, triggerEvent))) ??
        (await refusalOf(() =>
          assertActionParamsPublishable(tx, one, automation, { access, entityType, triggerEvent }),
        ));
      if (publishError) publishErrors.push(at(publishError));
    }
  }

  // the publish rules about the whole: the trigger filter's field, then the gate for several Setups (last, as at publish)
  if (!frame) {
    const filter = await refusalOf(() =>
      assertTriggerFilterPublishable(tx, access, definition, automation, triggerEvent),
    );
    if (filter) publishErrors.push({ setup_id: null, row_id: null, ...filter });
    // a chained one: the loop check of the publish, against the other live chained automations (one read, nothing
    // locked); the automation being edited (`workflowId`) is left out, as the publish leaves it out
    if (chained) {
      const loop = await refusalOf(() =>
        assertNoChainCycle(
          tx,
          automation,
          { name: '\u0000checked', triggerEvent, definition }, // a name no automation has
          input.workflowId !== undefined ? { id: input.workflowId } : {},
        ),
      );
      if (loop) publishErrors.push({ setup_id: null, row_id: null, ...loop });
    }
    // a Setup id a later version of this automation dropped, back as another Setup while runs of it are kept (B4)
    const reused =
      input.workflowId !== undefined ? await reusedSetupId(tx, input.workflowId, definition) : null;
    if (reused !== null)
      publishErrors.push({ setup_id: reused, row_id: null, field: 'setups.id', code: 'reused' });
    const gate = await refusalOf(() => assertSetupsPublishable(definition));
    if (gate) publishErrors.push({ setup_id: null, row_id: null, ...gate });
  }

  const warnings = frame
    ? []
    : (await placedWarnings(tx, access, definition, automation, triggerEvent)).map((w) => ({
        setup_id: w.setupId,
        row_id: w.rowId,
        field: w.field,
        code: w.code,
      }));
  return { errors, publish_errors: publishErrors, warnings };
}
