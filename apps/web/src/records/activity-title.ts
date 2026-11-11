// How an Activity (API: task) is named in a heading, a row or a link. Shared by the Activity screens and the
// Contact's Activities tab, so a task with no title reads the same everywhere. Pure, no DOM.
import { codeLabel } from '../lib/code-label';

interface Named {
  title: string | null;
  type_code: string;
}

/** The type code as words ("Call back"): the type is a free code with no definitions API yet. */
export const typeLabel = (activity: Pick<Named, 'type_code'>): string => codeLabel(activity.type_code);

/** A title is optional: the type's words stand in for it, so a row or heading is never blank or a raw code. */
export const activityTitle = (activity: Named): string => activity.title || typeLabel(activity);
