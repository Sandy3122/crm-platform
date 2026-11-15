// Test database settings: from .env.local on a developer machine (Docker), from the job environment in CI,
// otherwise the Stage 17 workspace defaults (PostgreSQL 18 on the /tmp socket).
import { loadLocalEnv } from '../../tools/env.ts';

loadLocalEnv();
export const ROOT_DATABASE_URL =
  process.env.ROOT_DATABASE_URL ?? 'postgres://postgres@localhost:54318/postgres?host=/tmp';
export const DB_HOST = process.env.CRM_DB_HOST ?? '/tmp';
export const DB_PORT = Number(process.env.CRM_DB_PORT ?? 54318);
export const DB_PASSWORD = process.env.CRM_DB_PASSWORD ?? 'dev-only-not-secret';
// a second run at the same time (another agent, another terminal) sets CRM_TEMPLATE_DB to its own name
export const TEMPLATE_DB = process.env.CRM_TEMPLATE_DB ?? 'crm_test_template';

export function urlFor(database: string, user: string): string {
  const u = new URL(ROOT_DATABASE_URL);
  u.username = user;
  u.password = user === 'postgres' ? u.password : DB_PASSWORD;
  u.pathname = `/${database}`;
  return u.toString();
}
