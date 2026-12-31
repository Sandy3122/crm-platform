// The guide parts of the page "WhatsApp > Website tracking" (M15-S7-5): the ready-to-copy script line with the website's key
// filled in, the short steps for each way of building a website, and what to do when it does not work. Text only: the page
// shows the line in a code block and never runs it. The key is public (it sits in the page source of every website).

import { Disclosure } from '@/components/ui/disclosure';
import { t } from '@/records/t';
import type { Website } from '../ads/data';
import { HEADING, PANEL, QUIET } from '../ads/parts';
import { scriptTag } from './lead-forms-rules';
import { CopyValue } from './webhooks-parts';
import {
  markedExample,
  markedHelp,
  markedTitle,
  nextScriptTag,
  PLATFORMS,
  platformName,
  platformSteps,
  scriptHelp,
  scriptTitle,
  stepsHelp,
  stepsTitle,
  troubles,
  troubleTitle,
} from './website-tracking-guide-words';

export function ScriptPanel({ site }: { site: Website }) {
  const origin = window.location.origin;
  return (
    <section aria-labelledby="script-h" className={`${PANEL} flex flex-col gap-4`} data-part="script">
      <h2 id="script-h" className={HEADING}>
        {scriptTitle()}
      </h2>
      <p className={QUIET}>{scriptHelp()}</p>
      <CopyValue
        value={scriptTag(origin, site.public_key)}
        label={t('whatsapp.tracking.script.label', 'the script line')}
      />
      {site.whatsapp.mode === 'marked' ? (
        <div className="flex flex-col gap-2" data-part="marked-example">
          <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {markedTitle()}
          </h3>
          <p className={QUIET}>{markedHelp()}</p>
          <CopyValue
            multiline
            value={markedExample()}
            label={t('whatsapp.tracking.marked.label', 'the marked link example')}
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-2">
        <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">{stepsTitle()}</h3>
        <p className={QUIET}>{stepsHelp()}</p>
        <div className="flex flex-col gap-2" data-part="platforms">
          {PLATFORMS.map((id) => (
            <Disclosure key={id} summary={platformName(id)} data-platform={id}>
              <ol className="mx-3 mb-3 flex list-decimal flex-col gap-1.5 ps-5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {platformSteps(id).map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              {id === 'react' ? (
                <div className="mx-3 mb-3">
                  <CopyValue
                    multiline
                    value={nextScriptTag(origin, site.public_key)}
                    label={t('whatsapp.tracking.script.next', 'the Next.js script line')}
                  />
                </div>
              ) : null}
            </Disclosure>
          ))}
        </div>
      </div>
    </section>
  );
}

export function Troubleshooting() {
  return (
    <section
      aria-labelledby="trouble-h"
      className={`${PANEL} flex flex-col gap-3`}
      data-part="troubleshooting"
    >
      <h2 id="trouble-h" className={HEADING}>
        {troubleTitle()}
      </h2>
      <div className="flex flex-col gap-2">
        {troubles().map((x) => (
          <Disclosure key={x.id} summary={x.title} data-trouble={x.id}>
            <p className={`${QUIET} mx-3 mb-3`}>{x.body}</p>
          </Disclosure>
        ))}
      </div>
    </section>
  );
}
