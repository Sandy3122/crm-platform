// The words of a 412 inside a sheet or a dialog that has a Reload button: the person is told what Reload does, and that
// what they typed stays. One text for every sheet, so people read the same thing everywhere. (A row action with no typed
// text has no Reload: it reads the list again by itself and says so in its own words.)
import { t } from './t';

export const changedFirstWords = (): string =>
  t('form.conflict.reload', 'Someone changed this first. Press Reload to see it; what you typed stays.');
