// The restore and the move of a tenant export, part 1 (M11-12; PADR-021, PADR-030). core.ts: the sinks (one per exported
// entity type, built from its export source) and the refusals; run.ts: restoreTenant and moveTenant; sinks.ts: the
// platform's own configuration sinks. Each module declares its sinks next to its export sources; the composition root
// (src/app/tenant-export.ts) hands them all over with useRestoreSinks.
export * from './core.ts';
export {
  moveTenant,
  RESTORE_BATCH_SIZE,
  type RestoreDeps,
  type RestoreReport,
  restoreTenant,
  useRestoreSinks,
} from './run.ts';
export { platformRestoreSinks } from './sinks.ts';
