// Liveness and readiness (PADR-055 F, 06b check 5). Liveness answers from the process only. Readiness is
// the database through the app pool plus the schema range; never a vendor (Unite, WhatsApp, Meta, AI).
import { type Database, sql } from '../db/index.ts';
import { schemaInRange } from '../db/schema-version.ts';

export type Readiness =
  | { ready: true }
  | { ready: false; code: 'database_unavailable' | 'schema_out_of_range' };

export async function checkReadiness(db: Database, timeoutMs: number): Promise<Readiness> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const probe = db
    .withPlatform(
      async (tx) => {
        const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
        return r.rows[0]?.v ?? null;
      },
      { statementTimeoutMs: timeoutMs },
    )
    .then(
      (v) => ({ version: v }),
      () => 'error' as const,
    );
  try {
    const result = await Promise.race([probe, timeout]);
    if (result === 'timeout' || result === 'error') return { ready: false, code: 'database_unavailable' };
    return schemaInRange(result.version) ? { ready: true } : { ready: false, code: 'schema_out_of_range' };
  } finally {
    clearTimeout(timer);
  }
}
