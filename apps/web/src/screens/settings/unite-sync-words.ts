// Words of the Unite sync panel that need no record word, kept apart from unite-words.ts so a plain-node test can load them.
import { t } from '../../records/t';

/** The refusal "not healthy" of Sync now, worded by what the client knows: a refused sign-in needs new credentials first. */
export function notHealthyWords(failing: boolean): string {
  return failing
    ? t('unite.error.syncFailing', 'Replace the credentials, then resume the connection.')
    : t('unite.error.syncNotHealthy', 'Resume the connection first.');
}
