// The shared inbox screen (M4-09), by route pattern. A lazy module that exports `Component`, so the list, the thread and
// everything they need load only when someone opens the Inbox. The template picker, the patient picker and the booking
// sheet are lazy chunks of their own, loaded when their button is pressed.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/inbox': () => import('./screen.tsx'),
};
