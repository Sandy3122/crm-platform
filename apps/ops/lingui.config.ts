import type { LinguiConfig } from '@lingui/conf';

// The console's own catalogues (English and the right-to-left language of the staff UI). The shared components it uses
// from apps/web are extracted into these catalogues too, so the console never loads the CRM's.
const config: LinguiConfig = {
  locales: ['en', 'ar'],
  sourceLocale: 'en',
  catalogs: [
    {
      path: 'src/locales/{locale}/messages',
      include: ['src', '../web/src/components/ui', '../web/src/components/patterns'],
    },
  ],
  format: 'po',
  compileNamespace: 'es',
};

export default config;
