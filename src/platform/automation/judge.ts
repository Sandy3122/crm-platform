// How a Setup's conditions are judged for one record (M16-08a2; moved here unchanged by M16-08e). The engine's timer judges
// a Setup once as its run starts; "try it" (try.ts) asks the same question without a run. One function for both, so a try
// can never say something the engine would not do. Nothing here writes: the timer records the verdicts itself.
//
// This file imports nothing from engine.ts (engine.ts imports it), so the step type comes in as a type parameter.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { type ConditionStep, evaluateCondition } from './conditions.ts';
import type { AutomationRegistry } from './registry.ts';
import { type ConditionVerdict, judgeSetup, type Setup } from './setups.ts';

/** Reason code of a run whose active definition cannot be read at all, and of a row in a Setup's conditions that is no condition. */
export const UNREADABLE = 'blocked_unreadable';

/** The seats a booking run is about when its trigger names none. */
const SEAT_STATES_BOOKED: readonly string[] = ['booked', 'confirmed'];

export interface JudgeDeps {
  clock: Clock;
  automation: AutomationRegistry;
  /** the Location of a booking (the engine's own reader, which throws for a booking that is not there) */
  bookingLocation: (tx: TenantTx, bookingId: string) => Promise<string>;
}

export interface JudgedRecord {
  entityType: string;
  entityId: string;
}

/**
 * One condition, judged on the record as it is now (`05d` 90): true, false, or why it cannot be judged. The context is the
 * one every run uses: the record's Location (a booking's own, or the Location fact of a record type whose facts port names
 * one), the Contact tags, visits, facts and people ports, and the seats the trigger is about.
 */
export function judgeCondition(
  tx: TenantTx,
  deps: JudgeDeps,
  record: JudgedRecord,
  triggerEvent: string,
  step: ConditionStep,
): Promise<ConditionVerdict> {
  const { automation, clock } = deps;
  return evaluateCondition(
    tx,
    step,
    { entityType: record.entityType, entityId: record.entityId },
    {
      clock,
      locationId: async () => {
        if (record.entityType === 'booking') return deps.bookingLocation(tx, record.entityId);
        // M16-08b: office hours for another record type whose facts port names its Location (a lead)
        const facts = automation.recordFacts(record.entityType);
        if (!facts?.locationFact) return null;
        const at = await facts.read(
          tx,
          { entityType: record.entityType, entityId: record.entityId },
          facts.locationFact,
        );
        return typeof at === 'string' ? at : null;
      },
      contactTags: automation.contactTags(),
      visits: automation.visits(),
      facts: automation.recordFacts(record.entityType),
      people: automation.recordPeople(),
      // a booking run's people are the seats its trigger is about: a no-show or a cancellation run asks
      // about the person whose seat moved, not only the ones still coming
      seatStates:
        automation.triggers().find((t) => t.eventType === triggerEvent)?.seatStates ?? SEAT_STATES_BOOKED,
    },
  );
}

/**
 * Every condition of a Setup, in order (each one is judged), and what they decide together (`judgeSetup`). A row that is
 * not a condition cannot be read and blocks the Setup.
 */
export async function judgeSetupConditions<S extends { type: string; id?: string }>(
  tx: TenantTx,
  deps: JudgeDeps,
  setup: Setup<S>,
  record: JudgedRecord,
  triggerEvent: string,
): Promise<{ verdicts: ConditionVerdict[]; result: ReturnType<typeof judgeSetup> }> {
  const verdicts: ConditionVerdict[] = [];
  for (const c of setup.conditions)
    verdicts.push(
      c.type === 'condition'
        ? await judgeCondition(tx, deps, record, triggerEvent, c as unknown as ConditionStep)
        : { blocked: UNREADABLE },
    );
  return { verdicts, result: judgeSetup(setup.mode, verdicts) };
}
