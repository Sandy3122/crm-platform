// The guide words of the page "WhatsApp > Website tracking" (M15-S7-5): the short steps for each way of building a website, and
// what to do when it does not work. Plain words, no company names beyond the platform being named. A curly bracket is never
// written inside a sentence (the message format reads it as a placeholder).
import { t } from '@/records/t';
import { adsWebsitesName } from './website-tracking-words';

export type PlatformId = 'html' | 'wordpress' | 'shopify' | 'wix' | 'webflow' | 'gtm' | 'react';
export const PLATFORMS: readonly PlatformId[] = [
  'html',
  'wordpress',
  'shopify',
  'wix',
  'webflow',
  'gtm',
  'react',
];

export const platformName = (id: PlatformId): string => {
  switch (id) {
    case 'html':
      return t('whatsapp.tracking.platform.html', 'Plain HTML');
    case 'wordpress':
      return t('whatsapp.tracking.platform.wordpress', 'WordPress');
    case 'shopify':
      return t('whatsapp.tracking.platform.shopify', 'Shopify');
    case 'wix':
      return t('whatsapp.tracking.platform.wix', 'Wix');
    case 'webflow':
      return t('whatsapp.tracking.platform.webflow', 'Webflow');
    case 'gtm':
      return t('whatsapp.tracking.platform.gtm', 'Google Tag Manager');
    default:
      return t('whatsapp.tracking.platform.react', 'React or Next.js');
  }
};

/** The steps for one platform. Each step is one short sentence; where the line goes is always said first. */
export function platformSteps(id: PlatformId): string[] {
  switch (id) {
    case 'html':
      return [
        t(
          'whatsapp.tracking.html.1',
          'Open the page file, or the shared header file if your pages have one.',
        ),
        t('whatsapp.tracking.html.2', 'Paste the line just before the closing head tag, on every page.'),
        t('whatsapp.tracking.html.3', 'Save the files and upload them to your website.'),
      ];
    case 'wordpress':
      return [
        t(
          'whatsapp.tracking.wp.1',
          'Install a plugin that adds code to the header, for example a “header and footer scripts” plugin.',
        ),
        t('whatsapp.tracking.wp.2', 'Open the plugin and paste the line in its header box.'),
        t('whatsapp.tracking.wp.3', 'Save, then open a page of your website to load the script once.'),
      ];
    case 'shopify':
      return [
        t('whatsapp.tracking.shopify.1', 'In Shopify open Online Store, then Themes.'),
        t('whatsapp.tracking.shopify.2', 'Press the three dots on your theme, then Edit code.'),
        t(
          'whatsapp.tracking.shopify.3',
          'Open the file theme.liquid and paste the line just before the closing head tag.',
        ),
        t('whatsapp.tracking.shopify.4', 'Save.'),
      ];
    case 'wix':
      return [
        t('whatsapp.tracking.wix.1', 'In your Wix dashboard open Settings, then Custom code.'),
        t('whatsapp.tracking.wix.2', 'Press Add custom code and paste the line.'),
        t('whatsapp.tracking.wix.3', 'Choose All pages and put the code in the Head, then press Apply.'),
      ];
    case 'webflow':
      return [
        t('whatsapp.tracking.webflow.1', 'In Webflow open Site settings, then Custom code.'),
        t('whatsapp.tracking.webflow.2', 'Paste the line in the Head code box and save.'),
        t('whatsapp.tracking.webflow.3', 'Publish your site. The line only works on the published site.'),
      ];
    case 'gtm':
      return [
        t('whatsapp.tracking.gtm.1', 'In Google Tag Manager press New tag and choose Custom HTML.'),
        t('whatsapp.tracking.gtm.2', 'Paste the line, and choose the trigger All pages.'),
        t('whatsapp.tracking.gtm.3', 'Save, then Submit to publish the change.'),
      ];
    default:
      return [
        t('whatsapp.tracking.react.1', 'React: paste the line in the head of your index.html file.'),
        t(
          'whatsapp.tracking.react.2',
          'Next.js: use the Script component from next/script in your root layout, with the strategy afterInteractive. Use the code below.',
        ),
        t('whatsapp.tracking.react.3', 'Build and deploy your site.'),
      ];
  }
}

