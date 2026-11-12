// After 409 record_merged on a write that involves a Contact (a lead, deal or activity made for it, a company link), the
// message says the Contact was merged away; when the server names the survivor (`merged_into`, an id only) this is the
// link to it, the same words as the Contact's own form. Used as the `action` of a form's or a dialog's message.
import { Link } from 'react-router';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { lower, t } from './t';

export function mergedContactLink(mergedInto: string | null | undefined) {
  if (!mergedInto) return undefined;
  return (
    <Link
      to={recordPath('contact', mergedInto)}
      className="shrink-0 rounded-[var(--radius-control)] text-[color:var(--color-accent)] underline underline-offset-4 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      {t('contacts.form.openMerged', 'Open the {contact} it was merged into', {
        contact: lower(entityLabel('contact', 'one')),
      })}
    </Link>
  );
}
