// The one logger (PADR-059 A, PADR-020). Lines carry an event code and allow-listed fields, never free
// text. `tenantId` and `correlationId` are on every line: platform-level lines use tenant 'platform'.
// pino is private to this directory (repository rule `pino-only-in-log`).
import type { Writable } from 'node:stream';
import pino from 'pino';
import { type Clock, systemClock } from '../clock/index.ts';
import { EVENT_CODE, type EventCode, LOG_FIELDS, type LogFieldName, type LogFields } from './fields.ts';
import { redact } from './redact.ts';

export * from './fields.ts';
export * from './metrics.ts';
export { redact } from './redact.ts';
export * from './trace.ts';

export interface LogContext {
  /** tenant id, or 'platform' for lines that belong to no tenant */
  tenantId: string;
  correlationId: string;
}

export type Level = 'debug' | 'info' | 'warn' | 'error';

export interface BoundLogger {
  debug(code: EventCode, fields?: LogFields): void;
  info(code: EventCode, fields?: LogFields): void;
  warn(code: EventCode, fields?: LogFields): void;
  error(code: EventCode, fields?: LogFields): void;
}

export interface LoggerOptions {
  clock?: Clock;
  level?: Level;
  /** where lines go; defaults to standard output */
  destination?: Writable;
}

export interface Logger {
  with(ctx: LogContext): BoundLogger;
}

export function sanitizeFields(fields: Record<string, unknown> | undefined): {
  clean: Record<string, string | number | boolean | null>;
  dropped: string[];
} {
  const clean: Record<string, string | number | boolean | null> = {};
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(fields ?? {})) {
    if (value === undefined) continue;
    const kind = (LOG_FIELDS as Record<string, string>)[name as LogFieldName];
    const ok =
      value === null ||
      (kind === 'string' && typeof value === 'string') ||
      (kind === 'number' && typeof value === 'number' && Number.isFinite(value));
    if (!kind || !ok) {
      dropped.push(
        kind ? `${name}:type` : name.length <= 40 && /^[a-z_][a-z0-9_]*$/.test(name) ? name : 'invalid',
      );
      continue;
    }
    clean[name] = typeof value === 'string' ? redact(value) : (value as number | null);
  }
  return { clean, dropped };
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const clock = opts.clock ?? systemClock;
  const base = pino(
    {
      level: opts.level ?? 'info',
      base: null,
      messageKey: 'event',
      timestamp: () => `,"time":"${clock.now().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
    },
    opts.destination ?? process.stdout,
  );
  const emit = (level: Level, ctx: LogContext, code: string, fields?: LogFields): void => {
    const event = EVENT_CODE.test(code) ? code : 'log.invalid_event_code';
    const { clean, dropped } = sanitizeFields(fields as Record<string, unknown> | undefined);
    base[level](
      {
        tenant_id: redact(ctx.tenantId),
        correlation_id: redact(ctx.correlationId),
        ...clean,
        ...(dropped.length ? { dropped_fields: dropped } : {}),
      },
      event,
    );
  };
  return {
    with: (ctx) => ({
      debug: (c, f) => emit('debug', ctx, c, f),
      info: (c, f) => emit('info', ctx, c, f),
      warn: (c, f) => emit('warn', ctx, c, f),
      error: (c, f) => emit('error', ctx, c, f),
    }),
  };
}
