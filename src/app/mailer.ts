// The one place a process picks its mail sender (PADR-094), shared by the API (main.ts) and the ops tools that send mail:
// the development file when CRM_DEV_MAIL_FILE is set (refused outside development and test), else the SMTP sender when
// CRM_SMTP_* are set, else the loud-failing mailer, which production never gets: it refuses to start instead.

import type { Clock } from '../platform/clock/index.ts';
import { assertConfigMailSender, type Config } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import { recordingMailer } from '../platform/mail/delivery.ts';
import { createSmtpMailer, type Mailer, unconfiguredMailer } from '../platform/mail/index.ts';
import { createDevFileMailer } from './dev-mail.ts';

export function configuredMailer(config: Pick<Config, 'devMailFile' | 'smtp' | 'production'>): Mailer {
  if (config.devMailFile) return createDevFileMailer(config.devMailFile);
  if (config.smtp) return createSmtpMailer(config.smtp);
  // production never gets the loud-failing mailer: refuse, naming the missing setting, never a value
  assertConfigMailSender(config);
  return unconfiguredMailer;
}

/**
 * M17-21 (PADR-102): the same mailer with every send noted in platform.mail_delivery (kind, result, error code, business, the
 * keyed hash of the address; never the address), for the operator console's counts and exact-address lookup. Needs the
 * identity HMAC key; without it, or with the loud-failing mailer, the plain mailer is used. Notes are written every 10
 * seconds by a timer of the process; a batch that cannot be written is dropped with an event code. `flush` writes what is held
 * and stops the timer: the process calls it on shutdown, before its database closes (and a short-lived command before it ends).
 */
export function configuredRecordedMailer(
  config: Pick<Config, 'devMailFile' | 'smtp' | 'production' | 'identity'>,
  db: Database,
  clock: Clock,
  onWriteFailure: (code: string) => void,
): { mailer: Mailer; flush: () => Promise<void> } {
  const inner = configuredMailer(config);
  if (inner === unconfiguredMailer || !config.identity)
    return { mailer: inner, flush: async () => undefined };
  const r = recordingMailer(inner, { db, clock, hmacKey: config.identity.hmacKey, onWriteFailure });
  return {
    mailer: r.mailer,
    flush: async () => {
      r.stop();
      await r.flush();
    },
  };
}
