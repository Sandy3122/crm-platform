// The connectors the Integrations page lists (UI1-11, docs/ui/LEADSAKA_ADAPTATION.md §6). Pure data, no React, so the
// rules are tested in plain node (integrations-catalogue.test.ts).
//
// HONESTY RULE: nothing in this file may claim a connection. A connector with no configuration API says it is not
// available yet and names the milestone that builds it. A connector with a Settings page links to it; the hub may show
// that connector's state only when the server reported it (WhatsApp: settings/whatsapp-rules.ts overviewState), and
// until it has, the card says only that it is set up in Settings. `milestone` is the plan's milestone
// (docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md), or null when no milestone holds it yet.
export type ConnectorGroup = 'clinic' | 'messaging' | 'capture' | 'calls' | 'email' | 'developer' | 'ai';

export interface Connector {
  id: string;
  group: ConnectorGroup;
  /** the product's own name: vendor names are not translated */
  name: string;
  /** the message id and English text of what it does, in words a clinic manager uses */
  summary: { id: string; message: string };
  milestone: 'M3' | 'M4' | 'M5' | 'M11' | 'M13' | null;
  /**
   * The Settings page that sets this connector up, when one exists. The card then links to it instead of saying
   * "Not available yet". It says nothing about a connection: the page itself reads the server's state.
   */
  page?: string;
}

export const GROUP_ORDER: ConnectorGroup[] = [
  'clinic',
  'messaging',
  'capture',
  'calls',
  'email',
  'developer',
  'ai',
];

export const CONNECTORS: Connector[] = [
  {
    id: 'unite-emr',
    group: 'clinic',
    name: 'Unite EMR',
    summary: {
      id: 'integrations.unite.summary',
      message: 'Book and read visits, and bring payments into the record, from your clinic system.',
    },
    milestone: 'M3',
    page: '/settings/integrations/unite',
  },
  {
    id: 'whatsapp',
    group: 'messaging',
    name: 'WhatsApp',
    summary: {
      id: 'integrations.whatsapp.summary',
      message: 'Talk to people in one inbox and send approved message templates.',
    },
    milestone: 'M4',
    page: '/settings/integrations/whatsapp',
  },
  {
    id: 'meta-lead-ads',
    group: 'capture',
    name: 'Meta Lead Ads',
    summary: {
      id: 'integrations.meta.summary',
      message: 'Bring in the people who fill in your Facebook and Instagram forms, as they arrive.',
    },
    milestone: 'M5',
    page: '/settings/integrations/lead-forms',
  },
  {
    id: 'google-lead-forms',
    group: 'capture',
    name: 'Google Ads lead forms',
    summary: {
      id: 'integrations.google.summary',
      message: 'Receive the people who fill in your Google Ads forms.',
    },
    milestone: null,
  },
  {
    id: 'hosted-forms',
    group: 'capture',
    name: 'Website forms',
    summary: {
      id: 'integrations.forms.summary',
      message: 'Hosted forms you can share or place on your website.',
    },
    milestone: 'M5',
    page: '/settings/integrations/lead-forms',
  },
  {
    id: 'inbound-webhook',
    group: 'capture',
    name: 'Inbound webhook',
    summary: {
      id: 'integrations.webhook.summary',
      message:
        'Let another system send a new person or a message to the CRM, with a test before it goes live.',
    },
    milestone: 'M4',
  },
  {
    id: 'telephony',
    group: 'calls',
    name: 'Telephony',
    summary: {
      id: 'integrations.telephony.summary',
      message: 'Click to call and keep call records on the person.',
    },
    milestone: null,
  },
  {
    id: 'email',
    group: 'email',
    name: 'Email sending',
    summary: {
      id: 'integrations.email.summary',
      message: 'Send email from your own sender address and keep the history.',
    },
    milestone: null,
  },
  {
    id: 'api-keys',
    group: 'developer',
    name: 'API keys',
    summary: {
      id: 'integrations.api.summary',
      message: 'Let your own tools read and write your data through the public API.',
    },
    milestone: 'M11',
  },
  {
    id: 'ai-assistants',
    group: 'ai',
    name: 'AI assistants',
    summary: {
      id: 'integrations.ai.summary',
      message: 'Optional help with summaries and replies. Off until you turn it on.',
    },
    milestone: 'M13',
  },
];

export function groupedConnectors(): { group: ConnectorGroup; items: Connector[] }[] {
  return GROUP_ORDER.map((group) => ({ group, items: CONNECTORS.filter((c) => c.group === group) })).filter(
    (g) => g.items.length > 0,
  );
}