/** The Next.js version of the line (a text for the person to copy; the page never runs it). */
export const nextScriptTag = (origin: string, key: string): string =>
  `<Script src="${origin}/t/v1.js" data-website="${key}" strategy="afterInteractive" referrerPolicy="no-referrer" />`;

export const scriptTitle = (): string =>
  t('whatsapp.tracking.script.title', '3. Add the script to your website');
export const scriptHelp = (): string =>
  t(
    'whatsapp.tracking.script.help',
    'Put this one line in the head of every page of your website. The key in it is not a password. If somebody else built your website, send them this page.',
  );
export const stepsTitle = (): string => t('whatsapp.tracking.steps.title', 'Where does the line go?');
export const stepsHelp = (): string =>
  t('whatsapp.tracking.steps.help', 'Pick the way your website is built.');

/* ---- troubleshooting ---- */

export interface Trouble {
  id: string;
  title: string;
  body: string;
}

export const troubles = (): Trouble[] => [
  {
    id: 'blocker',
    title: t('whatsapp.tracking.trouble.blocker.title', 'An ad blocker stops the script'),
    body: t(
      'whatsapp.tracking.trouble.blocker.body',
      'Some browsers and add-ons block tracking scripts. Open your website in a private window with add-ons switched off and try again. A customer who uses a blocker is not tracked, but their chat still arrives.',
    ),
  },
  {
    id: 'widget',
    title: t('whatsapp.tracking.trouble.widget.title', 'A chat widget opens WhatsApp by itself'),
    body: t(
      'whatsapp.tracking.trouble.widget.body',
      'A chat button from another provider may open WhatsApp from its own code. The script watches for that too, but a few widgets cannot be seen. Ask your developer to pass the WhatsApp address through the script’s function for that button.',
    ),
  },
  {
    id: 'edited',
    title: t('whatsapp.tracking.trouble.edited.title', 'The customer changed the message'),
    body: t(
      'whatsapp.tracking.trouble.edited.body',
      'With “Just add the script”, the message ends with a short line that starts with Ref. If the customer deletes it, the chat cannot be tied to the click. With “My site already adds its own visitor ID”, the ID must stay in the message.',
    ),
  },
  {
    id: 'consent',
    title: t('whatsapp.tracking.trouble.consent.title', 'The visitor did not give consent'),
    body: t(
      'whatsapp.tracking.trouble.consent.body',
      'If your website waits for cookie consent, nothing is saved and nothing is added to the message until the visitor agrees. Those chats arrive without a source.',
    ),
  },
  {
    id: 'number',
    title: t('whatsapp.tracking.trouble.number.title', 'The number is not in your list'),
    body: t(
      'whatsapp.tracking.trouble.number.body',
      'Only links to the numbers you listed are tracked. Add the number above, or leave the list empty to track every number.',
    ),
  },
  {
    id: 'address',
    title: t('whatsapp.tracking.trouble.address.title', 'The page address is not on your list'),
    body: t(
      'whatsapp.tracking.trouble.address.body',
      'The script only works on the website addresses you added. Check the address in {where}, including the www part.',
      { where: adsWebsitesName() },
    ),
  },
  {
    id: 'csp',
    title: t('whatsapp.tracking.trouble.csp.title', 'Your website’s security rules block it'),
    body: t(
      'whatsapp.tracking.trouble.csp.body',
      'If your website has strict security rules (a content security policy), ask your developer to allow scripts and connections to this CRM’s address.',
    ),
  },
];

export const troubleTitle = (): string => t('whatsapp.tracking.trouble.title', 'If it does not work');

/** A link with the mark, for the setting "Only buttons I mark". The number is a made-up example. */
export const markedExample = (): string =>
  '<a href="https://wa.me/15551234567" data-crm-whatsapp>Chat on WhatsApp</a>';
export const markedTitle = (): string => t('whatsapp.tracking.marked.title', 'Mark each WhatsApp button');
export const markedHelp = (): string =>
  t(
    'whatsapp.tracking.marked.help',
    'With this setting only links that carry the mark data-crm-whatsapp are tracked. Add it to each WhatsApp link, like this example, with your own number.',
  );
