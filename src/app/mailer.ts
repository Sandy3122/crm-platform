// The one place a process picks its mail sender (PADR-094), shared by the API (main.ts) and the ops tools that send mail:
// the development file when CRM_DEV_MAIL_FILE is set (refused outside development and test), else the SMTP sender when
// CRM_SMTP_* are set, else the loud-failing mailer, which production never gets: it refuses to start instead.
import { assertConfigMailSender, type Config } from '../platform/config/index.ts';
import { createSmtpMailer, type Mailer, unconfiguredMailer } from '../platform/mail/index.ts';
import { createDevFileMailer } from './dev-mail.ts';

export function configuredMailer(config: Pick<Config, 'devMailFile' | 'smtp' | 'production'>): Mailer {
  if (config.devMailFile) return createDevFileMailer(config.devMailFile);
  if (config.smtp) return createSmtpMailer(config.smtp);
  // production never gets the loud-failing mailer: refuse, naming the missing setting, never a value
  assertConfigMailSender(config);
  return unconfiguredMailer;
}
